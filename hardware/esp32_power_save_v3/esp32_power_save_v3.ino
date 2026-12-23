/*
  Smart Energy Monitor - ESP32 + ACS712 current sensor + POWER SAVE MODE + RELAY + ULTRASONIC
  -------------------------------------------------------------------------------------------
  Version 3: version 2 (hardware/esp32_power_save, kept as a backup) with the relay connected (HAS_RELAY = true)
  and an HC-SR04 ultrasonic sensor (TRIG GPIO 8, ECHO GPIO 9 through a 1k / 2k divider) that measures the
  distance every 5 seconds. The distance is printed on the Serial Monitor; it is sent to Supabase only when
  SEND_DISTANCE = true, after the column exists:  alter table sensor_readings add column distance_cm real;

  Everything version 1 does (one RMS current reading to Supabase "sensor_readings" every 5 seconds), plus:
  Power save mode, like a phone's. The user switches it on and sets it on the website (Sensor page).
  Every 3 seconds this code reads those settings from Supabase (view "power_save_config"). When the current stays
  above the limit for the set minutes (for example two 12 V lamps left on), it:
    1. warns: red LED blinks fast, a "warning" row goes to "power_save_events", the website shows a countdown;
    2. waits the warning time: "Cancel" on the website, or the current going down, stops it;
    3. switches lamp 2 off with the relay ("turned_off"). "Turn lamp 2 back on" on the website, or switching
       power save off, switches it on again ("restored").
  HAS_RELAY = false (no relay connected yet): step 3 only logs "would_turn_off" - a safe test of the logic.

  Tables: hardware/power_save_setup.sql (run once in Supabase, after sensor_setup.sql).
  SAFETY: 12 V only. Never 220 V. The 12 V wires go only to the ACS712 screws and the relay screws.

  Before uploading: put secrets.h (the same one as version 1) in THIS folder.
  Board: "ESP32S3 Dev Module", USB CDC On Boot: Enabled. Serial Monitor: 115200 baud.
  Upload problems: close the Serial Monitor; hold BOOT while plugging in the USB, then Upload, then press RESET.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <math.h>
#include "secrets.h"  // WIFI_SSID, WIFI_PASSWORD, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY

// ---------------- settings ----------------
const char* DEVICE_ID = "esp32-lab-1";     // letters, numbers, - and _ only (max 32)
const bool  SIMULATE  = false;             // true = send made-up readings, no sensor needed

const int   SENSOR_PIN = 4;                // ADC1 pin. Super Mini: GPIO 4 (middle of the two 4.7k resistors)
const int   LED_OK     = 5;                // green: on = Wi-Fi + last send OK, blinking = problem
const int   LED_ALERT  = 6;                // red: on = current above THRESHOLD_A, fast blinking = power save warning

const bool  HAS_RELAY  = true;             // relay connected: DC+ -> 5V, DC- -> G, IN -> GPIO 7, jumper on L
const int   RELAY_PIN  = 7;                // relay module IN pin
const bool  RELAY_ACTIVE_LOW = true;       // most relay modules switch on when IN is LOW (jumper on L)

const int   TRIG_PIN = 8;                  // HC-SR04 TRIG (3.3 V is enough)
const int   ECHO_PIN = 9;                  // HC-SR04 ECHO through 1k + 2k divider (the sensor gives 5 V)
const bool  SEND_DISTANCE = false;         // true only after adding the distance_cm column in Supabase
// Lamp 2 is wired through the relay's NC contact (on while the relay is off), so the relay is only
// switched on to turn lamp 2 OFF. If the ESP32 restarts or loses power, lamp 2 simply comes back on.

const float SENSITIVITY_MV_PER_A = 100.0;  // ACS712 5A = 185, 20A = 100, 30A = 66 (our chip: ACS712ELC-20A)
const float DIVIDER   = 0.5;               // two equal resistors (4.7k + 4.7k or 10k + 10k)
const float THRESHOLD_A = 1.0;             // alert above this current (amps)
const float NOISE_A   = 0.05;              // readings below this are treated as 0 (sensor noise)

const unsigned long SAMPLE_EVERY_US = 1000;  // one sample per millisecond
const unsigned long SEND_EVERY_MS   = 5000;  // one row to Supabase every 5 seconds
const unsigned long CONFIG_EVERY_MS = 3000;  // read the power save settings every 3 seconds (was 10: commands felt slow)
// ------------------------------------------

// Each reading also says whether lamp 2 is off ("lamp2_off"), so the website and app can show the real state.
// Needs the column:  alter table sensor_readings add column lamp2_off boolean;  (hardware/relay_state_setup.sql)
// If the column is missing, Supabase refuses the row; then this code stops sending lamp2_off (no reading is lost).
bool sendLampState = true;

float zeroMv = 2500.0;  // sensor output at 0 A, measured at start-up

double sumSquares = 0;
float  peakA = 0;
long   nSamples = 0;
unsigned long lastSampleUs = 0, lastSendMs = 0, lastWifiTryMs = 0, lastConfigMs = 0;
bool   lastSendOk = false;

// power save settings (from the website) and state
bool  psEnabled = false;
float psLimitA = 3.0;
unsigned long psAfterMs = 600000, psWarnMs = 60000;
long  psSnoozeEpoch = 0, psRestoreEpoch = 0;
long  clockOffset = 0;        // server time (s) - millis()/1000, from the last settings read
bool  clockKnown = false;
unsigned long highSinceMs = 0; // 0 = current not above the limit
unsigned long warnStartMs = 0; // 0 = no warning running
bool  lampOff = false;
long  lampOffEpoch = 0;
String lampManual = "auto";    // "auto" = power save decides; "on" / "off" = switched by hand in the app or website
bool  localControl = false;    // true after "on" / "off" typed in the Serial Monitor: the website is ignored until "auto"

long nowEpoch() {
  return clockKnown ? (long)(millis() / 1000) + clockOffset : 0;
}

// sensor output in mV (the divider is undone here)
float readSensorMv() {
  return analogReadMilliVolts(SENSOR_PIN) / DIVIDER;
}

// measure the 0 A level: NO current must flow through the sensor during these 2 seconds
void calibrateZero() {
  Serial.println("Calibrating: make sure NO current flows through the sensor...");
  double total = 0;
  const int n = 2000;
  for (int i = 0; i < n; i++) {
    total += readSensorMv();
    delay(1);
  }
  zeroMv = total / n;
  Serial.printf("Zero level: %.1f mV (expected about 2500 mV)\n", zeroMv);
  if (zeroMv < 2000 || zeroMv > 3000) {
    Serial.println("WARNING: zero level is far from 2500 mV - check the wiring, VCC (5 V) and the divider.");
  }
}

// one ultrasonic measurement in cm; -1 when there is no echo (nothing within about 4 m, or a wiring problem)
float readDistanceCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);  // a 10 microsecond pulse starts one measurement
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  long us = pulseIn(ECHO_PIN, HIGH, 25000);  // wait at most 25 ms, so the current sampling barely pauses
  return us == 0 ? -1.0 : us * 0.0343 / 2.0;  // sound: 0.0343 cm per microsecond, there and back
}

// one current sample in amps (absolute value)
float sampleCurrentA() {
  if (SIMULATE) {
    float t = millis() / 1000.0;
    float base = 0.6 + 0.3 * sin(t / 20.0);                 // slow change
    if ((millis() / 30000) % 6 == 5) base += 0.8;           // a spike for 30 s every 3 minutes
    return base + random(-20, 21) / 1000.0;                 // a little noise
  }
  return fabs((readSensorMv() - zeroMv) / SENSITIVITY_MV_PER_A);
}

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED || millis() - lastWifiTryMs < 10000) return;
  lastWifiTryMs = millis();
  Serial.printf("Connecting to Wi-Fi \"%s\"...\n", WIFI_SSID);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  WiFi.setTxPower(WIFI_POWER_8_5dBm);  // small "Super Mini" boards often fail to connect at full power
}

// prints the Wi-Fi networks the ESP32 can see (it only sees 2.4 GHz networks)
void listNetworks() {
  int n = WiFi.scanNetworks();
  Serial.printf("Wi-Fi networks found: %d\n", n);
  for (int i = 0; i < n; i++) {
    Serial.printf("  \"%s\"  signal %d dBm  channel %d\n", WiFi.SSID(i).c_str(), WiFi.RSSI(i), WiFi.channel(i));
  }
  WiFi.scanDelete();
}

// starts an HTTPS request to Supabase with the publishable key
bool beginSupabase(HTTPClient& http, WiFiClientSecure& client, const String& path) {
  client.setInsecure();  // prototype: encrypted, but the server certificate is not checked
  if (!http.begin(client, String(SUPABASE_URL) + path)) return false;
  http.setTimeout(4000);
  http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
  if (String(SUPABASE_PUBLISHABLE_KEY).startsWith("eyJ")) {  // legacy "anon" key
    http.addHeader("Authorization", String("Bearer ") + SUPABASE_PUBLISHABLE_KEY);
  }
  return true;
}

String lastError = "";  // the error text of the last refused row

// POST one JSON row; true when Supabase answers 201
bool postRow(const char* table, const String& body) {
  if (WiFi.status() != WL_CONNECTED) return false;
  WiFiClientSecure client;
  HTTPClient http;
  if (!beginSupabase(http, client, String("/rest/v1/") + table)) return false;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Prefer", "return=minimal");
  int code = http.POST(body);
  lastError = "";
  if (code != 201) {
    lastError = http.getString();
    Serial.printf("%s: HTTP %d %s\n", table, code, lastError.c_str());
  }
  http.end();
  return code == 201;
}

bool sendReading(float currentA, float peak, bool over, long samples, float distanceCm) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.printf("Not sent: no Wi-Fi (status %d)\n", WiFi.status());
    return false;
  }
  String base = String("{\"device_id\":\"") + DEVICE_ID + "\"" +
                ",\"current_a\":" + String(currentA, 3) +
                ",\"peak_a\":" + String(peak, 3) +
                ",\"threshold_a\":" + String(THRESHOLD_A, 3) +
                ",\"over_threshold\":" + (over ? "true" : "false") +
                ",\"samples\":" + String(samples) +
                ",\"rssi_dbm\":" + String(constrain(WiFi.RSSI(), -120, 0)) +
                (SEND_DISTANCE && distanceCm >= 0 ? ",\"distance_cm\":" + String(distanceCm, 1) : String(""));
  String lamp = (HAS_RELAY && sendLampState) ? String(",\"lamp2_off\":") + (lampOff ? "true" : "false") : String("");
  bool ok = postRow("sensor_readings", base + lamp + "}");
  if (!ok && lamp.length() && lastError.indexOf("lamp2_off") >= 0) {
    sendLampState = false;  // the column does not exist yet: send the reading again without it
    Serial.println("No lamp2_off column in Supabase: lamp state not sent (run hardware/relay_state_setup.sql)");
    ok = postRow("sensor_readings", base + "}");
  }
  Serial.println(ok ? "Sent OK" : "Send failed");
  return ok;
}

void logEvent(const char* event, float currentA) {
  Serial.printf("POWER SAVE: %s (%.2f A)\n", event, currentA);
  postRow("power_save_events", String("{\"device_id\":\"") + DEVICE_ID + "\",\"event\":\"" + event +
                                   "\",\"current_a\":" + String(constrain(currentA, 0.0, 30.0), 3) + "}");
}

// small JSON readers for the one settings row (no extra library needed)
long jsonLong(const String& s, const char* key, long def) {
  String k = String("\"") + key + "\":";
  int i = s.indexOf(k);
  return i < 0 ? def : s.substring(i + k.length()).toInt();
}
float jsonFloat(const String& s, const char* key, float def) {
  String k = String("\"") + key + "\":";
  int i = s.indexOf(k);
  return i < 0 ? def : s.substring(i + k.length()).toFloat();
}

// reads the power save settings saved on the website
void readPowerSaveSettings() {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClientSecure client;
  HTTPClient http;
  String path = String("/rest/v1/power_save_config?select=enabled,limit_a,after_min,warn_s,snooze_epoch,restore_epoch,server_epoch,lamp2_manual") +
                "&device_id=eq." + DEVICE_ID;
  if (!beginSupabase(http, client, path)) return;
  int code = http.GET();
  String body = http.getString();
  http.end();
  if (code != 200) {
    Serial.printf("Power save settings: HTTP %d %s\n", code, body.c_str());
    return;
  }
  long server = jsonLong(body, "server_epoch", 0);
  if (server > 0) {
    clockOffset = server - (long)(millis() / 1000);
    clockKnown = true;
  }
  bool was = psEnabled;
  psEnabled = body.indexOf("\"enabled\":true") >= 0;  // no row ("[]") = power save off
  psLimitA = jsonFloat(body, "limit_a", 3.0);
  psAfterMs = (unsigned long)(jsonFloat(body, "after_min", 10.0) * 60000.0);
  psWarnMs = (unsigned long)jsonLong(body, "warn_s", 60) * 1000UL;
  psSnoozeEpoch = jsonLong(body, "snooze_epoch", 0);
  psRestoreEpoch = jsonLong(body, "restore_epoch", 0);
  String manual = body.indexOf("\"lamp2_manual\":\"off\"") >= 0 ? "off"
                : body.indexOf("\"lamp2_manual\":\"on\"") >= 0 ? "on" : "auto";
  if (manual != lampManual && !localControl) {
    Serial.printf("Lamp 2 by hand: %s\n", manual.c_str());
    if (manual == "auto") setLamp2Off(false);  // back to auto: lamp on, power save starts watching again
    else if (HAS_RELAY) setLamp2Off(manual == "off");  // switch at once, not at the next 5-second reading
    lampManual = manual;
  }
  if (psEnabled != was) {
    Serial.printf("Power save mode %s (limit %.2f A for %lu s, warning %lu s)\n", psEnabled ? "ON" : "OFF",
                  psLimitA, psAfterMs / 1000, psWarnMs / 1000);
  }
}

void setLamp2Off(bool off) {
  if (off != lampOff) lastSendMs = millis() - SEND_EVERY_MS + 300;  // send a reading in 0.3 s: quick confirmation
  lampOff = off;
  if (!HAS_RELAY) return;
  bool energize = off;  // NC contact: energized relay = lamp 2 off
  if (RELAY_ACTIVE_LOW && !energize) {
    // 3.3 V HIGH only half switches off a 5 V active-low module (its LED stays dim), so release the pin
    // instead: the module's own pull-up then switches the relay fully off.
    pinMode(RELAY_PIN, INPUT);
    return;
  }
  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, (energize != RELAY_ACTIVE_LOW) ? HIGH : LOW);
}

// local test without the website: type  off / on / auto  in the Serial Monitor (115200, "New Line")
void handleSerialCommand() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  cmd.toLowerCase();
  if (cmd == "off" || cmd == "on") {
    localControl = true;
    lampManual = cmd;
    setLamp2Off(cmd == "off");  // at once, no Wi-Fi needed
    Serial.printf("LOCAL: lamp 2 %s (website ignored until you type auto)\n", cmd == "off" ? "OFF" : "ON");
  } else if (cmd == "auto") {
    localControl = false;
    lampManual = "auto";
    setLamp2Off(false);
    Serial.println("LOCAL: back to auto (the website decides again)");
  } else if (cmd.length()) {
    Serial.println("Commands: off, on, auto");
  }
}

// the power save decision, once per 5-second reading
void powerSaveStep(float rms) {
  if (lampManual != "auto") {  // switched by hand in the app / website: that wins over power save
    bool wantOff = (lampManual == "off");
    if (!HAS_RELAY) {
      static String said = "";
      if (said != lampManual) { Serial.printf("No relay: would switch lamp 2 %s\n", wantOff ? "OFF" : "ON"); said = lampManual; }
    } else if (lampOff != wantOff) {
      setLamp2Off(wantOff);
    }
    lampOff = wantOff;
    highSinceMs = 0;
    warnStartMs = 0;
    return;
  }
  if (lampOff) {  // lamp 2 stays off until the website says "turn back on" or power save is switched off
    if (!psEnabled || psRestoreEpoch > lampOffEpoch) {
      setLamp2Off(false);
      logEvent("restored", rms);
    }
    return;
  }
  if (!psEnabled) {
    highSinceMs = 0;
    warnStartMs = 0;
    return;
  }
  bool snoozed = nowEpoch() < psSnoozeEpoch;  // "Cancel" was pressed on the website

  if (warnStartMs) {
    if (snoozed || rms <= psLimitA) {  // cancelled, or someone switched a lamp off by hand
      logEvent("cancelled", rms);
      warnStartMs = 0;
      highSinceMs = 0;
    } else if (millis() - warnStartMs >= psWarnMs) {
      if (HAS_RELAY) {
        lampOffEpoch = nowEpoch();
        setLamp2Off(true);
        logEvent("turned_off", rms);
      } else {
        logEvent("would_turn_off", rms);
      }
      warnStartMs = 0;
      highSinceMs = 0;
    }
    return;
  }

  if (rms > psLimitA && !snoozed) {
    if (!highSinceMs) highSinceMs = millis();
    if (millis() - highSinceMs >= psAfterMs) {
      warnStartMs = millis();
      logEvent("warning", rms);
    }
  } else {
    highSinceMs = 0;
  }
}

void setup() {
  Serial.begin(115200);
  delay(500);
  pinMode(LED_OK, OUTPUT);
  pinMode(LED_ALERT, OUTPUT);
  if (HAS_RELAY) setLamp2Off(false);  // relay off (pin released for an active-low module), lamp 2 on
  pinMode(TRIG_PIN, OUTPUT);
  digitalWrite(TRIG_PIN, LOW);
  pinMode(ECHO_PIN, INPUT);
  digitalWrite(LED_ALERT, HIGH);  // both LEDs on for 1 s = LED test
  digitalWrite(LED_OK, HIGH);
  delay(1000);
  digitalWrite(LED_ALERT, LOW);
  digitalWrite(LED_OK, LOW);

  Serial.println(SIMULATE ? "Mode: SIMULATION (no sensor)" : "Mode: real ACS712 sensor");
  Serial.println(HAS_RELAY ? "Relay: connected" : "Relay: NOT connected (power save only logs would_turn_off)");
  Serial.println("Ultrasonic: TRIG GPIO 8, ECHO GPIO 9 (distance printed every 5 s)");
  if (!SIMULATE) calibrateZero();

  WiFi.mode(WIFI_STA);
  delay(2000);     // time to open the Serial Monitor
  listNetworks();
  connectWifi();
  lastSendMs = millis();
}

void loop() {
  handleSerialCommand();
  connectWifi();

  // take one sample every millisecond
  if (micros() - lastSampleUs >= SAMPLE_EVERY_US) {
    lastSampleUs = micros();
    float a = sampleCurrentA();
    sumSquares += (double)a * a;
    if (a > peakA) peakA = a;
    nSamples++;
  }

  // every 3 seconds: read the power save settings from the website
  if (millis() - lastConfigMs >= CONFIG_EVERY_MS) {
    lastConfigMs = millis();
    readPowerSaveSettings();
  }

  // every 5 seconds: RMS current of the interval -> LEDs, Serial Monitor, Supabase, power save
  if (millis() - lastSendMs >= SEND_EVERY_MS && nSamples > 0) {
    lastSendMs = millis();
    float rms = sqrt(sumSquares / nSamples);
    float peak = peakA;
    if (rms < NOISE_A) rms = 0;
    peak = constrain(peak, rms, 30.0);
    rms = constrain(rms, 0.0, 30.0);
    bool over = rms > THRESHOLD_A;

    float distanceCm = readDistanceCm();
    Serial.printf("current_A:%.3f peak_A:%.3f threshold_A:%.2f samples:%ld distance_cm:%.1f%s\n",
                  rms, peak, THRESHOLD_A, nSamples, distanceCm, over ? "  << ABOVE THRESHOLD" : "");
    lastSendOk = sendReading(rms, peak, over, nSamples, distanceCm);
    powerSaveStep(rms);
    digitalWrite(LED_ALERT, over ? HIGH : LOW);

    sumSquares = 0;
    peakA = 0;
    nSamples = 0;
  }

  // red LED blinks fast during a power save warning
  if (warnStartMs) digitalWrite(LED_ALERT, (millis() / 125) % 2);

  // green LED: steady when all is well, blinking when Wi-Fi or sending has a problem
  bool healthy = (WiFi.status() == WL_CONNECTED) && lastSendOk;
  digitalWrite(LED_OK, healthy ? HIGH : ((millis() / 250) % 2));

  delay(1);  // let the ESP32 do its own work (without this the S3 crashes: "Interrupt wdt timeout on CPU1")
}

/*
  Smart Energy Monitor - ESP32 + ACS712 current sensor
  ----------------------------------------------------
  Reads the current through the ACS712, and every 5 seconds sends the average (RMS) and the peak
  current to the Supabase table "sensor_readings" over Wi-Fi (HTTPS).

  SAFETY: low-voltage test circuits only (a battery or a 5-12 V DC adapter with a small load).
          Never connect the ACS712 to the 220 V mains.

  Before uploading:
    1. Copy secrets.h.example to secrets.h (same folder) and fill in Wi-Fi + Supabase details.
    2. Check the settings below (sensor model, pins, threshold).
    3. Start with SIMULATE = true to test Wi-Fi + Supabase without the sensor.
  Board: "ESP32 Dev Module". Serial Monitor: 115200 baud.

  Current only: without a voltage measurement this does NOT give accurate watts or kWh.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <math.h>
#include "secrets.h"  // WIFI_SSID, WIFI_PASSWORD, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY

// ---------------- settings ----------------
const char* DEVICE_ID = "esp32-lab-1";     // letters, numbers, - and _ only (max 32)
const bool  SIMULATE  = false;             // true = send made-up readings, no sensor needed

const int   SENSOR_PIN = 4;                // ADC1 pin (ADC2 pins do not work while Wi-Fi is on). Super Mini: GPIO 4
const int   LED_OK     = 5;                // green: on = Wi-Fi + last send OK, blinking = problem
const int   LED_ALERT  = 6;                // red:   on = current above the threshold

const float SENSITIVITY_MV_PER_A = 100.0;  // ACS712 5A = 185, 20A = 100, 30A = 66 (our chip: ACS712ELC-20A)
const float DIVIDER   = 0.5;               // two equal resistors (4.7k + 4.7k or 10k + 10k)
const float THRESHOLD_A = 1.0;             // alert above this current (amps)
const float NOISE_A   = 0.05;              // readings below this are treated as 0 (sensor noise)

const unsigned long SAMPLE_EVERY_US = 1000;  // one sample per millisecond
const unsigned long SEND_EVERY_MS   = 5000;  // one row to Supabase every 5 seconds
// ------------------------------------------

float zeroMv = 2500.0;  // sensor output at 0 A, measured at start-up

double sumSquares = 0;
float  peakA = 0;
long   nSamples = 0;
unsigned long lastSampleUs = 0, lastSendMs = 0, lastWifiTryMs = 0;
bool   lastSendOk = false;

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

bool sendReading(float currentA, float peak, bool over, long samples) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.printf("Not sent: no Wi-Fi (status %d)\n", WiFi.status());
    return false;
  }
  WiFiClientSecure client;
  client.setInsecure();  // prototype: encrypted, but the server certificate is not checked
  HTTPClient http;
  if (!http.begin(client, String(SUPABASE_URL) + "/rest/v1/sensor_readings")) {
    Serial.println("Not sent: bad SUPABASE_URL");
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
  if (String(SUPABASE_PUBLISHABLE_KEY).startsWith("eyJ")) {  // legacy "anon" key
    http.addHeader("Authorization", String("Bearer ") + SUPABASE_PUBLISHABLE_KEY);
  }
  http.addHeader("Prefer", "return=minimal");

  String body = String("{\"device_id\":\"") + DEVICE_ID + "\"" +
                ",\"current_a\":" + String(currentA, 3) +
                ",\"peak_a\":" + String(peak, 3) +
                ",\"threshold_a\":" + String(THRESHOLD_A, 3) +
                ",\"over_threshold\":" + (over ? "true" : "false") +
                ",\"samples\":" + String(samples) +
                ",\"rssi_dbm\":" + String(constrain(WiFi.RSSI(), -120, 0)) + "}";

  int code = http.POST(body);
  bool ok = (code == 201);
  if (ok) {
    Serial.println("Sent OK");
  } else {
    Serial.printf("Send failed: HTTP %d %s\n", code, http.getString().c_str());
  }
  http.end();
  return ok;
}

void setup() {
  Serial.begin(115200);
  delay(500);
  pinMode(LED_OK, OUTPUT);
  pinMode(LED_ALERT, OUTPUT);
  digitalWrite(LED_ALERT, HIGH);  // both LEDs on for 1 s = LED test
  digitalWrite(LED_OK, HIGH);
  delay(1000);
  digitalWrite(LED_ALERT, LOW);
  digitalWrite(LED_OK, LOW);

  Serial.println(SIMULATE ? "Mode: SIMULATION (no sensor)" : "Mode: real ACS712 sensor");
  if (!SIMULATE) calibrateZero();

  WiFi.mode(WIFI_STA);
  delay(2000);     // time to open the Serial Monitor
  listNetworks();
  connectWifi();
  lastSendMs = millis();
}

void loop() {
  connectWifi();

  // take one sample every millisecond
  if (micros() - lastSampleUs >= SAMPLE_EVERY_US) {
    lastSampleUs = micros();
    float a = sampleCurrentA();
    sumSquares += (double)a * a;
    if (a > peakA) peakA = a;
    nSamples++;
  }

  // every 5 seconds: RMS current of the interval -> LEDs, Serial Monitor, Supabase
  if (millis() - lastSendMs >= SEND_EVERY_MS && nSamples > 0) {
    lastSendMs = millis();
    float rms = sqrt(sumSquares / nSamples);
    float peak = peakA;
    if (rms < NOISE_A) rms = 0;
    peak = constrain(peak, rms, 30.0);
    rms = constrain(rms, 0.0, 30.0);
    bool over = rms > THRESHOLD_A;

    digitalWrite(LED_ALERT, over ? HIGH : LOW);
    Serial.printf("current_A:%.3f peak_A:%.3f threshold_A:%.2f samples:%ld%s\n",
                  rms, peak, THRESHOLD_A, nSamples, over ? "  << ABOVE THRESHOLD" : "");
    lastSendOk = sendReading(rms, peak, over, nSamples);

    sumSquares = 0;
    peakA = 0;
    nSamples = 0;
  }

  // green LED: steady when all is well, blinking when Wi-Fi or sending has a problem
  bool healthy = (WiFi.status() == WL_CONNECTED) && lastSendOk;
  digitalWrite(LED_OK, healthy ? HIGH : ((millis() / 250) % 2));

  delay(1);  // let the ESP32 do its own work (without this the S3 crashes: "Interrupt wdt timeout on CPU1")
}

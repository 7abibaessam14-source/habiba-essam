/*
  AmperEC - power saving by DIMMING, small house model with 4 LEDs (version 4, SIMULATED LOAD)
  -------------------------------------------------------------------------------------------
  Each small LED stands for one 12 V 21 W lamp. The dimming and the power save decision are real;
  the amps and watts are CALCULATED from the brightness, not measured (a small LED draws only a few mA).
  Never present these numbers as sensor readings. Version 3 (real ACS712 sensor) is kept unchanged.

  Wiring, each LED with its own resistor:  GPIO -> 220 ohm -> long leg, short leg -> G
    lamp 1 = GPIO 5 (stays 100%)    lamp 2 = GPIO 6 (is dimmed)
    lamp 3 = GPIO 7 (stays 100%)    lamp 4 = GPIO 8 (is dimmed)
  Switch (on/off rocker): one leg -> GPIO 10, other leg -> G (no resistor; never 12 V or 220 V on it)
    switch ON = saving (lamps 2 and 4 dimmed)    switch OFF = full light
  The switch and the website both control the lamps: the one changed LAST wins. The website page does not
  show a change made with the switch (the ESP32 may only read those settings).
  No relay, no sensor, no 12 V in this version. Never connect the 12 V lamps to the ESP32.

  What it does: when the calculated current stays above the limit long enough, lamps 2 and 4 blink (warning),
  then fade down to SAVE_PERCENT. Nothing is sent to the website; the settings saved on the website
  (Sensor page: power save on/off, limit, minutes, warning, lamp 2 by hand) are only read.
  Without Wi-Fi it uses the demo values below.

  Serial Monitor (115200, "New Line"):  save = dim now   normal = full light   auto = decide by itself   test = LED test
  Board: "ESP32S3 Dev Module", USB CDC On Boot: Enabled. Put secrets.h in this folder before uploading.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include "secrets.h"  // WIFI_SSID, WIFI_PASSWORD, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY

// ---------------- settings ----------------
const char* SETTINGS_DEVICE = "esp32-lab-1";  // whose website settings are read
const int   N = 4;
const int   PINS[N]   = {5, 6, 7, 8};
const bool  DIMS[N]   = {false, true, false, true};  // which lamps power save dims
const bool  USE_WIFI = false;                 // false = switch only. The board seemed to freeze with Wi-Fi on; being tested
const int   SWITCH_PIN = 10;                  // rocker switch to G
const int   SAVE_PERCENT = 0;                 // brightness while saving (40 looked almost like 100 to the eye)
const float LAMP_W = 21.0, SUPPLY_V = 12.0;   // what each LED stands for

// used until the website settings arrive
volatile bool  psEnabled = true;
volatile float psLimitA  = 5.0;
volatile unsigned long psAfterMs = 30000, psWarnMs = 10000;
// ------------------------------------------

enum Manual { AUTO_MODE, FULL_LIGHT, SAVE_LIGHT };
volatile Manual webManual = AUTO_MODE;
volatile bool webRead = false;
Manual activeMode = AUTO_MODE;  // set by whichever changed last: switch, website or typed command
bool  switchOn = false;

const int PWM_HZ = 5000, PWM_BITS = 10, PWM_MAX = 1023;
float level[N];               // brightness now, 0..100
bool  saving = false;
unsigned long highSinceMs = 0, warnStartMs = 0, lastStepMs = 0, lastPrintMs = 0;

void writeLamp(int i, float percent) {
  ledcWrite(PINS[i], (int)(percent * PWM_MAX / 100.0 + 0.5));
}

float totalWatts() {
  float w = 0;
  for (int i = 0; i < N; i++) w += LAMP_W * level[i] / 100.0;
  return w;
}

// each LED alone for 2 seconds: shows at once which one is wired wrong
void ledTest() {
  for (int i = 0; i < N; i++) writeLamp(i, 0);
  for (int i = 0; i < N; i++) {
    Serial.printf("TEST: lamp %d (GPIO %d) on\n", i + 1, PINS[i]);
    writeLamp(i, 100);
    delay(2000);
    writeLamp(i, 0);
  }
  for (int i = 0; i < N; i++) { level[i] = 100; writeLamp(i, 100); }
  highSinceMs = warnStartMs = 0;
  Serial.println("TEST: done, all lamps on");
}

float jsonFloat(const String& s, const char* key, float def) {
  String k = String("\"") + key + "\":";
  int i = s.indexOf(k);
  return i < 0 ? def : s.substring(i + k.length()).toFloat();
}

// runs on its own, so a slow connection never freezes the lamps; it only READS the website settings
void networkTask(void*) {
  WiFi.mode(WIFI_STA);
  unsigned long lastTry = 0;
  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      if (!lastTry || millis() - lastTry > 10000) {
        lastTry = millis();
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
        WiFi.setTxPower(WIFI_POWER_8_5dBm);  // Super Mini boards often fail to connect at full power
      }
    } else {
      WiFiClientSecure client;
      client.setInsecure();  // prototype: encrypted, but the server certificate is not checked
      HTTPClient http;
      String url = String(SUPABASE_URL) +
                   "/rest/v1/power_save_config?select=enabled,limit_a,after_min,warn_s,lamp2_manual&device_id=eq." + SETTINGS_DEVICE;
      if (http.begin(client, url)) {
        http.setTimeout(4000);
        http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
        if (String(SUPABASE_PUBLISHABLE_KEY).startsWith("eyJ")) {
          http.addHeader("Authorization", String("Bearer ") + SUPABASE_PUBLISHABLE_KEY);
        }
        int code = http.GET();
        String body = http.getString();
        http.end();
        if (code == 200 && body.indexOf("\"enabled\":") >= 0) {
          psEnabled = body.indexOf("\"enabled\":true") >= 0;
          psLimitA = jsonFloat(body, "limit_a", 5.0);
          psAfterMs = (unsigned long)(jsonFloat(body, "after_min", 0.5) * 60000.0);
          psWarnMs = (unsigned long)(jsonFloat(body, "warn_s", 10) * 1000.0);
          webManual = body.indexOf("\"lamp2_manual\":\"off\"") >= 0 ? SAVE_LIGHT
                    : body.indexOf("\"lamp2_manual\":\"on\"") >= 0 ? FULL_LIGHT : AUTO_MODE;
          webRead = true;
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(3000));
  }
}

void setSaving(bool on) {
  if (on != saving) Serial.println(on ? "POWER SAVE: lamps 2 and 4 fade down" : "POWER SAVE: back to full light");
  saving = on;
  highSinceMs = warnStartMs = 0;
}

void setMode(int m, const char* who) {
  activeMode = (Manual)m;
  if (activeMode == AUTO_MODE && saving) setSaving(false);
  Serial.printf("CONTROL: %s -> %s\n", who, m == SAVE_LIGHT ? "save" : m == FULL_LIGHT ? "full light" : "auto");
}

// the switch, with 40 ms debounce; only a change counts
void checkSwitch() {
  static bool last = false;
  static unsigned long changedMs = 0;
  bool now = digitalRead(SWITCH_PIN) == LOW;
  if (now != last) { last = now; changedMs = millis(); }
  if (now != switchOn && millis() - changedMs >= 40) {
    switchOn = now;
    setMode(switchOn ? SAVE_LIGHT : FULL_LIGHT, switchOn ? "switch ON" : "switch OFF");
  }
}

// the website; only a change counts. The first read after start-up is used unless the switch is already ON
void checkWebsite() {
  static bool first = true, lastEnabled = false;
  static int lastManual = AUTO_MODE;
  if (!webRead) return;
  bool e = psEnabled;
  int m = webManual;
  if (first ? !switchOn : (e != lastEnabled || m != lastManual)) setMode(m, "website");
  first = false;
  lastEnabled = e;
  lastManual = m;
}

void decide() {
  Manual m = activeMode;
  if (m != AUTO_MODE) {
    if (saving != (m == SAVE_LIGHT)) setSaving(m == SAVE_LIGHT);
    highSinceMs = warnStartMs = 0;
    return;
  }
  if (!psEnabled) {
    if (saving) setSaving(false);
    highSinceMs = warnStartMs = 0;
    return;
  }
  if (saving) return;  // stays dimmed until "normal", or power save is switched off
  if (totalWatts() / SUPPLY_V <= psLimitA) { highSinceMs = warnStartMs = 0; return; }
  if (warnStartMs) {
    if (millis() - warnStartMs >= psWarnMs) setSaving(true);
  } else if (!highSinceMs) {
    highSinceMs = millis();
  } else if (millis() - highSinceMs >= psAfterMs) {
    warnStartMs = millis();
    Serial.println("POWER SAVE: warning, lamps 2 and 4 blink");
  }
}

void handleSerialCommand() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  cmd.toLowerCase();
  if (cmd == "save") setMode(SAVE_LIGHT, "typed");
  else if (cmd == "normal") setMode(FULL_LIGHT, "typed");
  else if (cmd == "auto") setMode(AUTO_MODE, "typed");
  else if (cmd == "test") ledTest();
  else { if (cmd.length()) Serial.println("Commands: save, normal, auto, test"); return; }
}

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  Serial.setTxTimeoutMs(0);  // never wait for the laptop: the lamps must work with no Serial Monitor open
  delay(1500);
  pinMode(SWITCH_PIN, INPUT_PULLUP);
  for (int i = 0; i < N; i++) ledcAttach(PINS[i], PWM_HZ, PWM_BITS);
  Serial.println("AmperEC v4: SIMULATED LOAD (watts are calculated from the brightness, not measured)");
  ledTest();
  if (USE_WIFI) xTaskCreatePinnedToCore(networkTask, "net", 12288, nullptr, 1, nullptr, 0);
}

void loop() {
  handleSerialCommand();
  checkSwitch();
  checkWebsite();
  decide();

  if (millis() - lastStepMs >= 20) {  // smooth fade: full range in about 3 seconds
    lastStepMs = millis();
    for (int i = 0; i < N; i++) {
      float target = (saving && DIMS[i]) ? SAVE_PERCENT : 100;
      if (level[i] < target) level[i] = min(target, level[i] + 0.7f);
      if (level[i] > target) level[i] = max(target, level[i] - 0.7f);
      bool blinkOff = warnStartMs && DIMS[i] && (millis() / 250) % 2;
      writeLamp(i, blinkOff ? 0 : level[i]);
    }
  }

  if (millis() - lastPrintMs >= 2000) {
    lastPrintMs = millis();
    float w = totalWatts(), full = N * LAMP_W;
    Serial.printf("SIMULATED lamps: %.0f%% %.0f%% %.0f%% %.0f%% | %.2f A | %.1f W | saving %.0f%% | switch %s | Wi-Fi %s | settings: %s\n",
                  level[0], level[1], level[2], level[3], w / SUPPLY_V, w, 100.0 * (full - w) / full,
                  switchOn ? "ON" : "OFF", WiFi.status() == WL_CONNECTED ? "OK" : "no", webRead ? "website" : "demo");
  }
  delay(1);
}

/*
  AmperEC - power saving by DIMMING, small house model with 4 LEDs (version 5, SIMULATED LOAD, Wi-Fi on)
  -------------------------------------------------------------------------------------------
  Each small LED stands for one 12 V 21 W lamp. The dimming and the power save decision are real;
  the amps and watts are CALCULATED from the brightness, not measured (a small LED draws only a few mA).
  Never present these numbers as sensor readings. Version 3 (real ACS712 sensor) is kept unchanged.
  Version 4 = the same without Wi-Fi (backup for the demo). Version 5 connects more calmly, and a watchdog restarts
  the board by itself if the lamps ever freeze (then the LED test is skipped, so the lamps are back quickly).

  Wiring, each LED with its own resistor:  GPIO -> 220 ohm -> long leg, short leg -> G
    lamp 1 = GPIO 5 (stays 100%)    lamp 2 = GPIO 6 (is dimmed)
    lamp 3 = GPIO 7 (stays 100%)    lamp 4 = GPIO 8 (is dimmed)
  Switch (on/off rocker): one leg -> GPIO 10, other leg -> G (no resistor; never 12 V or 220 V on it)
    switch ON = saving (lamps 2 and 4 dimmed)    switch OFF = full light
  The switch and the website both control the lamps: the one changed LAST wins. The website page does not
  show a change made with the switch (the ESP32 may only read those settings).
  Local page: open http://<address printed on the Serial Monitor> (or http://amperec.local) on a phone or laptop
  on the SAME Wi-Fi. It needs no internet, so it answers much faster than the website.
  No relay, no sensor, no 12 V in this version. Never connect the 12 V lamps to the ESP32.

  What it does: when the calculated current stays above the limit long enough, lamps 2 and 4 blink (warning),
  then fade down to SAVE_PERCENT. The calculated state goes to the website as a simulated device; the settings saved on the website
  (Sensor page: power save on/off, limit, minutes, warning, lamp 2 by hand) are read every few seconds.
  Without Wi-Fi it uses the demo values below.

  Serial Monitor (115200, "New Line"):  save = dim now   normal = full light   auto = decide by itself   test = LED test
  Board: "ESP32S3 Dev Module", USB CDC On Boot: Enabled. Put secrets.h in this folder before uploading.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <esp_task_wdt.h>
#include <esp_system.h>
#include "page.h"     // the local control page
#include "secrets.h"  // WIFI_SSID, WIFI_PASSWORD, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY

// ---------------- settings ----------------
const char* SETTINGS_DEVICE = "esp32-lab-1";  // whose website settings are read
const char* SIM_DEVICE = "esp32-demo-simulated";  // calculated rows go under this name, never mixed with the real sensor
const bool  SEND_STATE = true;                // every 5 s; the website shows them as "Simulated load"
const int   N = 4;
const int   PINS[N]   = {5, 6, 7, 8};
const bool  DIMS[N]   = {false, true, false, true};  // which lamps power save dims
const bool  USE_WIFI = true;                  // false = switch only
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
volatile long webStamp = 0;      // changes with every lamp button pressed on the website, even the same one twice
volatile int  pageCommand = -1;  // a button pressed on the local page, waiting for loop()
WebServer server(80);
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
    for (int k = 0; k < 20; k++) { delay(100); esp_task_wdt_reset(); }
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

// one row with the CALCULATED current. over_threshold is always false: a simulated load must never send a phone alert
void sendSimulatedState() {
  String amps = String(totalWatts() / SUPPLY_V, 3);
  WiFiClientSecure client;
  client.setInsecure();  // prototype: encrypted, but the server certificate is not checked
  HTTPClient http;
  if (!http.begin(client, String(SUPABASE_URL) + "/rest/v1/sensor_readings")) return;
  http.setConnectTimeout(4000);
  http.setTimeout(4000);
  http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
  if (String(SUPABASE_PUBLISHABLE_KEY).startsWith("eyJ")) {
    http.addHeader("Authorization", String("Bearer ") + SUPABASE_PUBLISHABLE_KEY);
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Prefer", "return=minimal");
  int code = http.POST(String("{\"device_id\":\"") + SIM_DEVICE + "\",\"current_a\":" + amps + ",\"peak_a\":" + amps +
                       ",\"threshold_a\":30,\"over_threshold\":false,\"samples\":1,\"rssi_dbm\":" +
                       String(constrain(WiFi.RSSI(), -120, 0)) + "}");
  http.end();
  if (code != 201) Serial.printf("State not sent: HTTP %d\n", code);
}

// runs on its own, so a slow connection never freezes the lamps: reads the website settings, reports the state
void networkTask(void*) {
  WiFi.persistent(false);        // do not write the Wi-Fi settings to flash at every try
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);  // only this task reconnects (two reconnecting at once can clash)
  unsigned long lastTry = 0;
  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      if (!lastTry || millis() - lastTry > 25000) {  // give each try time to finish
        lastTry = millis();
        WiFi.disconnect();
        vTaskDelay(pdMS_TO_TICKS(300));
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
        WiFi.setTxPower(WIFI_POWER_8_5dBm);  // Super Mini boards often fail to connect at full power
      }
    } else {
      WiFiClientSecure client;
      client.setInsecure();  // prototype: encrypted, but the server certificate is not checked
      HTTPClient http;
      String url = String(SUPABASE_URL) +
                   "/rest/v1/power_save_config?select=enabled,limit_a,after_min,warn_s,restore_epoch,lamp2_manual&device_id=eq." + SETTINGS_DEVICE;
      if (http.begin(client, url)) {
        http.setConnectTimeout(4000);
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
          int at = body.indexOf("\"restore_epoch\":");
          webStamp = at < 0 ? 0 : body.substring(at + 16).toInt();
          webRead = true;
        }
      }
      client.stop();  // free its memory before the next connection
      static unsigned long lastSent = 0;
      if (SEND_STATE && (!lastSent || millis() - lastSent >= 5000)) {
        lastSent = millis();
        sendSimulatedState();
      }
    }
    vTaskDelay(pdMS_TO_TICKS(2000));
  }
}

void sendState() {
  float w = totalWatts(), full = N * LAMP_W;
  char b[220];
  snprintf(b, sizeof b,
           "{\"simulated\":true,\"level\":[%.0f,%.0f,%.0f,%.0f],\"watts\":%.1f,\"amps\":%.2f,\"saving\":%.0f,\"mode\":\"%s\",\"warning\":%s}",
           level[0], level[1], level[2], level[3], w, w / SUPPLY_V, 100.0 * (full - w) / full,
           activeMode == SAVE_LIGHT ? "save" : activeMode == FULL_LIGHT ? "full" : "auto", warnStartMs ? "true" : "false");
  server.send(200, "application/json", b);
}

// serves the local page in its own task, so a slow phone never freezes the lamps
void pageTask(void*) {
  while (WiFi.status() != WL_CONNECTED) vTaskDelay(pdMS_TO_TICKS(300));
  server.on("/", HTTP_GET, []() { server.send_P(200, "text/html; charset=utf-8", PAGE); });
  server.on("/state", HTTP_GET, sendState);
  server.on("/set", HTTP_POST, []() {
    String m = server.arg("mode");
    int c = m == "save" ? SAVE_LIGHT : m == "full" ? FULL_LIGHT : m == "auto" ? AUTO_MODE : -1;
    if (c < 0) { server.send(400, "application/json", "{\"error\":\"mode\"}"); return; }
    pageCommand = c;
    for (int k = 0; k < 20 && pageCommand >= 0; k++) vTaskDelay(pdMS_TO_TICKS(5));  // loop() takes it within a few ms
    sendState();
  });
  server.onNotFound([]() { server.send(404, "text/plain", "Not found"); });
  server.begin();
  MDNS.begin("amperec");
  for (;;) {
    server.handleClient();
    vTaskDelay(pdMS_TO_TICKS(5));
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
  static long lastStamp = 0;
  if (!webRead) return;
  bool e = psEnabled;
  int m = webManual;
  long stamp = webStamp;
  if (first ? !switchOn : (e != lastEnabled || m != lastManual || stamp != lastStamp)) setMode(m, "website");
  first = false;
  lastEnabled = e;
  lastManual = m;
  lastStamp = stamp;
}

void checkPage() {
  if (pageCommand < 0) return;
  int c = pageCommand;
  setMode(c, "local page");
  pageCommand = -1;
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
  esp_task_wdt_config_t wdt = {};
  wdt.timeout_ms = 8000;       // lamps frozen for 8 seconds = restart
  wdt.idle_core_mask = 0;
  wdt.trigger_panic = true;
  esp_task_wdt_reconfigure(&wdt);
  esp_task_wdt_add(NULL);
  int why = (int)esp_reset_reason();
  bool crashed = why == ESP_RST_PANIC || why == ESP_RST_INT_WDT || why == ESP_RST_TASK_WDT || why == ESP_RST_WDT;
  Serial.println("AmperEC v5: SIMULATED LOAD (watts are calculated from the brightness, not measured)");
  Serial.printf("RESET reason: %d%s\n", why, crashed ? " (restarted after a crash or freeze)" : "");
  if (crashed) for (int i = 0; i < N; i++) { level[i] = 100; writeLamp(i, 100); }
  else ledTest();
  if (USE_WIFI) {
    xTaskCreatePinnedToCore(networkTask, "net", 12288, nullptr, 1, nullptr, 0);
    xTaskCreatePinnedToCore(pageTask, "page", 8192, nullptr, 1, nullptr, 0);
  }
}

void loop() {
  esp_task_wdt_reset();
  handleSerialCommand();
  checkSwitch();
  checkWebsite();
  checkPage();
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
    Serial.printf("SIMULATED lamps: %.0f%% %.0f%% %.0f%% %.0f%% | %.2f A | %.1f W | saving %.0f%% | switch %s | Wi-Fi %s | settings: %s | up %lu s | heap %lu | page http://%s\n",
                  level[0], level[1], level[2], level[3], w / SUPPLY_V, w, 100.0 * (full - w) / full,
                  switchOn ? "ON" : "OFF", WiFi.status() == WL_CONNECTED ? "OK" : "no", webRead ? "website" : "demo",
                  millis() / 1000, (unsigned long)ESP.getFreeHeap(), WiFi.localIP().toString().c_str());
  }
  delay(1);
}

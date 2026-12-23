/*
  First test for the ESP32-S3 Super Mini: blinks the two LEDs and prints the sensor voltage.
  No Wi-Fi, no secrets needed. Lamp OFF, adapter unplugged.
  Board: "ESP32S3 Dev Module", Tools > USB CDC On Boot: Enabled. Serial Monitor: 115200 baud.
*/

const int LED_GREEN  = 5;
const int LED_RED    = 6;
const int SENSOR_PIN = 4;   // middle of the two 4.7k resistors

void setup() {
  Serial.begin(115200);
  pinMode(LED_GREEN, OUTPUT);
  pinMode(LED_RED, OUTPUT);
}

void loop() {
  digitalWrite(LED_GREEN, HIGH);
  digitalWrite(LED_RED, LOW);
  delay(500);
  digitalWrite(LED_GREEN, LOW);
  digitalWrite(LED_RED, HIGH);
  delay(500);

  int pinMv = analogReadMilliVolts(SENSOR_PIN);
  Serial.printf("pin 4: %d mV  (sensor OUT about %d mV, expected about 2500)\n", pinMv, pinMv * 2);
}

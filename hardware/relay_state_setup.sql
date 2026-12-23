-- Lamp 2 state: the ESP32 (version 3) says with every reading whether lamp 2 is off (relay switched),
-- so the website and the app can show the real state and "Waiting for the ESP32..." after a command.
-- Run once: Supabase -> SQL Editor -> New query -> paste -> Run. Safe to run again.
-- Nothing else changes: the ESP32 may still only ADD rows, signed-in app users may still only READ.

alter table public.sensor_readings add column if not exists lamp2_off boolean;

-- Smart Energy Monitor - table for the ESP32 + ACS712 readings.
-- Run once: Supabase -> SQL Editor -> New query -> paste -> Run.
--
-- The ESP32 uses the PUBLISHABLE key (it can be read out of a device, so it must not be the secret key).
-- That key may only INSERT rows: it cannot read, change or delete anything.
-- The CHECK rules below are the validation: a row with impossible values is refused by the database.

create table if not exists public.sensor_readings (
    id            bigint generated always as identity primary key,
    created_at    timestamptz not null default now(),          -- set by the server (the ESP32 has no clock)
    device_id     text        not null check (device_id ~ '^[A-Za-z0-9_-]{1,32}$'),
    current_a     real        not null check (current_a >= 0 and current_a <= 30),   -- average over the interval
    peak_a        real        not null check (peak_a >= 0 and peak_a <= 30),         -- highest sample in the interval
    threshold_a   real        not null check (threshold_a > 0 and threshold_a <= 30),
    over_threshold boolean    not null,
    samples       integer     not null check (samples between 1 and 100000),
    rssi_dbm      integer              check (rssi_dbm between -120 and 0),          -- Wi-Fi signal strength
    check (peak_a >= current_a)
);

create index if not exists sensor_readings_device_time on public.sensor_readings (device_id, created_at desc);

alter table public.sensor_readings enable row level security;

-- devices (publishable key = role "anon") may only add rows
drop policy if exists "devices insert readings" on public.sensor_readings;
create policy "devices insert readings" on public.sensor_readings
    for insert to anon with check (true);

grant insert on table public.sensor_readings to anon;

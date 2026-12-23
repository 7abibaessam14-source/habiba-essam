-- ai_setup.sql - for the sensor AI (sensor_ai.py) and the lamp control from the app.
-- Run once, after sensor_setup.sql, power_save_setup.sql and app_setup.sql. Safe to run again.

-- 1. per-minute averages of the readings (the website reads up to 14 days of these instead of every 5-second row)
create or replace view public.sensor_minutely with (security_invoker = true) as
select device_id,
       date_trunc('minute', created_at)  as created_at,
       avg(current_a)::real              as current_a,
       max(peak_a)::real                 as peak_a,
       max(threshold_a)::real            as threshold_a,
       bool_or(over_threshold)           as over_threshold,
       sum(samples)::int                 as samples,
       max(rssi_dbm)::int                as rssi_dbm
from public.sensor_readings
group by device_id, date_trunc('minute', created_at);
grant select on public.sensor_minutely to authenticated;

-- 2. the devices the AI has learned (name, size of its current jump, motor start-up spike or not)
create table if not exists public.device_signatures (
    name       text primary key check (length(name) between 1 and 40),
    delta_a    real not null check (delta_a > 0 and delta_a <= 30),
    inrush     boolean not null default false,
    created_at timestamptz not null default now()
);
alter table public.device_signatures enable row level security;
drop policy if exists "app reads devices" on public.device_signatures;
create policy "app reads devices" on public.device_signatures for select to authenticated using (true);
grant select on table public.device_signatures to authenticated;

-- 3. lamp 2 on / off from the app or the website (the ESP32 version 2 reads it with power save's settings)
alter table public.power_save_settings add column if not exists lamp2_manual text
    check (lamp2_manual in ('auto', 'on', 'off')) default 'auto';
create or replace view public.power_save_config with (security_invoker = true) as
select device_id, enabled, limit_a, after_min, warn_s,
       coalesce(extract(epoch from snooze_until), 0)::bigint as snooze_epoch,
       coalesce(extract(epoch from restore_at), 0)::bigint   as restore_epoch,
       extract(epoch from now())::bigint                     as server_epoch,
       coalesce(lamp2_manual, 'auto')                        as lamp2_manual
from public.power_save_settings;
grant select on public.power_save_config to anon;

-- Power save mode - settings the website writes and the ESP32 reads, and the log of what the ESP32 did.
-- Run once: Supabase -> SQL Editor -> New query -> paste -> Run. Safe to run again.
--
-- Who can do what:
--   website (SECRET key, server only): everything.
--   ESP32 (PUBLISHABLE key, role "anon"): READ the settings (nothing secret in them) and ADD log rows. Nothing else.

create table if not exists public.power_save_settings (
    device_id     text primary key check (device_id ~ '^[A-Za-z0-9_-]{1,32}$'),
    enabled       boolean     not null default false,
    limit_a       real        not null default 3.0 check (limit_a > 0 and limit_a <= 30),        -- "too much" current
    after_min     real        not null default 10  check (after_min >= 0.5 and after_min <= 1440), -- for this long
    warn_s        integer     not null default 60  check (warn_s between 10 and 600),           -- warning before switching off
    lamp_w        real        not null default 21  check (lamp_w > 0 and lamp_w <= 5000),       -- power of the lamp it switches off
    snooze_until  timestamptz,                                                                   -- "Cancel" pressed on the website
    restore_at    timestamptz,                                                                   -- "Turn back on" pressed on the website
    updated_at    timestamptz not null default now()
);

create table if not exists public.power_save_events (
    id          bigint generated always as identity primary key,
    created_at  timestamptz not null default now(),
    device_id   text not null check (device_id ~ '^[A-Za-z0-9_-]{1,32}$'),
    event       text not null check (event in ('warning', 'cancelled', 'turned_off', 'would_turn_off', 'restored')),
    current_a   real check (current_a >= 0 and current_a <= 30)
);
create index if not exists power_save_events_device_time on public.power_save_events (device_id, created_at desc);

-- What the ESP32 reads: the settings plus times as seconds, and the server's clock (the ESP32 has no clock).
create or replace view public.power_save_config with (security_invoker = true) as
select device_id, enabled, limit_a, after_min, warn_s,
       coalesce(extract(epoch from snooze_until), 0)::bigint as snooze_epoch,
       coalesce(extract(epoch from restore_at), 0)::bigint   as restore_epoch,
       extract(epoch from now())::bigint                     as server_epoch
from public.power_save_settings;

alter table public.power_save_settings enable row level security;
alter table public.power_save_events   enable row level security;

drop policy if exists "devices read power save settings" on public.power_save_settings;
create policy "devices read power save settings" on public.power_save_settings
    for select to anon using (true);

drop policy if exists "devices add power save events" on public.power_save_events;
create policy "devices add power save events" on public.power_save_events
    for insert to anon with check (true);

grant select on table public.power_save_settings to anon;
grant select on public.power_save_config to anon;
grant insert on table public.power_save_events to anon;

-- app_summary_setup.sql - what the AmperEC phone app needs for its Bill, Insights and More tabs.
-- Run once: Supabase -> SQL Editor -> New query -> paste all -> Run. Safe to run again.
--
-- 1) app_summary: ONE row ("home") written every hour by GitHub Actions (app_summary.py) with the SECRET key.
--    Signed-in app users may only READ it. Nobody can write it from the app.
create table if not exists public.app_summary (
  id         text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.app_summary enable row level security;
drop policy if exists "app reads summary" on public.app_summary;
create policy "app reads summary" on public.app_summary
    for select to authenticated using (true);
grant select on table public.app_summary to authenticated;

-- 2) Reports from the app: a signed-in user may read and save ONLY their own report choice. The row is called
--    'app:' + their sign-in email, so it never mixes with the website's accounts. send_reports.py (GitHub Actions)
--    already sends to every row of this table.
drop policy if exists "app reads own report choice" on public.report_subscriptions;
create policy "app reads own report choice" on public.report_subscriptions
    for select to authenticated using (username = 'app:' || lower(auth.jwt() ->> 'email'));
drop policy if exists "app adds own report choice" on public.report_subscriptions;
create policy "app adds own report choice" on public.report_subscriptions
    for insert to authenticated with check (username = 'app:' || lower(auth.jwt() ->> 'email'));
drop policy if exists "app changes own report choice" on public.report_subscriptions;
create policy "app changes own report choice" on public.report_subscriptions
    for update to authenticated using (username = 'app:' || lower(auth.jwt() ->> 'email'))
    with check (username = 'app:' || lower(auth.jwt() ->> 'email'));
drop policy if exists "app removes own report choice" on public.report_subscriptions;
create policy "app removes own report choice" on public.report_subscriptions
    for delete to authenticated using (username = 'app:' || lower(auth.jwt() ->> 'email'));
grant select, insert, update, delete on table public.report_subscriptions to authenticated;

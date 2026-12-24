-- Remembers which team alerts were sent, so the same problem is not reported twice.
-- Safe to run more than once in the Supabase SQL editor. Holds order and payment IDs only, no buyer details.
create table if not exists public.team_alerts (
  alert_key   text primary key,
  created_at  timestamptz not null default now()
);

-- Row Level Security on, with no policies: only the service role (server side) can use the table.
alter table public.team_alerts enable row level security;
grant select, insert, delete on public.team_alerts to service_role;

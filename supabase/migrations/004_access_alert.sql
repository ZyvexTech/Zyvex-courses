-- Team alert for paid orders without course access. Safe to run more than once in the Supabase SQL editor.
alter table public.orders add column if not exists access_alert_sent_at timestamptz;

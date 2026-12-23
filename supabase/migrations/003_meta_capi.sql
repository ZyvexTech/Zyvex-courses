-- Meta Conversions API tracking. Safe to run more than once in the Supabase SQL editor.
-- The buyer's IP address and user agent are already stored in orders.ip and orders.user_agent.
alter table public.orders add column if not exists meta_purchase_sent_at timestamptz;

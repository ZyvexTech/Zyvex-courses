-- Lets only one webhook or cron run send an order's Purchase to Meta at a time. Needs migration 003.
-- Safe to run more than once in the Supabase SQL editor. No row is changed, and the code that was live before it keeps working.
-- Set right before sending, and emptied when sending fails. One older than 10 minutes means the server stopped
-- in the middle: the cron may then send it again.
alter table public.orders add column if not exists meta_purchase_claimed_at timestamptz;

-- Separates test and live orders. Safe to run more than once in the Supabase SQL editor.
-- Rows created before this have no mode. The code treats them as test orders.
alter table public.orders add column if not exists mode text
  check (mode in ('test', 'live'));

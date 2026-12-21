-- Course delivery tracking. Run once in the Supabase SQL editor.
alter table public.orders add column if not exists access_error text;
alter table public.orders add column if not exists access_email_sent_at timestamptz;

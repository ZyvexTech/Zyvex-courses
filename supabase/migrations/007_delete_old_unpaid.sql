-- Deletes unpaid orders after 11 months, so they are gone within the 12 months promised in the privacy policy.
-- Runs every day at 21:30 UTC (3:00 am in India). Paid and refunded orders, and any order with course access, are kept.
-- Safe to run more than once in the Supabase SQL editor: a job with the same name is updated, not added again.
create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule(
  'delete-old-unpaid-orders',
  '30 21 * * *',
  $$
  delete from public.orders
  where status in ('started', 'failed', 'dropped')
    and access_granted_at is null
    and created_at < now() - interval '11 months'
  $$
);

-- Invoices for paid orders, with their numbers and the state of the invoice email. Needs migrations 005, 006 and 008.
-- Safe to run more than once in the Supabase SQL editor. No existing table or row is changed.
-- Payments, course access and all other messages work without it.

do $$
begin
  if to_regclass('public.team_alerts') is null or to_regclass('public.offers') is null or not exists (
    select 1 from pg_attribute
    where attrelid = 'public.orders'::regclass and attname = 'mode' and not attisdropped
  ) then
    raise exception 'Run migrations 005, 006 and 008 first.';
  end if;
end;
$$;

-- One row per order. The buyer and payment details are a copy, so an invoice never changes when the order does.
create table if not exists public.invoices (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid unique references public.orders (id) on delete set null,
  mode                 text not null check (mode in ('test', 'live')),
  number               text not null unique,   -- ZC-2627-0001 for live orders, TEST-0001 for test orders
  issued_at            timestamptz not null,
  name                 text not null,
  email                text not null,
  phone                text not null,
  price_paise          integer not null,
  discount_paise       integer not null default 0 check (discount_paise >= 0),
  total_paise          integer not null check (total_paise > 0),  -- what the buyer paid
  payment_method       text not null,          -- as shown on the invoice, such as UPI or Card
  paid_at              timestamptz not null,
  razorpay_payment_id  text not null,
  razorpay_order_id    text not null,
  email_status         text not null default 'pending' check (email_status in ('pending', 'sending', 'sent', 'failed')),
  email_attempts       integer not null default 0,
  email_claimed_at     timestamptz,            -- set right before sending. An old one with 'sending' means the server stopped
  email_sent_at        timestamptz,            -- set only after Gmail accepted the email
  alert_sent_at        timestamptz,            -- when the team was told that the email could not be sent
  check (price_paise - discount_paise = total_paise)
);

-- The last number used. One row for each financial year of live orders (ZC-2627), and one for all test orders (TEST).
create table if not exists public.invoice_counters (
  series       text primary key,
  last_number  integer not null
);

-- Row Level Security on, with no policies: only the service role (server side) can use the tables.
alter table public.invoices         enable row level security;
alter table public.invoice_counters enable row level security;
revoke all on public.invoices, public.invoice_counters from public, anon, authenticated;
grant select, insert, update on public.invoices, public.invoice_counters to service_role;

-- Returns the invoice of a paid order, and creates it the first time. Everything is one transaction:
-- when any step fails the number is given back, so no number is skipped.
create or replace function public.issue_invoice(p_order_id uuid, p_payment_method text, p_paid_at timestamptz)
returns public.invoices
language plpgsql
volatile
set search_path = ''
as $$
declare
  o           public.orders;
  invoice     public.invoices;
  discount    integer := 0;
  now_at      timestamptz;
  first_year  integer;
  prefix      text;
  n           integer;
begin
  -- One invoice at a time. Taken before the clock is read, so numbers and dates are always in the same order.
  perform pg_advisory_xact_lock(hashtextextended('issue_invoice', 0));

  select * into invoice from public.invoices where order_id = p_order_id;
  if found then
    return invoice;
  end if;

  -- share: a refund that arrives now waits until this is finished
  select * into o from public.orders where id = p_order_id for share;
  if not found or o.status <> 'paid' then
    raise exception 'The order is not paid.';
  end if;

  if o.offer_id is not null then
    select f.amount_off_paise into discount from public.offers f where f.id = o.offer_id;
    if not found then
      raise exception 'The offer of this order does not exist.';
    end if;
  end if;

  now_at := clock_timestamp();
  if o.mode = 'live' then
    -- The Indian financial year starts on 1 April: three months earlier it is always 1 January.
    first_year := extract(year from (now_at at time zone 'Asia/Kolkata') - interval '3 months');
    prefix := 'ZC-' || to_char(first_year % 100, 'FM00') || to_char((first_year + 1) % 100, 'FM00');
  else
    prefix := 'TEST';
  end if;

  insert into public.invoice_counters as c (series, last_number) values (prefix, 1)
  on conflict (series) do update set last_number = c.last_number + 1
  returning c.last_number into n;

  insert into public.invoices (
    order_id, mode, number, issued_at, name, email, phone, price_paise, discount_paise, total_paise,
    payment_method, paid_at, razorpay_payment_id, razorpay_order_id
  ) values (
    o.id, coalesce(o.mode, 'test'),
    prefix || '-' || lpad(n::text, greatest(4, length(n::text)), '0'), -- 10000 and up get more digits
    now_at, o.name, o.email, o.phone, o.amount_paise + discount, discount, o.amount_paise,
    p_payment_method, p_paid_at, o.razorpay_payment_id, o.razorpay_order_id
  )
  returning * into invoice;
  return invoice;
end;
$$;

-- Read only, for the cron. Some paid orders created from p_from on whose invoice email was not sent, in random order,
-- so orders that keep failing cannot block the others.
-- give_up: no more tries, only the team alert is left. Orders the team was already told about are not returned.
create or replace function public.invoice_queue(
  p_mode text, p_from timestamptz, p_retry_from timestamptz, p_max_attempts integer, p_limit integer, p_now timestamptz
)
returns table (order_id uuid, give_up boolean)
language sql
volatile
set search_path = ''
as $$
  select o.id, o.created_at < p_retry_from or coalesce(i.email_attempts, 0) >= p_max_attempts
  from public.orders o
  left join public.invoices i on i.order_id = o.id
  where o.status = 'paid'
    and coalesce(o.mode, 'test') = p_mode
    and o.created_at >= p_from
    and i.email_sent_at is null
    and i.alert_sent_at is null
    -- leaves time for the webhook that is sending it now
    and (i.email_claimed_at is null or i.email_claimed_at < p_now - interval '10 minutes')
    -- no invoice yet: access was tried, or the order was paid a while ago, and the team was not told
    and (i.id is not null or (
      (o.access_granted_at is not null or o.access_error is not null or o.updated_at < p_now - interval '10 minutes')
      and not exists (select 1 from public.team_alerts a where a.alert_key = 'invoice:' || o.id)
    ))
  order by random()
  limit p_limit;
$$;

-- Only the service role (server side) can call them. They run with the caller's own rights, so Row Level Security stays on.
revoke all on function
  public.issue_invoice(uuid, text, timestamptz),
  public.invoice_queue(text, timestamptz, timestamptz, integer, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function
  public.issue_invoice(uuid, text, timestamptz),
  public.invoice_queue(text, timestamptz, timestamptz, integer, integer, timestamptz)
  to service_role;

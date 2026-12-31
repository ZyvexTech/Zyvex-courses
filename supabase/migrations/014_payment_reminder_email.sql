-- One payment reminder email for people who tapped Pay but did not finish, when the WhatsApp reminder did not arrive.
-- Needs migrations 005, 008, 009 and 011. Safe to run more than once in the Supabase SQL editor.
-- No existing table or row is changed. Payments, access, invoices and WhatsApp work without it.

do $$
begin
  if to_regclass('public.whatsapp_optouts') is null or to_regclass('public.checkout_leads') is null or (
    select count(*) from pg_attribute
    where attrelid = 'public.orders'::regclass and attname in ('mode', 'offer_id') and not attisdropped
  ) < 2 then
    raise exception 'Run migrations 005, 008, 009 and 011 first.';
  end if;
end;
$$;

-- One row for each order whose email was sent or tried. It holds no email address, name or phone: those are read
-- from the order. When migration 007 deletes an old unpaid order, its row here goes too.
create table if not exists public.payment_emails (
  order_id    uuid primary key references public.orders (id) on delete cascade,
  -- sending: claimed right before sending. It stays like this when the server stopped or Gmail gave no clear answer:
  -- the email may have arrived, so it is never tried again. failed: Gmail refused it, so it can be tried again.
  status      text not null default 'sending' check (status in ('sending', 'sent', 'failed')),
  attempts    integer not null default 1 check (attempts between 1 and 3),
  claimed_at  timestamptz not null,      -- the last try
  sent_at     timestamptz                -- set only after Gmail accepted the email
);

-- Row Level Security on, with no policies: only the service role (server side) can use the table.
alter table public.payment_emails enable row level security;
revoke all on public.payment_emails from public, anon, authenticated;
grant select, insert, update on public.payment_emails to service_role;

-- Read only. Every order that may get the email at the time p_now: first those with the fewest tries, then the oldest.
-- p_email: only this address (test mode). room: how many more may go out before the limit of 50 in 24 hours.
-- One person = same phone or same email, like in whatsapp_queue.
create or replace function public.payment_email_queue(p_mode text, p_now timestamptz, p_email text default null)
returns table (order_id uuid, razorpay_order_id text, email text, room integer)
language sql
stable
set search_path = ''
as $$
  with clock as (
    select
      extract(hour from p_now at time zone 'Asia/Kolkata') as india_hour,
      50 - (
        select count(*)::integer from public.payment_emails e where e.claimed_at > p_now - interval '24 hours'
      ) as room
  )
  select o.id, o.razorpay_order_id, o.email, c.room
  from public.orders o
  cross join clock c
  left join public.payment_emails own on own.order_id = o.id
  where o.status in ('failed', 'dropped') -- not 'started': the cron has not asked Razorpay about it yet
    and coalesce(o.mode, 'test') = p_mode
    and o.offer_id is null
    and o.created_at <= p_now - interval '3 hours'
    and o.created_at >= p_now - interval '24 hours'
    and c.india_hour >= 9 and c.india_hour < 21
    and c.room > 0
    and (p_email is null or o.email = p_email)
    and (own.order_id is null or (own.status = 'failed' and own.attempts < 3))
    -- another order of the same person: paid or refunded, newer than this one, already used for this email,
    -- or with a phone that replied STOP
    and not exists (
      select 1 from public.orders x
      where coalesce(x.mode, 'test') = p_mode
        and (x.phone = o.phone or x.email = o.email)
        and x.id <> o.id
        and (
          x.status in ('paid', 'refunded')
          or (x.created_at, x.id) > (o.created_at, o.id)
          or exists (select 1 from public.payment_emails e where e.order_id = x.id)
          or exists (select 1 from public.whatsapp_optouts s where s.phone = x.phone)
        )
    )
    and not exists (select 1 from public.whatsapp_optouts s where s.phone = o.phone)
    -- the WhatsApp reminder arrived, or it still can: then wait until it is 2 hours old
    and not exists (
      select 1 from public.whatsapp_messages m
      where m.template = 'checkout_reminder' and m.mode = p_mode and m.phone = o.phone
        and (
          m.status in ('delivered', 'read')
          or (m.status in ('pending', 'sent') and m.created_at > p_now - interval '2 hours')
        )
    )
  order by coalesce(own.attempts, 0), o.created_at, o.id;
$$;

-- Checks everything above again and claims the email, in one step, right before it is sent.
-- Returns true for one caller only, and false when this email may not go out (any more).
-- The lock lets only one caller in at a time, so two cron runs can never both get the same person or pass the limit.
create or replace function public.payment_email_reserve(p_order_id uuid, p_mode text, p_now timestamptz)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('payment_email_reserve', 0));
  insert into public.payment_emails as e (order_id, claimed_at)
  select q.order_id, p_now
  from public.payment_email_queue(p_mode, p_now) q
  where q.order_id = p_order_id
  on conflict (order_id) do update
    set status = 'sending', attempts = e.attempts + 1, claimed_at = excluded.claimed_at;
  return found;
end;
$$;

-- Only the service role (server side) can call them. They run with the caller's own rights, so Row Level Security stays on.
revoke all on function
  public.payment_email_queue(text, timestamptz, text),
  public.payment_email_reserve(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function
  public.payment_email_queue(text, timestamptz, text),
  public.payment_email_reserve(uuid, text, timestamptz)
  to service_role;

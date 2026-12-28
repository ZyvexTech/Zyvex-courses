-- Decides who may get the WhatsApp reminder and the offer. Needs migrations 008 and 009.
-- Safe to run more than once in the Supabase SQL editor. It changes no table and no row.
-- Checkout, payment, access and emails work without it.

-- Read only. Every reminder and offer that may go out at the time p_now, oldest order first.
-- p_phone: only this phone (test mode). room: how many more may go out before the daily limit.
-- One person = same phone or same email. Only their newest unpaid order counts.
-- Someone who ever paid gets nothing, also after a refund.
create or replace function public.whatsapp_queue(p_mode text, p_now timestamptz, p_phone text default null)
returns table (template text, order_id uuid, razorpay_order_id text, phone text, room integer)
language sql
stable
set search_path = ''
as $$
  with clock as (
    select
      p_now at time zone 'Asia/Kolkata' as india,
      -- 150 in 24 hours leaves room for buyers: Meta allows 250 people
      150 - (
        select count(*)::integer from public.whatsapp_messages m
        where m.template in ('checkout_reminder', 'offer_200_off') and m.created_at > p_now - interval '24 hours'
      ) as room
  ),
  people as (
    select
      o.id, o.razorpay_order_id, o.phone, o.email, o.created_at, c.room,
      c.india, extract(hour from c.india) as india_hour,
      last.created_at as reminded_at, last.status as reminder_status,
      coalesce(last.delivered_at, last.read_at) as reminder_arrived_at
    from public.orders o
    cross join clock c
    left join lateral (
      select m.created_at, m.status, m.delivered_at, m.read_at
      from public.whatsapp_messages m
      join public.orders mo on mo.id = m.order_id
      where m.template = 'checkout_reminder' and m.mode = p_mode and (m.phone = o.phone or mo.email = o.email)
      order by m.created_at desc
      limit 1
    ) last on true
    where o.status in ('failed', 'dropped') -- not 'started': the cron has not asked Razorpay about it yet
      and o.whatsapp_consent
      and coalesce(o.mode, 'test') = p_mode
      and o.created_at > p_now - interval '48 hours'
      and c.room > 0
      and (p_phone is null or o.phone = p_phone)
      and not exists (select 1 from public.whatsapp_optouts x where x.phone = o.phone)
      and not exists (
        select 1 from public.orders x
        where coalesce(x.mode, 'test') = p_mode
          and (x.phone = o.phone or x.email = o.email)
          and (
            x.status in ('paid', 'refunded')
            or (x.status in ('started', 'failed', 'dropped') and (x.created_at, x.id) > (o.created_at, o.id))
          )
      )
  ),
  due as (
    -- 9 AM to 9 PM, order 60 minutes to 24 hours old, no reminder in the last 30 days
    select 'checkout_reminder' as template, p.*
    from people p
    where p.india_hour >= 9 and p.india_hour < 21
      and p.created_at <= p_now - interval '60 minutes'
      and p.created_at > p_now - interval '24 hours'
      and (p.reminded_at is null or p.reminded_at <= p_now - interval '30 days')
    union all
    -- 10 AM to 5 PM, order made yesterday in India, at least 12 hours old, reminder arrived at least 4 hours ago
    select 'offer_200_off', p.*
    from people p
    where p.india_hour >= 10 and p.india_hour < 17
      and (p.created_at at time zone 'Asia/Kolkata')::date = p.india::date - 1
      and p.created_at <= p_now - interval '12 hours'
      and p.reminded_at > p_now - interval '30 days'
      and p.reminder_status in ('delivered', 'read')
      and p.reminder_arrived_at <= p_now - interval '4 hours'
      -- one offer ever, also when that message failed. The second part: a link that was given by hand and opened
      and not exists (
        select 1 from public.whatsapp_messages m
        join public.orders mo on mo.id = m.order_id
        where m.template = 'offer_200_off' and m.mode = p_mode and (m.phone = p.phone or mo.email = p.email)
      )
      and not exists (
        select 1 from public.offers f
        join public.orders fo on fo.id = f.order_id
        where f.expires_at > f.started_at and f.mode = p_mode and (f.phone = p.phone or fo.email = p.email)
      )
  )
  select d.template, d.id, d.razorpay_order_id, d.phone, d.room from due d order by d.created_at, d.id;
$$;

-- Checks everything above again and saves the message, in one step, right before it is sent.
-- Returns the new row ID, or null when this message may not go out (any more).
-- The lock lets only one caller in at a time, so two cron runs can never both get the same person or pass the limit.
create or replace function public.whatsapp_reserve(
  p_order_id uuid, p_template text, p_mode text, p_now timestamptz, p_offer_id uuid default null
)
returns uuid
language plpgsql
volatile
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('whatsapp_reserve', 0));
  insert into public.whatsapp_messages (order_id, phone, template, mode, offer_id, created_at)
  select q.order_id, q.phone, q.template, p_mode, p_offer_id, p_now
  from public.whatsapp_queue(p_mode, p_now) q
  where q.order_id = p_order_id and q.template = p_template
  on conflict do nothing
  returning id into new_id;
  return new_id;
end;
$$;

-- Only the service role (server side) can call them. They run with the caller's own rights, so Row Level Security stays on.
revoke all on function public.whatsapp_queue(text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.whatsapp_reserve(uuid, text, text, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.whatsapp_queue(text, timestamptz, text) to service_role;
grant execute on function public.whatsapp_reserve(uuid, text, text, timestamptz, uuid) to service_role;

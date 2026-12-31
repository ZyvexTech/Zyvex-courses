-- People who filled in name and WhatsApp number at the checkout and ticked the WhatsApp box, but never tapped Pay.
-- They can get one checkout_reminder. Needs migrations 008, 009 and 010. If you ever run 010 again, run this one after it.
-- Safe to run more than once in the Supabase SQL editor. The code that was live before it keeps working.

do $$
begin
  if to_regprocedure('public.whatsapp_reserve(uuid, text, text, timestamptz, uuid)') is null then
    raise exception 'Run migration 010 first.';
  end if;
end;
$$;

-- No email here on purpose: the box covers only WhatsApp.
create table if not exists public.checkout_leads (
  id          uuid primary key,          -- random, made by the browser. Whoever knows it can change or delete the lead
  name        text not null,
  phone       text not null,             -- same format as orders.phone: +91XXXXXXXXXX
  consent_at  timestamptz not null,      -- when the box was ticked
  mode        text not null check (mode in ('test', 'live')),
  created_at  timestamptz not null
);

create index if not exists checkout_leads_phone_idx on public.checkout_leads (phone);

-- Request counts for each IP address and phone, and the last change of each lead. Deleted after a day.
-- IP addresses and phones are never saved here, only a keyed hash of them.
create table if not exists public.checkout_lead_checks (
  key         text primary key,
  value       integer not null,
  started_at  timestamptz not null
);

-- A message now belongs to an order or to a lead. When the lead is deleted, the message stays with its phone,
-- so nobody gets a second reminder.
alter table public.whatsapp_messages alter column order_id drop not null;
alter table public.whatsapp_messages add column if not exists lead_id uuid references public.checkout_leads (id) on delete set null;

-- Row Level Security on, with no policies: only the service role (server side) can use the tables.
alter table public.checkout_leads       enable row level security;
alter table public.checkout_lead_checks enable row level security;
revoke all on public.checkout_leads, public.checkout_lead_checks from public, anon, authenticated;
grant select, insert, update, delete on public.checkout_leads, public.checkout_lead_checks to service_role;
grant delete on public.whatsapp_messages to service_role; -- only for checkout_leads_cleanup below

-- Counts one request. False when there were more than p_max in the time p_window.
create or replace function public.checkout_lead_allow(p_key text, p_max integer, p_window interval, p_now timestamptz)
returns boolean
language sql
volatile
set search_path = ''
as $$
  insert into public.checkout_lead_checks as c (key, value, started_at) values (p_key, 1, p_now)
  on conflict (key) do update set
    value      = case when c.started_at <= p_now - p_window then 1 else c.value + 1 end,
    started_at = case when c.started_at <= p_now - p_window then p_now else c.started_at end
  returning value <= p_max;
$$;

-- Saves a lead, or changes its name and phone. p_change goes up with every change in the browser, so requests that
-- arrive in the wrong order cannot bring back an old number or a deleted lead.
-- Over a limit the lead is deleted: better no reminder than one to a number that was corrected.
create or replace function public.checkout_lead_save(
  p_id uuid, p_change integer, p_name text, p_phone text, p_consent_at timestamptz, p_mode text,
  p_ip_key text, p_phone_key text, p_now timestamptz
)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
begin
  if not public.checkout_lead_allow(p_ip_key, 120, interval '1 hour', p_now)
    or not public.checkout_lead_allow(p_phone_key, 10, interval '24 hours', p_now)
  then
    delete from public.checkout_leads where id = p_id;
    return false;
  end if;

  insert into public.checkout_lead_checks as c (key, value, started_at) values ('lead:' || p_id, p_change, p_now)
  on conflict (key) do update set value = excluded.value, started_at = excluded.started_at
  where c.value < excluded.value;
  if not found then
    return true; -- a newer change is already saved
  end if;

  insert into public.checkout_leads as l (id, name, phone, consent_at, mode, created_at)
  values (p_id, p_name, p_phone, p_consent_at, p_mode, p_now)
  on conflict (id) do update set name = excluded.name, phone = excluded.phone
  where l.mode = excluded.mode;
  return true;
end;
$$;

-- Deletes a lead for good. Never refused, also over the limit.
create or replace function public.checkout_lead_delete(p_id uuid, p_ip_key text, p_now timestamptz)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  if public.checkout_lead_allow(p_ip_key, 120, interval '1 hour', p_now) then
    insert into public.checkout_lead_checks (key, value, started_at) values ('lead:' || p_id, 2147483647, p_now)
    on conflict (key) do update set value = excluded.value, started_at = excluded.started_at;
  end if;
  delete from public.checkout_leads where id = p_id;
end;
$$;

-- Called by the cron. Leads go after 30 days. The phone of a reminder that had no order goes after 11 months,
-- like the unpaid orders in migration 007.
create or replace function public.checkout_leads_cleanup(p_now timestamptz)
returns void
language sql
volatile
set search_path = ''
as $$
  delete from public.checkout_leads where created_at < p_now - interval '30 days';
  delete from public.checkout_lead_checks where started_at < p_now - interval '1 day';
  delete from public.whatsapp_messages where order_id is null and created_at < p_now - interval '11 months';
$$;

-- Same as in migration 010, with two changes: reminders sent to leads count too,
-- and a phone gets one reminder ever instead of one in 30 days.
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
      left join public.orders mo on mo.id = m.order_id -- a reminder sent to a lead has no order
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
    -- 9 AM to 9 PM, order 60 minutes to 24 hours old, no reminder in the last 30 days, and none ever to this phone
    select 'checkout_reminder' as template, p.*
    from people p
    where p.india_hour >= 9 and p.india_hour < 21
      and p.created_at <= p_now - interval '60 minutes'
      and p.created_at > p_now - interval '24 hours'
      and (p.reminded_at is null or p.reminded_at <= p_now - interval '30 days')
      and not exists (
        select 1 from public.whatsapp_messages m
        where m.template = 'checkout_reminder' and m.mode = p_mode and m.phone = p.phone
      )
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

-- Read only. Every lead that may get the reminder at the time p_now, oldest first. The same rules as for orders,
-- and never when the phone has any order. Leads have their own function: code from before this migration
-- reads whatsapp_queue and knows only orders.
create or replace function public.whatsapp_lead_queue(p_mode text, p_now timestamptz, p_phone text default null)
returns table (lead_id uuid, name text, phone text, room integer)
language sql
stable
set search_path = ''
as $$
  with clock as (
    select
      extract(hour from p_now at time zone 'Asia/Kolkata') as india_hour,
      150 - (
        select count(*)::integer from public.whatsapp_messages m
        where m.template in ('checkout_reminder', 'offer_200_off') and m.created_at > p_now - interval '24 hours'
      ) as room
  )
  select l.id, l.name, l.phone, c.room
  from public.checkout_leads l
  cross join clock c
  where l.mode = p_mode
    and c.room > 0
    and c.india_hour >= 9 and c.india_hour < 21
    and l.created_at <= p_now - interval '60 minutes'
    and l.created_at > p_now - interval '24 hours'
    and (p_phone is null or l.phone = p_phone)
    and not exists (select 1 from public.whatsapp_optouts x where x.phone = l.phone)
    and not exists (select 1 from public.orders o where o.phone = l.phone and coalesce(o.mode, 'test') = p_mode)
    and not exists (
      select 1 from public.whatsapp_messages m
      where m.lead_id = l.id or (m.template = 'checkout_reminder' and m.mode = p_mode and m.phone = l.phone)
    )
    and not exists (
      select 1 from public.checkout_leads n
      where n.phone = l.phone and n.mode = p_mode and (n.created_at, n.id) > (l.created_at, l.id)
    )
  order by l.created_at, l.id;
$$;

-- Like whatsapp_reserve, for a lead, and with the same lock: an order and a lead can never both get the last place
-- or both message one phone. p_phone: null comes back when the number was corrected a moment ago.
create or replace function public.whatsapp_lead_reserve(p_lead_id uuid, p_phone text, p_mode text, p_now timestamptz)
returns uuid
language plpgsql
volatile
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('whatsapp_reserve', 0));
  insert into public.whatsapp_messages (lead_id, phone, template, mode, created_at)
  select q.lead_id, q.phone, 'checkout_reminder', p_mode, p_now
  from public.whatsapp_lead_queue(p_mode, p_now, p_phone) q
  where q.lead_id = p_lead_id
  returning id into new_id;
  return new_id;
end;
$$;

-- Only the service role (server side) can call them. They run with the caller's own rights, so Row Level Security stays on.
revoke all on function
  public.checkout_lead_allow(text, integer, interval, timestamptz),
  public.checkout_lead_save(uuid, integer, text, text, timestamptz, text, text, text, timestamptz),
  public.checkout_lead_delete(uuid, text, timestamptz),
  public.checkout_leads_cleanup(timestamptz),
  public.whatsapp_queue(text, timestamptz, text),
  public.whatsapp_lead_queue(text, timestamptz, text),
  public.whatsapp_lead_reserve(uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function
  public.checkout_lead_allow(text, integer, interval, timestamptz),
  public.checkout_lead_save(uuid, integer, text, text, timestamptz, text, text, text, timestamptz),
  public.checkout_lead_delete(uuid, text, timestamptz),
  public.checkout_leads_cleanup(timestamptz),
  public.whatsapp_queue(text, timestamptz, text),
  public.whatsapp_lead_queue(text, timestamptz, text),
  public.whatsapp_lead_reserve(uuid, text, text, timestamptz)
  to service_role;

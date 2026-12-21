-- Orders table for the ₹799 course checkout.
-- Run this once in the Supabase SQL editor.

create table if not exists public.orders (
  id                   uuid primary key default gen_random_uuid(),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  name                 text not null,
  email                text not null,           -- always lowercase and trimmed (done by the API)
  phone                text not null,           -- always +91XXXXXXXXXX (done by the API)
  whatsapp_consent     boolean not null default false,
  status               text not null default 'started'
                       check (status in ('started', 'paid', 'failed', 'dropped', 'refunded')),
  amount_paise         integer not null,
  currency             text not null default 'INR',
  razorpay_order_id    text unique,
  razorpay_payment_id  text unique,
  access_granted_at    timestamptz,
  drive_permission_id  text,
  utm_source           text,
  utm_medium           text,
  utm_campaign         text,
  utm_content          text,
  utm_term             text,
  fbclid               text,
  fbp                  text,
  fbc                  text,
  user_agent           text,
  ip                   text,
  reminder_sent_at     timestamptz
);

create index if not exists orders_email_idx      on public.orders (email);
create index if not exists orders_status_idx     on public.orders (status);
create index if not exists orders_created_at_idx on public.orders (created_at);

-- Keep updated_at current on every update.
create or replace function public.orders_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists orders_set_updated_at on public.orders;
create trigger orders_set_updated_at
  before update on public.orders
  for each row
  execute function public.orders_set_updated_at();

-- Row Level Security on, with no policies: only the service role (server side) can use the table.
alter table public.orders enable row level security;

-- This project does not auto-grant API access to new tables.
grant usage on schema public to service_role;
grant select, insert, update on public.orders to service_role;

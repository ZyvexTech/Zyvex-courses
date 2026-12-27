-- Private discount offers for people who left the checkout without paying.
-- Safe to run more than once in the Supabase SQL editor. The checkout works without it: only offer links need it.
create table if not exists public.offers (
  id                uuid primary key default gen_random_uuid(),
  order_id          uuid not null references public.orders (id) on delete cascade, -- the unpaid order it was made for
  phone             text not null,          -- same format as orders.phone: +91XXXXXXXXXX
  amount_off_paise  integer not null check (amount_off_paise > 0),
  code              text not null,          -- the name shown at checkout
  mode              text not null check (mode in ('test', 'live')),
  token_hash        text not null unique check (token_hash ~ '^[0-9a-f]{64}$'), -- SHA-256. The token itself is never saved
  created_at        timestamptz not null default now(),
  started_at        timestamptz,            -- empty until the WhatsApp message is delivered or the link is opened
  expires_at        timestamptz,
  used_at           timestamptz,            -- set only after a confirmed payment
  used_order_id     uuid,                   -- the order that was paid with it
  check ((started_at is null) = (expires_at is null)),
  check ((used_at is null) = (used_order_id is null))
);

create index if not exists offers_order_id_idx on public.offers (order_id);

-- Which offer an order was priced with. No foreign key on purpose: when old unpaid orders are deleted (migration 007)
-- their offers go too, and an order that still names a deleted offer must not become payable at the lower price.
alter table public.orders add column if not exists offer_id uuid;

-- Row Level Security on, with no policies: only the service role (server side) can use the table.
alter table public.offers enable row level security;
revoke all on public.offers from public, anon, authenticated;
grant select, insert, update on public.offers to service_role;

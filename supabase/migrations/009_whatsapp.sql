-- WhatsApp messages, opt outs and incoming messages. Needs migration 008.
-- Safe to run more than once in the Supabase SQL editor. Checkout, payment and access work without it.

-- One row for each template message sent for an order.
create table if not exists public.whatsapp_messages (
  id             uuid primary key default gen_random_uuid(),
  order_id       uuid not null references public.orders (id) on delete cascade,
  phone          text not null,          -- same format as orders.phone: +91XXXXXXXXXX
  template       text not null,
  mode           text not null check (mode in ('test', 'live')),
  offer_id       uuid references public.offers (id) on delete set null, -- the offer this message carries, if any
  wa_message_id  text unique,            -- given by WhatsApp when it accepts the message
  wa_user_id     text,                   -- WhatsApp's own ID for the person. Some replies come with this and no phone
  status         text not null default 'pending'
                 check (status in ('pending', 'sent', 'failed', 'delivered', 'read')),
  error_code     text,
  created_at     timestamptz not null default now(),
  sent_at        timestamptz,
  delivered_at   timestamptz,
  read_at        timestamptz,
  failed_at      timestamptz,
  unique (order_id, template)            -- one order can get each template only once
);

create index if not exists whatsapp_messages_wa_user_id_idx on public.whatsapp_messages (wa_user_id);

-- People who must not get any more messages.
create table if not exists public.whatsapp_optouts (
  phone         text primary key,
  opted_out_at  timestamptz not null default now(),
  how           text not null check (how in ('stop_reply', 'whatsapp_setting'))
);

-- Incoming messages already handled, so a repeated event does nothing. The message text is never saved.
create table if not exists public.whatsapp_inbound (
  wa_message_id  text primary key,
  phone          text,                   -- empty only when WhatsApp hides the number and we do not know it
  received_at    timestamptz not null default now()
);

-- When each automatic answer was last sent, so nobody gets it too often, even with two messages at the same moment.
create table if not exists public.whatsapp_replies (
  recipient  text not null,              -- the phone, or WhatsApp's own ID when the number is hidden
  kind       text not null check (kind in ('stop', 'help')),
  sent_at    timestamptz not null default now(),
  primary key (recipient, kind)
);

-- Row Level Security on, with no policies: only the service role (server side) can use the tables.
alter table public.whatsapp_messages enable row level security;
alter table public.whatsapp_optouts  enable row level security;
alter table public.whatsapp_inbound  enable row level security;
alter table public.whatsapp_replies  enable row level security;
revoke all on public.whatsapp_messages, public.whatsapp_optouts, public.whatsapp_inbound, public.whatsapp_replies
  from public, anon, authenticated;
grant select, insert, update on public.whatsapp_messages to service_role;
grant select, insert on public.whatsapp_optouts to service_role;
grant select, insert, delete on public.whatsapp_inbound to service_role;
grant select, insert, update, delete on public.whatsapp_replies to service_role;

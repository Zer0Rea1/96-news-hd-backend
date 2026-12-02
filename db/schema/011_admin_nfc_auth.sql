-- Admin NTAG215 optional passwordless + PIN sign-in schema
-- Keeps all existing reporter/Supabase owner login working independently while
-- adding hardware NTAG215 card credentials with secret rotation and clone alerts.

create table if not exists public.admin_nfc_config (
  owner_id uuid primary key,
  pin_hash text,
  pin_salt text,
  updated_at timestamptz not null default now()
);

create table if not exists public.admin_nfc_credentials (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  label text not null check (char_length(trim(label)) between 1 and 80),
  secret_hash text not null,
  previous_secret_hash text,
  pending_secret_hash text,
  uid_hash text,
  tap_count integer not null default 0 check (tap_count >= 0),
  active boolean not null default false,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists admin_nfc_credentials_owner_idx
  on public.admin_nfc_credentials (owner_id, active, created_at desc);

create table if not exists public.admin_nfc_sessions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  credential_id uuid not null references public.admin_nfc_credentials (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists admin_nfc_sessions_lookup_idx
  on public.admin_nfc_sessions (token_hash)
  where revoked_at is null;

create table if not exists public.admin_nfc_challenges (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  verifier_hash text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'claimed', 'expired')),
  approved_credential_id uuid references public.admin_nfc_credentials (id) on delete set null,
  issued_token_hash text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists admin_nfc_challenges_expires_idx
  on public.admin_nfc_challenges (expires_at);

create table if not exists public.admin_nfc_events (
  id bigserial primary key,
  owner_id uuid not null,
  credential_id uuid references public.admin_nfc_credentials (id) on delete set null,
  event_type text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists admin_nfc_events_owner_idx
  on public.admin_nfc_events (owner_id, created_at desc, id desc);

alter table public.admin_nfc_config enable row level security;
alter table public.admin_nfc_credentials enable row level security;
alter table public.admin_nfc_sessions enable row level security;
alter table public.admin_nfc_challenges enable row level security;
alter table public.admin_nfc_events enable row level security;

revoke all on public.admin_nfc_config, public.admin_nfc_credentials, public.admin_nfc_sessions, public.admin_nfc_challenges, public.admin_nfc_events from anon, authenticated, public;
grant all on public.admin_nfc_config, public.admin_nfc_credentials, public.admin_nfc_sessions, public.admin_nfc_challenges, public.admin_nfc_events to service_role;
grant usage, select on sequence public.admin_nfc_events_id_seq to service_role;

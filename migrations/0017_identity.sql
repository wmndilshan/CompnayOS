-- Who may act in which organization. A user account alone grants nothing.
create table if not exists organization_members (
  organization_id text not null references organizations(id),
  user_id text not null,
  role text not null check (role in ('owner', 'admin', 'operator', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create index if not exists organization_members_user_idx on organization_members (user_id);

-- Single-use invitation codes. Only the hash is stored.
create table if not exists organization_invites (
  id text primary key,
  organization_id text not null references organizations(id),
  role text not null check (role in ('owner', 'admin', 'operator', 'viewer')),
  token_hash text not null unique,
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_by text,
  used_at timestamptz
);

-- A human actor is one user inside one company. An actor without a user has no authority.
alter table actors add column if not exists user_id text;
create unique index if not exists actors_company_user_idx on actors (company_id, user_id) where user_id is not null;

create index if not exists audit_events_company_idx on audit_events (company_id, created_at desc);

-- The audit trail only grows.
create or replace function audit_events_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_events is append-only';
end $$;
drop trigger if exists audit_events_append_only on audit_events;
create trigger audit_events_append_only before update or delete on audit_events
  for each row execute function audit_events_append_only();

-- Workflow builder: encrypted credential vault + builder chat.
-- Secrets live as AES-256-GCM ciphertext. Audit logs never store plaintext.

create table if not exists vault_meta (
  id text primary key,
  wrapping_key text not null,
  created_at timestamptz not null default now()
);

create table if not exists credentials (
  id text primary key,
  company_id text not null,
  name text not null,
  provider text not null,
  kind text not null,
  ciphertext text not null,
  iv text not null,
  tag text not null,
  last4 text not null,
  field_names text not null default '[]',
  status text not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table if not exists workflow_chats (
  id text primary key,
  workflow_id text,
  role text not null,
  content text not null,
  applied text,
  source text not null default 'local',
  created_at timestamptz not null default now()
);

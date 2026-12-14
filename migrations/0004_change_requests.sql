create table if not exists change_requests (
  id text primary key,
  company_id text not null,
  project_id text not null,
  title text not null,
  brief text not null,
  status text not null,
  domain text not null default 'generic',
  product_name text not null default '',
  architecture text not null default '{}',
  details text not null default '{}',
  product_html text,
  revision integer not null default 1,
  source text not null default 'mock',
  current_action text not null default '',
  engine_state text not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists cr_comments (
  id text primary key,
  cr_id text not null,
  author_name text not null,
  author_role text not null,
  author_type text not null,
  content text not null,
  created_at timestamptz not null default now()
);

create table if not exists cr_features (
  id text primary key,
  cr_id text not null,
  title text not null,
  description text not null default '',
  owner_id text,
  owner_name text not null default '',
  owner_role text not null default 'backend',
  status text not null default 'queued',
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

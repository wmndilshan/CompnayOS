-- Where a repository is published, and what was published there.

create table if not exists repository_remotes (
  repository_id text primary key references repositories(id),
  -- "owner/name" at GitHub.
  remote text not null,
  base_branch text not null,
  credential_id text references credentials(id) on delete set null,
  allow_merge boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists publications (
  patch_id text primary key references deliveries(patch_id),
  company_id text not null references companies(id),
  -- As they were when publishing began. A later change of the repository's
  -- settings does not send the rest of it somewhere else.
  remote text not null,
  base_branch text not null,
  branch text not null,
  commit_id text not null,
  requested_by text not null,
  state text not null default 'STARTED' check (state in ('STARTED', 'PUSHED', 'OPEN', 'MERGING', 'MERGED', 'CLOSED')),
  pr_number integer,
  merge_commit text,
  merge_requested_by text,
  -- The last answer that was not a success, for people.
  problem text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists publications_company on publications (company_id, state);

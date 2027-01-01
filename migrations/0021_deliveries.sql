-- An approved patch that was put on a local branch. One for each patch: its
-- content, time and author are fixed here, so a repeat makes the same commit.
create table if not exists deliveries (
  patch_id text primary key references patch_artifacts(id),
  company_id text not null references companies(id),
  branch text not null,
  requested_by text not null,
  state text not null default 'STARTED' check (state in ('STARTED', 'DONE')),
  commit_id text,
  -- The repository's checkout when the branch was made, if it had moved on.
  stale_head text,
  conflict text,
  title text not null,
  body text not null,
  created_at timestamptz not null default now()
);

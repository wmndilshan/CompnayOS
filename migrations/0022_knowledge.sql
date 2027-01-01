-- What agents learned about a repository. An agent proposes; only what a person
-- confirmed is told to later runs.
create table if not exists knowledge (
  id text primary key,
  company_id text not null references companies(id),
  repository_id text not null references repositories(id),
  kind text not null check (kind in ('convention', 'decision', 'pitfall')),
  statement text not null,
  evidence text not null,
  -- The files it is about, as [{path, hash}], with the content they had when it was proposed.
  files text not null default '[]',
  state text not null default 'PROPOSED' check (state in ('PROPOSED', 'CONFIRMED', 'RETIRED')),
  proposed_by text not null,
  run_id text not null references agent_runs(id),
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (repository_id, statement)
);

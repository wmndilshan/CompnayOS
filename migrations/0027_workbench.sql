-- People and agents working in the same worktree: terminals, and what people
-- changed while a run was stopped.

-- What a repository permits beyond its configured checks. Off until somebody
-- who governs the repository says otherwise.
alter table repositories
  -- Agents may open a shell in their worktree, in the sandbox.
  add column if not exists agent_terminals boolean not null default false,
  -- Locked packages may be fetched from the registries the worker allows.
  add column if not exists installs boolean not null default false,
  -- Those packages may run their install scripts, without a network.
  add column if not exists install_scripts boolean not null default false;

-- What was typed and shown is not kept: it can hold anything.
create table if not exists terminal_sessions (
  -- Also the id of the execution at the worker, so a session can be found again.
  id text primary key,
  company_id text not null references companies(id),
  run_id text not null references agent_runs(id),
  workspace_id text not null,
  opened_by text not null,
  by_agent boolean not null,
  request text not null,
  state text not null default 'OPEN' check (state in ('OPEN', 'CLOSED')),
  outcome text,
  shown_bytes bigint not null default 0,
  opened_at timestamptz not null default now(),
  closed_at timestamptz
);
create index if not exists terminal_sessions_run_idx on terminal_sessions (run_id, opened_at);
create index if not exists terminal_sessions_open_idx on terminal_sessions (state) where state = 'OPEN';

-- From the first thing a person did in a run's worktree until they gave it back.
create table if not exists interventions (
  id text primary key,
  run_id text not null references agent_runs(id),
  actor_id text not null,
  -- Path to content hash of every file that differed from the base commit.
  before text not null,
  -- What differed from that in the end: [{"path", "change"}].
  changed text,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create unique index if not exists interventions_open_idx on interventions (run_id) where ended_at is null;
create index if not exists interventions_run_idx on interventions (run_id, started_at);

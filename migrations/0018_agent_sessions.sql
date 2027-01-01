-- What an autonomous run needs to stop at any moment and go on later: its
-- objective, its conversation, its limits and what it has used.
create table if not exists agent_sessions (
  run_id text primary key references agent_runs(id),
  company_id text not null references companies(id),
  -- The run a person started. Budgets are also counted over the whole mission.
  mission_run_id text not null,
  purpose text not null default 'task',
  objective text not null,
  acceptance text not null default '',
  repository_id text,
  base_commit text,
  started_by text not null,
  limits text not null,
  mission_limits text not null,
  plan text not null default '[]',
  -- Tool results before this message were dropped from the model's view.
  compacted_before integer not null default 0,
  rejected_completions integer not null default 0,
  -- True while the run waits for its team; a message or a finished task clears it.
  waiting boolean not null default false,
  -- Time spent working, without the time spent paused or waiting for people.
  active_ms bigint not null default 0,
  result text,
  lease_token text,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agent_sessions_mission_idx on agent_sessions (mission_run_id);

create table if not exists agent_session_messages (
  run_id text not null references agent_sessions(run_id),
  seq integer not null,
  role text not null check (role in ('user', 'assistant', 'tool')),
  content text not null,
  tool_calls text,
  tool_call_id text,
  -- The mailbox message this came from, so one is never shown twice.
  source_message_id text,
  created_at timestamptz not null default now(),
  primary key (run_id, seq)
);
create unique index if not exists agent_session_messages_source_idx on agent_session_messages (run_id, source_message_id) where source_message_id is not null;

-- Every request to a model provider, also the failed ones.
create table if not exists model_calls (
  id text primary key,
  run_id text not null,
  mission_run_id text not null,
  company_id text not null,
  provider text not null,
  model text not null,
  outcome text not null,
  input_tokens integer not null,
  cached_tokens integer not null,
  output_tokens integer not null,
  cost_micro_usd integer not null,
  duration_ms integer not null,
  created_at timestamptz not null default now()
);
create index if not exists model_calls_run_idx on model_calls (run_id);
create index if not exists model_calls_mission_idx on model_calls (mission_run_id);
create index if not exists model_calls_company_idx on model_calls (company_id, created_at desc);

-- Work one run gave to another agent.
create table if not exists mission_tasks (
  id text primary key,
  coordinator_run_id text not null references agent_runs(id),
  title text not null,
  objective text not null,
  acceptance text not null default '',
  agent_id text not null references agents(id),
  depends_on text not null default '[]',
  review_of text references mission_tasks(id),
  replaces text references mission_tasks(id),
  state text not null default 'PENDING' check (state in ('PENDING', 'RUNNING', 'DONE', 'FAILED', 'REPLACED', 'CANCELLED')),
  run_id text,
  patch_id text references patch_artifacts(id),
  summary text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mission_tasks_coordinator_idx on mission_tasks (coordinator_run_id);
create unique index if not exists mission_tasks_run_idx on mission_tasks (run_id) where run_id is not null;

-- The bytes behind patch_artifacts.patch_storage_ref, named by their own hash.
create table if not exists patch_bodies (
  sha256 text primary key,
  body text not null
);

-- A review speaks about exact bytes. A changed patch has another hash, so no
-- earlier review covers it.
create table if not exists patch_reviews (
  id text primary key,
  patch_id text not null references patch_artifacts(id),
  patch_sha256 text not null,
  reviewer_actor_id text not null,
  reviewer_run_id text,
  verdict text not null check (verdict in ('APPROVED', 'REJECTED')),
  findings text not null,
  created_at timestamptz not null default now()
);
create index if not exists patch_reviews_patch_idx on patch_reviews (patch_id);

create or replace function evidence_is_final() returns trigger language plpgsql as $$
begin
  raise exception '% rows cannot be changed', tg_table_name;
end $$;
drop trigger if exists patch_bodies_final on patch_bodies;
create trigger patch_bodies_final before update or delete on patch_bodies for each row execute function evidence_is_final();
drop trigger if exists patch_reviews_final on patch_reviews;
create trigger patch_reviews_final before update or delete on patch_reviews for each row execute function evidence_is_final();

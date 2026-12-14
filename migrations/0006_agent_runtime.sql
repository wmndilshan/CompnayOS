-- Agent Runtime hardening: AgentRun becomes a real, state-machine-governed entity
-- distinct from Agent.status, plus its structured event log and tool execution ledger.

alter table agent_runs add column if not exists state text not null default 'CREATED';
alter table agent_runs add column if not exists step text;
alter table agent_runs add column if not exists workflow_node_id text;
alter table agent_runs add column if not exists parent_run_id text;
alter table agent_runs add column if not exists attempt integer not null default 1;
alter table agent_runs add column if not exists blocked_reason text;
alter table agent_runs add column if not exists blocked_detail text;
alter table agent_runs add column if not exists waiting_approval_id text;
alter table agent_runs add column if not exists failure_reason text;
alter table agent_runs add column if not exists failure_detail text;
alter table agent_runs add column if not exists queued_at timestamptz;
alter table agent_runs add column if not exists started_at timestamptz;
alter table agent_runs add column if not exists completed_at timestamptz;
alter table agent_runs add column if not exists metadata text not null default '{}';

create table if not exists agent_run_events (
  id text primary key,
  run_id text not null references agent_runs(id),
  agent_id text not null,
  type text not null,
  from_state text,
  to_state text,
  reason text,
  actor text,
  created_at timestamptz not null default now()
);

create table if not exists tool_executions (
  id text primary key,
  run_id text not null references agent_runs(id),
  agent_id text not null,
  tool_id text not null,
  risk text not null,
  state text not null default 'REQUESTED',
  input text not null default '{}',
  approval_id text,
  result text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists agent_run_events_run_idx on agent_run_events (run_id);
create index if not exists tool_executions_run_idx on tool_executions (run_id);
create index if not exists agent_runs_agent_idx on agent_runs (agent_id);
create index if not exists agent_runs_task_idx on agent_runs (task_id);

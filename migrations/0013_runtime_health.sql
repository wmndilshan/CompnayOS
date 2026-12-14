-- Slice 7: Runtime Supervisor + Agent Health. Snapshot + significant-event
-- persistence only (never one row per heartbeat) — recovery attempts reuse
-- AgentRun history (parentRunId/attempt/metadata) rather than a third table.
-- Additive only.

create table if not exists agent_health (
  run_id text primary key,
  status text not null default 'HEALTHY',
  last_heartbeat_at timestamptz,
  last_progress_at timestamptz,
  consecutive_failures integer not null default 0,
  tool_calls integer not null default 0,
  repeated_action_count integer not null default 0,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  estimated_cost double precision not null default 0,
  reason_code text,
  observed_at timestamptz not null default now()
);

create table if not exists agent_health_events (
  id text primary key,
  run_id text not null,
  from_status text,
  to_status text not null,
  reason_code text,
  detail text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists agent_health_events_run_idx on agent_health_events (run_id);

create table if not exists agent_recent_actions (
  id text primary key,
  run_id text not null,
  fingerprint text not null,
  created_at timestamptz not null default now()
);
create index if not exists agent_recent_actions_run_idx on agent_recent_actions (run_id, created_at desc);

-- Idempotency claim for concurrent supervisor evaluations (Phase D Slice 7
-- §47/§48) — one row per recovery key, first insert wins.
create table if not exists agent_recovery_claims (
  recovery_key text primary key,
  run_id text not null,
  reason_code text not null,
  claimed_at timestamptz not null default now()
);

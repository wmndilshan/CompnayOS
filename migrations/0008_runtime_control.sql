-- Safe checkpoints + cooperative pause/cancel/takeover control requests
-- (Phase D Slice 3). Requests are persisted independently of AgentRun.state so
-- "a human asked to pause" and "the run has actually paused" stay distinguishable.

create table if not exists runtime_control_requests (
  id text primary key,
  run_id text not null references agent_runs(id),
  type text not null,
  status text not null default 'PENDING',
  requested_by text not null,
  reason text,
  requested_at timestamptz not null default now(),
  applied_at timestamptz
);

create index if not exists runtime_control_requests_run_idx on runtime_control_requests (run_id);
create index if not exists runtime_control_requests_status_idx on runtime_control_requests (run_id, status);

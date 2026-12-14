-- Slice 8: durable background jobs + worker leases. New table, additive only.
-- A worker process is disposable; a job row is the durable unit of work.

create table if not exists runtime_jobs (
  id text primary key,
  type text not null,
  state text not null default 'QUEUED',
  payload text not null default '{}',

  owner_type text,
  owner_id text,
  agent_run_id text,
  workflow_run_id text,
  task_id text,

  priority text not null default 'NORMAL',

  attempt integer not null default 0,
  max_attempts integer not null default 5,

  available_at timestamptz not null default now(),

  lease_owner text,
  lease_expires_at timestamptz,
  lease_token integer not null default 0,

  started_at timestamptz,
  completed_at timestamptz,

  last_error_code text,
  last_error_message text,

  idempotency_key text unique,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  dead_lettered_at timestamptz
);

create index if not exists runtime_jobs_claim_idx on runtime_jobs (state, available_at);
create index if not exists runtime_jobs_lease_idx on runtime_jobs (state, lease_expires_at);
create index if not exists runtime_jobs_type_idx on runtime_jobs (type);
create index if not exists runtime_jobs_agent_run_idx on runtime_jobs (agent_run_id);

-- Idempotent recurring-schedule key (Phase D Slice 8 §48) — one row per
-- schedule "tick" prevents duplicate periodic enqueue across multiple
-- application instances without a distributed lock.
create table if not exists runtime_job_schedules (
  schedule_key text primary key,
  job_type text not null,
  last_enqueued_at timestamptz not null default now()
);

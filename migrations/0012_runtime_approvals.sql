-- Slice 6: runtime approval requests. New, small table — deliberately NOT the
-- legacy approval_requests table (owned by lib/os/store.ts's scripted
-- workflow/change-request demo engine; keyed by workflow_run_id, decided_by
-- hardcoded, never linked to any AgentRun/ToolExecution). Mirrors the Slice 4
-- precedent of a dedicated runtime_messages table alongside the legacy
-- messages table. Additive only; legacy table/data untouched.

create table if not exists runtime_approval_requests (
  id text primary key,
  company_id text not null references companies(id),
  agent_run_id text not null,
  tool_execution_id text,
  requested_by_actor_id text not null,
  action_type text not null,
  risk text not null,
  status text not null default 'PENDING',
  required_authority text,
  action_fingerprint text not null,
  reason text,
  decision_reason text,
  decided_by_actor_id text,
  decision_source text,
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  expires_at timestamptz
);

create index if not exists runtime_approval_requests_run_idx on runtime_approval_requests (agent_run_id);
create index if not exists runtime_approval_requests_tool_exec_idx on runtime_approval_requests (tool_execution_id);
create index if not exists runtime_approval_requests_status_idx on runtime_approval_requests (status);

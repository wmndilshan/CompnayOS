-- Runtime mailbox: deterministic message delivery for agent runs (Phase D
-- Slice 4). Distinct from the legacy `messages`/`message_threads` tables, which
-- remain untouched and keep powering the existing Messages UI. RuntimeMessage
-- is scoped either to a specific agent_run (agent_run_id set) or to an agent's
-- inbox generally (agent_run_id null), delivered only at named checkpoints.

create table if not exists runtime_messages (
  id text primary key,
  sender_id text not null,
  recipient_id text not null,
  type text not null,
  priority text not null default 'NORMAL',
  content text not null,
  task_id text,
  agent_run_id text references agent_runs(id),
  parent_message_id text references runtime_messages(id),
  delivery_state text not null default 'QUEUED',
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  acknowledged_at timestamptz,
  handled_at timestamptz
);

create index if not exists runtime_messages_recipient_idx on runtime_messages (recipient_id, delivery_state);
create index if not exists runtime_messages_run_idx on runtime_messages (agent_run_id, delivery_state);

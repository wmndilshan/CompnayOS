create table if not exists command_events (
  id text primary key,
  company_id text not null,
  wave_id text not null,
  seq integer not null,
  kind text not null,
  from_id text not null,
  from_name text not null,
  from_role text not null,
  to_id text not null,
  to_name text not null,
  to_role text not null,
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists command_events_wave_idx on command_events (wave_id, seq);
create index if not exists command_events_created_idx on command_events (created_at);

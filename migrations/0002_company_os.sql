create table if not exists organizations (
  id text primary key,
  name text not null,
  slug text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists companies (
  id text primary key,
  organization_id text not null references organizations(id),
  name text not null,
  slug text not null,
  status text not null default 'active',
  mission text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists departments (
  id text primary key,
  company_id text not null references companies(id),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists teams (
  id text primary key,
  company_id text not null references companies(id),
  department_id text not null references departments(id),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists actors (
  id text primary key,
  company_id text not null references companies(id),
  type text not null,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists agents (
  id text primary key,
  company_id text not null references companies(id),
  team_id text,
  manager_id text,
  actor_id text not null,
  name text not null,
  role text not null,
  description text not null default '',
  provider text not null default 'mock',
  model text not null default 'mock-v1',
  status text not null default 'idle',
  capabilities text not null default '[]',
  skills text not null default '[]',
  tools text not null default '[]',
  budget_cents integer not null default 5000,
  spent_cents integer not null default 0,
  current_task_id text,
  current_run_id text,
  last_heartbeat_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists projects (
  id text primary key,
  company_id text not null references companies(id),
  name text not null,
  slug text not null,
  description text not null default '',
  status text not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists repositories (
  id text primary key,
  project_id text not null references projects(id),
  name text not null,
  default_branch text not null default 'main',
  created_at timestamptz not null default now()
);

create table if not exists repo_files (
  id text primary key,
  repository_id text not null references repositories(id),
  path text not null,
  content text not null,
  language text not null default 'text',
  unique (repository_id, path)
);

create table if not exists tasks (
  id text primary key,
  project_id text not null references projects(id),
  company_id text not null references companies(id),
  title text not null,
  description text not null default '',
  status text not null default 'queued',
  assignee_id text,
  priority text not null default 'normal',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists workflows (
  id text primary key,
  company_id text not null references companies(id),
  project_id text,
  name text not null,
  description text not null default '',
  status text not null default 'published',
  version integer not null default 1,
  definition text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists workflow_runs (
  id text primary key,
  workflow_id text not null references workflows(id),
  project_id text,
  task_id text,
  status text not null default 'queued',
  current_node_id text,
  engine_state text not null,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists agent_runs (
  id text primary key,
  agent_id text not null,
  task_id text,
  workflow_run_id text,
  status text not null default 'queued',
  plan_summary text not null default '',
  current_action text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists skills (
  id text primary key,
  name text not null,
  slug text not null,
  kind text not null,
  description text not null default '',
  mode text not null default 'advisory',
  scope text not null default 'company',
  skill_md text not null,
  manifest text not null default '{}',
  created_at timestamptz not null default now()
);

create table if not exists skill_assignments (
  id text primary key,
  skill_id text not null references skills(id),
  scope_type text not null,
  scope_id text not null,
  created_at timestamptz not null default now()
);

create table if not exists skill_conflicts (
  id text primary key,
  project_id text,
  higher_skill_id text not null,
  lower_skill_id text not null,
  description text not null,
  risk text not null default 'medium',
  recommended_resolution text not null default '',
  status text not null default 'open',
  created_at timestamptz not null default now()
);

create table if not exists message_threads (
  id text primary key,
  company_id text not null,
  project_id text,
  task_id text,
  title text not null,
  created_at timestamptz not null default now()
);

create table if not exists messages (
  id text primary key,
  thread_id text not null references message_threads(id),
  sender_id text not null,
  sender_name text not null,
  sender_type text not null,
  type text not null default 'message',
  priority text not null default 'normal',
  content text not null,
  requires_response boolean not null default false,
  interrupt_policy text not null default 'next-step',
  created_at timestamptz not null default now()
);

create table if not exists approval_requests (
  id text primary key,
  company_id text not null,
  project_id text,
  workflow_run_id text,
  agent_run_id text,
  title text not null,
  summary text not null default '',
  risk_level text not null default 'medium',
  payload text not null default '{}',
  status text not null default 'pending',
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists artifacts (
  id text primary key,
  company_id text not null,
  project_id text,
  agent_run_id text,
  kind text not null,
  name text not null,
  content text not null default '',
  metadata text not null default '{}',
  created_at timestamptz not null default now()
);

create table if not exists patches (
  id text primary key,
  artifact_id text,
  repository_id text not null,
  status text not null default 'proposed',
  files text not null,
  created_at timestamptz not null default now()
);

create table if not exists mcp_servers (
  id text primary key,
  name text not null,
  transport text not null default 'stdio',
  status text not null default 'disconnected',
  endpoint text,
  tools text not null default '[]',
  last_error text,
  created_at timestamptz not null default now()
);

create table if not exists audit_events (
  id text primary key,
  company_id text,
  actor_name text not null,
  action text not null,
  resource_type text,
  resource_id text,
  summary text not null,
  created_at timestamptz not null default now()
);

create table if not exists usage_records (
  id text primary key,
  company_id text not null,
  agent_id text,
  kind text not null,
  quantity integer not null,
  cost_cents integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists knowledge_chunks (
  id text primary key,
  company_id text,
  project_id text,
  source_type text not null,
  source_path text,
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists agents_company_idx on agents (company_id);
create index if not exists tasks_project_idx on tasks (project_id);
create index if not exists audit_created_idx on audit_events (created_at);
create index if not exists messages_thread_idx on messages (thread_id);
create index if not exists runs_workflow_idx on workflow_runs (workflow_id);

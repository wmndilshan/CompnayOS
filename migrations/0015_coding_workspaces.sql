-- Phase D Slice 14 — isolated Git worktree + patch runtime.
--
-- Two tables and one column, deliberately.
--
-- `repositories` already existed (migration 0002) with id/project_id/name/
-- default_branch, but with NO filesystem identity — it was only ever used to
-- scope skill assignments. Rather than invent a parallel repository model, this
-- adds the one missing fact: which authorized root the runtime resolves it to.
--
-- The column holds a WORKSPACE ID, not a path (§12). The mapping from workspace
-- id to an absolute root lives in the runtime's own configuration
-- (EXECUTION_RUNTIME_WORKSPACES), so the database never stores a host path and
-- an operator can relocate a checkout without a data migration. A row whose
-- workspace id the runtime does not recognise fails closed with
-- WORKSPACE_NOT_FOUND rather than resolving to something unintended.
alter table repositories
  add column if not exists runtime_workspace_id text;

-- One isolated worktree, and the governance record of why it exists (§6).
--
-- Note what is absent: no worktree PATH column. The workspace id IS the
-- worktree id the runtime derives its path from, so this table never stores
-- and never leaks the host's directory layout.
create table if not exists coding_workspaces (
  -- Also the worktree id. Constrained to the runtime's character class by the
  -- application, so a row can never name a worktree the runtime would refuse.
  id text primary key,
  company_id text not null references companies(id),
  project_id text,
  repository_id text not null references repositories(id),

  -- One workspace per agent run (§8). The unique constraint is the enforcement,
  -- not a convention: two runs sharing a worktree is the shared mutable state
  -- this slice exists to prevent.
  agent_run_id text not null unique,
  task_id text,

  -- Who asked, and why.
  requested_by_actor_id text not null,
  purpose text not null default '',

  -- The ref asked for, and the commit it ACTUALLY resolved to at creation
  -- (§14). base_commit is what staleness is later measured against, because a
  -- ref moves and a commit does not.
  base_ref text not null,
  base_commit text,

  state text not null default 'CREATING',
  cleanup_policy text not null default 'ON_DECISION',

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  failure_reason text
);

create index if not exists coding_workspaces_company_idx on coding_workspaces (company_id);
create index if not exists coding_workspaces_repository_idx on coding_workspaces (repository_id);
-- The cleanup sweep's query: everything that still owns disk.
create index if not exists coding_workspaces_state_idx on coding_workspaces (state);

-- An IMMUTABLE snapshot of one set of changes (§22/§24).
--
-- Rows are INSERT-only by design. Further work in a workspace produces a NEW
-- row, never an update to an existing one, so what a reviewer approved is
-- permanently what was reviewed. The only column that legitimately changes
-- after insert is `status` (and `stale_detected_at` alongside it) — the patch
-- body, its hash and its base commit never do.
create table if not exists patch_artifacts (
  id text primary key,
  workspace_id text not null references coding_workspaces(id),
  agent_run_id text not null,
  repository_id text not null references repositories(id),

  -- Half of the later merge-approval fingerprint (§49).
  base_commit text not null,

  -- Per-file summary as JSON: path, previousPath, changeType, additions,
  -- deletions, binary, contentExcluded. Bounded by MAX_PATCH_FILES before it
  -- ever reaches here.
  files text not null default '[]',

  -- Computed for real over the patch body and persisted, so integrity is
  -- re-checkable at any time rather than assumed (§23).
  patch_sha256 text not null,
  patch_bytes integer not null default 0,

  -- WHERE the body lives, not the body itself. An artifact is listed, indexed
  -- and audited; carrying megabytes of patch through all of that is what makes
  -- a store unusable.
  patch_storage_ref text not null,

  status text not null default 'PROPOSED',
  created_at timestamptz not null default now(),
  stale_detected_at timestamptz
);

create index if not exists patch_artifacts_workspace_idx on patch_artifacts (workspace_id);
create index if not exists patch_artifacts_status_idx on patch_artifacts (status);
-- Stale detection's query: find every non-terminal artifact for a repository
-- whose base commit is no longer current.
create index if not exists patch_artifacts_repo_base_idx on patch_artifacts (repository_id, base_commit);

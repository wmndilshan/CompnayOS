-- Organizational hierarchy + authority engine (Phase D Slice 4.5). Additive only:
-- the org graph itself (manager_id / team_id / department_id) already existed
-- since migration 0002 but had no runtime consumer. This adds:
--   1. authority_policies: configured allow/deny grants at company/department/
--      team/role/actor level, walked by runtime/authority.ts with deny-wins
--      inheritance. Absence of a row is not an implicit allow — the engine's
--      strict structural defaults (authority.ts) apply when no policy matches.
--   2. agents.authority_level: an advisory numeric rank (0 = individual
--      contributor upward). Nullable; the engine treats a missing value as 0
--      rather than requiring a backfill migration to touch every seeded row.

create table if not exists authority_policies (
  id text primary key,
  company_id text not null references companies(id),
  level text not null,          -- company | department | team | role | actor
  scope_id text not null,       -- companyId / departmentId / teamId / roleId / actorId
  action text not null,         -- AuthorityAction
  effect text not null,         -- allow | deny
  scope_relationships text,     -- JSON array of OrgRelationship, null = applies to any relationship
  created_at timestamptz not null default now()
);

create index if not exists authority_policies_company_idx on authority_policies (company_id);
create index if not exists authority_policies_lookup_idx on authority_policies (level, scope_id, action);

alter table agents add column if not exists authority_level integer;

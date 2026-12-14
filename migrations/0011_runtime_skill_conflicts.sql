-- Slice 5: link skill_conflicts to the runtime AgentRun path without touching the
-- existing pure detectSkillConflicts()/compileSkillContext() algorithm or the
-- legacy demo seeding in store.ts. Additive only.

alter table skill_conflicts add column if not exists run_id text;
alter table skill_conflicts add column if not exists fingerprint text;
alter table skill_conflicts add column if not exists resolution_source text;
alter table skill_conflicts add column if not exists resolved_at timestamptz;
alter table skill_conflicts add column if not exists higher_scope text;
alter table skill_conflicts add column if not exists lower_scope text;

create index if not exists skill_conflicts_run_idx on skill_conflicts (run_id);
create index if not exists skill_conflicts_fingerprint_idx on skill_conflicts (fingerprint);

alter table agent_runs add column if not exists skill_context_fingerprint text;
alter table agent_runs add column if not exists resolved_skill_ids text;
alter table agent_runs add column if not exists blocking_conflict_ids text;

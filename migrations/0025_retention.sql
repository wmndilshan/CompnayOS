-- Forgetting how old work was done, while keeping what it was and who decided.

alter table agent_sessions add column if not exists forgotten_at timestamptz;

-- For missions of which every run ended more than `days` ago: what was said to
-- and by the models, the results of their tools and the progress events go.
-- Results, patches, reviews, approvals, costs and the audit trail stay.
-- Returns how many runs it forgot, at most `most`.
create or replace function forget_old_runs(days integer, most integer) returns integer language plpgsql as $$
declare
  old text[];
begin
  if days < 1 then raise exception 'days must be at least 1'; end if;
  select array_agg(run_id) into old from (
    select s.run_id from agent_sessions s
    where s.forgotten_at is null and not exists (
      select 1 from agent_sessions m join agent_runs r on r.id = m.run_id
      where m.mission_run_id = s.mission_run_id
        and (r.state not in ('COMPLETED', 'FAILED', 'CANCELLED') or r.updated_at > now() - make_interval(days => days)))
    order by s.created_at limit most) t;
  delete from runtime_jobs where id in (select id from runtime_jobs
    where state in ('SUCCEEDED', 'CANCELLED') and updated_at < now() - make_interval(days => days) limit most * 20);
  if old is null then return 0; end if;
  delete from agent_session_messages where run_id = any(old);
  delete from agent_run_events where run_id = any(old);
  update tool_executions set result = null where run_id = any(old) and result is not null;
  update agent_sessions set forgotten_at = now() where run_id = any(old);
  return cardinality(old);
end $$;

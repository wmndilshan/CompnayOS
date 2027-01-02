-- What a delegated part may cost, with everything that is handed on below it.
alter table mission_tasks add column if not exists budget_micro_usd bigint check (budget_micro_usd >= 0);

-- A run and every run that works for it, on all levels.
create or replace function runs_below(p_run text) returns table (run_id text) language sql stable as $$
  with recursive down(id) as (
    select p_run union select t.run_id from down join mission_tasks t on t.coordinator_run_id = down.id where t.run_id is not null)
  select id from down
$$;

-- The budgeted parts this run belongs to, its own first, with what each has used
-- and what calls of other runs in it may still add.
create or replace function part_budgets(p_run text) returns table (task_id text, title text, budget bigint, used bigint, held bigint, others bigint) language sql stable as $$
  with recursive up(id, title, run_id, coordinator, budget, depth) as (
    select t.id, t.title, t.run_id, t.coordinator_run_id, t.budget_micro_usd, 0 from mission_tasks t where t.run_id = p_run
    union all
    select t.id, t.title, t.run_id, t.coordinator_run_id, t.budget_micro_usd, up.depth + 1 from up join mission_tasks t on t.run_id = up.coordinator where up.depth < 20)
  select up.id, up.title, up.budget,
    (select coalesce(sum(c.cost_micro_usd), 0)::bigint from model_calls c where c.run_id in (select b.run_id from runs_below(up.run_id) b)),
    h.cost, h.calls
  from up cross join lateral (
    select coalesce(sum(m.cost_micro_usd), 0)::bigint as cost, count(*) as calls from model_holds m
      where m.run_id <> p_run and m.expires_at > clock_timestamp() and m.run_id in (select b.run_id from runs_below(up.run_id) b)) h
  where up.budget is not null order by up.depth
$$;

-- As in 0023, and the same for every budgeted part that the run belongs to.
create or replace function hold_model_budget(p_run text, p_cost bigint, p_tokens bigint, p_seconds integer) returns boolean language plpgsql as $$
declare
  mission text;
  budget json;
  spent record;
  held record;
begin
  select mission_run_id into mission from agent_sessions where run_id = p_run;
  select mission_limits::json into budget from agent_sessions where run_id = mission for update;
  select count(*) as calls, coalesce(sum(cost_micro_usd), 0) as cost, coalesce(sum(tokens), 0) as tokens into held
    from model_holds where mission_run_id = mission and run_id <> p_run and expires_at > clock_timestamp();
  select count(*) as calls, coalesce(sum(cost_micro_usd), 0) as cost, coalesce(sum(input_tokens::bigint + output_tokens), 0) as tokens into spent
    from model_calls where mission_run_id = mission;
  if held.calls > 0 and (
    spent.cost + held.cost + p_cost > (budget->>'costMicroUsd')::bigint
    or spent.tokens + held.tokens + p_tokens > (budget->>'tokens')::bigint
    or spent.calls + held.calls + 1 > (budget->>'modelCalls')::bigint) then
    return false;
  end if;
  if exists (select 1 from part_budgets(p_run) p where p.others > 0 and p.used + p.held + p_cost > p.budget) then
    return false;
  end if;
  insert into model_holds (run_id, mission_run_id, cost_micro_usd, tokens, expires_at)
    values (p_run, mission, p_cost, p_tokens, clock_timestamp() + make_interval(secs => p_seconds))
    on conflict (run_id) do update set cost_micro_usd = excluded.cost_micro_usd, tokens = excluded.tokens, expires_at = excluded.expires_at;
  return true;
end $$;

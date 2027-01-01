-- 0 normal, 1 urgent, 2 first. Order only: it gives no permission and no room.
alter table agent_sessions add column if not exists priority integer not null default 0 check (priority between 0 and 2);

-- Gives the next run that can move to one driver. Counting the runs of a company
-- and taking one happen under one lock: two processes that asked at the same
-- time would otherwise both see a free place. Each statement in here sees what
-- was committed before it, also what was committed while it waited for the lock.
create or replace function claim_agent_run(p_token text, p_per_company integer, p_seconds integer) returns text language plpgsql as $$
declare
  claimed text;
begin
  perform pg_advisory_xact_lock(hashtext('companyos.claim_agent_run'));
  update agent_sessions set lease_token = p_token, lease_until = clock_timestamp() + make_interval(secs => p_seconds)
  where run_id = (
    select s.run_id from agent_sessions s join agent_runs r on r.id = s.run_id join agents a on a.id = r.agent_id
    where (s.lease_until is null or s.lease_until < clock_timestamp())
      and r.state in ('QUEUED', 'PREPARING', 'RESOLVING_CONTEXT', 'PLANNING', 'EXECUTING', 'VALIDATING')
      and a.status <> 'unavailable'
      -- A waiting one needs news: a message, a request to stop, or none of its
      -- tasks still being worked on. A task that went well (RESULT, NORMAL) is no
      -- news while others are going on.
      and (not s.waiting
        or exists (select 1 from runtime_messages m where m.recipient_id = r.agent_id and m.delivery_state in ('QUEUED', 'DELIVERED') and (m.agent_run_id is null or m.agent_run_id = r.id)
          and not (m.type = 'RESULT' and m.priority = 'NORMAL'))
        or exists (select 1 from runtime_control_requests c where c.run_id = r.id and c.status = 'PENDING')
        or not exists (select 1 from mission_tasks t where t.coordinator_run_id = r.id and t.state in ('PENDING', 'RUNNING')))
      and (select count(*) from agent_sessions o where o.company_id = s.company_id and o.lease_until > clock_timestamp()) < p_per_company
    -- Half a minute of waiting is worth one level, so nobody waits for ever.
    order by s.priority + floor(extract(epoch from clock_timestamp() - s.updated_at) / 30) desc, s.updated_at
    limit 1 for update of s skip locked)
  returning run_id into claimed;
  return claimed;
end $$;

-- What model calls that are under way may cost at most. A run makes one call at
-- a time, so a run that was interrupted replaces its own.
create table if not exists model_holds (
  run_id text primary key references agent_sessions(run_id),
  mission_run_id text not null,
  cost_micro_usd bigint not null,
  tokens bigint not null,
  expires_at timestamptz not null
);
create index if not exists model_holds_mission_idx on model_holds (mission_run_id);

-- Sets aside what one call may use of its mission's budget. False when the calls
-- of its colleagues could use up what is left: it then waits for their bills.
-- Alone it may always go on; the limit itself is checked before.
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
  insert into model_holds (run_id, mission_run_id, cost_micro_usd, tokens, expires_at)
    values (p_run, mission, p_cost, p_tokens, clock_timestamp() + make_interval(secs => p_seconds))
    on conflict (run_id) do update set cost_micro_usd = excluded.cost_micro_usd, tokens = excluded.tokens, expires_at = excluded.expires_at;
  return true;
end $$;

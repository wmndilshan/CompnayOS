-- How a mission may be worked on: `auto` lets its first agent choose.
alter table agent_sessions add column if not exists strategy text not null default 'auto' check (strategy in ('auto', 'solo', 'team'));
-- `review_of` may also name the coordinating run itself: its own patch is under review then.
alter table mission_tasks drop constraint if exists mission_tasks_review_of_fkey;

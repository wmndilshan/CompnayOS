-- ToolExecution lifecycle: add the fields the Slice 2 state machine needs beyond
-- the Slice 1 skeleton (path-aware permission checks, typed failure codes).

alter table tool_executions add column if not exists path text;
alter table tool_executions add column if not exists failure_code text;
alter table tool_executions add column if not exists failure_message text;

-- What runs beside a repository's check while it runs, such as a database.
alter table repository_tool_commands add column if not exists services text not null default '[]';

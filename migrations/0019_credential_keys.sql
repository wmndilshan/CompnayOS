-- Which key sealed a credential. The keys themselves are kept outside the
-- database; null means the old key in vault_meta, which the application
-- replaces and then deletes.
alter table credentials add column if not exists key_id text;

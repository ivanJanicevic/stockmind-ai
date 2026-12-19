-- Dev only: the roles of migrations/0001_roles.ts (and stockmind_auth of
-- 20261219_e04t1_auth) with dev passwords, created when the container's data
-- directory is first initialised. The migrations find them and leave them as
-- they are. On an older volume, where the migration created stockmind_auth
-- without a password: alter role stockmind_auth password 'stockmind_auth';
create role stockmind_owner nologin;
create role stockmind_app login password 'stockmind_app';
create role stockmind_support nologin bypassrls;
create role stockmind_auth login password 'stockmind_auth';

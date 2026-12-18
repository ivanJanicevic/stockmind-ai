-- Dev only: the roles of migrations/0001_roles.ts with dev passwords, created
-- when the container's data directory is first initialised. 0001_roles finds
-- them and leaves them as they are.
create role stockmind_owner nologin;
create role stockmind_app login password 'stockmind_app';
create role stockmind_support nologin bypassrls;

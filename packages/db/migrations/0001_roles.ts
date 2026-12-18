// Database roles (plan E03-T1):
// - stockmind_owner owns every table and function; migrations run as it.
// - stockmind_app is what the API and the worker log in as: DML grants only
//   (0009), no BYPASSRLS, owns nothing, so row-level security always applies.
// - stockmind_support bypasses row-level security for support tooling
//   (withAdmin); its use is audited in E04.
//
// Roles belong to the cluster, not the database, so this is idempotent: in
// dev the compose init script creates them with passwords, in production ops
// may create them, and every test database made from the template finds them.
// Creating them here needs CREATEROLE (BYPASSRLS needs a superuser).

import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `
do $$
begin
  if not exists (select from pg_roles where rolname = 'stockmind_owner') then
    create role stockmind_owner nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'stockmind_app') then
    create role stockmind_app login;
  end if;
  if not exists (select from pg_roles where rolname = 'stockmind_support') then
    create role stockmind_support nologin bypassrls;
  end if;

  -- Row-level security means nothing for a role that bypasses it.
  if exists (select from pg_roles where rolname in ('stockmind_owner', 'stockmind_app') and (rolsuper or rolbypassrls)) then
    raise exception 'stockmind_owner and stockmind_app must not be superusers or bypass row-level security';
  end if;

  -- The migrating login runs each migration as stockmind_owner (SET ROLE).
  if not pg_has_role(current_user, 'stockmind_owner', 'member') then
    execute format('grant stockmind_owner to %I', current_user);
  end if;
end
$$;

grant usage, create on schema public to stockmind_owner;
grant usage on schema public to stockmind_app, stockmind_support;
`
    )
    .execute(db);
}

// The roles stay: other databases in the cluster (test copies of the
// template, other environments) may still use them.
export async function down(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `
revoke usage on schema public from stockmind_app, stockmind_support;
revoke usage, create on schema public from stockmind_owner;
`
    )
    .execute(db);
}

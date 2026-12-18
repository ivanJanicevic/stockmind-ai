// Grants and the invariants the database enforces:
// - stockmind_app and stockmind_support get DML on our tables, but no UPDATE
//   or DELETE on the evidence tables (document, document_text, approval,
//   decision_log, check_result, audit_log, domain_event);
// - a confirmed receipt and its lines can't change;
// - a receipt_adjustment needs a confirmed receipt and a different user than
//   the one who confirmed it.
// Default privileges give tables added by later migrations the same DML
// grants; immutable ones must revoke UPDATE / DELETE themselves.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

const IMMUTABLE = 'document, document_text, approval, decision_log, check_result, audit_log, domain_event';
const ROLES = 'stockmind_app, stockmind_support';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
do $$
declare
  t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' and tableowner = 'stockmind_owner' loop
    execute format('grant select, insert, update, delete on %I to ${ROLES}', t);
  end loop;
end
$$;
revoke update, delete on ${IMMUTABLE} from ${ROLES};
alter default privileges for role stockmind_owner in schema public grant select, insert, update, delete on tables to ${ROLES};

create function receipt_guard() returns trigger language plpgsql as $$
begin
  if old.status = 'confirmed' then
    raise exception 'receipt % is confirmed; record a receipt_adjustment instead', old.id
      using errcode = 'integrity_constraint_violation';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;
create trigger receipt_immutable_after_confirmation
  before update or delete on receipt
  for each row execute function receipt_guard();

create function receipt_line_guard() returns trigger language plpgsql as $$
declare
  receipts uuid[] := '{}';
begin
  if tg_op in ('UPDATE', 'DELETE') then
    receipts := receipts || old.receipt_id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    receipts := receipts || new.receipt_id;
  end if;
  if exists (select from receipt r where r.id = any (receipts) and r.status = 'confirmed') then
    raise exception 'lines of a confirmed receipt can''t change; record a receipt_adjustment instead'
      using errcode = 'integrity_constraint_violation';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;
create trigger receipt_line_immutable_after_confirmation
  before insert or update or delete on receipt_line
  for each row execute function receipt_line_guard();

create function receipt_adjustment_guard() returns trigger language plpgsql as $$
declare
  r receipt;
begin
  select * into r from receipt where org_id = new.org_id and id = new.receipt_id;
  if not found then
    raise exception 'receipt % not found', new.receipt_id using errcode = 'foreign_key_violation';
  end if;
  if r.status <> 'confirmed' then
    raise exception 'receipt % is a draft; edit it instead of adjusting it', r.id
      using errcode = 'integrity_constraint_violation';
  end if;
  if new.adjusted_by = r.confirmed_by then
    raise exception 'receipt % must be adjusted by someone other than the user who confirmed it', r.id
      using errcode = 'integrity_constraint_violation';
  end if;
  if new.receipt_line_id is not null
    and not exists (select from receipt_line l where l.org_id = new.org_id and l.id = new.receipt_line_id and l.receipt_id = new.receipt_id) then
    raise exception 'receipt line % is not a line of receipt %', new.receipt_line_id, r.id
      using errcode = 'integrity_constraint_violation';
  end if;
  return new;
end
$$;
create trigger receipt_adjustment_by_another_user
  before insert or update on receipt_adjustment
  for each row execute function receipt_adjustment_guard();
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop trigger receipt_adjustment_by_another_user on receipt_adjustment;
drop function receipt_adjustment_guard();
drop trigger receipt_line_immutable_after_confirmation on receipt_line;
drop function receipt_line_guard();
drop trigger receipt_immutable_after_confirmation on receipt;
drop function receipt_guard();

alter default privileges for role stockmind_owner in schema public revoke select, insert, update, delete on tables from ${ROLES};
do $$
declare
  t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' and tableowner = 'stockmind_owner' loop
    execute format('revoke all on %I from ${ROLES}', t);
  end loop;
end
$$;
`
  );

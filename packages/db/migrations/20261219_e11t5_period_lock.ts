// E11-T5, the period lock. A company's month is closed by a person (period.close)
// and reopened only by an agency admin with a reason (the API checks the
// roles; packages/domain/src/monthEnd.ts canReopen). The history stays:
// reopening fills reopened_* on the lock row, and a later close is a new row.
//
// period_lock: one row per close. period is the month's first day. blockers
//   is what the checklist showed when it was closed (counts per item), and
//   close_reason why it was closed with open blockers (required then, by the
//   API). One open lock per company and month (a partial unique index).
//   Rows can't be deleted, and the only update is the one reopen.
//
// The lock is enforced here, so every writer is covered (the worker's
// casTransition, the API's actions, an import): a trigger on ap_case refuses a
// state change of a case dated in a closed month, and one on approval
// refuses a new approval of such a case. A case is dated by its invoice's
// issue date, else by its receipt's delivery date; an undated case (an
// unread invoice) isn't locked. Allowed in a closed month:
//   - payments: into or out of a payment batch, and paid (paying a booked
//     invoice doesn't change the month's books);
//   - a corrected invoice (version + 1): the case takes the corrected
//     invoice, which is dated by its own issue date, so the correction goes to
//     the month it is dated in and its next transitions are checked there;
//   - a new case that only records a late document and waits
//     (awaiting_receipt, awaiting_invoice, needs_manual_reading).
// Everything else (pairing, matching to a decision, approval, SEF action,
// closing the case) raises SQLSTATE SMPL1, which casTransition reports as
// reason 'period_locked'. Field-only updates without a state change aren't
// checked: in the pipeline they always come with a transition in the same
// transaction, which rolls them back.

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table period_lock (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  period date not null check (extract(day from period) = 1),
  locked_by uuid not null references app_user (id),
  locked_at timestamptz not null default now(),
  blockers jsonb not null check (jsonb_typeof(blockers) = 'object'),
  close_reason text check (close_reason is null or btrim(close_reason) <> ''),
  reopened_by uuid references app_user (id),
  reopened_at timestamptz,
  reopen_reason text check (reopen_reason is null or btrim(reopen_reason) <> ''),
  unique (org_id, id),
  check ((reopened_at is null) = (reopened_by is null)),
  check ((reopened_at is null) = (reopen_reason is null)),
  foreign key (org_id, company_id) references company (org_id, id)
);
create unique index period_lock_open_uq on period_lock (org_id, company_id, period) where reopened_at is null;
${tenantTable('period_lock')}
revoke delete on period_lock from stockmind_app, stockmind_support;

-- The only change to a lock is its reopening, once.
create function period_lock_guard() returns trigger language plpgsql as $$
begin
  if old.reopened_at is not null
    or new.id <> old.id or new.org_id <> old.org_id or new.company_id <> old.company_id or new.period <> old.period
    or new.locked_by <> old.locked_by or new.locked_at <> old.locked_at or new.blockers <> old.blockers
    or new.close_reason is distinct from old.close_reason
    or new.reopened_at is null then
    raise exception 'period_lock %: the only change allowed is reopening it once', old.id
      using errcode = 'integrity_constraint_violation';
  end if;
  return new;
end
$$;
create trigger period_lock_reopen_only before update on period_lock for each row execute function period_lock_guard();

-- Whether the month of a day ($2) is closed for a company ($1).
create function period_locked(uuid, date) returns boolean language sql stable as $$
  select $2 is not null and exists (
    select from period_lock l
    where l.company_id = $1 and l.period = date_trunc('month', $2)::date and l.reopened_at is null
  )
$$;

create function ap_case_period_guard() returns trigger language plpgsql as $$
declare
  from_state text := 'new';
  day date;
begin
  if tg_op = 'UPDATE' then
    if new.state = old.state then
      return new;
    end if;
    from_state := old.state;
    if new.state in ('in_payment_batch', 'paid') or old.state = 'in_payment_batch' then
      return new;
    end if;
    if new.version > old.version then
      return new;
    end if;
  elsif new.state in ('awaiting_receipt', 'awaiting_invoice', 'needs_manual_reading') then
    return new;
  end if;
  day := coalesce(new.issue_date, (select r.delivery_date from receipt r where r.id = new.receipt_id));
  if period_locked(new.company_id, day) then
    raise exception 'period_locked: % is closed for company %; case % can''t move from % to %',
      to_char(day, 'YYYY-MM'), new.company_id, new.id, from_state, new.state
      using errcode = 'SMPL1';
  end if;
  return new;
end
$$;
create trigger ap_case_period_lock before insert or update of state on ap_case for each row execute function ap_case_period_guard();

create function approval_period_guard() returns trigger language plpgsql as $$
declare
  c record;
begin
  select a.company_id, coalesce(a.issue_date, (select r.delivery_date from receipt r where r.id = a.receipt_id)) as day
    into c from ap_case a where a.id = new.case_id;
  if found and period_locked(c.company_id, c.day) then
    raise exception 'period_locked: % is closed for company %; case % can''t be approved or rejected',
      to_char(c.day, 'YYYY-MM'), c.company_id, new.case_id
      using errcode = 'SMPL1';
  end if;
  return new;
end
$$;
create trigger approval_period_lock before insert on approval for each row execute function approval_period_guard();
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop trigger approval_period_lock on approval;
drop function approval_period_guard();
drop trigger ap_case_period_lock on ap_case;
drop function ap_case_period_guard();
drop function period_locked(uuid, date);
drop table period_lock;
drop function period_lock_guard();
`
  );

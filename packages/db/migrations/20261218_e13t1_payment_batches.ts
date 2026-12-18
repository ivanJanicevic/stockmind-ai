// E13-T1, payment batches. payment_batch and payment_order exist since 0007;
// this adds what the batch lifecycle needs:
//
// payment_batch: the paid date (mark paid is by hand, with a date) and who
//   cancelled it, when and why.
// payment_order:
//   - case_version and case_state: the invoice version and the state the case
//     was added from (ready / approved / accepted_in_sef), so the export
//     re-check sees a new version and a removal returns the case where it was;
//   - sources: every number has a source (the invoice's amount to pay, the
//     confirmed supplier account row, the decision), never empty;
//   - paid_on / paid_by: an order is marked paid by a person, with a date;
//   - removed_at / removed_by / removed_reason: an order leaves its batch
//     (removed, dropped at export, batch cancelled) but stays as history, so
//     the bookkeeper sees why.
// One case is in at most one batch: a partial unique index on the case over
// orders not removed (a paid order stays, and a paid case can't be added
// again anyway). It replaces unique (batch_id, case_id), which would forbid
// adding a removed case back to the same draft.
//
// No new tables, so the row-level security is unchanged (0007 tenantTable);
// the grants come from 0009's default privileges.
//
// No payment_order rows are written before this migration (nothing wrote
// them), so the new not-null columns need no default.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table payment_batch
  add column paid_on date,
  add column cancelled_by uuid references app_user (id),
  add column cancelled_at timestamptz,
  add column cancel_reason text,
  add check ((status = 'paid') = (paid_on is not null)),
  add check ((status = 'cancelled') = (cancelled_at is not null));

alter table payment_order
  drop constraint payment_order_org_id_batch_id_case_id_key,
  add column case_version integer not null check (case_version >= 1),
  add column case_state text not null check (case_state in ('ready', 'approved', 'accepted_in_sef')),
  add column sources jsonb not null check (jsonb_typeof(sources) = 'array' and jsonb_array_length(sources) > 0),
  add column added_by uuid not null references app_user (id),
  add column paid_on date,
  add column paid_by uuid references app_user (id),
  add column removed_at timestamptz,
  add column removed_by uuid references app_user (id),
  add column removed_reason text,
  add check ((paid_on is null) = (paid_by is null)),
  add check ((removed_at is null) = (removed_reason is null)),
  add check (removed_reason is null or btrim(removed_reason) <> ''),
  add check (paid_on is null or removed_at is null);

create unique index payment_order_one_batch_per_case_uq on payment_order (org_id, case_id) where removed_at is null;
create index payment_order_batch_idx on payment_order (org_id, batch_id);
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop index payment_order_batch_idx;
drop index payment_order_one_batch_per_case_uq;
alter table payment_order
  drop column removed_reason,
  drop column removed_by,
  drop column removed_at,
  drop column paid_by,
  drop column paid_on,
  drop column added_by,
  drop column sources,
  drop column case_state,
  drop column case_version,
  add unique (org_id, batch_id, case_id);
alter table payment_batch
  drop column cancel_reason,
  drop column cancelled_at,
  drop column cancelled_by,
  drop column paid_on;
`
  );

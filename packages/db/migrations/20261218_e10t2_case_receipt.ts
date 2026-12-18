// E10-T2: one invoice can cover several receipts (partial deliveries
// invoiced together). ap_case.receipt_id stays the first receipt, the one the
// case was paired with first; ap_case_receipt lists the others, in the order
// the invoice cites them (ordinal 2, 3, …). A receipt belongs to at most one
// row here. Pairing (apps/worker/src/ap/pairing.ts) never puts a receipt that
// an invoice case already uses into another case: many invoices for one
// receipt go to a person (awaiting_pairing).
//
// The receipt itself is never changed by pairing: it stays our receiving
// record (invariant 4).

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table ap_case_receipt (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  receipt_id uuid not null,
  ordinal integer not null check (ordinal >= 2),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, receipt_id),
  unique (org_id, case_id, ordinal),
  foreign key (org_id, case_id) references ap_case (org_id, id),
  foreign key (org_id, receipt_id) references receipt (org_id, id)
);
${tenantTable('ap_case_receipt')}
`
  );

export const down = (db: Kysely<any>) => asOwner(db, `drop table ap_case_receipt;`);

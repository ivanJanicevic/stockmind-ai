// document: a supplier's invoice uploaded twice must be stored, so its case
// can be held on duplicate_invoice (E10-T3). The unique index on
// (supplier, kind, number) refused the second upload instead. A plain index
// keeps the duplicate lookup fast. Repeat bytes are still one document
// (sha256, storeDocument). `down` fails once two documents share a number.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop index document_supplier_number_uq;
create index document_supplier_number_idx on document (org_id, supplier_id, kind, number)
  where supplier_id is not null and number is not null;
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop index document_supplier_number_idx;
create unique index document_supplier_number_uq on document (org_id, supplier_id, kind, number)
  where supplier_id is not null and number is not null;
`
  );

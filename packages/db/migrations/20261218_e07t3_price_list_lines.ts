// E07-T3, price-list lines:
// - keyed by the supplier's code, as printed on the price list and the
//   invoice. The item mapping (supplier_item, E07-T4) is optional: an
//   unmapped code still has an agreed price for the match;
// - a line may override the company's price tolerance, as an amount in para
//   or as a percentage of the agreed price (at most one of the two).
// No new table, so row-level security and grants are unchanged. No code wrote
// price_list_line before this migration, so supplier_code needs no backfill
// (the migration fails on a table with rows); `down` fails while unmapped
// lines exist.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table price_list_line
  add column supplier_code text not null constraint price_list_line_supplier_code_check check (btrim(supplier_code) <> ''),
  add column tolerance_para bigint check (tolerance_para >= 0),
  add column tolerance_pct numeric check (tolerance_pct >= 0),
  add constraint price_list_line_one_tolerance check (tolerance_para is null or tolerance_pct is null),
  add constraint price_list_line_code_from unique (org_id, price_list_id, supplier_code, valid_from),
  alter column supplier_item_id drop not null;
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table price_list_line
  drop constraint price_list_line_code_from,
  alter column supplier_item_id set not null,
  drop constraint price_list_line_one_tolerance,
  drop column tolerance_pct,
  drop column tolerance_para,
  drop column supplier_code;
`
  );

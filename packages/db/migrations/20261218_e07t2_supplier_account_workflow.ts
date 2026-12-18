// E07-T2, the bank-account change workflow on supplier_bank_account:
// - proposed_by: the person who entered the account (null when code saw it,
//   for example on an invoice: `source` then cites the invoice);
// - verification_note: how a person confirmed it out of band ("called the
//   supplier on the number we have on file"), or why they rejected it;
// - verified_by / verified_at: the person who decided, confirmed or rejected.
// The database pins two rules: a pending account has no decider, a rejected
// one has one, and the person who entered an account never confirms it
// (four eyes). Seeded master data stays confirmed with no decider. Mod 97,
// the role of the confirmer and the note are checked in code
// (repositories/suppliers.ts). No new table, so row-level security and grants
// are unchanged.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table supplier_bank_account
  add column proposed_by uuid references app_user (id),
  add column verification_note text constraint supplier_bank_account_note_check check (verification_note is null or btrim(verification_note) <> ''),
  add constraint supplier_bank_account_pending_undecided check (status <> 'pending_confirmation' or (verified_by is null and verified_at is null)),
  add constraint supplier_bank_account_rejected_decided check (status <> 'rejected' or (verified_by is not null and verified_at is not null)),
  add constraint supplier_bank_account_four_eyes check (proposed_by is null or verified_by is null or proposed_by <> verified_by);
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table supplier_bank_account
  drop constraint supplier_bank_account_four_eyes,
  drop constraint supplier_bank_account_rejected_decided,
  drop constraint supplier_bank_account_pending_undecided,
  drop column verification_note,
  drop column proposed_by;
`
  );

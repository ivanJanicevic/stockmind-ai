// Suppliers and their bank accounts, with the change workflow (E07-T2).
//
// - supplier: created, edited (and archived by setting valid_to) and listed
//   here, each change audited and counted in `version`.
// - supplier_bank_account: a new account only ever arrives as
//   pending_confirmation, with its source (the invoice that printed it, a
//   document, or the person who typed it). Only a person confirms or rejects
//   it; the match (loadMatchInputs) reads confirmed accounts only, so an
//   invoice naming a pending or rejected account stays held on bank_account.
//   A supplier may have several confirmed accounts (different banks).
// - The confirmer rule: a person (never a job) with the bookkeeper or agency
//   admin role in the organization, or the client owner of the supplier's
//   company; never the person who entered the account (four eyes, also a
//   database constraint); always with a note on how the account was checked
//   out of band. An account that fails mod 97 is never stored, so it can
//   never be confirmed.
// The caller of confirmSupplierAccount sends the supplierAccountConfirmed
// event in the same transaction (apps/worker/src/suppliers.ts), which
// re-matches the supplier's open cases.
//
// Not built (seams):
// TODO(verify, OQ-23): PIB and MB checksums on createSupplier (E01-T5 has
//   only the account validator so far).
// TODO(OQ-26): prefill a supplier and its accounts from the APR / NBS
//   registers, if they offer machine access. A prefilled account would still
//   arrive as pending_confirmation.
// TODO(OQ-09): read the supplier account from SEF UBL; it would come in
//   through accountSeenOnInvoice like a PDF reading does.
// TODO(E07-T1): an optional second confirmation by the owner, per company
//   policy, once the policy shape has that field.

import { sql, type Selectable } from 'kysely';

import type { MatchInput } from '../../../domain/src/ap.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import { normalizeAccount, validateAccount } from '../../../domain/src/validation.js';
import { audit, recordEvent, type Actor } from '../audit.js';
import { toJsonb } from '../codec.js';
import type { SupplierBankAccountTable, SupplierMatchType, SupplierTable } from '../schema.js';
import type { Tx } from '../tx.js';

const CURRENT_ORG = sql<string>`nullif(current_setting('app.org_id', true), '')::uuid`;

export type SupplierRow = Selectable<SupplierTable>;
export type SupplierAccountRow = Selectable<SupplierBankAccountTable>;

// Drops the keys whose value is undefined (not given in a patch).
const given = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

// ── Suppliers ──────────────────────────────────────────────────────────────

export interface NewSupplier {
  companyId: string;
  name: string;
  pib: string;
  mb?: string | null;
  address?: string | null;
  emails?: string[]; // the first one receives claims (E10-T5)
  phone?: string | null;
  matchType?: SupplierMatchType;
  validFrom: string;
}

export interface SupplierPatch {
  name?: string;
  mb?: string | null;
  address?: string | null;
  emails?: string[];
  phone?: string | null;
  matchType?: SupplierMatchType;
  validTo?: string | null; // archive: the last day the supplier applies
}

// The same PIB twice in one company is refused by the database
// (unique org_id, company_id, pib).
export async function createSupplier(trx: Tx, actor: Actor, s: NewSupplier): Promise<SupplierRow> {
  const pib = s.pib.trim();
  if (!/^\d{9}$/.test(pib)) throw new Error(`PIB "${s.pib}" must have 9 digits`);
  if (!s.name.trim()) throw new Error('a supplier needs a name');
  const row = await trx
    .insertInto('supplier')
    .values({
      org_id: CURRENT_ORG,
      company_id: s.companyId,
      name: s.name.trim(),
      pib,
      mb: s.mb ?? null,
      address: s.address ?? null,
      emails: s.emails ?? [],
      phone: s.phone ?? null,
      ...(s.matchType ? { match_type: s.matchType } : {}),
      valid_from: s.validFrom,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'supplier.create', entity: 'supplier', id: row.id, before: null, after: row });
  return row;
}

// The PIB is the supplier's identity and is not edited (merging two suppliers
// is a separate step).
export async function updateSupplier(trx: Tx, actor: Actor, id: string, patch: SupplierPatch): Promise<SupplierRow> {
  const before = await trx.selectFrom('supplier').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!before) throw new Error(`supplier ${id} not found`);
  if (patch.name !== undefined && !patch.name.trim()) throw new Error('a supplier needs a name');
  const after = await trx
    .updateTable('supplier')
    .set({
      ...given({
        name: patch.name?.trim(),
        mb: patch.mb,
        address: patch.address,
        emails: patch.emails,
        phone: patch.phone,
        match_type: patch.matchType,
        valid_to: patch.validTo,
      }),
      version: before.version + 1,
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'supplier.update', entity: 'supplier', id, before, after });
  return after;
}

export const listSuppliers = (trx: Tx, companyId: string) => trx.selectFrom('supplier').selectAll().where('company_id', '=', companyId).orderBy('name').orderBy('id').execute();

// ── Bank accounts ──────────────────────────────────────────────────────────

export interface NewSupplierAccount {
  supplierId: string;
  account: string; // any form normalizeAccount accepts; stored as BBB-AAAAAAAAAAAAA-KK
  bankName?: string | null;
  validFrom: string;
  source: SourceRef; // where the account was seen: an invoice line, a document, a user
}

// Records an account as pending_confirmation. Refuses an account that isn't
// a valid Serbian account (mod 97). An account the supplier already has, in
// any status, is returned unchanged: a rejected account stays rejected, and
// seeing it again never reopens it.
export async function proposeSupplierAccount(trx: Tx, actor: Actor, a: NewSupplierAccount): Promise<SupplierAccountRow> {
  const account = normalizeAccount(a.account);
  if (!account || !validateAccount(account)) throw new Error(`"${a.account}" is not a valid bank account number (mod 97)`);
  const supplier = await trx.selectFrom('supplier').select('id').where('id', '=', a.supplierId).executeTakeFirst();
  if (!supplier) throw new Error(`supplier ${a.supplierId} not found`);
  const inserted = await trx
    .insertInto('supplier_bank_account')
    .values({
      org_id: CURRENT_ORG,
      supplier_id: supplier.id,
      account_number: account,
      bank_name: a.bankName ?? null,
      status: 'pending_confirmation',
      source: toJsonb(a.source),
      proposed_by: 'userId' in actor ? actor.userId : null,
      valid_from: a.validFrom,
    })
    .onConflict((oc) => oc.columns(['org_id', 'supplier_id', 'account_number']).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (!inserted) {
    return trx.selectFrom('supplier_bank_account').selectAll().where('supplier_id', '=', supplier.id).where('account_number', '=', account).executeTakeFirstOrThrow();
  }
  await audit(trx, { actor, action: 'supplier_account.propose', entity: 'supplier_bank_account', id: inserted.id, before: null, after: inserted });
  await recordEvent(trx, 'supplier_account.proposed', { entity: 'supplier', id: supplier.id }, { accountId: inserted.id });
  return inserted;
}

// Called by the match job: the account printed on the invoice, when the
// supplier doesn't have it yet, becomes a pending account citing the invoice.
// Valid from the delivery date, the day the match looks accounts up on (the
// issue date for a two-way case, which has no receipt). An account that
// fails mod 97 is not recorded (the bank_account check already fails on it).
// Returns the row, or null when nothing was recorded.
export async function accountSeenOnInvoice(
  trx: Tx,
  supplierId: string,
  input: { invoice: Pick<MatchInput['invoice'], 'doc' | 'ref'>; receipt?: Pick<MatchInput['receipt'], 'doc'> }
): Promise<SupplierAccountRow | null> {
  const printed = input.invoice.doc.supplierAccount;
  if (!validateAccount(printed.value)) return null;
  return proposeSupplierAccount(trx, { system: 'case.match' }, {
    supplierId,
    account: printed.value,
    validFrom: input.receipt?.doc.deliveryDate.value ?? input.invoice.doc.issueDate.value,
    source: { ...input.invoice.ref, quote: printed.quote },
  });
}

// The confirmer rule (see the top of the file). Throws with the reason.
async function checkConfirmer(trx: Tx, actor: { userId: string }, account: SupplierAccountRow, note: string): Promise<void> {
  if (!note.trim()) throw new Error('confirming a bank account needs a note on how it was checked with the supplier (for example "called the supplier")');
  if (account.proposed_by === actor.userId) throw new Error(`bank account ${account.id} was entered by this user; a different person must confirm it`);
  const supplier = await trx.selectFrom('supplier').select('company_id').where('id', '=', account.supplier_id).executeTakeFirstOrThrow();
  const org = await trx.selectFrom('org_membership').select('role').where('user_id', '=', actor.userId).where('role', 'in', ['bookkeeper', 'agency_admin']).executeTakeFirst();
  const owner = await trx
    .selectFrom('company_membership')
    .select('role')
    .where('user_id', '=', actor.userId)
    .where('company_id', '=', supplier.company_id)
    .where('role', '=', 'client_owner')
    .executeTakeFirst();
  if (!org && !owner) throw new Error(`user ${actor.userId} may not confirm bank accounts (bookkeeper, agency admin or the company's owner only)`);
}

async function pendingAccount(trx: Tx, id: string): Promise<SupplierAccountRow> {
  const row = await trx.selectFrom('supplier_bank_account').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!row) throw new Error(`bank account ${id} not found`);
  if (row.status !== 'pending_confirmation') throw new Error(`bank account ${id} is ${row.status}; only a pending account can be confirmed or rejected`);
  return row;
}

// A person confirms a pending account. The caller then sends
// supplierAccountConfirmed in the same transaction.
export async function confirmSupplierAccount(trx: Tx, actor: { userId: string }, id: string, note: string): Promise<SupplierAccountRow> {
  if (!('userId' in actor) || !actor.userId) throw new Error('only a person can confirm a bank account');
  const before = await pendingAccount(trx, id);
  if (!validateAccount(before.account_number)) throw new Error(`bank account ${id} fails mod 97 and can never be confirmed`);
  await checkConfirmer(trx, actor, before, note);
  const after = await trx
    .updateTable('supplier_bank_account')
    .set({ status: 'confirmed', verified_by: actor.userId, verified_at: sql<Date>`now()`, verification_note: note.trim(), version: before.version + 1 })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'supplier_account.confirm', entity: 'supplier_bank_account', id, before, after });
  return after;
}

// A person rejects a pending account (for example the supplier says it isn't
// theirs). Invoices naming it stay held; nothing is re-matched.
export async function rejectSupplierAccount(trx: Tx, actor: { userId: string }, id: string, reason: string): Promise<SupplierAccountRow> {
  if (!('userId' in actor) || !actor.userId) throw new Error('only a person can reject a bank account');
  if (!reason.trim()) throw new Error('rejecting a bank account needs a reason');
  const before = await pendingAccount(trx, id);
  const after = await trx
    .updateTable('supplier_bank_account')
    .set({ status: 'rejected', verified_by: actor.userId, verified_at: sql<Date>`now()`, verification_note: reason.trim(), version: before.version + 1 })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'supplier_account.reject', entity: 'supplier_bank_account', id, before, after });
  await recordEvent(trx, 'supplier_account.rejected', { entity: 'supplier', id: before.supplier_id }, { accountId: id });
  return after;
}

// The account history shown on the supplier: every account with its status,
// source, who entered it and who decided, when and how. Newest first.
export const listSupplierAccounts = (trx: Tx, supplierId: string) =>
  trx.selectFrom('supplier_bank_account').selectAll().where('supplier_id', '=', supplierId).orderBy('created_at', 'desc').orderBy('id').execute();

// The paying company and its suppliers from a master-data record (for the
// synthetic café: dobavljaci.json).

import type { Master, Policy } from '../../../domain/src/ap.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import { toJsonb } from '../codec.js';
import type { BankAccountStatus } from '../schema.js';
import type { Tx } from '../tx.js';
import type { CompanyScope } from './documents.js';

export interface NewCompany {
  payer: Master['platilac'];
  vatPayer: boolean;
  policy: Policy;
  validFrom: string;
  accountStatus: BankAccountStatus;
  source: SourceRef; // where the payer's account came from
}

// The company and its default bank account (D8).
export async function importCompany(trx: Tx, orgId: string, c: NewCompany): Promise<string> {
  const { id } = await trx
    .insertInto('company')
    .values({ org_id: orgId, name: c.payer.naziv, pib: c.payer.pib, vat_payer: c.vatPayer, approval_policy: toJsonb(c.policy) })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('company_bank_account')
    .values({
      org_id: orgId,
      company_id: id,
      account_number: c.payer.racun,
      status: c.accountStatus,
      is_default: true,
      source: toJsonb(c.source),
      valid_from: c.validFrom,
    })
    .execute();
  return id;
}

export interface ImportedSuppliers {
  byPib: Map<string, string>;
  byName: Map<string, string>;
}

// Suppliers with one bank account each. accountStatus is the caller's call:
// 'confirmed' only for a record someone already checked.
export async function importSuppliers(
  trx: Tx,
  scope: CompanyScope,
  suppliers: Master['dobavljaci'],
  opts: { validFrom: string; accountStatus: BankAccountStatus; source: SourceRef }
): Promise<ImportedSuppliers> {
  const byPib = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const s of suppliers) {
    const { id } = await trx
      .insertInto('supplier')
      .values({
        org_id: scope.orgId,
        company_id: scope.companyId,
        name: s.naziv,
        pib: s.pib,
        emails: s.email ? [s.email] : [],
        phone: s.telefon || null,
        valid_from: opts.validFrom,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('supplier_bank_account')
      .values({
        org_id: scope.orgId,
        supplier_id: id,
        account_number: s.racun,
        status: opts.accountStatus,
        source: toJsonb(opts.source),
        valid_from: opts.validFrom,
      })
      .execute();
    byPib.set(s.pib, id);
    byName.set(s.naziv, id);
  }
  return { byPib, byName };
}

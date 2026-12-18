// Confirming a supplier's bank account (E07-T2), for the API to call in its
// withTenant transaction: a person confirms the account, then
// supplierAccountConfirmed re-matches the supplier's open cases against it
// (a case held on bank_account can then pass). A rejection
// (rejectSupplierAccount) re-matches nothing: cases naming it stay held.

import { confirmSupplierAccount } from '../../../packages/db/src/repositories/suppliers.js';
import type { Tx } from '../../../packages/db/src/tx.js';
import { supplierAccountConfirmed } from './ap/events.js';

// Returns the case.match job ids.
export async function confirmAccount(trx: Tx, { orgId, accountId, userId, note }: { orgId: string; accountId: string; userId: string; note: string }): Promise<string[]> {
  const account = await confirmSupplierAccount(trx, { userId }, accountId, note);
  return supplierAccountConfirmed(trx, { orgId, supplierId: account.supplier_id });
}

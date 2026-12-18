// Every repository function, listed so the tenant-isolation suite (E03-T2)
// can call each one as organization A with organization B's ids: reads must
// return nothing, writes must fail. Starts empty; each task that adds a
// repository adds its entries here.

import type { Tx } from '../tx.js';
import { documentRepositories } from './documents.js';

// The ids of one organization's fixture rows (test/helpers.ts seedTwoOrgs).
export interface OrgFixture {
  orgId: string;
  userId: string;
  companyId: string;
  companyBankAccountId: string;
  locationId: string;
  supplierId: string;
  supplierBankAccountId: string;
  itemId: string;
  documentId: string;
  receiptId: string;
  receiptLineId: string;
  caseId: string;
}

export interface RepositoryEntry {
  name: string; // e.g. 'loadMatchInputs'
  kind: 'read' | 'write';
  // Called inside withTenant(<the other org>); `target` holds the ids of the
  // org whose rows it must not reach. A read resolves to its result (must be
  // empty: null, undefined or []), a write must reject.
  run: (trx: Tx, target: OrgFixture) => Promise<unknown>;
}

export const repositories: RepositoryEntry[] = [...documentRepositories];

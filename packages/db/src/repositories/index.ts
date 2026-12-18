// Every repository function, listed so the tenant-isolation suite (E03-T2)
// can call each one as organization A with organization B's ids: reads must
// return nothing, writes must fail. Starts empty; each task that adds a
// repository adds its entries here.

import { DEFAULT_POLICY } from '../../../domain/src/ap.js';
import { Decimal } from '../../../domain/src/money.js';
import { auditTrail, eventHistory } from '../audit.js';
import { importPriceListsFromRegister } from '../import/priceLists.js';
import type { Tx } from '../tx.js';
import { loadDataset } from './dataset.js';
import { documentRepositories } from './documents.js';
import { itemRepositories } from './items.registry.js';
import { loadMatchInputs } from './matchInputs.js';
import { loadPlanningParams } from './planning.js';
import { companyPolicy, replayDecisions, updateCompanyPolicy } from './policy.js';
import { agreedPrice, changePrice, createPriceList, priceListLinesOn } from './priceLists.js';

export * from './dataset.js';
export * from './items.js';
export * from './matchInputs.js';
export * from './planning.js';
export * from './policy.js';
export * from './priceLists.js';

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
  supplierItemId: string;
  itemProposalId: string; // an open item_mapping_proposal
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

export const repositories: RepositoryEntry[] = [
  // audit.ts (E03-T6). audit and recordEvent take no org id (they write to
  // the transaction's tenant), so they have no cross-tenant write to test.
  { name: 'auditTrail', kind: 'read', run: (trx, t) => auditTrail(trx, { entity: 'ap_case', id: t.caseId }) },
  { name: 'eventHistory', kind: 'read', run: (trx, t) => eventHistory(trx, { entity: 'ap_case', id: t.caseId }) },
  ...documentRepositories,
  ...itemRepositories,
  { name: 'loadDataset', kind: 'read', run: (trx, t) => loadDataset(trx, t.companyId, t.locationId, '2026-01-01', '2026-12-31') },
  { name: 'loadMatchInputs', kind: 'read', run: (trx, t) => loadMatchInputs(trx, t.caseId) },
  { name: 'loadPlanningParams', kind: 'read', run: (trx, t) => loadPlanningParams(trx, t.companyId) },
  // policy.ts (E10-T4). The other org's company isn't visible, so the update
  // is rejected before it writes anything.
  { name: 'companyPolicy', kind: 'read', run: (trx, t) => companyPolicy(trx, t.companyId) },
  { name: 'updateCompanyPolicy', kind: 'write', run: (trx, t) => updateCompanyPolicy(trx, t.companyId, { ...DEFAULT_POLICY, approvalBelowLimit: true }, { userId: t.userId }) },
  { name: 'replayDecisions', kind: 'read', run: (trx, t) => replayDecisions(trx, t.caseId) },
  // priceLists.ts and import/priceLists.ts (E07-T3). The other org's
  // supplier, price list or company isn't visible, so each write is rejected
  // before it inserts anything.
  { name: 'priceListLinesOn', kind: 'read', run: (trx, t) => priceListLinesOn(trx, t.supplierId, '2026-11-26') },
  { name: 'agreedPrice', kind: 'read', run: (trx, t) => agreedPrice(trx, t.supplierId, 'ZP-ESP-1000', '2026-11-26') },
  {
    name: 'createPriceList',
    kind: 'write',
    run: (trx, t) => createPriceList(trx, { orgId: t.orgId, companyId: t.companyId }, { supplierId: t.supplierId, name: 'isolation', validFrom: '2026-11-01', lines: [] }, { userId: t.userId }),
  },
  {
    name: 'changePrice',
    kind: 'write',
    run: (trx, t) => changePrice(trx, { supplierId: t.supplierId, supplierCode: 'ZP-ESP-1000', validFrom: '2026-11-26', unitPrice: new Decimal(1), vatRate: 20 }, { userId: t.userId }),
  },
  {
    name: 'importPriceListsFromRegister',
    kind: 'write',
    run: (trx, t) => importPriceListsFromRegister(trx, { orgId: t.orgId, companyId: t.companyId }, { name: 'isolation', validFrom: '2026-11-01' }, { userId: t.userId }),
  },
];

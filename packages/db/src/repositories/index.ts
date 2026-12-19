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
import { loadMatchInputs, loadTwoWayInputs } from './matchInputs.js';
import { addMembership, assignCompany, changeMembershipRole, loadActor, removeMembership, unassignCompany } from './memberships.js';
import { loadMissingDocuments } from './missingDocuments.js';
import { monthEndRepositories } from './monthEnd.registry.js';
import { addCaseReceipts, caseReceiptIds, freeReceipts, openInvoiceCases, pairingCandidates, receiptsWithNoteNo, receiptUse } from './pairing.js';
import { loadPlanningParams } from './planning.js';
import { companyPolicy, replayDecisions, updateCompanyPolicy } from './policy.js';
import { agreedPrice, changePrice, createPriceList, priceListLinesOn } from './priceLists.js';
import { confirmSupplierAccount, createSupplier, listSupplierAccounts, listSuppliers, proposeSupplierAccount, rejectSupplierAccount, updateSupplier } from './suppliers.js';
import { loadPriceListText, recordPriceListProposal } from './priceListProposals.js';

export * from './dataset.js';
export * from './items.js';
export * from './matchInputs.js';
export * from './memberships.js';
export * from './missingDocuments.js';
export * from './pairing.js';
export * from './planning.js';
export * from './policy.js';
export * from './priceLists.js';
export * from './suppliers.js';
export * from './priceListProposals.js';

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
  // pairing.ts (E10-T2). Both orgs' fixture suppliers have PIB 100000029, so
  // these look for the other org's receipts and cases by a PIB that exists
  // on both sides. receiptUse returns a map; its entry returns the entries.
  { name: 'receiptsWithNoteNo', kind: 'read', run: (trx, t) => receiptsWithNoteNo(trx, t.companyId, '100000029', 'OT-2026-01184') },
  { name: 'freeReceipts', kind: 'read', run: (trx, t) => freeReceipts(trx, t.companyId, '100000029', null) },
  { name: 'receiptUse', kind: 'read', run: async (trx, t) => [...(await receiptUse(trx, [t.receiptId])).entries()] },
  { name: 'caseReceiptIds', kind: 'read', run: (trx, t) => caseReceiptIds(trx, t.caseId) },
  { name: 'openInvoiceCases', kind: 'read', run: (trx, t) => openInvoiceCases(trx, t.companyId, '100000029', ['awaiting_receipt', 'awaiting_pairing']) },
  { name: 'pairingCandidates', kind: 'read', run: (trx, t) => pairingCandidates(trx, t.caseId) },
  { name: 'addCaseReceipts', kind: 'write', run: (trx, t) => addCaseReceipts(trx, t.orgId, t.caseId, [t.receiptId]) },
  // E10-T3: the other org's case or company isn't visible.
  { name: 'loadTwoWayInputs', kind: 'read', run: (trx, t) => loadTwoWayInputs(trx, t.caseId) },
  { name: 'loadMissingDocuments', kind: 'read', run: (trx, t) => loadMissingDocuments(trx, t.companyId, { from: '2026-01-01', to: '2026-12-31', asOf: '2026-12-31', afterDays: 0 }) },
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
  // suppliers.ts (E07-T2). Each write looks its supplier or account up first,
  // or hits the company foreign key, so it fails before writing anything.
  // accountSeenOnInvoice only calls proposeSupplierAccount.
  { name: 'listSuppliers', kind: 'read', run: (trx, t) => listSuppliers(trx, t.companyId) },
  { name: 'listSupplierAccounts', kind: 'read', run: (trx, t) => listSupplierAccounts(trx, t.supplierId) },
  { name: 'createSupplier', kind: 'write', run: (trx, t) => createSupplier(trx, { userId: t.userId }, { companyId: t.companyId, name: 'Planted', pib: '100000999', validFrom: '2026-11-01' }) },
  { name: 'updateSupplier', kind: 'write', run: (trx, t) => updateSupplier(trx, { userId: t.userId }, t.supplierId, { name: 'Planted' }) },
  {
    name: 'proposeSupplierAccount',
    kind: 'write',
    run: (trx, t) => proposeSupplierAccount(trx, { userId: t.userId }, { supplierId: t.supplierId, account: '000-0000000000012-62', validFrom: '2026-11-01', source: { locator: { kind: 'user', userId: t.userId, at: '2026-11-01T09:00:00Z' } } }),
  },
  { name: 'confirmSupplierAccount', kind: 'write', run: (trx, t) => confirmSupplierAccount(trx, { userId: t.userId }, t.supplierBankAccountId, 'called the supplier') },
  { name: 'rejectSupplierAccount', kind: 'write', run: (trx, t) => rejectSupplierAccount(trx, { userId: t.userId }, t.supplierBankAccountId, 'not theirs') },
  {
    name: 'importPriceListsFromRegister',
    kind: 'write',
    run: (trx, t) => importPriceListsFromRegister(trx, { orgId: t.orgId, companyId: t.companyId }, { name: 'isolation', validFrom: '2026-11-01' }, { userId: t.userId }),
  },
  // priceListProposals.ts (E07-T6). confirm and reject first look the
  // proposal up (row-level security hides another org's), as items.ts does;
  // the fixture has no proposal row, so they have no entry here.
  { name: 'loadPriceListText', kind: 'read', run: (trx, t) => loadPriceListText(trx, t.documentId) },
  {
    name: 'recordPriceListProposal',
    kind: 'write',
    run: (trx, t) => recordPriceListProposal(trx, { documentId: t.documentId, supplierId: t.supplierId, agentCallId: t.caseId, rows: [] }),
  },
  // memberships.ts (E04-T2). The other org's memberships aren't visible, so
  // the actor has no role and the changes find no row; a new membership hits
  // the composite foreign key on the other org's company or location. (An
  // org membership names only a user, who is global: adding one writes to
  // the transaction's own org, so it has no cross-tenant case.)
  {
    name: 'loadActor',
    kind: 'read',
    run: async (trx, t) => {
      const a = await loadActor(trx, t.orgId, t.userId);
      return [a.orgRole, ...a.assignedCompanyIds, ...Object.keys(a.companyRoles), ...Object.keys(a.locationRoles)].filter((x) => x !== null);
    },
  },
  { name: 'addMembership', kind: 'write', run: (trx, t) => addMembership(trx, { userId: t.userId }, { scope: 'company', userId: t.userId, companyId: t.companyId, role: 'client_viewer' }) },
  { name: 'changeMembershipRole', kind: 'write', run: (trx, t) => changeMembershipRole(trx, { userId: t.userId }, { scope: 'org', userId: t.userId, role: 'agency_admin' }) },
  { name: 'removeMembership', kind: 'write', run: (trx, t) => removeMembership(trx, { userId: t.userId }, { scope: 'org', userId: t.userId }) },
  { name: 'assignCompany', kind: 'write', run: (trx, t) => assignCompany(trx, { userId: t.userId }, { userId: t.userId, companyId: t.companyId }) },
  { name: 'unassignCompany', kind: 'write', run: (trx, t) => unassignCompany(trx, { userId: t.userId }, { userId: t.userId, companyId: t.companyId }) },
  ...monthEndRepositories,
];

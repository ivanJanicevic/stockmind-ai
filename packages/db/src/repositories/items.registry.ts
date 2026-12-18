// Registry entries for items, supplier items and item mapping (E07-T4). Every
// write looks the target row up first, or hits a composite foreign key, so
// with another organization's ids it fails before writing anything.

import { Decimal } from '../../../domain/src/money.js';
import type { RepositoryEntry } from './index.js';
import {
  confirmItemProposals,
  createItem,
  createSupplierItem,
  listItems,
  listOpenItemProposals,
  listSupplierItems,
  loadMapItemsInput,
  mapSupplierLines,
  recordItemProposals,
  rejectItemProposals,
  updateItem,
  updateSupplierItem,
} from './items.js';

const DAY = '2026-11-26';

export const itemRepositories: RepositoryEntry[] = [
  { name: 'listItems', kind: 'read', run: (trx, t) => listItems(trx, t.companyId) },
  { name: 'listSupplierItems', kind: 'read', run: (trx, t) => listSupplierItems(trx, t.supplierId) },
  { name: 'listOpenItemProposals', kind: 'read', run: (trx, t) => listOpenItemProposals(trx, t.companyId) },
  { name: 'loadMapItemsInput', kind: 'read', run: (trx, t) => loadMapItemsInput(trx, t.supplierId, DAY) },
  {
    name: 'createItem',
    kind: 'write',
    run: (trx, t) => createItem(trx, { userId: t.userId }, { companyId: t.companyId, code: 'planted', name: 'Planted', unit: 'kom', recipeUnit: 'kom', recipeFactor: new Decimal(1), validFrom: DAY }),
  },
  { name: 'updateItem', kind: 'write', run: (trx, t) => updateItem(trx, { userId: t.userId }, t.itemId, { name: 'Planted' }) },
  {
    name: 'createSupplierItem',
    kind: 'write',
    run: (trx, t) => createSupplierItem(trx, { userId: t.userId }, { supplierId: t.supplierId, itemId: t.itemId, code: 'PLANTED', name: 'Planted', unit: 'kom', factor: new Decimal(1), validFrom: DAY }),
  },
  { name: 'updateSupplierItem', kind: 'write', run: (trx, t) => updateSupplierItem(trx, { userId: t.userId }, t.supplierItemId, { factor: new Decimal(2) }) },
  {
    name: 'mapSupplierLines',
    kind: 'write',
    run: (trx, t) => mapSupplierLines(trx, t.supplierId, DAY, [{ code: 'PLANTED', name: 'Planted', unit: 'kom', text: 'PLANTED Planted kom 1', source: { locator: { kind: 'line', n: 1 } } }]),
  },
  { name: 'recordItemProposals', kind: 'write', run: (trx, t) => recordItemProposals(trx, t.itemProposalId, t.supplierId, []) },
  {
    name: 'confirmItemProposals',
    kind: 'write',
    run: (trx, t) => confirmItemProposals(trx, { userId: t.userId }, [{ proposalId: t.itemProposalId, itemId: t.itemId, factor: new Decimal(1), validFrom: DAY }]),
  },
  { name: 'rejectItemProposals', kind: 'write', run: (trx, t) => rejectItemProposals(trx, { userId: t.userId }, [t.itemProposalId]) },
];

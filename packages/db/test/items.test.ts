// E07-T4: items, supplier items and item mapping against the database. The
// acceptance criteria: after one confirmation the same supplier code maps
// automatically, and a map_items proposal is stored with its agent_call_id and
// never applied without a user action.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { Decimal } from '../../domain/src/money.js';
import type { OrgFixture } from '../src/repositories/index.js';
import {
  confirmItemProposals,
  createItem,
  createSupplierItem,
  listOpenItemProposals,
  listSupplierItems,
  loadMapItemsInput,
  mapSupplierLines,
  recordItemProposals,
  rejectItemProposals,
  updateItem,
  type LineToMap,
} from '../src/repositories/items.js';
import { withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB } from './helpers.js';

const DAY = '2026-11-26';
const line = (code: string, name: string, unit: string, n: number): LineToMap => ({ code, name, unit, text: `${n}. ${code} ${name} ${unit} 24`, source: { locator: { kind: 'line', n } } });

async function agentCall(trx: Tx, f: OrgFixture): Promise<string> {
  const hash = createHash('sha256').update(`map_items ${f.supplierId}`).digest('hex');
  const row = await trx
    .insertInto('agent_call')
    .values({
      org_id: f.orgId,
      company_id: f.companyId,
      task: 'map_items',
      subject_type: 'supplier',
      subject_id: f.supplierId,
      prompt_version: 'map_items@1',
      provider: 'fake',
      model: 'fake',
      input_hash: hash,
      idempotency_key: `map_items:supplier/${f.supplierId}:-:${hash}`,
      status: 'succeeded',
      // A succeeded call needs its raw output pinned (agent_call_succeeded_output).
      output_storage_key: `test/agent-output/${hash}`,
      output_storage_version: 'v1',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

// Sorted: rows written in one transaction share their `at`.
const auditActions = async (trx: Tx, entity: string, id: string) =>
  (await trx.selectFrom('audit_log').select('action').where('entity_type', '=', entity).where('entity_id', '=', id).execute()).map((r) => r.action).sort();

test('items and supplier items are audited and a supplier item stays within its company', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t);
    await withTenant(t.app, a.orgId, async (trx) => {
      const milk = await createItem(trx, { userId: a.userId }, { companyId: a.companyId, code: 'mleko_trajno', name: 'Mleko trajno 1 l', unit: 'l', recipeUnit: 'ml', recipeFactor: new Decimal(1000), validFrom: DAY });
      const edited = await updateItem(trx, { userId: a.userId }, milk.id, { perishable: true });
      assert.equal(edited.version, 2);
      assert.equal(edited.perishable, true);
      assert.deepEqual(await auditActions(trx, 'item', milk.id), ['item.create', 'item.update']);

      const si = await createSupplierItem(trx, { userId: a.userId }, { supplierId: a.supplierId, itemId: milk.id, code: 'MLK-6', name: 'Mleko 1 l, 6 kom', unit: 'pak', factor: new Decimal(6), validFrom: DAY });
      assert.equal(si.conversion_factor.toFixed(), '6');
      assert.deepEqual(await auditActions(trx, 'supplier_item', si.id), ['supplier_item.create']);
    });

    // An item of another company of the same organization can't be linked.
    await withTenant(t.app, a.orgId, async (trx) => {
      const { id: other } = await trx.insertInto('company').values({ org_id: a.orgId, name: 'Other client', pib: '100000043', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      const foreign = await createItem(trx, { userId: a.userId }, { companyId: other, code: 'beans', name: 'Beans', unit: 'kom', recipeUnit: 'g', recipeFactor: new Decimal(1000), validFrom: DAY });
      await assert.rejects(
        createSupplierItem(trx, { userId: a.userId }, { supplierId: a.supplierId, itemId: foreign.id, code: 'X-1', name: 'Beans', unit: 'kom', factor: new Decimal(1), validFrom: DAY }),
        /different companies/
      );
    });
  } finally {
    await t.drop();
  }
});

test('a known code maps automatically; a new code waits on a proposal until a person confirms it', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t);
    const tonic = line('PT-TON-025', 'Schweppes Tonic 0,25 l', 'kom', 3);
    await withTenant(t.app, a.orgId, async (trx) => {
      const { id: tonicItem } = await createItem(trx, { userId: a.userId }, { companyId: a.companyId, code: 'tonik', name: 'Schweppes Tonic 0,25 l', unit: 'kom', recipeUnit: 'kom', recipeFactor: new Decimal(1), validFrom: DAY });

      // The seeded supplier item maps; the tonic code is new, twice in one batch.
      const first = await mapSupplierLines(trx, a.supplierId, DAY, [line('ZP-ESP-1000', 'Espresso beans 1 kg', 'kom', 1), tonic, { ...tonic, source: { locator: { kind: 'line', n: 4 } } }]);
      assert.deepEqual(first[0], { kind: 'mapped', supplierItemId: a.supplierItemId, itemId: a.itemId });
      assert.equal(first[1]!.kind, 'unmapped');
      const proposalId = first[1]!.proposalId!;
      assert.equal(first[2]!.proposalId, proposalId, 'one open row per supplier code');

      // The agent's input holds the open rows, its proposal is stored, not applied.
      const input = await loadMapItemsInput(trx, a.supplierId, DAY);
      assert.deepEqual(input?.lines.map((l) => l.id).sort(), [a.itemProposalId, proposalId].sort());
      assert.deepEqual(input?.items.map((i) => i.code).sort(), ['beans', 'tonik']);
      const callId = await agentCall(trx, a);
      assert.equal(await recordItemProposals(trx, callId, a.supplierId, [{ line: proposalId, item: 'tonik', confidence: 'high', quote: 'Schweppes Tonic 0,25 l' }]), 1);
      const open = (await listOpenItemProposals(trx, a.companyId)).find((p) => p.id === proposalId)!;
      assert.equal(open.status, 'open');
      assert.equal(open.agent_call_id, callId);
      assert.equal(open.proposed_item_id, tonicItem);
      assert.deepEqual((await listSupplierItems(trx, a.supplierId)).map((s) => s.supplier_code), ['ZP-ESP-1000'], 'nothing applied without a user action');
      assert.equal((await mapSupplierLines(trx, a.supplierId, DAY, [tonic]))[0]!.kind, 'unmapped');
      assert.deepEqual((await loadMapItemsInput(trx, a.supplierId, DAY))?.lines.map((l) => l.id), [a.itemProposalId], 'a row is given to the agent once');

      // One confirmation writes the supplier item; the next invoice maps by code.
      const [confirmed] = await confirmItemProposals(trx, { userId: a.userId }, [{ proposalId, itemId: tonicItem, factor: new Decimal(1), validFrom: DAY }]);
      assert.ok(confirmed?.supplierItemId);
      assert.deepEqual(await mapSupplierLines(trx, a.supplierId, DAY, [tonic]), [{ kind: 'mapped', supplierItemId: confirmed.supplierItemId, itemId: tonicItem }]);
      assert.deepEqual(await auditActions(trx, 'item_mapping_proposal', proposalId), ['item_mapping.confirm']);
      const decided = await trx.selectFrom('item_mapping_proposal').select(['status', 'decided_by', 'item_id']).where('id', '=', proposalId).executeTakeFirstOrThrow();
      assert.deepEqual({ ...decided }, { status: 'confirmed', decided_by: a.userId, item_id: tonicItem });
      await assert.rejects(confirmItemProposals(trx, { userId: a.userId }, [{ proposalId, itemId: tonicItem, factor: new Decimal(1), validFrom: DAY }]), /already confirmed/);
    });
  } finally {
    await t.drop();
  }
});

test('a line without a code is only a name + unit candidate; a rejected row closes', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t);
    await withTenant(t.app, a.orgId, async (trx) => {
      const [noCode] = await mapSupplierLines(trx, a.supplierId, DAY, [line('', 'ESPRESSO beans 1 kg', 'kom', 5)]);
      assert.equal(noCode!.kind, 'candidate');
      const row = (await listOpenItemProposals(trx, a.companyId)).find((p) => p.id === noCode!.proposalId)!;
      assert.equal(row.supplier_code, null);
      assert.equal(row.candidate_supplier_item_id, a.supplierItemId);

      const [result] = await confirmItemProposals(trx, { userId: a.userId }, [{ proposalId: row.id, itemId: a.itemId, factor: new Decimal(1), validFrom: DAY }]);
      assert.equal(result?.supplierItemId, a.supplierItemId);
      // Still a candidate next time: without a code, a person confirms each line.
      assert.equal((await mapSupplierLines(trx, a.supplierId, DAY, [line('', 'ESPRESSO beans 1 kg', 'kom', 6)]))[0]!.kind, 'candidate');

      await rejectItemProposals(trx, { userId: a.userId }, [a.itemProposalId]);
      assert.ok(!(await listOpenItemProposals(trx, a.companyId)).some((p) => p.id === a.itemProposalId));
      assert.deepEqual(await auditActions(trx, 'item_mapping_proposal', a.itemProposalId), ['item_mapping.reject']);
    });
  } finally {
    await t.drop();
  }
});

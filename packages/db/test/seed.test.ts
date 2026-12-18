// Acceptance for E03-T1: schema v1 migrates from empty, the demo seed loads
// the synthetic café through the import code as the app role, and the SQL
// sums match the control totals in data/README.md.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sql } from 'kysely';

import { seedDemo } from '../../../scripts/seed-demo.js';
import { withTenant } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB } from './helpers.js';

test('the seeded demo tenant matches the control totals in data/README.md', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const demo = await seedDemo(t.app, t.admin);
    const totals = await withTenant(t.app, demo.orgId, (trx) =>
      trx
        .selectFrom('pos_receipt_line')
        .select([
          sql<bigint>`count(*)`.as('rows'),
          sql<bigint>`count(distinct pfr_number) filter (where transaction_type = 'sale')`.as('saleReceipts'),
          sql<bigint>`count(distinct pfr_number) filter (where transaction_type = 'refund')`.as('refundReceipts'),
          sql<bigint>`sum(amount) filter (where transaction_type = 'sale')::bigint`.as('sales'),
          sql<bigint>`sum(amount) filter (where transaction_type = 'refund')::bigint`.as('refunds'),
          sql<bigint>`sum(amount)::bigint`.as('net'),
          sql<bigint>`sum(amount) filter (where payment_method = 'card')::bigint`.as('card'),
          sql<bigint>`sum(amount) filter (where payment_method = 'cash')::bigint`.as('cash'),
        ])
        .executeTakeFirstOrThrow()
    );
    // Para: 533.120,00 RSD = 53 312 000 para.
    assert.deepEqual(
      { ...totals },
      {
        rows: 2000n,
        saleReceipts: 1196n,
        refundReceipts: 13n,
        sales: 53_654_000n, // 536.540,00
        refunds: -342_000n, // -3.420,00
        net: 53_312_000n, // 533.120,00
        card: 31_371_000n, // 313.710,00
        cash: 21_941_000n, // 219.410,00
      }
    );

    const cases = await withTenant(t.app, demo.orgId, (trx) => trx.selectFrom('ap_case').select(['case_ref', 'state']).orderBy('case_ref').execute());
    assert.deepEqual(
      cases.map((c) => c.case_ref),
      ['01', '03', '04', '05', '06', '07', '08']
    );
  } finally {
    await t.drop();
  }
});

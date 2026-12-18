// E03-T6: the audit log and domain events are append-only for the app role,
// roll back with the change they describe, store a diff of the changed keys
// only, and keep money and Decimals exact through the jsonb codec.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sql } from 'kysely';

import { Decimal, minor } from '../../domain/src/money.js';
import { audit, auditTrail, diff, eventHistory, recordEvent } from '../src/audit.js';
import { withTenant } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB } from './helpers.js';

test('diff keeps only the top-level keys that changed', () => {
  assert.deepEqual(
    diff({ state: 'held', total: minor(924_000n), qty: new Decimal('0.25'), note: 'x' }, { state: 'approved', total: minor(924_000n), qty: new Decimal('0.250'), extra: 1 }),
    { state: { before: 'held', after: 'approved' }, note: { before: 'x', after: undefined }, extra: { before: undefined, after: 1 } }
  );
  assert.deepEqual(diff(null, { a: 1 }), { a: { before: undefined, after: 1 } });
  assert.deepEqual(diff({ a: { b: 1 } }, { a: { b: 1 } }), {});
});

test('the app role cannot update or delete audit_log or domain_event rows', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t.app);
    const subject = { entity: 'ap_case', id: a.caseId };
    await withTenant(t.app, a.orgId, async (trx) => {
      await audit(trx, { actor: { userId: a.userId }, action: 'case.approve', ...subject, before: { state: 'held' }, after: { state: 'approved' } });
      await recordEvent(trx, 'case.decided', subject, { decision: 'approved' });
    });
    for (const table of ['audit_log', 'domain_event']) {
      await assert.rejects(withTenant(t.app, a.orgId, (trx) => sql`update ${sql.table(table)} set entity_id = 'x'`.execute(trx)), /permission denied/);
      await assert.rejects(withTenant(t.app, a.orgId, (trx) => sql`delete from ${sql.table(table)}`.execute(trx)), /permission denied/);
    }
    const [trail, events] = await withTenant(t.app, a.orgId, (trx) => Promise.all([auditTrail(trx, subject), eventHistory(trx, subject)]));
    assert.equal(trail.length, 1);
    assert.equal(events.length, 1);
  } finally {
    await t.drop();
  }
});

test('an audit row rolls back with its change', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t.app);
    const subject = { entity: 'company', id: a.companyId };
    await assert.rejects(
      withTenant(t.app, a.orgId, async (trx) => {
        await trx.updateTable('company').set({ name: 'Renamed' }).where('id', '=', a.companyId).execute();
        await audit(trx, { actor: { userId: a.userId }, action: 'company.rename', ...subject, before: { name: 'Client a' }, after: { name: 'Renamed' } });
        await recordEvent(trx, 'company.renamed', subject, { name: 'Renamed' });
        throw new Error('fail after the change');
      }),
      /fail after the change/
    );
    const [company, trail, events] = await withTenant(t.app, a.orgId, (trx) =>
      Promise.all([trx.selectFrom('company').select('name').where('id', '=', a.companyId).executeTakeFirstOrThrow(), auditTrail(trx, subject), eventHistory(trx, subject)])
    );
    assert.equal(company.name, 'Client a');
    assert.deepEqual(trail, []);
    assert.deepEqual(events, []);
  } finally {
    await t.drop();
  }
});

test('the stored diff has only the changed keys, and money and Decimals round-trip', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t.app);
    const subject = { entity: 'ap_case', id: a.caseId };
    await withTenant(t.app, a.orgId, async (trx) => {
      await audit(trx, {
        actor: { system: 'job-42' },
        action: 'case.match',
        ...subject,
        before: { state: 'matching', total: minor(924_000n), qty: new Decimal('0.25') },
        after: { state: 'held', total: minor(1_050_000n), qty: new Decimal('0.25') },
      });
      await recordEvent(trx, 'case.decided', subject, { total: minor(1_050_000n), qty: new Decimal('0.25') });
    });
    const [[row], [event]] = await withTenant(t.app, a.orgId, (trx) => Promise.all([auditTrail(trx, subject), eventHistory(trx, subject)]));
    assert.ok(row && event);
    assert.equal(row.actor_kind, 'job');
    assert.equal(row.actor_ref, 'job-42');
    assert.equal(row.actor_user_id, null);
    assert.deepEqual(row.diff, { state: { before: 'matching', after: 'held' }, total: { before: 924_000n, after: 1_050_000n } });
    const before = row.before as { total: bigint; qty: Decimal };
    assert.equal(before.total, 924_000n);
    assert.ok(Decimal.isDecimal(before.qty) && before.qty.equals('0.25'));
    const payload = event.payload as { total: bigint; qty: Decimal };
    assert.equal(payload.total, 1_050_000n);
    assert.ok(Decimal.isDecimal(payload.qty) && payload.qty.equals('0.25'));
  } finally {
    await t.drop();
  }
});

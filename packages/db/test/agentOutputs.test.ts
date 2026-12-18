// E02-T4 acceptance: for any agent_call row an admin can open the raw output,
// the stored answer can't be replaced, another tenant can't read it, and once
// it is recorded the call's prompt, model and result can't change.
//
// The storage tests need MinIO, like storage.test.ts (S3_ENDPOINT).

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { PutObjectCommand } from '@aws-sdk/client-s3';

import { toJsonb } from '../src/codec.js';
import { openAgentOutput, storeAgentOutput } from '../src/storage/agentOutputs.js';
import { storage } from '../src/storage/s3.js';
import { withAdmin, withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB } from './helpers.js';

const SKIP_WITHOUT_STORAGE = SKIP_WITHOUT_DB || (process.env.S3_ENDPOINT ? false : 'set S3_ENDPOINT to run the object storage tests');

after(() => storage().client.destroy());

const status = (code: number) => (err: unknown) => (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === code;

// A reserved call, as callAgent's step 1 writes it.
const reserve = (trx: Tx, orgId: string) =>
  trx
    .insertInto('agent_call')
    .values({
      org_id: orgId,
      company_id: null,
      task: 'extract_note',
      subject_type: 'ap_case',
      subject_id: randomUUID(),
      subject_version: 1,
      prompt_version: 'extract_note@1',
      provider: 'fake',
      model: 'fake',
      input_hash: createHash('sha256').update(randomUUID()).digest('hex'),
      idempotency_key: randomUUID(),
      status: 'reserved',
      attempts: 1,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

// callAgent's step 3.
const record = (trx: Tx, id: string, stored: { key: string; version: string }) =>
  trx
    .updateTable('agent_call')
    .set({ status: 'succeeded', result: toJsonb({ ok: true }), output_storage_key: stored.key, output_storage_version: stored.version })
    .where('id', '=', id)
    .execute();

test('the raw output of a call opens for its tenant and for an admin, never for another tenant', { skip: SKIP_WITHOUT_STORAGE }, async () => {
  const t = await createTestDatabase();
  try {
    const { a, b } = await seedTwoOrgs(t);
    const raw = `{"noteNumber": {"value": "OPT-${randomUUID()}"}}`;
    const { id } = await withTenant(t.app, a.orgId, (trx) => reserve(trx, a.orgId));
    assert.equal(await withTenant(t.app, a.orgId, (trx) => openAgentOutput(trx, id)), null); // nothing stored yet

    const stored = await storeAgentOutput(a.orgId, id, 1, raw);
    await withTenant(t.app, a.orgId, (trx) => record(trx, id, stored));

    assert.equal(await withTenant(t.app, a.orgId, (trx) => openAgentOutput(trx, id)), raw);
    assert.equal(await withAdmin(t.admin, (trx) => openAgentOutput(trx, id)), raw);
    assert.equal(await withTenant(t.app, b.orgId, (trx) => openAgentOutput(trx, id)), null);

    // The answer can't be replaced: a conditional write fails, and a plain put
    // only adds a version that is never read.
    await assert.rejects(storeAgentOutput(a.orgId, id, 1, '{"forged": true}'), status(412));
    const app = storage();
    await app.client.send(new PutObjectCommand({ Bucket: app.bucket, Key: stored.key, Body: Buffer.from('{"forged": true}') }));
    assert.equal(await withTenant(t.app, a.orgId, (trx) => openAgentOutput(trx, id)), raw);
  } finally {
    await t.drop();
  }
});

test('a recorded call keeps its prompt, model, output and result; a succeeded call needs its output', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t);
    const { id } = await withTenant(t.app, a.orgId, (trx) => reserve(trx, a.orgId));
    const succeedWithout = withTenant(t.app, a.orgId, (trx) => trx.updateTable('agent_call').set({ status: 'succeeded' }).where('id', '=', id).execute());
    await assert.rejects(succeedWithout, /agent_call_succeeded_output/);
    const unpinned = withTenant(t.app, a.orgId, (trx) => trx.updateTable('agent_call').set({ output_storage_key: 'org/x' }).where('id', '=', id).execute());
    await assert.rejects(unpinned, /agent_call_output_pinned/);

    await withTenant(t.app, a.orgId, (trx) => record(trx, id, { key: `org/${a.orgId}/agent_call/${id}/1`, version: 'v1' }));
    for (const change of [{ model: 'other' }, { prompt_version: 'extract_note@2' }, { output_storage_version: 'v2' }, { result: toJsonb({ ok: false }) }, { status: 'failed' as const, error_kind: 'x' }]) {
      const update = withTenant(t.app, a.orgId, (trx) => trx.updateTable('agent_call').set(change).where('id', '=', id).execute());
      await assert.rejects(update, /has its raw output recorded/, JSON.stringify(change));
    }
    // Columns that aren't evidence can still be filled in, e.g. the usage.
    await withTenant(t.app, a.orgId, (trx) => trx.updateTable('agent_call').set({ latency_ms: 12 }).where('id', '=', id).execute());
  } finally {
    await t.drop();
  }
});

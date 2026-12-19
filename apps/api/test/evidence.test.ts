// The approval card's evidence (E12-T2) on the seeded demo tenant: case 01 is
// matched and decided the way case.match / case.decide do it (needs_approval).
//
// - GET /api/cases/:caseId/evidence: the checks of the latest run, every
//   source with its formatRef label, the invoice and delivery note, the
//   amount and the limit sourced;
// - GET /api/documents/:documentId/content: the permission check runs before
//   storage (seeded documents have no stored object: 404 no_content);
// - another company's owner, an unknown id and another organization's user
//   get nothing: 404 (403 for an org they're not a member of).
// Needs Postgres (SKIP_WITHOUT_DB).

import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { decide, matchInvoice } from '../../../packages/domain/src/ap.js';
import { formatRef } from '../../../packages/domain/src/sources.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { loadMatchInputs } from '../../../packages/db/src/repositories/matchInputs.js';
import { withAdmin, withTenant } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import type { CaseEvidence } from '../src/routes/evidence.js';
import { createApiTest, Jar, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, type ApiTest, type OrgSeed } from './helpers.js';

const OWNER = 'vlasnik@plavasolja.example';

describe('approval card evidence', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let demo!: DemoTenant;
  let caseId!: string;
  let other!: OrgSeed & { documentId: string };

  let n = 1;
  const jars = new Map<string, Jar>();
  const get = async (email: string, path: string, orgId = demo.orgId) => {
    let jar = jars.get(email);
    if (!jar) {
      jar = await signInWithMagicLink(api, email, `198.51.100.${n++}`);
      jars.set(email, jar);
    }
    return send(api.app, path, { jar, headers: { 'x-org-id': orgId } });
  };

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    demo = await seedDemo(api.t.app, api.t.admin);
    caseId = demo.caseIds.get('01')!;
    await withTenant(api.t.app, demo.orgId, async (trx) => {
      const m = await loadMatchInputs(trx, caseId);
      assert.ok(m);
      const checks = matchInvoice(m);
      const decision = decide({ id: caseId, invoice: m.invoice.doc, note: m.receipt.doc, errors: [], checks }, m.policy);
      assert.equal(decision, 'needs_approval');
      const runId = randomUUID();
      await trx
        .insertInto('check_result')
        .values(
          checks.map((x, ordinal) => ({
            org_id: demo.orgId,
            case_id: caseId,
            case_version: 1,
            match_run_id: runId,
            ordinal,
            name: x.name,
            ok: x.ok,
            blocking: x.blocking,
            detail: x.detail,
            impact: x.impactRsd,
            sources: toJsonb(x.sources),
            policy_version: m.policyVersion,
          }))
        )
        .execute();
      await trx
        .insertInto('decision_log')
        .values({
          org_id: demo.orgId,
          case_id: caseId,
          case_version: 1,
          match_run_id: runId,
          decision: 'needs_approval',
          reasons: ['amount above the approval limit'],
          policy: toJsonb(m.policy),
          policy_version: m.policyVersion,
          amount: m.invoice.doc.totalAmount.value,
          input_hash: createHash('sha256').update(caseId).digest('hex'),
          code_version: 'test',
        })
        .execute();
      await trx.updateTable('ap_case').set({ state: 'needs_approval' }).where('id', '=', caseId).execute();
    });

    // Another company of the demo org, with its own owner and document.
    other = await withAdmin(api.t.admin, async (trx) => {
      const { id: companyId } = await trx.insertInto('company').values({ org_id: demo.orgId, name: 'Pekara Zora d.o.o.', pib: '100000029', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      const { id: locationId } = await trx.insertInto('location').values({ org_id: demo.orgId, company_id: companyId, name: 'Pekara Zora' }).returning('id').executeTakeFirstOrThrow();
      const sha256 = createHash('sha256').update('zora').digest('hex');
      const { id: documentId } = await trx
        .insertInto('document')
        .values({ org_id: demo.orgId, company_id: companyId, kind: 'invoice', channel: 'upload', sha256, storage_key: `org/${demo.orgId}/doc/${sha256}`, size_bytes: 4n, media_type: 'application/pdf' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { orgId: demo.orgId, companyId, locationId, documentId };
    });
    await seedUser(api.t, 'vlasnica@zora.example', 'Vlasnica Zore', other, { scope: 'company', role: 'client_owner' });
  });
  after(async () => {
    await api?.drop();
  });

  test('the owner gets the checks with their sources, the documents and the sourced figures', async () => {
    const res = await get(OWNER, `/api/cases/${caseId}/evidence`);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const e = (await res.json()) as CaseEvidence;

    assert.equal(e.caseId, caseId);
    assert.equal(e.state, 'needs_approval');
    assert.equal(e.version, 1);
    assert.equal(e.invoiceNo, 'F-ZP-2026-01184');
    assert.ok(e.supplier);
    assert.equal(e.amount?.para, '8902400');
    assert.ok(e.amount!.sources.some((s) => s.documentId && s.quote), 'the amount cites the printed total');
    assert.ok(e.dueDate && e.dueDate.sources.length >= 1);
    assert.equal(e.decision?.decision, 'needs_approval');
    assert.deepEqual(e.decision!.reasons, ['amount above the approval limit']);
    assert.equal(e.decision!.limit?.para, '5000000');
    assert.equal(e.decision!.limit!.sources[0]?.locator.kind, 'row');

    assert.ok(e.checks.length > 0);
    for (const c of e.checks) {
      assert.ok(c.sources.length > 0, `check ${c.name} has sources`);
      for (const s of c.sources) {
        assert.equal(s.label, formatRef(s.ref));
        assert.equal(s.documentId, s.ref.documentId ?? null);
        assert.equal(s.quote, s.ref.quote ?? null);
      }
    }
    // Checks cite the stored document as a whole (matchInputs documentRef, line 0);
    // the printed quotes are on the amount and due date above.
    assert.ok(e.checks.some((c) => c.sources.some((s) => s.documentId)), 'some check cites a stored document');

    const docs = demo.documents.get('01')!;
    assert.deepEqual(
      e.documents.map((d) => [d.id, d.kind]),
      [
        [docs.invoice, 'invoice'],
        [docs.note, 'delivery_note'],
      ]
    );
  });

  test('a viewer may see the evidence too (case.view)', async () => {
    await seedUser(api.t, 'pregled@plavasolja.example', 'Pregled', { orgId: demo.orgId, companyId: demo.companyId, locationId: demo.locationId }, { scope: 'company', role: 'client_viewer' });
    assert.equal((await get('pregled@plavasolja.example', `/api/cases/${caseId}/evidence`)).status, 200);
  });

  test('a document is opened only after the permission check', async () => {
    // Seeded documents have no stored object: the check passed, there is nothing to stream.
    const own = await get(OWNER, `/api/documents/${demo.documents.get('01')!.invoice}/content`);
    assert.equal(own.status, 404);
    assert.deepEqual(await own.json(), { error: 'no_content' });
  });

  test("another company's owner gets 404 for the case and its documents", async () => {
    const zora = 'vlasnica@zora.example';
    for (const path of [`/api/cases/${caseId}/evidence`, `/api/documents/${demo.documents.get('01')!.invoice}/content`, `/api/documents/${demo.documents.get('01')!.note}/content`]) {
      const res = await get(zora, path);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { error: 'not_found' });
    }
    // And the demo owner gets 404 for that company's document.
    const res = await get(OWNER, `/api/documents/${other.documentId}/content`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not_found' });
  });

  test('unknown or malformed ids are 404; without a session 401', async () => {
    for (const path of [`/api/cases/${randomUUID()}/evidence`, '/api/cases/not-a-uuid/evidence', `/api/documents/${randomUUID()}/content`, '/api/documents/x/content']) {
      assert.equal((await get(OWNER, path)).status, 404, path);
    }
    assert.equal((await send(api.app, `/api/cases/${caseId}/evidence`)).status, 401);
  });

  test('a user of another organization gets nothing from the demo org', async () => {
    const outsider = await withAdmin(api.t.admin, async (trx) => {
      const { id: orgId } = await trx.insertInto('organization').values({ name: 'Druga agencija', kind: 'agency' }).returning('id').executeTakeFirstOrThrow();
      const { id: companyId } = await trx.insertInto('company').values({ org_id: orgId, name: 'Drugi kafe', pib: '100000036', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      const { id: locationId } = await trx.insertInto('location').values({ org_id: orgId, company_id: companyId, name: 'Drugi kafe' }).returning('id').executeTakeFirstOrThrow();
      return { orgId, companyId, locationId };
    });
    await seedUser(api.t, 'drugi@kafe.example', 'Drugi vlasnik', outsider, { scope: 'company', role: 'client_owner' });
    // Their own org: row-level security hides the demo's rows.
    for (const path of [`/api/cases/${caseId}/evidence`, `/api/documents/${demo.documents.get('01')!.invoice}/content`]) {
      assert.equal((await get('drugi@kafe.example', path, outsider.orgId)).status, 404, path);
      assert.equal((await get('drugi@kafe.example', path)).status, 403, `${path} in the demo org`);
    }
  });
});

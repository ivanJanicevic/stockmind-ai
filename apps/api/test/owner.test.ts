// GET /api/owner/home (E12-T1) on the seeded demo tenant. The demo's cases are
// matched and decided the way case.match / case.decide do it (domain
// matchInvoice and decide, rows written in the tenant), which gives the README
// decision table: 01 needs approval, 03/04/05/07/08 held, 06 ready.
//
// - the owner sees the demo's counts and totals, every figure with sources;
// - a held case shows its hold_explanation and its failed checks (name,
//   detail, sourced impact);
// - an owner with 2 companies sees exactly those 2; another company's owner
//   sees none of them, and asking for a company outside the scope is 404;
// - a viewer sees the same screen read-only (canDecide false).

import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { decide, matchInvoice } from '../../../packages/domain/src/ap.js';
import { minor } from '../../../packages/domain/src/money.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { loadMatchInputs } from '../../../packages/db/src/repositories/matchInputs.js';
import { withAdmin, withTenant } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import type { OwnerCaseDetail, OwnerHome } from '../src/routes/owner.js';
import { createApiTest, Jar, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, type ApiTest, type OrgSeed } from './helpers.js';

const DECISIONS: Record<string, string> = { '01': 'needs_approval', '03': 'held', '04': 'held', '05': 'held', '06': 'ready', '07': 'held', '08': 'held' };
const FAILED: Record<string, string[]> = {
  '03': ['expired MD-MB-1000'],
  '04': ['price OPT-CC-025'],
  '05': ['quantity ZP-ESP-1000'],
  '07': ['quantity OPT-SP-025'],
  '08': ['quantity HS-JL-050'],
};
const EXPLANATION = 'Dobavljač je naplatio Coca-Colu više od dogovorene cene, zato faktura čeka.';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// case.match + case.decide for every demo case, without the job queue.
// explanations: the hold_explanation text stored per case ref.
async function decideDemo(api: ApiTest, demo: DemoTenant, explanations: Record<string, string> = { '04': EXPLANATION }): Promise<void> {
  await withTenant(api.t.app, demo.orgId, async (trx) => {
    for (const [ref, caseId] of demo.caseIds) {
      const m = await loadMatchInputs(trx, caseId);
      assert.ok(m, `case ${ref} has its inputs`);
      const checks = matchInvoice(m);
      const decision = decide({ id: caseId, invoice: m.invoice.doc, note: m.receipt.doc, errors: [], checks }, m.policy);
      assert.equal(decision, DECISIONS[ref], `case ${ref}`);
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
          decision: decision as 'held' | 'needs_approval' | 'ready',
          reasons: [],
          policy: toJsonb(m.policy),
          policy_version: m.policyVersion,
          amount: m.invoice.doc.totalAmount.value,
          input_hash: sha(caseId),
          code_version: 'test',
        })
        .execute();
      await trx.updateTable('ap_case').set({ state: decision as 'held' | 'needs_approval' | 'ready' }).where('id', '=', caseId).execute();
      // By default only 04 has an explanation; the others fall back to their failed checks.
      const text = explanations[ref];
      if (text !== undefined) {
        const { id: callId } = await trx
          .insertInto('agent_call')
          .values({
            org_id: demo.orgId,
            company_id: demo.companyId,
            task: 'explain_hold',
            subject_type: 'ap_case',
            subject_id: caseId,
            subject_version: 1,
            prompt_version: 'test',
            provider: 'test',
            model: 'test',
            input_hash: sha(`explain ${caseId}`),
            idempotency_key: `explain_hold:${caseId}:1`,
            status: 'succeeded',
            output_storage_key: `test/agent-output/${caseId}`,
            output_storage_version: 'test-v1',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const cited = checks.filter((x) => !x.ok && x.blocking);
        await trx
          .insertInto('hold_explanation')
          .values({
            org_id: demo.orgId,
            case_id: caseId,
            case_version: 1,
            match_run_id: runId,
            text,
            checks: cited.map((x) => x.name),
            sources: toJsonb(cited.flatMap((x) => x.sources)),
            agent_call_id: callId,
          })
          .execute();
      }
    }
  });
}

// Another company of the demo org with one case waiting for approval.
async function otherCompany(api: ApiTest, demo: DemoTenant, name: string, pib: string, amount: bigint): Promise<OrgSeed & { caseId: string }> {
  return withAdmin(api.t.admin, async (trx) => {
    const { id: companyId } = await trx.insertInto('company').values({ org_id: demo.orgId, name, pib, vat_payer: true }).returning('id').executeTakeFirstOrThrow();
    const { id: locationId } = await trx.insertInto('location').values({ org_id: demo.orgId, company_id: companyId, name }).returning('id').executeTakeFirstOrThrow();
    const { id: caseId } = await trx
      .insertInto('ap_case')
      .values({ org_id: demo.orgId, company_id: companyId, case_ref: 'X1', match_type: 'no_match_manual', state: 'needs_approval', amount: minor(amount), invoice_no: 'X-1', due_date: '2026-12-30' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { orgId: demo.orgId, companyId, locationId, caseId };
  });
}

describe('GET /api/owner/home', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let demo!: DemoTenant;
  let second!: OrgSeed & { caseId: string };
  let third!: OrgSeed & { caseId: string };

  // One sign-in per user.
  const jars = new Map<string, Jar>();
  const home = async (email: string, ip: string, query = '') => {
    let jar = jars.get(email);
    if (!jar) {
      jar = await signInWithMagicLink(api, email, ip);
      jars.set(email, jar);
    }
    return send(api.app, `/api/owner/home${query}`, { jar, headers: { 'x-org-id': demo.orgId } });
  };
  const refs = (cases: { caseRef: string | null }[]) => cases.map((c) => c.caseRef).sort();

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    demo = await seedDemo(api.t.app, api.t.admin);
    await decideDemo(api, demo);
    second = await otherCompany(api, demo, 'Bar Sunce d.o.o.', '100000029', 7_000_000n);
    third = await otherCompany(api, demo, 'Pekara Zora d.o.o.', '100000045', 8_000_000n);
  });
  after(async () => {
    await api?.drop();
  });

  test('without X-Org-Id: 400; without a session: 401', async () => {
    assert.equal((await send(api.app, '/api/owner/home')).status, 401);
    await home('vlasnik@plavasolja.example', '203.0.113.60');
    assert.equal((await send(api.app, '/api/owner/home', { jar: jars.get('vlasnik@plavasolja.example') })).status, 400);
  });

  test("the demo owner: the demo's needs_approval, held and ready counts, each figure sourced", async () => {
    const res = await home('vlasnik@plavasolja.example', '203.0.113.61');
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const h = (await res.json()) as OwnerHome;

    assert.deepEqual(h.companies.map((c) => [c.id, c.canDecide]), [[demo.companyId, true]]);
    assert.deepEqual(refs(h.waiting), ['01']);
    assert.deepEqual(refs(h.held), ['03', '04', '05', '07', '08']);
    assert.deepEqual(refs(h.upcoming), ['06']);
    assert.equal(h.summary.needsApproval.count, 1);
    assert.equal(h.summary.held.count, 5);
    assert.equal(h.summary.readyToPay.count, 1);
    assert.equal(h.summary.inPayment.count, 0);

    // Totals are the sums of the listed amounts and cite the summed cases.
    const sum = (cases: { amount: { para: string } | null }[]) => cases.reduce((s, c) => s + BigInt(c.amount?.para ?? '0'), 0n).toString();
    assert.equal(h.summary.needsApproval.para, sum(h.waiting));
    assert.equal(h.summary.held.para, sum(h.held));
    assert.equal(h.summary.readyToPay.para, sum(h.upcoming));
    assert.deepEqual(
      h.summary.held.sources.map((s) => (s.locator.kind === 'row' ? s.locator.id : '')).sort(),
      h.held.map((c) => c.caseId).sort()
    );

    for (const c of [...h.waiting, ...h.held, ...h.upcoming]) {
      assert.ok(c.amount, `case ${c.caseRef} has an amount`);
      assert.deepEqual(c.amount.sources[0], { locator: { kind: 'row', table: 'ap_case', id: c.caseId, version: 1 } });
      const printed = c.amount.sources[1];
      assert.ok(printed?.documentId && printed.quote, `case ${c.caseRef}: the amount cites the printed total`);
      assert.ok(c.dueDate && c.dueDate.sources.length >= 1, `case ${c.caseRef} has a sourced due date`);
      assert.ok(c.supplier, `case ${c.caseRef} names its supplier`);
    }

    // 01 needs approval because it's above the 50.000,00 RSD limit of its decision's policy.
    const reason = h.waiting[0]?.reason;
    assert.equal(reason?.kind, 'above_limit');
    assert.ok(reason?.kind === 'above_limit');
    assert.equal(reason.limit.para, '5000000');
    assert.equal(reason.limit.sources[0]?.locator.kind, 'row');
    assert.equal(h.waiting[0]?.canDecide, true);
  });

  test('a held case shows its explanation and its failed checks, each sourced', async () => {
    const h = (await (await home('vlasnik@plavasolja.example', '203.0.113.62')).json()) as OwnerHome;
    for (const c of h.held) {
      const ref = c.caseRef ?? '';
      assert.deepEqual(
        c.failedChecks.map((f) => f.name),
        FAILED[ref],
        `case ${ref}`
      );
      for (const f of c.failedChecks) {
        assert.ok(f.detail, `case ${ref}: ${f.name} has its detail`);
        assert.equal(f.sources[0]?.locator.kind, 'row');
        assert.ok(f.sources.length > 1, `case ${ref}: ${f.name} cites its documents`);
        assert.deepEqual(f.impact.sources, [f.sources[0]]);
      }
      if (ref === '04') {
        assert.equal(c.explanation?.text, EXPLANATION);
        assert.deepEqual(c.explanation?.checks, ['price OPT-CC-025']);
        assert.equal(c.explanation?.sources[0]?.locator.kind, 'row');
        assert.ok((c.explanation?.sources.length ?? 0) > 1, 'the explanation cites the failed checks');
      } else {
        assert.equal(c.explanation, null, `case ${ref} has no explanation`);
      }
      assert.equal(c.claimSentAt, null);
    }
  });

  test('an owner with 2 companies sees exactly those 2; another owner sees only theirs', async () => {
    await withAdmin(api.t.admin, (trx) =>
      trx.insertInto('company_membership').values({ org_id: demo.orgId, company_id: second.companyId, user_id: demo.ownerId, role: 'client_owner' }).execute()
    );
    const both = (await (await home('vlasnik@plavasolja.example', '203.0.113.63')).json()) as OwnerHome;
    assert.deepEqual(both.companies.map((c) => c.id).sort(), [demo.companyId, second.companyId].sort());
    assert.deepEqual(refs(both.waiting), ['01', 'X1']);
    assert.ok(!both.waiting.some((c) => c.caseId === third.caseId));
    assert.equal(both.summary.needsApproval.count, 2);
    // One list for both companies, sorted by due date.
    const dues = both.waiting.map((c) => c.dueDate?.value ?? '');
    assert.deepEqual(dues, [...dues].sort());

    // Narrowed to one company: only that one; a company outside the scope is 404.
    const narrowed = (await (await home('vlasnik@plavasolja.example', '203.0.113.64', `?companyId=${second.companyId}`)).json()) as OwnerHome;
    assert.deepEqual(refs(narrowed.waiting), ['X1']);
    assert.deepEqual(refs(narrowed.held), []);
    assert.equal((await home('vlasnik@plavasolja.example', '203.0.113.65', `?companyId=${third.companyId}`)).status, 404);
    assert.equal((await home('vlasnik@plavasolja.example', '203.0.113.65', '?companyId=not-a-uuid')).status, 404);

    await seedUser(api.t, 'vlasnica@zora.example', 'Vlasnica Zore', third, { scope: 'company', role: 'client_owner' });
    const other = (await (await home('vlasnica@zora.example', '203.0.113.66')).json()) as OwnerHome;
    assert.deepEqual(other.companies.map((c) => c.id), [third.companyId]);
    assert.deepEqual(other.waiting.map((c) => c.caseId), [third.caseId]);
    assert.deepEqual([other.held, other.upcoming], [[], []]);
  });

  test('a user of another organization gets 403 for the demo org', async () => {
    const outsiderOrg = await withAdmin(api.t.admin, async (trx) => {
      const { id: orgId } = await trx.insertInto('organization').values({ name: 'Druga agencija', kind: 'agency' }).returning('id').executeTakeFirstOrThrow();
      const { id: companyId } = await trx.insertInto('company').values({ org_id: orgId, name: 'Drugi kafe', pib: '100000036', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      const { id: locationId } = await trx.insertInto('location').values({ org_id: orgId, company_id: companyId, name: 'Drugi kafe' }).returning('id').executeTakeFirstOrThrow();
      return { orgId, companyId, locationId };
    });
    await seedUser(api.t, 'drugi@kafe.example', 'Drugi vlasnik', outsiderOrg, { scope: 'company', role: 'client_owner' });
    assert.equal((await home('drugi@kafe.example', '203.0.113.67')).status, 403);
  });

  test('a viewer sees the same screen, read-only', async () => {
    const demoOrg: OrgSeed = { orgId: demo.orgId, companyId: demo.companyId, locationId: demo.locationId };
    await seedUser(api.t, 'pregled@plavasolja.example', 'Pregled', demoOrg, { scope: 'company', role: 'client_viewer' });
    const res = await home('pregled@plavasolja.example', '203.0.113.68');
    assert.equal(res.status, 200);
    const h = (await res.json()) as OwnerHome;
    assert.deepEqual(h.companies.map((c) => [c.id, c.canDecide]), [[demo.companyId, false]]);
    assert.deepEqual([refs(h.waiting), refs(h.held), refs(h.upcoming)], [['01'], ['03', '04', '05', '07', '08'], ['06']]);
    assert.ok([...h.waiting, ...h.held, ...h.upcoming].every((c) => !c.canDecide));
  });

  test('a receiver has no company to view: an empty home', async () => {
    const res = await home('sank@plavasolja.example', '203.0.113.69');
    assert.equal(res.status, 200);
    const h = (await res.json()) as OwnerHome;
    assert.deepEqual([h.companies, h.waiting, h.held, h.upcoming, h.summary.needsApproval.count], [[], [], [], [], 0]);
  });
});

// GET /api/owner/cases/:caseId (E12-T5): the owner's held-case view.
//
// - a held case: the explanation, the failed checks with their sources, and
//   the claim the bookkeeper sent;
// - an explanation with a figure that is not in the failed checks (crafted
//   agent output stored behind the guard's back) is never shown;
// - a case that isn't held has no explanation, checks or claim;
// - another company's owner, a receiver, an unknown or malformed id: 404; a
//   user of another organization: 403.
describe('GET /api/owner/cases/:caseId', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let demo!: DemoTenant;
  let other!: OrgSeed & { caseId: string };
  const CRAFTED = 'Faktura je veća za 12.345,67 od dogovorenog iznosa.';
  const SENT_AT = new Date('2026-12-03T09:00:00.000Z');

  const jars = new Map<string, Jar>();
  const jarOf = async (email: string, ip: string) => {
    let jar = jars.get(email);
    if (!jar) {
      jar = await signInWithMagicLink(api, email, ip);
      jars.set(email, jar);
    }
    return jar;
  };
  const view = async (email: string, ip: string, caseId: string) => send(api.app, `/api/owner/cases/${caseId}`, { jar: await jarOf(email, ip), headers: { 'x-org-id': demo.orgId } });
  const caseOf = (ref: string) => demo.caseIds.get(ref)!;

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    demo = await seedDemo(api.t.app, api.t.admin);
    await decideDemo(api, demo, { '04': EXPLANATION, '05': CRAFTED });
    other = await otherCompany(api, demo, 'Pekara Zora d.o.o.', '100000045', 8_000_000n);
    await withTenant(api.t.app, demo.orgId, (trx) =>
      trx
        .insertInto('claim')
        .values({
          org_id: demo.orgId,
          case_id: caseOf('04'),
          case_version: 1,
          status: 'sent',
          to_email: 'prodaja@dobavljac.example',
          subject: 'Reklamacija',
          body: 'Reklamacija',
          sent_by: demo.ownerId,
          sent_at: SENT_AT,
        })
        .execute()
    );
  });
  after(async () => {
    await api?.drop();
  });

  test('a held case: the explanation, the sourced failed checks and the sent claim', async () => {
    const res = await view('vlasnik@plavasolja.example', '203.0.113.80', caseOf('04'));
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const d = (await res.json()) as OwnerCaseDetail;
    assert.equal(d.caseId, caseOf('04'));
    assert.equal(d.state, 'held');
    assert.ok(d.companyName);
    assert.equal(d.canDecide, true);
    assert.equal(d.explanation?.text, EXPLANATION);
    assert.deepEqual(
      d.failedChecks.map((f) => f.name),
      FAILED['04']
    );
    assert.ok(d.failedChecks.every((f) => f.detail && f.sources.length > 1));
    assert.equal(d.claim?.status, 'sent');
    assert.equal(d.claim?.sentAt, SENT_AT.toISOString());
    assert.equal(d.claim?.sources[0]?.locator.kind, 'row');
    assert.equal(d.claimSentAt, SENT_AT.toISOString());
    assert.ok(d.amount && d.amount.sources.length > 1, 'the amount cites the printed total');
  });

  test('an explanation with a figure not in the failed checks is never shown', async () => {
    const d = (await (await view('vlasnik@plavasolja.example', '203.0.113.81', caseOf('05'))).json()) as OwnerCaseDetail;
    assert.equal(d.explanation, null);
    assert.deepEqual(
      d.failedChecks.map((f) => f.name),
      FAILED['05']
    );
    assert.equal(d.claim, null);
    // Nor on the home screen.
    const jar = await jarOf('vlasnik@plavasolja.example', '203.0.113.81');
    const h = (await (await send(api.app, '/api/owner/home', { jar, headers: { 'x-org-id': demo.orgId } })).json()) as OwnerHome;
    assert.equal(h.held.find((c) => c.caseRef === '05')?.explanation, null);
    assert.equal(h.held.find((c) => c.caseRef === '04')?.explanation?.text, EXPLANATION);
  });

  test("a case that isn't held has no explanation, checks or claim", async () => {
    const d = (await (await view('vlasnik@plavasolja.example', '203.0.113.82', caseOf('06'))).json()) as OwnerCaseDetail;
    assert.equal(d.state, 'ready');
    assert.deepEqual([d.explanation, d.failedChecks, d.claim], [null, [], null]);
  });

  test('scope: another company, an unknown or malformed id are 404; another org is 403', async () => {
    assert.equal((await send(api.app, `/api/owner/cases/${caseOf('04')}`)).status, 401);
    assert.equal((await view('vlasnik@plavasolja.example', '203.0.113.83', other.caseId)).status, 404);
    assert.equal((await view('vlasnik@plavasolja.example', '203.0.113.83', randomUUID())).status, 404);
    assert.equal((await view('vlasnik@plavasolja.example', '203.0.113.83', 'not-a-uuid')).status, 404);

    await seedUser(api.t, 'vlasnica@zora.example', 'Vlasnica Zore', other, { scope: 'company', role: 'client_owner' });
    assert.equal((await view('vlasnica@zora.example', '203.0.113.84', caseOf('04'))).status, 404);
    assert.equal((await view('vlasnica@zora.example', '203.0.113.84', other.caseId)).status, 200);

    const outsiderOrg = await withAdmin(api.t.admin, async (trx) => {
      const { id: orgId } = await trx.insertInto('organization').values({ name: 'Druga agencija', kind: 'agency' }).returning('id').executeTakeFirstOrThrow();
      const { id: companyId } = await trx.insertInto('company').values({ org_id: orgId, name: 'Drugi kafe', pib: '100000036', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      const { id: locationId } = await trx.insertInto('location').values({ org_id: orgId, company_id: companyId, name: 'Drugi kafe' }).returning('id').executeTakeFirstOrThrow();
      return { orgId, companyId, locationId };
    });
    await seedUser(api.t, 'drugi@kafe.example', 'Drugi vlasnik', outsiderOrg, { scope: 'company', role: 'client_owner' });
    assert.equal((await view('drugi@kafe.example', '203.0.113.85', caseOf('04'))).status, 403);
  });

  test('a viewer may open it read-only; a receiver may not', async () => {
    const demoOrg: OrgSeed = { orgId: demo.orgId, companyId: demo.companyId, locationId: demo.locationId };
    await seedUser(api.t, 'pregled@plavasolja.example', 'Pregled', demoOrg, { scope: 'company', role: 'client_viewer' });
    const res = await view('pregled@plavasolja.example', '203.0.113.86', caseOf('04'));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as OwnerCaseDetail).canDecide, false);
    assert.equal((await view('sank@plavasolja.example', '203.0.113.87', caseOf('04'))).status, 404);
  });
});

// Approvals with identity (E04-T4) on the seeded demo tenant: the worker
// matches and decides the demo cases (F-ZP-2026-01184 needs_approval,
// F-MD-2026-55302 ready, F-MD-2026-55271 held, …), and the owner decides
// through POST /api/cases/:caseId/approvals. An approval is released by
// case.decide; a rejection holds the case at once. Held cases and stale
// versions are refused with nothing written; viewers and bookkeepers get 403;
// above 2× the approval limit the session must be re-confirmed (step-up).
// Needs Postgres (SKIP_WITHOUT_DB).

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';

import { adminUrl, appUrl } from '../../../packages/db/src/client.js';
import { updateCompanyPolicy } from '../../../packages/db/src/repositories/policy.js';
import { withAdmin, withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { urlFor } from '../../../packages/db/test/helpers.js';
import { DEFAULT_POLICY } from '../../../packages/domain/src/ap.js';
import { toMinor } from '../../../packages/domain/src/money.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { matchCase, newMatchRun } from '../../worker/src/ap/cases.js';
import { policyChanged } from '../../worker/src/ap/events.js';
import { installBoss, startBoss, stopBoss } from '../../worker/src/boss.js';
import { JOBS, startWorker } from '../../worker/src/index.js';
import type { PendingApproval } from '../src/routes/approvals.js';
import { createApiTest, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, totp, type ApiTest, type Jar, type OrgSeed } from './helpers.js';

const NEEDS_APPROVAL = 'F-ZP-2026-01184'; // 89.024,00 RSD: above the 50.000 limit, below the 100.000 step-up
const READY = 'F-MD-2026-55302'; // 35.102,80 RSD
const HELD = 'F-MD-2026-55271';
const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];
const OWNER_EMAIL = 'vlasnik@plavasolja.example';
const UA = 'StockMind test browser';

interface CaseRow {
  id: string;
  invoice_no: string | null;
  state: string;
  version: number;
}

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

describe('approvals with identity', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, () => {
  let api!: ApiTest;
  let demo!: DemoTenant;
  let owner!: Jar;

  // A fresh address per auth request: the limiter counts per IP.
  let n = 1;
  const ip = () => `198.51.100.${n++}`;

  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(api.t.app, demo.orgId, fn);
  const byNo = async () => new Map((await tenant((trx) => trx.selectFrom('ap_case').select(['id', 'invoice_no', 'state', 'version']).execute())).map((c: CaseRow) => [c.invoice_no!, c]));
  const caseOf = async (invoiceNo: string) => (await byNo()).get(invoiceNo)!;
  const waitState = (invoiceNo: string, state: string) => waitFor(`${invoiceNo} to be ${state}`, async () => (await caseOf(invoiceNo)).state === state);
  const latestDecisionId = async (c: CaseRow) =>
    (await tenant((trx) => trx.selectFrom('decision_log').select('id').where('case_id', '=', c.id).where('case_version', '=', c.version).orderBy('decided_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirstOrThrow())).id;
  const approvals = (caseId: string) => tenant((trx) => trx.selectFrom('approval').selectAll().where('case_id', '=', caseId).execute());
  const auditOf = (caseId: string) => tenant((trx) => trx.selectFrom('audit_log').select(['action', 'actor_user_id', 'ip', 'user_agent', 'after']).where('entity_id', '=', caseId).orderBy('at').orderBy('id').execute());

  const decideOn = (caseId: string, jar: Jar, body: unknown) =>
    send(api.app, `/api/cases/${caseId}/approvals`, { method: 'POST', body, jar, headers: { 'x-org-id': demo.orgId, 'user-agent': UA } });
  const pending = async (jar: Jar) => {
    const res = await send(api.app, '/api/approvals/pending', { jar, headers: { 'x-org-id': demo.orgId } });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { approvals: PendingApproval[] }).approvals;
  };

  async function signInEnrolled(email: string): Promise<Jar> {
    const jar = await signInWithMagicLink(api, email, ip());
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: ip() });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar, ip: ip() });
    assert.equal(verified.status, 200, await verified.clone().text());
    return jar;
  }

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    await installBoss(urlFor(adminUrl(), api.t.name));
    demo = await seedDemo(api.t.app, api.t.admin); // with readings: the cases wait in matching
    await startBoss({ connectionString: urlFor(appUrl(), api.t.name), schedule: false });
    await startWorker(api.t.app, JOBS, { pollingIntervalSeconds: 0.5 });
    await tenant(async (trx) => {
      for (const id of demo.caseIds.values()) await matchCase.send(trx, newMatchRun(demo.orgId, id, 1));
    });
    await waitFor('every case to be decided', async () => [...(await byNo()).values()].every((c) => DECIDED.includes(c.state)));
    assert.equal((await caseOf(NEEDS_APPROVAL)).state, 'needs_approval');
    assert.equal((await caseOf(READY)).state, 'ready');
    assert.equal((await caseOf(HELD)).state, 'held');
    owner = await signInWithMagicLink(api, OWNER_EMAIL, ip());
  });
  after(async () => {
    await stopBoss();
    await api?.drop();
  });

  test('a viewer or a bookkeeper may not decide: 403, nothing written', async () => {
    const org: OrgSeed = { orgId: demo.orgId, companyId: demo.companyId, locationId: demo.locationId };
    await seedUser(api.t, 'pregled@plavasolja.example', 'Pregled', org, { scope: 'company', role: 'client_viewer' });
    const bookkeeperId = await seedUser(api.t, 'knjige@agencija.example', 'Knjigovođa', org, { scope: 'org', role: 'bookkeeper' });
    await withAdmin(api.t.admin, (trx) => trx.insertInto('company_assignment').values({ org_id: demo.orgId, company_id: demo.companyId, user_id: bookkeeperId }).execute());
    const viewer = await signInWithMagicLink(api, 'pregled@plavasolja.example', ip());
    const bookkeeper = await signInEnrolled('knjige@agencija.example');

    const c = await caseOf(NEEDS_APPROVAL);
    const body = { decision: 'approve', comment: '', version: c.version, decisionId: await latestDecisionId(c) };
    for (const jar of [viewer, bookkeeper]) {
      const res = await decideOn(c.id, jar, body);
      assert.equal(res.status, 403, await res.clone().text());
      assert.deepEqual(await res.json(), { error: 'forbidden' });
      assert.deepEqual(await pending(jar), [], 'nothing to approve for them');
    }
    assert.equal((await approvals(c.id)).length, 0);
    assert.equal((await caseOf(NEEDS_APPROVAL)).state, 'needs_approval');
  });

  test('GET /api/approvals/pending lists the owner’s needs_approval case, with what the card sends back', async () => {
    const c = await caseOf(NEEDS_APPROVAL);
    const list = await pending(owner);
    assert.deepEqual(
      list.map((p) => p.invoiceNo),
      [NEEDS_APPROVAL]
    );
    const [p] = list;
    assert.equal(p!.caseId, c.id);
    assert.equal(p!.version, c.version);
    assert.equal(p!.decisionId, await latestDecisionId(c));
    assert.equal(p!.amount, '8902400');
    assert.equal(p!.approvalLimit, '5000000');
    assert.equal(p!.stepUpRequired, false);
    assert.deepEqual(p!.reasons, ['amount above the approval limit']);
  });

  test('approving a held case is refused (409) and writes no approval row', async () => {
    const c = await caseOf(HELD);
    const res = await decideOn(c.id, owner, { decision: 'approve', comment: '', version: c.version, decisionId: await latestDecisionId(c) });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'case_held' });
    assert.equal((await approvals(c.id)).length, 0);
    assert.equal((await caseOf(HELD)).state, 'held');
    const refused = (await auditOf(c.id)).filter((a) => a.action === 'approval.refused');
    assert.equal(refused.length, 1);
    assert.equal(refused[0]!.actor_user_id, demo.ownerId);
  });

  test('a stale case version or decision is refused (409) and writes no approval row', async () => {
    const c = await caseOf(NEEDS_APPROVAL);
    const decisionId = await latestDecisionId(c);
    for (const body of [
      { decision: 'approve', comment: '', version: c.version + 1, decisionId },
      { decision: 'approve', comment: '', version: c.version, decisionId: randomUUID() },
    ]) {
      const res = await decideOn(c.id, owner, body);
      assert.equal(res.status, 409);
      assert.deepEqual(await res.json(), { error: 'case_changed' });
    }
    // A case below the limit (ready) needs no approval.
    const ready = await caseOf(READY);
    const notNeeded = await decideOn(ready.id, owner, { decision: 'approve', comment: '', version: ready.version, decisionId: await latestDecisionId(ready) });
    assert.equal(notNeeded.status, 409);
    assert.deepEqual(await notNeeded.json(), { error: 'not_awaiting_approval' });
    assert.equal((await approvals(c.id)).length + (await approvals(ready.id)).length, 0);
  });

  test('the owner approves a needs_approval case: an attributed approval row, audited, and the case becomes approved', async () => {
    const c = await caseOf(NEEDS_APPROVAL);
    const decisionId = await latestDecisionId(c);
    const res = await decideOn(c.id, owner, { decision: 'approve', comment: 'U redu', version: c.version, decisionId });
    assert.equal(res.status, 201, await res.clone().text());
    const body = (await res.json()) as { approvalId: string; caseState: string };
    assert.equal(body.caseState, 'needs_approval', 'case.decide releases it');
    await waitState(NEEDS_APPROVAL, 'approved');

    const [a, ...more] = await approvals(c.id);
    assert.equal(more.length, 0);
    assert.equal(a!.id, body.approvalId);
    assert.equal(a!.decision, 'approved');
    assert.equal(a!.user_id, demo.ownerId);
    assert.equal(a!.case_version, c.version);
    assert.equal(a!.amount, 8_902_400n);
    assert.equal(a!.decision_id, decisionId);
    assert.match(a!.input_hash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(a!.reason, 'U redu');
    assert.equal(a!.ip, '203.0.113.10');
    assert.equal(a!.user_agent, UA);
    assert.ok(a!.decided_at instanceof Date);

    const last = await tenant((trx) => trx.selectFrom('decision_log').select(['decision', 'decided_by']).where('case_id', '=', c.id).orderBy('decided_at', 'desc').limit(1).executeTakeFirstOrThrow());
    assert.deepEqual({ ...last }, { decision: 'approved', decided_by: demo.ownerId });
    const approve = (await auditOf(c.id)).find((x) => x.action === 'approval.approve');
    assert.ok(approve);
    assert.equal(approve.actor_user_id, demo.ownerId);
    assert.equal(approve.ip, '203.0.113.10');
    assert.equal(approve.user_agent, UA);
    assert.deepEqual(await pending(owner), [], 'nothing left to approve');
  });

  test('the approval row is immutable for the app role', async () => {
    const [a] = await approvals((await caseOf(NEEDS_APPROVAL)).id);
    assert.ok(a);
    await assert.rejects(
      tenant((trx) => trx.updateTable('approval').set({ reason: 'changed' }).where('id', '=', a.id).execute()),
      /permission denied/
    );
    await assert.rejects(
      tenant((trx) => trx.deleteFrom('approval').where('id', '=', a.id).execute()),
      /permission denied/
    );
  });

  test('above 2× the approval limit the session must be re-confirmed; a rejection needs a comment and holds the case', async () => {
    // Limit 10.000 RSD and every invoice needs approval: READY (35.102,80)
    // goes to needs_approval, above the 20.000 step-up threshold.
    await tenant(async (trx) => {
      const changed = await updateCompanyPolicy(trx, demo.companyId, { ...DEFAULT_POLICY, approvalLimitRsd: toMinor(10_000), approvalBelowLimit: true }, { userId: demo.ownerId });
      await policyChanged(trx, { orgId: demo.orgId, companyId: demo.companyId, policyVersion: changed.version });
    });
    await waitState(READY, 'needs_approval');
    const c = await caseOf(READY);
    const decisionId = await latestDecisionId(c);
    const card = (await pending(owner)).find((p) => p.caseId === c.id);
    assert.ok(card);
    assert.equal(card.decisionId, decisionId);
    assert.equal(card.stepUpRequired, true);

    // The owner signed in more than STEP_UP_MINUTES ago (no TOTP: the sign-in is the confirmation).
    const stale = new Date(Date.now() - 10 * 60_000);
    await api.authDb.updateTable('session').set({ created_at: stale }).where('user_id', '=', demo.ownerId).execute();
    const reject = { decision: 'reject', comment: 'Nismo naručili ovoliko', version: c.version, decisionId };
    const refused = await decideOn(c.id, owner, reject);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'step_up_required' });
    assert.equal((await approvals(c.id)).length, 0);
    assert.ok((await auditOf(c.id)).some((a) => a.action === 'approval.refused' && (a.after as { error?: string }).error === 'step_up_required'));

    // A fresh sign-in (magic link) is the step-up.
    const fresh = await signInWithMagicLink(api, OWNER_EMAIL, ip());
    const noComment = await decideOn(c.id, fresh, { ...reject, comment: ' ' });
    assert.equal(noComment.status, 400, 'a rejection needs a comment');
    const res = await decideOn(c.id, fresh, reject);
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(((await res.json()) as { caseState: string }).caseState, 'held');
    assert.equal((await caseOf(READY)).state, 'held');

    const [a] = await approvals(c.id);
    assert.equal(a!.decision, 'rejected');
    assert.equal(a!.reason, 'Nismo naručili ovoliko');
    assert.equal(a!.user_id, demo.ownerId);
    const actions = (await auditOf(c.id)).map((x) => x.action);
    assert.ok(actions.includes('approval.reject') && actions.includes('case.approval_rejected'), actions.join(', '));

    // Held now: a later approval is refused.
    const again = await decideOn(c.id, fresh, { decision: 'approve', comment: '', version: c.version, decisionId });
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'case_held' });
  });
});

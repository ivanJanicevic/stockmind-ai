// E10-T1 acceptance: the AP pipeline on the seeded demo tenant, end to end.
// The seed holds only the 14 documents and their text layers; a fake provider
// answers as the recorded clerks (test/ideal.ts), the real pairing (E10-T2:
// supplier PIB + delivery-note number, ap/pairing.ts) pairs the documents,
// and the test plays the café staff who confirm each receipt from its reading.
// Three pairs have their receipt confirmed before the invoice is read, four
// after, so both pairing paths run.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sql } from 'kysely';

import type { ClaimInput } from '../../../packages/agents/src/tasks/draft_claim.js';
import type { ExplainHoldInput } from '../../../packages/agents/src/tasks/explain_hold.js';
import type { DocumentInput } from '../../../packages/agents/src/tasks/shared.js';
import { DEFAULT_POLICY } from '../../../packages/domain/src/ap.js';
import type { InvoiceDoc, NoteDoc } from '../../../packages/domain/src/documents.js';
import type { Minor } from '../../../packages/domain/src/money.js';
import { toJsonb } from '../../../packages/db/src/codec.js';
import { confirmReceipt, createReceipt } from '../../../packages/db/src/import/ap.js';
import { insertExtraction } from '../../../packages/db/src/import/documents.js';
import { replayDecisions, updateCompanyPolicy } from '../../../packages/db/src/repositories/policy.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { idealInvoice, idealNote } from '../../../test/ideal.js';
import { matchCase, newMatchRun } from '../src/ap/cases.js';
import { draftClaimJob } from '../src/ap/claims.js';
import { approvalRecorded, documentReceived, policyChanged, priceListChanged, receiptConfirmed } from '../src/ap/events.js';
import { extractInvoiceJob, extractNoteJob } from '../src/ap/extract.js';
import { CODE_VERSION, configurePipeline, type Provider } from '../src/ap/seams.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { JOBS, startWorker } from '../src/index.js';
import { createBossDatabase, jobCount, jobState, SKIP_WITHOUT_DB, waitFor, type BossDatabase } from './helpers.js';

// The pinned decide() map of test/ap.test.ts ('payment decisions and human approval').
const PINNED = {
  'F-ZP-2026-01184': 'needs_approval',
  'F-MD-2026-55271': 'held',
  'F-OPT-2026-0931': 'held',
  'F-ZP-2026-01197': 'held',
  'F-MD-2026-55302': 'ready',
  'F-OPT-2026-0988': 'held',
  'F-HS-2026-0412': 'held',
};

const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];

let providerCalls = 0; // reading calls only

// The writing tasks of a hold (E10-T5): by default they fail closed like
// NO_PROVIDER, so the reading tests are unchanged; the claim tests set an answer.
type Writer = (task: 'draft_claim' | 'explain_hold', input: unknown) => unknown;
let writer: Writer | null = null;
let writerCalls = 0;
// Invoice numbers whose reading the fake Invoice Clerk gets wrong (a quote not on the invoice).
let misread = new Set<string>();

// The recorded clerk answers: what a perfect Invoice / Receiving Clerk returns.
const fakeProvider: Provider = async (task, input) => {
  if (task.name === 'draft_claim' || task.name === 'explain_hold') {
    writerCalls += 1;
    if (!writer) return { ok: false, callId: '', raw: '', error: { kind: 'provider_unavailable', retryable: false, detail: 'no writer in this test' } };
    const output = writer(task.name, input);
    return { ok: true, output: output as never, raw: JSON.stringify(output), callId: `fake-writer-${writerCalls}`, model: 'fake', usage: { inputTokens: 0, outputTokens: 0 }, costMicros: 0 };
  }
  providerCalls += 1;
  const { text } = input as DocumentInput;
  let output: InvoiceDoc | NoteDoc = task.name === 'extract_invoice' ? idealInvoice(text) : idealNote(text);
  if ('totalAmount' in output && misread.has(output.invoiceNumber.value)) output = { ...output, totalAmount: { ...output.totalAmount, quote: 'Za uplatu: nije pročitano' } };
  return { ok: true, output: output as never, raw: toJsonb(output), callId: `fake-${providerCalls}`, model: 'fake', usage: { inputTokens: 0, outputTokens: 0 }, costMicros: 0 };
};

// The staff confirm what the note's reading says arrived.
async function confirmNote(trx: Tx, demo: DemoTenant, noteDocumentId: string): Promise<string> {
  const e = await trx
    .selectFrom('extraction')
    .select('payload')
    .where('document_id', '=', noteDocumentId)
    .where('payload_kind', '=', 'delivery_note')
    .orderBy('created_at', 'desc')
    .executeTakeFirstOrThrow();
  const note = e.payload as NoteDoc;
  const supplier = await trx.selectFrom('supplier').select('id').where('company_id', '=', demo.companyId).where('pib', '=', note.supplierPib.value).executeTakeFirstOrThrow();
  const receiptId = await createReceipt(
    trx,
    { orgId: demo.orgId, companyId: demo.companyId },
    { locationId: demo.locationId, supplierId: supplier.id, note, noteDocumentId, itemIdsBySupplierCode: new Map(), createdBy: demo.receiverId }
  );
  await confirmReceipt(trx, receiptId, demo.receiverId);
  await receiptConfirmed(trx, { orgId: demo.orgId, receiptId });
  return receiptId;
}

interface Run {
  t: BossDatabase;
  demo: DemoTenant;
  tenant: <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>;
  cases: () => Promise<{ id: string; invoice_no: string | null; state: string; version: number; supplier_id: string | null; amount: Minor | null }[]>;
  count: (table: string) => Promise<number>;
  completed: (ids: (string | null)[]) => Promise<void>;
}

// The holds' explanation and claim jobs (sent with the decision) have all finished.
const writersDone = (t: BossDatabase) =>
  waitFor('the hold explanations and claims', async () => {
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from pgboss.job where name in ('case.explain_hold', 'case.draft_claim') and state::text in ('created', 'retry', 'active')`.execute(t.admin);
    return rows[0]?.n === 0;
  });

// Seeds the documents, starts the worker and runs every pair to a decision.
async function runDemo(t: BossDatabase): Promise<Run> {
  const demo = await seedDemo(t.app, t.admin, { readings: false });
  configurePipeline({
    provider: fakeProvider,
    // Object storage is covered by packages/db/test/storage.test.ts; here only the pipeline.
    storeOutput: async (orgId, callId, attempt) => ({ key: `org/${orgId}/agent_call/${callId}/${attempt}`, version: 'v1' }),
  });
  await startBoss({ connectionString: t.appUrl, schedule: false });
  await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });

  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
  const cases = () => tenant((trx) => trx.selectFrom('ap_case').select(['id', 'invoice_no', 'state', 'version', 'supplier_id', 'amount']).orderBy('id').execute());
  const count = (table: string) => tenant(async (trx) => (await sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(trx)).rows[0]?.n ?? 0);
  const completed = (ids: (string | null)[]) =>
    waitFor('the jobs to complete', async () => (await Promise.all(ids.map(async (id) => id === null || (await jobState(t.admin, id))?.state === 'completed'))).every(Boolean));

  const pairs = [...demo.documents.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, d]) => d);
  const receiptFirst = pairs.slice(0, 3);
  const invoiceFirst = pairs.slice(3);

  await tenant(async (trx) => {
    for (const d of pairs) await documentReceived(trx, { orgId: demo.orgId, documentId: d.note });
  });
  await waitFor('the notes to be read', async () => (await count('extraction')) === pairs.length);
  await tenant(async (trx) => {
    for (const d of receiptFirst) await confirmNote(trx, demo, d.note);
  });
  await waitFor('cases awaiting their invoice', async () => (await cases()).filter((c) => c.state === 'awaiting_invoice').length === receiptFirst.length);

  await tenant(async (trx) => {
    for (const d of pairs) await documentReceived(trx, { orgId: demo.orgId, documentId: d.invoice });
  });
  await waitFor('invoices paired or waiting for their receipt', async () => {
    const all = await cases();
    return all.length === pairs.length && all.filter((c) => c.state === 'awaiting_receipt').length === invoiceFirst.length && all.filter((c) => DECIDED.includes(c.state)).length === receiptFirst.length;
  });
  await tenant(async (trx) => {
    for (const d of invoiceFirst) await confirmNote(trx, demo, d.note);
  });
  await waitFor('every case to be decided', async () => (await cases()).every((c) => DECIDED.includes(c.state)));
  await writersDone(t);
  return { t, demo, tenant, cases, count, completed };
}

const decisions = async (run: Run) => Object.fromEntries((await run.cases()).map((c) => [c.invoice_no, c.state]));

test('the demo pairs go through reading, pairing, match and decide to the pinned decisions', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    providerCalls = 0;
    const run = await runDemo(t);
    assert.deepEqual(await decisions(run), PINNED);

    // One provider call and one verified reading per document.
    assert.equal(providerCalls, 14);
    const calls = await run.tenant((trx) => trx.selectFrom('agent_call').select(['status', 'attempts', 'subject_type']).where('subject_type', '=', 'document').execute());
    assert.equal(calls.length, 14);
    assert.ok(calls.every((c) => c.status === 'succeeded' && c.attempts === 1 && c.subject_type === 'document'));
    const extractions = await run.tenant((trx) => trx.selectFrom('extraction').select(['method', 'status']).execute());
    assert.equal(extractions.length, 14);
    assert.ok(extractions.every((e) => e.method === 'llm' && e.status === 'verified'));

    // One match run and one decision per case, replayable.
    const log = await run.tenant((trx) => trx.selectFrom('decision_log').selectAll().execute());
    assert.equal(log.length, 7);
    for (const d of log) {
      assert.match(d.input_hash, /^[0-9a-f]{64}$/);
      assert.equal(d.code_version, CODE_VERSION);
      assert.equal(d.policy_version, 1);
      assert.equal(d.policy.approvalLimitRsd, 5_000_000n);
      assert.equal(d.decided_by, null);
      assert.ok(d.match_run_id);
    }
    const runs = await run.tenant((trx) => trx.selectFrom('check_result').select(['case_id', 'match_run_id', 'policy_version']).execute());
    assert.equal(new Set(runs.map((r) => r.match_run_id)).size, 7);
    assert.ok(runs.every((r) => r.policy_version === 1));
    const held = log.filter((d) => d.decision === 'held');
    assert.equal(held.length, 5);
    assert.ok(held.every((d) => d.reasons.length > 0));
  } finally {
    await stopBoss();
    await t.drop();
  }
});

test('re-running the jobs and repeating the events changes nothing', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    providerCalls = 0;
    const run = await runDemo(t);
    const { demo } = run;
    const before = { cases: await run.cases(), extractions: await run.count('extraction'), checks: await run.count('check_result'), decisions: await run.count('decision_log'), calls: await run.count('agent_call') };

    const ids = await run.tenant(async (trx) => {
      const sent: string[] = [];
      // The same reading jobs again: the agent_call reservation finds them done.
      for (const d of demo.documents.values()) {
        sent.push(await extractInvoiceJob.send(trx, { orgId: demo.orgId, documentId: d.invoice, correctsCaseId: null }));
        sent.push(await extractNoteJob.send(trx, { orgId: demo.orgId, documentId: d.note }));
      }
      // The same match runs again: processed_job finds their keys.
      const done = await trx.selectFrom('check_result').select(['case_id', 'match_run_id']).distinct().execute();
      for (const r of done) sent.push(await matchCase.send(trx, { orgId: demo.orgId, caseId: r.case_id, version: 1, runId: r.match_run_id }));
      // The receipts confirmed again: each already has its case.
      for (const r of await trx.selectFrom('receipt').select('id').execute()) sent.push(await receiptConfirmed(trx, { orgId: demo.orgId, receiptId: r.id }));
      // A price-list event that changed no price: every open case re-matches,
      // finds the inputs of its last decision and stops.
      const suppliers = new Set(before.cases.map((c) => c.supplier_id).filter((s): s is string => s !== null));
      for (const s of suppliers) sent.push(...(await priceListChanged(trx, { orgId: demo.orgId, supplierId: s })));
      return sent;
    });
    await run.completed(ids);

    assert.equal(providerCalls, 14);
    assert.deepEqual(await run.cases(), before.cases);
    assert.deepEqual(
      { cases: before.cases, extractions: await run.count('extraction'), checks: await run.count('check_result'), decisions: await run.count('decision_log'), calls: await run.count('agent_call') },
      before
    );
    assert.equal(await jobCount(run.t.admin, 'case.decide'), 7);
  } finally {
    await stopBoss();
    await t.drop();
  }
});

test('a price change re-runs only that supplier’s open cases; an approval releases needs_approval, never held', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    providerCalls = 0;
    const run = await runDemo(t);
    const { demo } = run;
    const byNo = async () => new Map((await run.cases()).map((c) => [c.invoice_no!, c]));
    const start = await byNo();
    const priced = start.get('F-OPT-2026-0931')!; // held: OPT-CC-025 invoiced 79,00, agreed 72,00

    // The agreed price becomes the invoiced one (the register is the price basis until E07-T3).
    const ids = await run.tenant(async (trx) => {
      await trx.updateTable('purchase_register_line').set({ unit_price: '79' }).where('invoice_no', '=', 'F-OPT-2026-0931').where('supplier_code', '=', 'OPT-CC-025').execute();
      return priceListChanged(trx, { orgId: demo.orgId, supplierId: priced.supplier_id! });
    });
    assert.equal(ids.length, 2); // the supplier's two open cases, 04 and 07
    await run.completed(ids);
    await waitFor('the re-matched case to be decided', async () => (await byNo()).get('F-OPT-2026-0931')?.state === 'ready');

    const after = await byNo();
    assert.deepEqual(Object.fromEntries([...after].map(([no, c]) => [no, c.state])), { ...PINNED, 'F-OPT-2026-0931': 'ready' });
    const decisionsPerCase = await run.tenant((trx) => trx.selectFrom('decision_log').select(['case_id', 'decision']).orderBy('decided_at').execute());
    assert.deepEqual(
      decisionsPerCase.filter((d) => d.case_id === priced.id).map((d) => d.decision),
      ['held', 'ready']
    );
    assert.equal(decisionsPerCase.length, 8); // F-OPT-2026-0988 kept its inputs, so its decision too

    // An approval of the case above the limit releases it; one of a held case does nothing.
    const needsApproval = after.get('F-ZP-2026-01184')!;
    const held = after.get('F-ZP-2026-01197')!;
    const [granted, ignored] = await run.tenant(async (trx) => {
      const approve = async (c: typeof held) => {
        const a = await trx
          .insertInto('approval')
          .values({ org_id: demo.orgId, case_id: c.id, case_version: c.version, decision: 'approved', user_id: demo.ownerId, amount: c.amount! })
          .returning('id')
          .executeTakeFirstOrThrow();
        return approvalRecorded(trx, { orgId: demo.orgId, approvalId: a.id });
      };
      return [await approve(needsApproval), await approve(held)];
    });
    assert.equal(ignored, null);
    assert.ok(granted);
    await run.completed([granted]);

    const final = await byNo();
    assert.equal(final.get('F-ZP-2026-01184')?.state, 'approved');
    assert.equal(final.get('F-ZP-2026-01197')?.state, 'held');
    const last = await run.tenant((trx) => trx.selectFrom('decision_log').select(['decision', 'decided_by']).where('case_id', '=', needsApproval.id).orderBy('decided_at', 'desc').limit(1).executeTakeFirstOrThrow());
    assert.deepEqual({ ...last }, { decision: 'approved', decided_by: demo.ownerId });
  } finally {
    await stopBoss();
    await t.drop();
  }
});

// check_result used to be unique per (match run, check name), so an invoice
// that repeats a line code failed the match job (20261218_fix_check_result_unique).
test('an invoice that repeats a line code is matched and held, with a check row per line', { skip: SKIP_WITHOUT_DB, timeout: 120_000 }, async () => {
  const t = await createBossDatabase();
  try {
    const demo = await seedDemo(t.app, t.admin); // with readings: the cases wait in matching
    await startBoss({ connectionString: t.appUrl, schedule: false });
    await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });
    const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
    const c = await tenant((trx) =>
      trx.selectFrom('ap_case').select(['id', 'version', 'invoice_document_id', 'invoice_extraction_id']).where('invoice_no', '=', 'F-OPT-2026-0931').executeTakeFirstOrThrow()
    );

    // The same reading with the OPT-CC-025 line (invoiced 79,00, agreed 72,00) printed twice.
    const runId = await tenant(async (trx) => {
      const e = await trx.selectFrom('extraction').select('payload').where('id', '=', c.invoice_extraction_id!).executeTakeFirstOrThrow();
      const invoice = e.payload as InvoiceDoc;
      const line = invoice.lines.find((l) => l.code === 'OPT-CC-025')!;
      const extractionId = await insertExtraction(trx, demo.orgId, c.invoice_document_id!, {
        method: 'manual',
        kind: 'invoice',
        payload: { ...invoice, lines: [...invoice.lines, line] },
        problems: [],
        createdBy: demo.ownerId,
      });
      await trx.updateTable('ap_case').set({ invoice_extraction_id: extractionId }).where('id', '=', c.id).execute();
      const run = newMatchRun(demo.orgId, c.id, c.version);
      await matchCase.send(trx, run);
      return run.runId;
    });
    await waitFor('the case to be decided', async () => (await tenant((trx) => trx.selectFrom('ap_case').select('state').where('id', '=', c.id).executeTakeFirstOrThrow())).state !== 'matching');

    const rows = await tenant((trx) => trx.selectFrom('check_result').select(['name', 'ordinal']).where('match_run_id', '=', runId).orderBy('ordinal').execute());
    assert.deepEqual(
      rows.map((r) => r.ordinal),
      rows.map((_, i) => i)
    );
    assert.equal(rows.filter((r) => r.name === 'price OPT-CC-025').length, 2);
    const state = await tenant((trx) => trx.selectFrom('ap_case').select('state').where('id', '=', c.id).executeTakeFirstOrThrow());
    assert.equal(state.state, 'held');
    const log = await tenant((trx) => trx.selectFrom('decision_log').select(['decision', 'reasons']).where('case_id', '=', c.id).executeTakeFirstOrThrow());
    assert.equal(log.decision, 'held');
    assert.equal(log.reasons.filter((r) => r.startsWith('price OPT-CC-025:')).length, 2);
  } finally {
    await stopBoss();
    await t.drop();
  }
});

// ── E10-T5: claims and hold explanations ──────────────────────────────────

// A writer that only repeats what it was given: the claim lists the failed
// checks' details and signs with the signature it got; the explanation names
// the failed checks. `invent` adds a figure from nowhere to that invoice's claim.
const echoWriter =
  (invent?: string): Writer =>
  (task, input) => {
    if (task === 'explain_hold') {
      const i = input as ExplainHoldInput;
      return { text: `Račun ${i.invoiceNo} čeka ispravku: ${i.failedChecks.map((c) => c.name).join(', ')}.`, checks: i.failedChecks.map((c) => c.name) };
    }
    const i = input as ClaimInput;
    const details = (i.failedChecks as { detail: string }[]).map((c) => c.detail).join('\n');
    const extra = invent && i.invoiceText.includes(invent) ? '\nRazlika iznosi 12.345,67 RSD.' : '';
    return { subject: 'Reklamacija računa', body: `Poštovani,\n${details}${extra}\nMolimo ispravljen račun ili knjižno odobrenje.\n${i.signature}` };
  };

const HELD = Object.entries(PINNED)
  .filter(([, d]) => d === 'held')
  .map(([no]) => no)
  .sort();

async function writings(run: Run) {
  return run.tenant(async (trx) => ({
    claims: await trx
      .selectFrom('claim')
      .innerJoin('ap_case', 'ap_case.id', 'claim.case_id')
      .select(['ap_case.invoice_no', 'claim.case_version', 'claim.status', 'claim.sent_at', 'claim.sent_by', 'claim.body', 'claim.sources'])
      .execute(),
    explanations: await trx
      .selectFrom('hold_explanation')
      .innerJoin('ap_case', 'ap_case.id', 'hold_explanation.case_id')
      .select(['ap_case.invoice_no', 'hold_explanation.case_version', 'hold_explanation.checks', 'hold_explanation.sources'])
      .execute(),
    calls: await trx.selectFrom('agent_call').select(['task', 'subject_id', 'subject_version', 'error_kind', 'result']).where('subject_type', '=', 'ap_case').execute(),
  }));
}

test('each held demo case gets one claim draft and one explanation per version, signed by the company and never sent', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    writer = echoWriter();
    writerCalls = 0;
    const run = await runDemo(t);
    const { demo } = run;
    const company = await run.tenant((trx) => trx.selectFrom('company').select('name').where('id', '=', demo.companyId).executeTakeFirstOrThrow());

    const first = await writings(run);
    assert.deepEqual(first.claims.map((c) => c.invoice_no).sort(), HELD);
    assert.deepEqual(first.explanations.map((e) => e.invoice_no).sort(), HELD);
    assert.equal(writerCalls, HELD.length * 2);
    for (const c of first.claims) {
      assert.equal(c.case_version, 1);
      // Drafted only: sending is a person's action (claim.sent_by / sent_at).
      assert.deepEqual({ status: c.status, sent_at: c.sent_at, sent_by: c.sent_by }, { status: 'draft', sent_at: null, sent_by: null });
      assert.ok(c.body.endsWith(`Računovodstvo, ${company.name}`), c.body);
      assert.ok(c.sources.length > 3, `${c.invoice_no}: the documents, the supplier and the failed checks`);
    }
    for (const e of first.explanations) assert.ok(e.case_version === 1 && e.checks.length > 0 && e.sources.length > 0);

    // The same claim job again, and the case held again on new inputs within
    // its version: no second call, no second draft.
    const priced = (await run.cases()).find((c) => c.invoice_no === 'F-OPT-2026-0931')!;
    const ids = await run.tenant(async (trx) => {
      const last = await trx.selectFrom('decision_log').select('match_run_id').where('case_id', '=', priced.id).executeTakeFirstOrThrow();
      const again = await draftClaimJob.send(trx, { orgId: demo.orgId, caseId: priced.id, version: priced.version, runId: last.match_run_id! });
      // Still above the agreed price (invoiced 79,00): held again.
      await trx.updateTable('purchase_register_line').set({ unit_price: '75' }).where('invoice_no', '=', 'F-OPT-2026-0931').where('supplier_code', '=', 'OPT-CC-025').execute();
      return [again, ...(await priceListChanged(trx, { orgId: demo.orgId, supplierId: priced.supplier_id! }))];
    });
    await run.completed(ids);
    await waitFor('the case to be held again', async () => (await run.count('decision_log')) === 8);
    await writersDone(t);

    const after = await writings(run);
    assert.equal(after.claims.length, HELD.length);
    assert.equal(after.explanations.length, HELD.length);
    assert.equal(writerCalls, HELD.length * 2);
    // One explanation call and one claim call for the case, plus at most a skipped one.
    assert.equal(after.calls.filter((c) => c.subject_id === priced.id && (c.result as { kind?: string } | null)?.kind !== 'skipped').length, 2);
  } finally {
    writer = null;
    await stopBoss();
    await t.drop();
  }
});

test('no claim when our own reading failed verification; a claim with an unsourced figure is rejected', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    writer = echoWriter('F-OPT-2026-0931');
    misread = new Set(['F-MD-2026-55271']); // held anyway; now invoice_sources fails too
    const run = await runDemo(t);
    assert.deepEqual(await decisions(run), PINNED);
    const { claims, explanations, calls } = await writings(run);
    const byNo = new Map((await run.cases()).map((c) => [c.invoice_no, c.id]));

    // Misread: the owner still gets an explanation; no claim call, no claim.
    const misreadId = byNo.get('F-MD-2026-55271')!;
    assert.ok(explanations.some((e) => e.invoice_no === 'F-MD-2026-55271' && e.checks.includes('invoice_sources')));
    assert.equal(calls.filter((c) => c.subject_id === misreadId && c.task === 'draft_claim').length, 0);

    // Unsourced figure: the call is recorded as failing verification, nothing is stored.
    const inventedId = byNo.get('F-OPT-2026-0931')!;
    assert.deepEqual(
      calls.filter((c) => c.subject_id === inventedId && c.task === 'draft_claim').map((c) => c.error_kind),
      ['verification_failed']
    );
    const rejected = await run.tenant((trx) => trx.selectFrom('domain_event').select('payload').where('type', '=', 'draft_claim.rejected').where('entity_id', '=', inventedId).execute());
    assert.equal(rejected.length, 1);
    assert.match(JSON.stringify(rejected[0]!.payload), /unsourced figures 12\.345,67/);

    assert.deepEqual(
      claims.map((c) => c.invoice_no).sort(),
      HELD.filter((no) => no !== 'F-MD-2026-55271' && no !== 'F-OPT-2026-0931')
    );
    assert.equal(explanations.length, HELD.length);
  } finally {
    writer = null;
    misread = new Set();

// E10-T4: a policy change re-decides the company's open cases under the new
// version, and every decision replays from decision_log.
test('a policy change re-decides open cases under the new version; every decision replays', { skip: SKIP_WITHOUT_DB, timeout: 300_000 }, async () => {
  const t = await createBossDatabase();
  try {
    const run = await runDemo(t);
    const { demo } = run;
    const replayAll = () =>
      run.tenant(async (trx) => {
        const all = [];
        for (const c of await trx.selectFrom('ap_case').select('id').orderBy('id').execute()) all.push(...(await replayDecisions(trx, c.id)));
        return all;
      });
    const first = await replayAll();
    assert.equal(first.length, 7);
    assert.ok(first.every((r) => r.replayed === r.recorded && r.policyVersion === 1), JSON.stringify(first));

    // Every invoice now needs approval: the ready one goes to needs_approval, holds stay held.
    const ids = await run.tenant(async (trx) => {
      const changed = await updateCompanyPolicy(trx, demo.companyId, { ...DEFAULT_POLICY, approvalBelowLimit: true }, { userId: demo.ownerId });
      assert.equal(changed.version, 2);
      return policyChanged(trx, { orgId: demo.orgId, companyId: demo.companyId, policyVersion: changed.version });
    });
    assert.equal(ids.length, 7);
    await run.completed(ids);
    await waitFor('every case to be decided again', async () => (await run.count('decision_log')) === 14 && (await run.cases()).every((c) => DECIDED.includes(c.state)));
    assert.deepEqual(await decisions(run), { ...PINNED, 'F-MD-2026-55302': 'needs_approval' });

    const log = await run.tenant((trx) => trx.selectFrom('decision_log').select(['policy_version', 'amount', 'policy']).execute());
    const latest = log.filter((d) => d.policy_version === 2);
    assert.equal(latest.length, 7);
    assert.ok(latest.every((d) => d.amount !== null && d.policy.approvalBelowLimit === true));
    const checks = await run.tenant((trx) => trx.selectFrom('check_result').select(['policy_version']).execute());
    assert.equal(checks.filter((r) => r.policy_version === 2).length, checks.length / 2);

    const all = await replayAll();
    assert.equal(all.length, 14);
    assert.ok(all.every((r) => r.replayed === r.recorded), JSON.stringify(all));
    const ready = (await run.cases()).find((c) => c.invoice_no === 'F-MD-2026-55302')!;
    assert.deepEqual(
      (await run.tenant((trx) => replayDecisions(trx, ready.id))).map((r) => [r.policyVersion, r.recorded]),
      [[1, 'ready'], [2, 'needs_approval']]
    );
  } finally {
    await stopBoss();
    await t.drop();
  }
});

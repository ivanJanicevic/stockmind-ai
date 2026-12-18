import 'dotenv/config';

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import {
  defineRuntime,
  RuntimeState,
  createAgent,
  createHuman,
  type Agent,
} from '@mozaik-ai/core';
import { join as joinNetwork } from '@jigjoy/mozaik-network';
import { HOSTED_NETWORK, readInviteLink } from '@jigjoy/mozaik-network/invite-link';
import { NetworkClient } from '@jigjoy/mozaik-network/network-client';

import { loadConfig, parseApprovals, parseCorrections, type Config } from './config.js';
import { DATA_DIR, DEFAULT_LOCATION, loadCases, loadDataset, loadMaster, loadPlanningParams, matchInputOf, readText } from './data/load.js';
import {
  FILES,
  MATCH_DEFAULTS,
  periodResult,
  priceChanges,
  stockCheck,
  unitMargins,
  weeklyTrend,
  blockingFailures,
  decide,
  findSupplier,
  matchInvoice,
  missingDocuments,
  type ApCase,
  type Decision,
  type Policy,
  type Revision,
  parseInvoice,
  parseNote,
  verifyNote,
  buildLots,
  buildRecommendationsCsv,
  buildSalesCsv,
  lotRisk,
  periodComparison,
  productProfit,
  promotionCandidates,
  recommendationLines,
  replenishment,
  salesByPeriod,
  salesSpan,
  type NoteLot,
  allowedFigures,
  parseFindings,
  parseReview,
  type Rejected,
  type Review,
  parseVerification,
  unsourcedFigures,
  buildPaymentCsv,
  type PaymentOrder,
  buildReport,
  DISCLAIMER,
  rsd,
  type AnalystResult,
  type PlanningSection,
  type TimelineEntry,
  pdfText,
  textRef,
  type SourceRef,
  minor,
  moneyJson,
  sumMinor,
  toMinor,
  ZERO,
  type Minor,
} from '../packages/domain/src/index.js';
import { WhenAnyAnswer, WhenInferenceCompleted, answerText } from './events.js';
import { pageHtml, startDashboard } from './dashboard.js';
import {
  claimsWriter,
  CLAIM_OUTPUT,
  FINDINGS_OUTPUT_FORMAT,
  INVOICE_CLERK,
  INVOICE_OUTPUT,
  MARGIN_ANALYST,
  NOTE_OUTPUT,
  RECEIVING_CLERK,
  REVIEWER,
  REVIEW_OUTPUT,
  SALES_ANALYST,
  STOCK_ANALYST,
  INVENTORY_PLANNER,
  claimMessage,
  documentMessage,
  reviewMessage,
  rowsMessage,
  type OutputFormat,
} from './agents.js';

const OUT_DIR = 'out';
// The café this prototype runs for (synthetic): heads the report, signs claims.
const CAFE_NAME = 'Kafe „Plava Šolja“';
const startedAt = Date.now();
const elapsed = () => Date.now() - startedAt;
const tokens = { input: 0, output: 0 };
let calls = 0;

const preview = (text: string) => '`' + text.replace(/\s+/g, ' ').slice(0, 300).replace(/`/g, "'") + '`';

function fail(message: string, error?: unknown): never {
  console.error(`\n[error] ${message}`, error ?? '');
  process.exit(1);
}

const config: Config = (() => {
  try {
    return loadConfig(process.env);
  } catch (error) {
    return fail((error as Error).message);
  }
})();

// Human approver: `npm run dev -- --approve F-ZP-2026-01184` releases an
// invoice above the agent's limit. It cannot release a held invoice.
// The dashboard can add approvals while it's open (same rule, see approveInvoice).
const approved = new Set(parseApprovals(process.argv.slice(2)));
const policy: Policy = { approvalLimitRsd: toMinor(config.approvalLimitRsd), ...MATCH_DEFAULTS };
const approvalNotes = new Map<string, string>([...approved].map((id) => [id, 'command line (--approve)']));
// `npm run demo` (--dashboard): live page on DASHBOARD_PORT (default 3000).
const dashboardWanted = process.argv.includes('--dashboard');
// `npm run record` (--record): saves every state change of this real run to
// docs/demo/ so GitHub Pages can replay it without a model or API key.
const recording = process.argv.includes('--record');
const DEMO_DIR = 'docs/demo';
// `--correct 07=<pdf>`: the supplier's corrected invoice for a held case (see submitCorrection).
const corrections = (() => {
  try {
    const map = parseCorrections(process.argv.slice(2));
    for (const file of map.values()) if (!existsSync(file)) throw new Error(`--correct: ${file} not found`);
    return map;
  } catch (error) {
    return fail((error as Error).message);
  }
})();
const UPLOADS_DIR = `${OUT_DIR}/uploads`;
// Corrected invoices belong to the run they were uploaded in; a new run starts without them.
rmSync(UPLOADS_DIR, { recursive: true, force: true });
// A document path as served under /doc/ (dashboard) and docs/demo/doc/ (replay).
const docPath = (file: string) => file.replace(/^(data|out)\//, '');
// Where to read it: data/ is next to the code, out/ is in the working directory.
const docFile = (file: string) => (file.startsWith('data/') ? DATA_DIR + file.slice('data/'.length) : file);
let dashboardUrl: string | null = null;

// ---------------------------------------------------------------------------
// Data and deterministic analysis (no model involved)

const ds = loadDataset();
const master = loadMaster();
const { pnl, costChanges } = periodResult(ds);

type Row = { id: string; sources: SourceRef[]; flagged?: boolean; oversold?: boolean; flag?: string; status?: string; rank?: number };
const stockRows: Row[] = stockCheck(ds);
const trendRows: Row[] = weeklyTrend(ds).filter((r) => r.weeks.some((w) => w > 0));
const profitRows = productProfit(ds);
const comparison = periodComparison(ds);
const salesRows: Row[] = [...trendRows, ...comparison.rows.filter((r) => r.flag !== 'too few sales'), ...profitRows];
const marginRows: Row[] = [...priceChanges(ds), ...unitMargins(ds).filter((r) => r.flagged), ...pnl, ...costChanges];
const planningParams = loadPlanningParams();

// Chart data for the dashboard, computed from data/ (POS export, costs).
const chartData = (() => {
  const periods = salesByPeriod(ds);
  const sumBy = (period: 'day' | 'week', key: (r: (typeof periods)[number]) => string) => {
    const m = new Map<string, { key: string; days: number; net: Minor }>();
    for (const r of periods.filter((x) => x.period === period)) {
      const k = key(r);
      const e = m.get(k) ?? { key: k, days: r.days, net: ZERO };
      e.net = minor(e.net + r.netRevenue);
      m.set(k, e);
    }
    return [...m.values()];
  };
  const lastMonth = ds.costs.map((c) => c.month).sort().at(-1)!;
  return {
    weeks: sumBy('week', (r) => r.key),
    days: sumBy('day', (r) => r.key),
    costMonth: lastMonth,
    costs: ds.costs.filter((c) => c.month === lastMonth).map((c) => ({ category: c.category, net: c.net })),
    sources: [FILES.sales, FILES.costs],
  };
})();
const FLAGS = new Set(['rising', 'falling', 'stockout_risk', 'overstock', 'insufficient_data', 'expired_on_arrival', 'expired_unsold', 'at_risk']);
const isFlagged = (r: Row) =>
  r.flagged === true || r.oversold === true || /^(PRICE|PNL|COST|PROMO)-/.test(r.id) || FLAGS.has(r.flag ?? '') || FLAGS.has(r.status ?? '') || (r.id.startsWith('PROFIT-') && (r.rank ?? 99) <= 3);

const analysis = (key: string, title: string, agent: string, rows: Row[]): AnalystResult => ({
  key,
  title,
  agent,
  rows,
  flaggedIds: rows.filter(isFlagged).map((r) => r.id),
  accepted: [],
  rejected: [],
  done: false,
});

// Shared runtime state: every agent's result lands here; the report reads it.
class AppState extends RuntimeState {
  cases: ApCase[] = loadCases(readdirSync(`${DATA_DIR}text`));
  analyses: AnalystResult[] = [
    analysis('stock', 'Stock vs deliveries', 'Stock Analyst', stockRows),
    analysis('sales', 'Demand, sales and profit by product', 'Sales Analyst', salesRows),
    analysis('margin', 'Margins and costs', 'Margin & Cost Analyst', marginRows),
    // Rows are computed once every delivery note has been read and verified.
    analysis('planning', 'Inventory planning', 'Inventory Planner', []),
  ];
  planning: PlanningSection | undefined;
  review: { review: Review; rejected: Rejected[] } | undefined;
  reviewNote: string | undefined;
  reviewDone = false;
  timeline = new Map<string, TimelineEntry>();
}

const state = new AppState();
const { initializeRuntime, join, runLoop } = defineRuntime<AppState>();
initializeRuntime({ state });

// ---------------------------------------------------------------------------
// Agents

type Role = 'invoice' | 'note' | 'claims' | 'analyst' | 'reviewer';
interface AgentInfo {
  agent: Agent;
  name: string;
  role: Role;
  caseId?: string;
  analyst?: string;
  recheck?: boolean; // reads a corrected invoice; may answer after the run has finished
}
const agents = new Map<string, AgentInfo>();

function register(name: string, role: Role, instruction: string, extra: { caseId?: string; analyst?: string; recheck?: boolean } = {}): Agent {
  const agent = createAgent({ name, capabilities: ['inference'], instruction, tools: [], handlers: [] });
  agents.set(agent.getId(), { agent, name, role, ...extra });
  state.timeline.set(agent.getId(), { agent: name, role, status: 'idle' });
  join(agent);
  return agent;
}

const analystInstruction: Record<string, string> = { stock: STOCK_ANALYST, sales: SALES_ANALYST, margin: MARGIN_ANALYST, planning: INVENTORY_PLANNER };
const analystAgent = new Map<string, Agent>();
for (const a of state.analyses) analystAgent.set(a.key, register(a.agent, 'analyst', analystInstruction[a.key]!, { analyst: a.key }));

const clerks = new Map<string, { invoice: Agent; note: Agent; claims: Agent }>();
for (const c of state.cases) {
  clerks.set(c.id, {
    invoice: register(`Invoice Clerk ${c.id}`, 'invoice', INVOICE_CLERK, { caseId: c.id }),
    note: register(`Receiving Clerk ${c.id}`, 'note', RECEIVING_CLERK, { caseId: c.id }),
    claims: register(`Claims Writer ${c.id}`, 'claims', claimsWriter(CAFE_NAME), { caseId: c.id }),
  });
}
const reviewer = register('Reviewer', 'reviewer', REVIEWER);

// ---------------------------------------------------------------------------
// Rate-limited model calls with retries

const pendingLoops = new Map<string, { agent: Agent; message: string; output: OutputFormat }>();
let modelIndex = 0;
const currentModel = () => config.models[modelIndex] ?? config.models[0]!;
// Native JSON Schema output; switched off automatically if a model rejects it.
let useStructuredOutput = true;

// Client-side rate limit (REQUESTS_PER_MINUTE), sliding 60 s window.
const callQueue: (() => void)[] = [];
const callTimes: number[] = [];
let pumpTimer: NodeJS.Timeout | undefined;

function pumpQueue(): void {
  if (retryScheduled) return; // hold new calls while a retry is waiting
  const now = Date.now();
  while (callTimes.length && now - callTimes[0]! >= 60_000) callTimes.shift();
  while (callQueue.length && callTimes.length < config.requestsPerMinute) {
    callTimes.push(now);
    callQueue.shift()!();
  }
  if (callQueue.length && !pumpTimer) {
    pumpTimer = setTimeout(() => {
      pumpTimer = undefined;
      pumpQueue();
    }, 60_000 - (now - callTimes[0]!) + 50);
  }
}

const label = (id: string) => agents.get(id)?.name ?? id;
const stamp = () => `[+${(elapsed() / 1000).toFixed(1)}s]`;

// runLoop is fire-and-forget; provider errors surface as unhandled rejections.
function run(agent: Agent, message: string, output: OutputFormat): void {
  pendingLoops.set(agent.getId(), { agent, message, output });
  const entry = state.timeline.get(agent.getId());
  if (entry) {
    entry.status = 'queued';
    entry.queuedAt ??= elapsed();
  }
  callQueue.push(() => {
    calls++;
    if (entry) {
      entry.startedAt ??= elapsed();
      entry.status = 'running';
    }
    console.log(`${stamp()} [${label(agent.getId())}] started`);
    recordFrame();
    Promise.resolve()
      .then(() =>
        runLoop(agent.getId(), message, {
          model: currentModel(),
          context: agent.getMemory().getContext(),
          tools: agent.getTools(),
          ...(useStructuredOutput ? { structuredOutput: { name: output.name, schema: output.schema, strict: true } } : {}),
        })
      )
      .catch(handleModelError);
  });
  pumpQueue();
}

// ---------------------------------------------------------------------------
// Coordination: the Monitoring participant reacts to every model.answer event,
// writes results into shared state and starts the agents that depend on them.

const answered = new Set<string>();
const invoiceIn = new Set<string>();
const noteIn = new Set<string>();
let reviewerStarted = false;

const caseOf = (id: string) => state.cases.find((c) => c.id === id)!;
const facts = (c: ApCase) => blockingFailures(c).map(({ name, detail, impactRsd }) => ({ name, detail, impactRsd }));

function handleInvoice(c: ApCase, answer: string): void {
  const parsed = parseInvoice(answer);
  if (parsed.ok) c.invoice = parsed.value;
  else c.errors.push(`invoice clerk answer rejected: ${parsed.error}. Answer started with: ${preview(answer)}`);
  invoiceIn.add(c.id);
  completePair(c);
}

function handleNote(c: ApCase, answer: string): void {
  const parsed = parseNote(answer);
  if (parsed.ok) c.note = parsed.value;
  else c.errors.push(`receiving clerk answer rejected: ${parsed.error}. Answer started with: ${preview(answer)}`);
  noteIn.add(c.id);
  completePair(c);
  if (state.cases.every((x) => noteIn.has(x.id))) startPlanner();
}

// Lots, expiry risk, promotion candidates and replenishment, from the delivery
// notes whose reading verified against the document text. Unverified notes are
// left out (their deliveries become lots with unknown expiry).
function computePlanning(): PlanningSection {
  const excluded: string[] = [];
  const noteLots: NoteLot[] = [];
  for (const c of state.cases) {
    const problems = c.note ? verifyNote(c.note, c.noteText) : ['not read'];
    if (problems.length) {
      excluded.push(`${c.noteFile}: ${problems[0]}`);
      continue;
    }
    for (const l of c.note!.lines) {
      noteLots.push({
        locationId: DEFAULT_LOCATION.id,
        noteNo: c.note!.noteNumber.value,
        deliveryDate: c.note!.deliveryDate.value,
        code: l.code,
        quantity: l.quantity,
        expiryDate: l.expiryDate,
        source: textRef(`text/${c.noteFile}`, l.quote),
      });
    }
  }
  const { lots, unmatched } = buildLots(ds, noteLots, DEFAULT_LOCATION.id);
  const { rows: lotRows, uncovered } = lotRisk(ds, lots);
  const promos = promotionCandidates(ds, lotRows);
  const repl = replenishment(ds, lotRows, planningParams, uncovered);
  return {
    asOf: salesSpan(ds.sales).last,
    profit: profitRows,
    comparison: comparison.rows,
    monthly: comparison.monthly,
    lots: lotRows,
    promotions: promos,
    replenishment: repl,
    recommendations: recommendationLines(lotRows, promos, repl),
    excludedNotes: excluded,
    unusedItems: [...new Set(unmatched.map((u) => u.code))],
    params: planningParams,
  };
}

// Triggered by the event that the last delivery note is in; runs alongside
// the claims writers and before the reviewer.
let plannerStarted = false;
function startPlanner(): void {
  if (plannerStarted) return;
  plannerStarted = true;
  state.planning = computePlanning();
  const a = state.analyses.find((x) => x.key === 'planning')!;
  const p = state.planning;
  a.rows = [
    ...p.lots.filter((l) => l.status !== 'beyond_horizon' && l.status !== 'used_up'),
    ...p.promotions,
    ...p.replenishment.filter((r) => r.flag !== 'ok'),
  ];
  a.flaggedIds = (a.rows as Row[]).filter(isFlagged).map((r) => r.id);
  if (!a.rows.length) {
    a.error = 'nothing to plan: no lots or demand';
    a.done = true;
    return;
  }
  run(analystAgent.get('planning')!, rowsMessage(a.rows), FINDINGS_OUTPUT_FORMAT);
}

// Both clerks answered: check them against each other and the agreed prices.
// A hold starts the Claims Writer for that invoice.
function completePair(c: ApCase): void {
  if (!invoiceIn.has(c.id) || !noteIn.has(c.id)) return;
  if (c.invoice && c.note) c.checks = matchInvoice({ ...matchInputOf(c, ds.purchases, master), policy });
  const supplier = c.invoice && findSupplier(master, c.invoice.supplierPib.value);
  // If our own clerks' reading can't be verified, a person re-checks the
  // documents; the supplier only gets a claim for real discrepancies.
  const readingOk = c.checks.every((x) => x.ok || !x.name.endsWith('_sources'));
  if (blockingFailures(c).length && supplier && readingOk && !c.errors.length) {
    const contact = { naziv: supplier.naziv, email: supplier.email, telefon: supplier.telefon };
    run(clerks.get(c.id)!.claims, claimMessage(c.invoiceText, c.noteText, facts(c), contact), CLAIM_OUTPUT);
  } else {
    c.done = true;
  }
}

function handleClaim(c: ApCase, answer: string): void {
  const parsed = parseVerification(answer);
  const supplier = findSupplier(master, c.invoice!.supplierPib.value)!;
  if (!parsed.ok) {
    c.claimError = `answer rejected: ${parsed.error}. Answer started with: ${preview(answer)}`;
  } else {
    // Only figures from the documents, the failed checks or the supplier record.
    const allowed = [c.invoiceText, c.noteText, allowedFigures(facts(c)), JSON.stringify(supplier)].join('\n');
    const unsourced = unsourcedFigures(`${parsed.value.subject}\n${parsed.value.body}`, allowed);
    if (unsourced.length) c.claimError = `draft withheld: unsourced figures ${unsourced.join(', ')}`;
    else c.claim = { to: supplier.email, ...parsed.value };
  }
  c.done = true;
}

function handleAnalysis(key: string, answer: string): void {
  const a = state.analyses.find((x) => x.key === key)!;
  const parsed = parseFindings(answer, new Map(a.rows.map((r) => [r.id, r])));
  if (parsed.ok) {
    a.accepted = parsed.value.accepted;
    a.rejected = parsed.value.rejected;
  } else {
    a.error = `analyst answer rejected: ${parsed.error}. Answer started with: ${preview(answer)}`;
  }
  a.done = true;
}

// What the reviewer gets: accepted findings with their data, and the AP outcome.
function reviewItems(): Map<string, unknown> {
  const items = new Map<string, unknown>();
  let n = 0;
  for (const a of state.analyses) {
    for (const f of a.accepted) {
      const id = `F-${++n}`;
      // The finding's sources are its row's, already in `data`.
      const finding = { id: f.id, severity: f.severity, headline: f.headline, explanation: f.explanation, action: f.action };
      items.set(id, { id, analyst: a.agent, finding, data: a.rows.find((r) => r.id === f.id) });
    }
  }
  for (const c of state.cases) {
    if (!c.invoice) continue;
    const id = `AP-${c.invoice.invoiceNumber.value}`;
    items.set(id, {
      id,
      supplier: c.invoice.supplierName.value,
      totalAmount: c.invoice.totalAmount.value,
      decision: decide(c, policy, [...approved]),
      failedChecks: facts(c),
    });
  }
  return items;
}

// The reviewer starts once every specialist is in: all analysts answered and
// every invoice pair checked.
// ---------------------------------------------------------------------------
// Corrected invoice: when the supplier answers a hold with a corrected invoice,
// a person uploads it (dashboard) or passes it with --correct. A new invoice
// clerk (a new agent that runs once) reads it, and code runs the same
// three-way match against the unchanged delivery note and the agreed prices of
// the original invoice. The delivery note is our receiving record and is never
// replaced to clear a hold. The held version stays in the case history.

const MAX_VERSIONS = 3;

function submitCorrection(caseId: string, pdf: Buffer, fileName: string): { ok: boolean; message: string } {
  const c = state.cases.find((x) => x.id === caseId);
  if (!c) return { ok: false, message: `unknown case ${caseId}` };
  const no = c.invoice?.invoiceNumber.value ?? c.history.at(-1)?.invoiceNo ?? c.invoiceFile;
  if (!c.done || !invoiceIn.has(c.id) || !noteIn.has(c.id)) return { ok: false, message: `${no} is still being checked; try again when it is done` };
  const decision = decide(c, policy, [...approved]);
  const state_ = { ready: 'ready for payment', approved: 'approved', needs_approval: 'waiting for approval', held: 'held' }[decision];
  if (decision !== 'held') return { ok: false, message: `${no} is ${state_}; only a held invoice can be replaced by a corrected one` };
  // Needs the delivery note and the original invoice's number and supplier (from its reading, or kept from it).
  const original = c.corrects ?? (c.invoice ? { invoiceNo: c.invoice.invoiceNumber.value, pib: c.invoice.supplierPib.value } : undefined);
  if (!c.note || !original) return { ok: false, message: `${no}: the original invoice or delivery note wasn't read, so a correction can't be matched; check the documents by hand` };
  if (c.version >= MAX_VERSIONS) return { ok: false, message: `${no}: already corrected ${c.version - 1} times; handle it by hand` };
  let text: string;
  try {
    text = pdfText(pdf);
  } catch (error) {
    return { ok: false, message: `${fileName}: ${(error as Error).message}` };
  }
  if (text.replace(/\s/g, '').length < 200) return { ok: false, message: `${fileName}: no text layer (a scan?); only PDFs with text can be checked` };

  const version = c.version + 1;
  const base = `${c.id}-v${version}`;
  mkdirSync(UPLOADS_DIR, { recursive: true });
  writeFileSync(`${UPLOADS_DIR}/${base}.pdf`, pdf);
  writeFileSync(`${UPLOADS_DIR}/${base}.txt`, text);
  c.history.push({
    version: c.version,
    invoiceNo: c.invoice?.invoiceNumber.value ?? `${no} (corrected version not read)`,
    supplier: c.invoice?.supplierName.value ?? c.history.at(-1)?.supplier ?? '',
    invoicePdf: c.invoicePdf,
    decision,
    problems: [...c.errors, ...blockingFailures(c).map((x) => x.detail)],
    atStakeRsd: sumMinor(blockingFailures(c).map((x) => x.impactRsd)),
    ...(c.claim ? { claim: c.claim } : {}),
  } satisfies Revision);
  c.corrects = original;
  Object.assign(c, { version, invoicePdf: `${UPLOADS_DIR}/${base}.pdf`, invoiceRef: `uploads/${base}.txt`, invoiceText: text, checks: [], errors: [], done: false });
  delete c.invoice;
  delete c.claim;
  delete c.claimError;
  invoiceIn.delete(c.id);

  const invoice = register(`Invoice Clerk ${c.id} · v${version}`, 'invoice', INVOICE_CLERK, { caseId: c.id, recheck: true });
  const claims = register(`Claims Writer ${c.id} · v${version}`, 'claims', claimsWriter(CAFE_NAME), { caseId: c.id, recheck: true });
  clerks.set(c.id, { ...clerks.get(c.id)!, invoice, claims });
  console.log(`${stamp()} [correction] ${fileName} received for ${c.corrects.invoiceNo} (v${version})`);
  run(invoice, documentMessage(c.invoicePdf, text), INVOICE_OUTPUT);
  // Fails closed: no answer in time leaves the invoice held.
  setTimeout(() => {
    if (c.version === version && !c.done) failRechecks(`no answer within ${config.timeoutMs} ms`, c.id);
  }, config.timeoutMs).unref();
  recordFrame(true);
  return { ok: true, message: `received as version ${version}: a new invoice clerk is reading it, then code re-runs the three-way match against the unchanged delivery note` };
}

// After an agent of a case finished: submit a --correct file once the case is
// held, and after the run refresh the payment draft when a re-check is done.
function afterCase(c: ApCase, info: AgentInfo): void {
  if (!c.done) return;
  const file = corrections.get(c.id);
  if (file && c.version === 1 && decide(c, policy, [...approved]) === 'held') {
    corrections.delete(c.id);
    const result = submitCorrection(c.id, readFileSync(file), file.split('/').pop()!);
    if (!result.ok) console.warn(`[correction] ${result.message}`);
    return;
  }
  if (finished && info.recheck) {
    const out = writeOutputs();
    const decision = out.decisions.get(c.id)!;
    console.log(`${stamp()} [correction] ${c.invoice?.invoiceNumber.value ?? `${c.corrects?.invoiceNo} correction`} (v${c.version}): ${decision}${c.invoice ? '' : ' (not read)'}`);
    console.log(`${stamp()} [correction] payment draft: ${out.orders.length} orders, ${rsd(out.paymentTotal)}; report updated`);
  }
}

// A re-check that can't finish holds only its own invoice; it never stops a run.
function failRechecks(reason: string, caseId?: string): void {
  for (const id of [...pendingLoops.keys()]) {
    const info = agents.get(id);
    if (!info?.recheck || (caseId && info.caseId !== caseId)) continue;
    pendingLoops.delete(id);
    answered.add(id);
    const entry = state.timeline.get(id);
    if (entry) entry.status = 'no answer';
    console.warn(`${stamp()} [${info.name}] ${reason}`);
    const c = caseOf(info.caseId!);
    if (info.role === 'claims') c.claimError = reason;
    else {
      c.errors.push(`corrected invoice not read: ${reason}`);
      invoiceIn.add(c.id);
    }
    c.done = true;
    if (finished) afterCase(c, info);
  }
  recordFrame(true);
  finishIfDone();
}

// Model errors stop the run; after it, they fail only the pending re-checks.
function stop(reason: string): void {
  if (finished) failRechecks(reason);
  else abort(reason);
}

function maybeStartReviewer(): void {
  if (reviewerStarted) return;
  const ready = state.analyses.every((a) => a.done) && state.cases.every((c) => invoiceIn.has(c.id) && noteIn.has(c.id));
  if (!ready) return;
  reviewerStarted = true;
  const items = reviewItems();
  if (![...items.keys()].some((id) => id.startsWith('F-'))) {
    state.reviewNote = 'skipped: no analyst findings were accepted';
    state.reviewDone = true;
    return;
  }
  run(reviewer, reviewMessage([...items.values()]), REVIEW_OUTPUT);
}

function handleReview(answer: string): void {
  const parsed = parseReview(answer, reviewItems());
  if (parsed.ok) state.review = parsed.value;
  else state.reviewNote = `reviewer answer rejected: ${parsed.error}. Answer started with: ${preview(answer)}`;
  state.reviewDone = true;
}

// Routes an agent's answer (or '' when it produced none) to its handler. A bug
// in a handler is recorded on that item instead of losing the answer.
function dispatch(info: AgentInfo, answer: string): void {
  try {
    if (info.role === 'invoice') handleInvoice(caseOf(info.caseId!), answer);
    else if (info.role === 'note') handleNote(caseOf(info.caseId!), answer);
    else if (info.role === 'claims') handleClaim(caseOf(info.caseId!), answer);
    else if (info.role === 'analyst') handleAnalysis(info.analyst!, answer);
    else handleReview(answer);
  } catch (error) {
    const reason = `internal error handling ${info.name}: ${(error as Error).message}`;
    if (info.caseId) {
      const c = caseOf(info.caseId);
      c.errors.push(reason);
      c.done = true;
    } else if (info.analyst) {
      const a = state.analyses.find((x) => x.key === info.analyst)!;
      a.error = reason;
      a.done = true;
    } else {
      state.reviewNote = reason;
      state.reviewDone = true;
    }
  }
  if (info.caseId) afterCase(caseOf(info.caseId), info);
  maybeStartReviewer();
  recordFrame(true);
  finishIfDone();
}

// A loop can finish without a model.answer (safety block, empty output). If
// no answer follows an agent's inference.completed, treat it as no answer.
const NO_ANSWER_GRACE_MS = 15_000;
function expectAnswer(producerId: string): void {
  setTimeout(() => {
    const info = agents.get(producerId);
    if (!info || answered.has(producerId) || (finished && !info.recheck)) return;
    answered.add(producerId);
    pendingLoops.delete(producerId);
    const entry = state.timeline.get(producerId);
    if (entry) entry.status = 'no answer';
    console.warn(`${stamp()} [${info.name}] finished without an answer`);
    dispatch(info, '');
  }, NO_ANSWER_GRACE_MS).unref();
}

const monitor = createHuman({
  name: 'Monitoring',
  capabilities: [],
  handlers: [
    {
      specification: new WhenAnyAnswer(),
      processor: {
        apply({ event }) {
          const info = agents.get(event.producerId);
          if (!info || answered.has(event.producerId) || (finished && !info.recheck)) return;
          answered.add(event.producerId);
          pendingLoops.delete(event.producerId);
          const entry = state.timeline.get(event.producerId);
          if (entry) {
            entry.answeredAt = elapsed();
            entry.status = 'answered';
          }
          console.log(`${stamp()} [${info.name}] answered`);

          sameModelRetries = 0; // the model is answering again
          dispatch(info, answerText(event.payload));
        },
      },
    },
    {
      specification: new WhenInferenceCompleted(),
      processor: {
        apply({ event }) {
          if (agents.has(event.producerId)) expectAnswer(event.producerId);
          const usage = (event.payload as { tokenUsage?: { inputTokens?: number; outputTokens?: number } } | null)?.tokenUsage;
          tokens.input += usage?.inputTokens ?? 0;
          tokens.output += usage?.outputTokens ?? 0;
        },
      },
    },
  ],
});
join(monitor);

// ---------------------------------------------------------------------------
// Finish: decisions, payment draft, report

let finished = false;
let final: { decisions: Map<string, Decision>; paymentTotal: Minor } | undefined;

// Citations for the dashboard: the text of every "file:line" source in the
// snapshot, and the article master (artikli.json), so hovering a figure shows
// the exact row it comes from.
const fileLines = new Map<string, string[]>();
function sourceLine(source: string): string | null {
  const m = /^([\w./-]+\.(?:csv|json|txt)):(\d+)$/.exec(source.trim());
  if (!m) return null;
  let lines = fileLines.get(m[1]!);
  if (!lines) {
    try {
      lines = readText(m[1]!).replace(/\r/g, '').split('\n');
    } catch {
      lines = [];
    }
    fileLines.set(m[1]!, lines);
  }
  const text = lines[Number(m[2]) - 1];
  return text === undefined ? null : text.trim().slice(0, 400);
}
function sourceTexts(value: unknown, out: Record<string, string> = {}): Record<string, string> {
  if (Array.isArray(value)) for (const v of value) sourceTexts(v, out);
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      if ((k === 'sources' || k === 'source') && (typeof v === 'string' || Array.isArray(v))) {
        for (const s of [v].flat())
          if (typeof s === 'string')
            for (const part of s.split(' | ')) {
              const text = sourceLine(part);
              if (text !== null) out[part.trim()] = text;
            }
      } else sourceTexts(v, out);
    }
  return out;
}
// The header row of every CSV a cited line comes from, to label its columns.
function csvHeaders(lines: Record<string, string>): Record<string, string> {
  const files = new Set(Object.keys(lines).map((k) => k.replace(/:\d+$/, '')).filter((f) => f.endsWith('.csv')));
  return Object.fromEntries([...files].map((f) => [f, sourceLine(`${f}:1`) ?? '']));
}
const articles = (() => {
  try {
    const text = readText(FILES.products);
    const lines = text.split('\n');
    const list = (JSON.parse(text) as { artikli: Record<string, unknown>[] }).artikli;
    return Object.fromEntries(
      list.map((a) => [String(a.sifra), { ...a, source: `${FILES.products}:${lines.findIndex((l) => new RegExp(`"sifra":\\s*${a.sifra},`).test(l)) + 1}` }]),
    );
  } catch {
    return {};
  }
})();

// What the live dashboard shows; a read-only view of the shared state.
function snapshot(): unknown {
  const p = state.planning;
  const s = {
    runId: startedAt, // a dashboard tab reloads when it sees a new run
    finished,
    elapsedMs: elapsed(),
    model: currentModel(),
    calls,
    tokens: { input: tokens.input, output: tokens.output },
    network: networkStatus,
    limitRsd: config.approvalLimitRsd,
    agentsTotal: agents.size,
    charts: chartData,
    // Idle entries too, so the dashboard knows each role's total before it starts.
    timeline: [...state.timeline.values()],
    cases: state.cases.map((c) => {
      const read = invoiceIn.has(c.id) && noteIn.has(c.id);
      const status = !read ? 'reading' : (final?.decisions.get(c.id) ?? decide(c, policy, [...approved]));
      const inv = c.invoice;
      const no = inv?.invoiceNumber.value ?? null;
      return {
        id: c.id,
        invoiceNo: no ?? c.history.at(-1)?.invoiceNo ?? c.invoiceFile,
        supplier: inv?.supplierName.value ?? c.history.at(-1)?.supplier ?? '',
        pib: inv?.supplierPib.value ?? null,
        account: inv?.supplierAccount.value ?? null,
        issueDate: inv?.issueDate.value ?? null,
        dueDate: inv?.dueDate.value ?? null,
        amount: inv?.totalAmount.value ?? null,
        quotes: inv
          ? { amount: inv.totalAmount.quote, issueDate: inv.issueDate.quote, dueDate: inv.dueDate.quote, pib: inv.supplierPib.quote, account: inv.supplierAccount.quote }
          : null,
        status,
        approvedBy: no ? (approvalNotes.get(no) ?? null) : null,
        invoicePdf: docPath(c.invoicePdf),
        version: c.version,
        corrects: c.corrects?.invoiceNo ?? null,
        history: c.history.map((h) => ({ ...h, invoicePdf: docPath(h.invoicePdf) })),
        notePdf: `data/otpremnice/${c.noteFile.replace('.txt', '.pdf')}`,
        lines: (inv?.lines ?? []).map((l) => ({
          code: l.code,
          name: l.name,
          quantity: l.quantity,
          delivered: c.note?.lines.find((n) => n.code === l.code)?.quantity ?? null,
          expiry: c.note?.lines.find((n) => n.code === l.code)?.expiryDate || null,
          unit: l.unit,
          unitPrice: l.unitPrice,
          vatRate: l.vatRate,
          lineTotal: l.lineTotal,
          quote: l.quote,
          noteQuote: c.note?.lines.find((n) => n.code === l.code)?.quote ?? null,
        })),
        checks: c.checks.map(({ name, ok, blocking, detail, impactRsd, sources }) => ({ name, ok, blocking, detail, impactRsd, sources })),
        errors: c.errors,
        claim: c.claim ?? null,
        claimError: c.claimError ?? null,
      };
    }),
    atStake: sumMinor(state.cases.flatMap((c) => blockingFailures(c)).map((x) => x.impactRsd)),
    paymentTotal: final?.paymentTotal ?? null,
    analyses: state.analyses.map((a) => ({
      key: a.key,
      title: a.title,
      agent: a.agent,
      done: a.done,
      error: a.error ?? null,
      accepted: a.accepted.map((f) => ({ ...f, row: a.rows.find((r) => r.id === f.id) ?? null })),
      rejected: a.rejected,
    })),
    review: state.review?.review ?? null,
    // What each id the reviewer cites stands for, with its sources.
    reviewItems: state.review ? Object.fromEntries([...reviewItems()].map(([id, item]) => [id, reviewItemRef(item)])) : null,
    reviewNote: state.reviewNote ?? null,
    planning: p
      ? {
          asOf: p.asOf,
          expired: p.lots.filter((l) => l.status === 'expired_on_arrival' || l.status === 'expired_unsold'),
          atRisk: p.lots.filter((l) => l.status === 'at_risk'),
          promotions: p.promotions,
          replenishment: p.replenishment.filter((r) => r.flag !== 'ok'),
          topProfit: p.profit.slice(0, 5),
          moving: p.comparison.filter((x) => x.flag === 'rising' || x.flag === 'falling'),
          syntheticParams: p.params?.synthetic ?? null,
        }
      : null,
  };
  // Sources as the dashboard prints them (formatRef strings), amounts as RSD numbers.
  const plain = JSON.parse(moneyJson(s)) as Record<string, unknown>;
  const lines = sourceTexts(plain);
  return { ...plain, refs: { lines, headers: csvHeaders(lines), articles } };
}

function reviewItemRef(item: unknown): { label: string; sources: SourceRef[] } {
  const i = item as { id: string; analyst?: string; finding?: { id: string; headline: string }; data?: { sources?: SourceRef[] }; supplier?: string; decision?: string };
  if (i.finding) return { label: `${i.analyst} · ${i.finding.id}: ${i.finding.headline}`, sources: i.data?.sources ?? [] };
  return { label: `Payment check · ${i.id.slice(3)} (${i.supplier}): ${i.decision}`, sources: [] };
}

const frames: { t: number; s: unknown }[] = [];
let lastFrameJson = '';
let lastFrameAt = -Infinity;
function recordFrame(force = false): void {
  if (!recording) return;
  const t = elapsed();
  if (!force && t - lastFrameAt < 300) return;
  const s = snapshot();
  const json = moneyJson(s);
  if (json === lastFrameJson) return;
  // A copy: the snapshot shares objects (timeline entries, arrays) that change later in the run.
  frames.push({ t, s: JSON.parse(json) as unknown });
  lastFrameJson = json;
  lastFrameAt = t;
}

function writeReplay(): void {
  recordFrame(true);
  for (const c of state.cases) {
    for (const file of [c.invoicePdf, ...c.history.map((h) => h.invoicePdf), `data/otpremnice/${c.noteFile.replace('.txt', '.pdf')}`]) {
      const target = `${DEMO_DIR}/doc/${docPath(file)}`;
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(docFile(file), target);
    }
  }
  writeFileSync(`${DEMO_DIR}/index.html`, pageHtml('replay'));
  // Citations are the same in every frame: store them once.
  const refs = { lines: {} as Record<string, string>, headers: {} as Record<string, string>, articles };
  for (const f of frames) {
    const s = f.s as { refs?: { lines: Record<string, string>; headers: Record<string, string> } };
    Object.assign(refs.lines, s.refs?.lines);
    Object.assign(refs.headers, s.refs?.headers);
    delete s.refs;
  }
  writeFileSync(`${DEMO_DIR}/replay.json`, JSON.stringify({ recordedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', model: config.models.slice(0, modelIndex + 1).join(' → '), refs, frames }));
  console.log(`Replay: ${DEMO_DIR}/index.html + replay.json (${frames.length} frames) — commit docs/demo/ and enable GitHub Pages.`);
}

// Human approval from the dashboard. Same rule as --approve: only an invoice
// that passed every check and waits only because it is above the agent limit.
function approveInvoice(invoiceNo: string): { ok: boolean; message: string } {
  const no = invoiceNo.trim().toUpperCase();
  const c = state.cases.find((x) => x.invoice?.invoiceNumber.value.toUpperCase() === no);
  if (!c?.invoice) return { ok: false, message: `${invoiceNo}: unknown invoice` };
  const current = decide(c, policy, [...approved]);
  if (current === 'approved') return { ok: true, message: `${no} was already approved` };
  if (current === 'held') return { ok: false, message: `${no} is held (${[...c.errors, ...blockingFailures(c).map((x) => x.name)].join(', ')}); a held invoice can't be approved` };
  if (current === 'ready') return { ok: false, message: `${no} is within the agent limit; no approval needed` };
  approved.add(no);
  approvalNotes.set(no, `dashboard at ${new Date().toLocaleTimeString('sr-RS')}`);
  console.log(`[approval] ${no} approved in the dashboard`);
  if (finished) {
    const out = writeOutputs();
    console.log(`[approval] payment draft updated: ${out.paymentFile} (${out.orders.length} orders, ${rsd(out.paymentTotal)})`);
  }
  return { ok: true, message: `${no} approved — added to the payment draft` };
}

const allDone = () => state.cases.every((c) => c.done) && state.analyses.every((a) => a.done) && state.reviewDone;

// Deferred so other handlers for the same event run before the process exits.
function finishIfDone(): void {
  if (!finished && allDone()) setImmediate(() => finish(0));
}

// Decisions, payment draft, recommendations and report. Called at the end of
// the run, and again when an approval is given in the dashboard.
function writeOutputs() {
  const decisions = new Map<string, Decision>(state.cases.map((c) => [c.id, decide(c, policy, [...approved])]));
  const orders: PaymentOrder[] = state.cases
    .filter((c) => ['ready', 'approved'].includes(decisions.get(c.id)!))
    .map((c) => {
      const inv = c.invoice!;
      return {
        status: decisions.get(c.id) as 'ready' | 'approved',
        // Payee from the supplier master, never from how the document names it.
        recipient: findSupplier(master, inv.supplierPib.value)?.naziv ?? inv.supplierName.value,
        recipientAccount: inv.supplierAccount.value,
        amount: inv.totalAmount.value,
        reference: inv.invoiceNumber.value,
        purpose: `Plaćanje po računu ${inv.invoiceNumber.value}`,
        valueDate: inv.dueDate.value,
        payer: master.platilac.naziv,
        payerAccount: master.platilac.racun,
        source: `${c.invoicePdf}: "${inv.totalAmount.quote}"`,
      };
    });
  const paymentTotal = sumMinor(orders.map((o) => o.amount));
  final = { decisions, paymentTotal };

  mkdirSync(OUT_DIR, { recursive: true });
  const paymentFile = orders.length ? `${OUT_DIR}/payment-draft.csv` : null;
  if (paymentFile) writeFileSync(paymentFile, buildPaymentCsv(orders));

  state.planning ??= computePlanning();
  const recommendationsFile = `${OUT_DIR}/recommendations.csv`;
  writeFileSync(recommendationsFile, buildRecommendationsCsv(state.planning.recommendations));
  writeFileSync(`${OUT_DIR}/sales-by-product.csv`, buildSalesCsv(salesByPeriod(ds)));

  const reportFile = `${OUT_DIR}/review.md`;
  writeFileSync(
    reportFile,
    buildReport({
      company: CAFE_NAME,
      cases: state.cases,
      decisions,
      limitRsd: policy.approvalLimitRsd,
      approvalsGiven: [...approved].map((id) => `${id} (${approvalNotes.get(id) ?? 'approved'})`),
      missing: missingDocuments(
        ds.purchases,
        state.cases.flatMap((c) => [c.invoice?.invoiceNumber.value ?? '', c.corrects?.invoiceNo ?? ''].filter(Boolean)),
        state.cases.filter((c) => !c.invoice).map((c) => c.invoiceText)
      ),
      analyses: state.analyses,
      ...(state.review ? { review: state.review } : {}),
      ...(state.reviewNote ? { reviewNote: state.reviewNote } : {}),
      timeline: [...state.timeline.values()].filter((t) => t.status !== 'idle'),
      run: {
        models: config.models.slice(0, modelIndex + 1).join(' → '),
        tokens: `${tokens.input} in / ${tokens.output} out`,
        calls,
        durationS: elapsed() / 1000,
        network: networkStatus,
      },
      paymentFile,
      paymentTotal,
      planning: state.planning,
    })
  );
  return { decisions, orders, paymentFile, paymentTotal, reportFile, recommendationsFile };
}

function finish(exitCode: number): void {
  if (finished) return;
  finished = true;
  const { decisions, orders, paymentFile, paymentTotal, reportFile, recommendationsFile } = writeOutputs();
  const planning = state.planning!;
  if (recording) writeReplay();

  console.log('');
  for (const c of state.cases) {
    const failed = blockingFailures(c).map((x) => x.name);
    const why = c.errors.length ? ' (agent error)' : failed.length ? ` (${failed.join(', ')})` : '';
    const claim = c.claim ? ' + claim drafted' : '';
    const corrected = c.corrects ? ` (corrected invoice v${c.version}, replaces ${c.corrects.invoiceNo})` : '';
    console.log(`${c.invoice?.invoiceNumber.value ?? c.invoiceFile}: ${decisions.get(c.id)}${why}${claim}${corrected}`);
  }
  for (const a of state.analyses) {
    console.log(`${a.agent}: ${a.error ? 'failed' : `${a.accepted.length} findings accepted, ${a.rejected.length} rejected`}`);
  }
  console.log(`Reviewer: ${state.review ? `${state.review.review.actions.length} actions` : state.reviewNote}`);
  const waiting = state.cases.filter((c) => decisions.get(c.id) === 'needs_approval');
  if (waiting.length) {
    const ids = waiting.map((c) => c.invoice!.invoiceNumber.value).join(',');
    console.log(`\nTo approve as a human, re-run with: npm run dev -- --approve ${ids}${dashboardUrl ? ` — or approve it in the dashboard` : ''}`);
  }
  console.log(`\nReport: ${reportFile}`);
  if (paymentFile) console.log(`Payment draft: ${paymentFile} (${orders.length} orders, ${rsd(paymentTotal)})`);
  console.log(`Planning: ${recommendationsFile} (${planning.recommendations.length} rows), ${OUT_DIR}/sales-by-product.csv`);
  console.log(`Run: ${calls} model calls, ${(elapsed() / 1000).toFixed(1)} s, tokens ${tokens.input} in / ${tokens.output} out, Mozaik Network: ${networkStatus}`);
  console.log(`\n${DISCLAIMER}`);

  if (dashboardUrl) {
    console.log(`\nDashboard still open at ${dashboardUrl} — press Ctrl+C to exit.`);
    process.exitCode = exitCode;
    return;
  }
  process.exit(exitCode);
}

// Stop early but still write the report: unfinished work gets the reason.
function abort(reason: string): void {
  if (finished) return;
  for (const c of state.cases) {
    if (c.done) continue;
    c.errors.push(reason);
    c.done = true;
  }
  for (const a of state.analyses) {
    if (a.done) continue;
    a.error = reason;
    a.done = true;
  }
  if (!state.reviewDone) state.reviewNote = `did not finish: ${reason}`;
  for (const t of state.timeline.values()) if (t.status === 'running' || t.status === 'queued') t.status = 'no answer';
  console.error(`\n[error] ${reason}; writing partial report.`);
  finish(1);
}

// ---------------------------------------------------------------------------
// Model errors: retry, wait out rate limits, fall back to other models

// Gemini 429 bodies say which quota was hit and when to retry.
function rateLimitInfo(error: unknown): { perDay: boolean; retryAfterMs: number | undefined } {
  const message = (error as { message?: string } | null)?.message ?? '';
  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return { perDay: /PerDay/i.test(message), retryAfterMs: delay ? Math.ceil(Number(delay[1]) * 1000) : undefined };
}

function describeError(error: unknown): string {
  const e = error as { status?: number; message?: string };
  let message = e?.message ?? String(error);
  try {
    message = JSON.parse(message).error.message ?? message;
  } catch {
    // not a JSON error body
  }
  return `model call failed${e?.status ? ` (${e.status})` : ''}: ${message.split('\n')[0]}`;
}

// No HTTP status / 400 while structured output is on: retry once without it.
// 429 per-minute: wait retryDelay, same model. 429 daily quota: fall back now.
// 503/500: retry with backoff, then fall back. Mozaik doesn't say which loop
// failed, so every pending loop is re-run; repeat answers are ignored.
const RETRYABLE = new Set([429, 500, 503]);
const MAX_SAME_MODEL_RETRIES = 2;
const MAX_RATE_LIMIT_RETRIES = 4;
let sameModelRetries = 0;
let retryScheduled = false;

const isShortRateLimit = (error: unknown) => {
  const { perDay, retryAfterMs } = rateLimitInfo(error);
  return !perDay && (retryAfterMs === undefined || retryAfterMs <= 120_000);
};

// Errors from the optional network client must not trigger model retries.
const isNetworkError = (error: unknown) =>
  /mozaik-network|NetworkClient|network-client/i.test(String((error as Error | null)?.stack ?? error));

function handleModelError(error: unknown): void {
  if (isNetworkError(error)) {
    networkStatus = `error: ${describeError(error).replace(/^model call failed/, 'network')}`;
    console.warn(`[network] ${networkStatus}`);
    return;
  }
  if (allDone()) return; // a late duplicate after everything answered
  if (retryScheduled) return; // parallel loops usually fail together

  const status = (error as { status?: number } | null)?.status;
  if (pendingLoops.size === 0) return stop(describeError(error));

  let delayMs: number;
  let action: string;
  const message = String((error as { message?: string } | null)?.message ?? error);
  if (useStructuredOutput && (status === undefined || status === 400) && /schema|structured|response_?format|json/i.test(message)) {
    // The model or provider rejected the JSON Schema: continue without it.
    useStructuredOutput = false;
    delayMs = 500;
    action = 'without structured output';
  } else if (status !== undefined && !RETRYABLE.has(status)) {
    return stop(describeError(error));
  } else if (status === 429 && isShortRateLimit(error) && sameModelRetries < MAX_RATE_LIMIT_RETRIES) {
    sameModelRetries++;
    delayMs = rateLimitInfo(error).retryAfterMs ?? 30_000;
    action = `on ${currentModel()} (rate limit)`;
  } else if (status !== 429 && sameModelRetries < MAX_SAME_MODEL_RETRIES) {
    // 503/500, or an error without HTTP status (e.g. "fetch failed"): back off.
    sameModelRetries++;
    delayMs = 2000 * 2 ** sameModelRetries;
    action = `on ${currentModel()}`;
  } else if (modelIndex + 1 < config.models.length) {
    modelIndex++;
    sameModelRetries = 0;
    delayMs = 1000;
    action = `on fallback model ${currentModel()}`;
  } else {
    return stop(describeError(error));
  }

  retryScheduled = true;
  console.error(`[retry] ${describeError(error)}\n[retry] re-running ${pendingLoops.size} pending agent(s) ${action} in ${delayMs / 1000}s`);
  setTimeout(() => {
    retryScheduled = false;
    callQueue.length = 0; // queued calls are pending too and get re-run below
    for (const loop of [...pendingLoops.values()]) run(loop.agent, loop.message, loop.output);
    pumpQueue();
  }, delayMs);
}

process.on('unhandledRejection', handleModelError);
process.on('uncaughtException', handleModelError);
setTimeout(() => abort(`no answer within ${config.timeoutMs} ms`), config.timeoutMs);

// ---------------------------------------------------------------------------
// Optional Mozaik Network: visibility only (peers mirror agent names, the
// work happens in this runtime). Background, own timeout, never fails a run.

let networkStatus = process.env.MOZAIK_INVITE?.trim() ? 'connecting' : 'off (MOZAIK_INVITE not set)';
const NETWORK_TIMEOUT_MS = 15_000;

async function connectNetworkAgents(): Promise<void> {
  const link = readInviteLink(process.env.MOZAIK_INVITE!.trim(), HOSTED_NETWORK);
  if (!link) throw new Error('MOZAIK_INVITE must be a quoted link like "https://network.app.jigjoy.ai#nt_..." or a bare nt_ invite');
  const client = new NetworkClient({ origin: link.origin });
  for (const { name } of agents.values()) {
    const peer = await client.createPeer({ name, role: 'agent', capabilities: ['message'], invite: link.invite, policy: { rules: [] } });
    if (!peer.invitedTo) throw new Error(`network did not assign a network to peer "${name}"`);
    await joinNetwork(peer, peer.invitedTo, client);
  }
}

function startNetwork(): void {
  if (networkStatus.startsWith('off')) return;
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`timed out after ${NETWORK_TIMEOUT_MS / 1000}s`)), NETWORK_TIMEOUT_MS).unref()
  );
  Promise.race([connectNetworkAgents(), timeout])
    .then(() => {
      networkStatus = `connected (${agents.size} peers)`;
    })
    .catch((error: unknown) => {
      networkStatus = `skipped: ${error instanceof Error ? error.message : String(error)}`;
      console.warn(`[network] ${networkStatus}`);
    });
}

// ---------------------------------------------------------------------------
// Start: analysts and all clerks at once (the queue only spaces them out to
// the rate limit); matching, claims and the reviewer follow from events.

console.log(`StockMind AI — café finance desk for Kafe „Plava Šolja“ (models: ${config.models.join(' → ')})`);
console.log(
  `${state.cases.length} invoice/delivery-note pairs, ${ds.sales.length} POS rows · ${agents.size} agents · approval limit ${rsd(policy.approvalLimitRsd)} · max ${config.requestsPerMinute} model calls/min`
);
if (approved.size) console.log(`Human approval given for: ${[...approved].join(', ')}`);
console.log('');

async function main(): Promise<void> {
  if (dashboardWanted) {
    const dashboard = await startDashboard(Number(process.env.DASHBOARD_PORT ?? 3000), snapshot, { approve: approveInvoice, correct: submitCorrection, uploadsDir: UPLOADS_DIR });
    if (dashboard) {
      dashboardUrl = dashboard.url;
      console.log(`Live dashboard: ${dashboardUrl}\n`);
    }
  }
  startNetwork();
  for (const a of state.analyses) {
    if (a.key !== 'planning') run(analystAgent.get(a.key)!, rowsMessage(a.rows), FINDINGS_OUTPUT_FORMAT);
  }
  for (const c of state.cases) {
    const { invoice, note } = clerks.get(c.id)!;
    run(invoice, documentMessage(c.invoicePdf, c.invoiceText), INVOICE_OUTPUT);
    run(note, documentMessage(`data/otpremnice/${c.noteFile.replace('.txt', '.pdf')}`, c.noteText), NOTE_OUTPUT);
  }
}

void main();

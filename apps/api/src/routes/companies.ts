// Company onboarding (E07-T1): the endpoints behind the onboarding wizard
// (apps/web/src/pages/onboarding). Everything runs inside the tenant
// transaction of the selected org (X-Org-Id) and is checked with
// requirePermission('company.settings', …): creating a company is an action on
// the organization (an agency admin), the rest on the company (an agency
// admin, or the bookkeeper it is assigned to). Every change writes an
// audit_log row in the same transaction.
//
//   POST /api/companies                                   create (step 1)
//   GET  /api/companies/:companyId/onboarding              everything the wizard shows, and the checklist
//   PATCH /api/companies/:companyId                         change the company details (step 1)
//   POST /api/companies/:companyId/locations               add a location (step 2)
//   POST /api/companies/:companyId/bank-accounts           add a payer bank account, mod 97 (step 3)
//   PUT  /api/companies/:companyId/policy                   the approval policy (step 4, updateCompanyPolicy)
//   PUT  /api/companies/:companyId/access-settings          the can() settings (step 4)
//   POST /api/companies/:companyId/onboarding/steps/:step  mark a step done (resume point)
//
// Progress is company.onboarding_done (the steps a person completed); the
// checklist is read from the data itself (locations, accounts, owner,
// suppliers, price lists, SEF connection).
//
// Not built (open questions), marked TODO below:
// - PIB checksum (MOD 11,10 is a verify item) and MB checksum (OQ-23): only
//   the format is checked;
// - prefill from the APR / NBS registers (OQ-26);
// - connecting the company's SEF API key (OQ-01, E08-T1): the checklist only
//   reads whether a sef_connection exists.

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { sql } from 'kysely';

import { audit, type Actor as AuditActor } from '../../../../packages/db/src/audit.js';
import { toJsonb } from '../../../../packages/db/src/codec.js';
import { companyPolicy, updateCompanyPolicy } from '../../../../packages/db/src/repositories/policy.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { parseAccessSettings, type AccessSettings } from '../../../../packages/domain/src/access.js';
import { DEFAULT_POLICY, type Policy } from '../../../../packages/domain/src/ap.js';
import { belgradeLocal } from '../../../../packages/domain/src/dates.js';
import { policyProblems } from '../../../../packages/domain/src/policy.js';
import { normalizeAccount, validateAccount } from '../../../../packages/domain/src/validation.js';
import type { ApiEnv } from '../middleware.js';
import { companyParam, requirePermission, type ResourceResolver } from '../permissions.js';

// The wizard's steps, in order (the check constraint in
// migrations/20261219_e07t1_company_onboarding lists the same ids).
export const ONBOARDING_STEPS = ['company', 'locations', 'bank_accounts', 'policy', 'owner', 'suppliers', 'sef', 'review'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
const isStep = (v: unknown): v is OnboardingStep => (ONBOARDING_STEPS as readonly unknown[]).includes(v);

// What the checklist reports as still missing.
export const CHECKLIST_ITEMS = ['location', 'bank_account', 'policy', 'owner', 'suppliers', 'price_list', 'sef'] as const;
export type ChecklistItem = (typeof CHECKLIST_ITEMS)[number];

// The policy on the wire: amounts in para as digit strings (JSON has no
// bigint), everything else as in ap.ts Policy.
export type WirePolicy = Omit<Policy, 'approvalLimitRsd' | 'amountTolerancePara' | 'priceTolerance'> & {
  approvalLimitRsd: string;
  amountTolerancePara: string;
  priceTolerance: { para: string } | { pct: number };
};

export interface OnboardingStatus {
  company: { id: string; name: string; pib: string; mb: string | null; address: string | null; vatPayer: boolean };
  steps: { id: OnboardingStep; done: boolean }[];
  next: OnboardingStep | null; // where the wizard resumes; null when every step is done
  locations: { id: string; name: string; address: string | null; dayCutoff: string }[];
  bankAccounts: { id: string; accountNumber: string; bankName: string | null; isDefault: boolean; status: string }[];
  policy: WirePolicy;
  policyVersion: number;
  accessSettings: AccessSettings;
  members: { userId: string; name: string; role: string }[]; // who may be listed as an approver
  checklist: { item: ChecklistItem; ok: boolean }[];
}

// A field-level problem; the web shows its own message for each code.
export interface Problem {
  field: string;
  code: string;
}

type Data = Record<string, unknown>;
const isRecord = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v);

// TODO(verify): PIB control digit (MOD 11,10, E01-T5). Format only for now.
const PIB = /^\d{9}$/;
// TODO(OQ-23): MB control digit. Format only for now.
const MB = /^\d{8}$/;
const CUTOFF = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_TEXT = 200;

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function optionalText(body: Data, key: string, problems: Problem[]): string | null {
  const v = body[key];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > MAX_TEXT) {
    problems.push({ field: key, code: 'invalid' });
    return null;
  }
  return v.trim() || null;
}

function requiredText(body: Data, key: string, problems: Problem[]): string {
  const v = text(body[key]);
  if (!v) problems.push({ field: key, code: 'required' });
  else if (v.length > MAX_TEXT) problems.push({ field: key, code: 'too_long' });
  return v ?? '';
}

interface CompanyDetails {
  name: string;
  pib: string;
  mb: string | null;
  address: string | null;
  vatPayer: boolean;
}

function companyDetails(body: Data, problems: Problem[]): CompanyDetails {
  const name = requiredText(body, 'name', problems);
  const pib = typeof body.pib === 'string' ? body.pib.trim() : '';
  if (!pib) problems.push({ field: 'pib', code: 'required' });
  else if (!PIB.test(pib)) problems.push({ field: 'pib', code: 'pib_format' });
  const mb = optionalText(body, 'mb', problems);
  if (mb !== null && !MB.test(mb)) problems.push({ field: 'mb', code: 'mb_format' });
  const address = optionalText(body, 'address', problems);
  if (typeof body.vatPayer !== 'boolean') problems.push({ field: 'vatPayer', code: 'required' });
  return { name, pib, mb, address, vatPayer: body.vatPayer === true };
}

const PARA = /^\d{1,18}$/;
const paraFromWire = (v: unknown): unknown => (typeof v === 'string' && PARA.test(v) ? BigInt(v) : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : v);

// A submitted policy with its amounts turned into bigint para; anything else
// is left as it is, for policyProblems to report.
function policyFromWire(body: unknown): unknown {
  if (!isRecord(body)) return body;
  const p: Data = { ...body };
  if ('approvalLimitRsd' in p) p.approvalLimitRsd = paraFromWire(p.approvalLimitRsd);
  if ('amountTolerancePara' in p) p.amountTolerancePara = paraFromWire(p.amountTolerancePara);
  if (isRecord(p.priceTolerance) && 'para' in p.priceTolerance) p.priceTolerance = { ...p.priceTolerance, para: paraFromWire(p.priceTolerance.para) };
  return p;
}

const policyToWire = (p: Policy): WirePolicy => ({
  ...p,
  approvalLimitRsd: p.approvalLimitRsd.toString(),
  amountTolerancePara: p.amountTolerancePara.toString(),
  priceTolerance: 'para' in p.priceTolerance ? { para: p.priceTolerance.para.toString() } : { pct: p.priceTolerance.pct },
});

const today = () => belgradeLocal(new Date()).date;

const actorOf = (c: Context<ApiEnv>): AuditActor => ({ userId: c.get('principal').user.id });
const uaOf = (c: Context<ApiEnv>): { ua?: string } => {
  const ua = c.req.header('user-agent');
  return ua ? { ua } : {};
};

const tx = (c: Context<ApiEnv>): Tx => {
  const trx = c.get('tx');
  if (!trx) throw new Error('companies routes run after requirePermission, inside the tenant transaction');
  return trx;
};

async function body(c: Context<ApiEnv>): Promise<Data | null> {
  const value: unknown = await c.req.json().catch(() => null);
  return isRecord(value) ? value : null;
}

const invalid = (c: Context<ApiEnv>, problems: Problem[]) => c.json({ error: 'invalid', problems }, 400);

const pibTaken = async (trx: Tx, pib: string, exceptId?: string) =>
  (await trx
    .selectFrom('company')
    .select('id')
    .where('pib', '=', pib)
    .$if(exceptId !== undefined, (q) => q.where('id', '<>', exceptId!))
    .executeTakeFirst()) !== undefined;

// Adds a step to company.onboarding_done (in wizard order) and audits it; a
// step already done changes nothing.
async function markDone(trx: Tx, companyId: string, step: OnboardingStep, actor: AuditActor, ua: { ua?: string }): Promise<void> {
  const c = await trx.selectFrom('company').select('onboarding_done').where('id', '=', companyId).forUpdate().executeTakeFirstOrThrow();
  if (c.onboarding_done.includes(step)) return;
  const done = ONBOARDING_STEPS.filter((s) => s === step || c.onboarding_done.includes(s));
  await trx.updateTable('company').set({ onboarding_done: done }).where('id', '=', companyId).execute();
  await audit(trx, { actor, action: 'company.onboarding_step', entity: 'company', id: companyId, before: { onboardingDone: c.onboarding_done }, after: { onboardingDone: done }, ...ua });
}

export async function onboardingStatus(trx: Tx, companyId: string): Promise<OnboardingStatus> {
  const co = await trx
    .selectFrom('company')
    .select(['id', 'org_id', 'name', 'pib', 'mb', 'address', 'vat_payer', 'access_settings', 'onboarding_done'])
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();
  const policy = await companyPolicy(trx, companyId);
  if (!policy) throw new Error(`company ${companyId} not found`);
  const locations = await trx.selectFrom('location').select(['id', 'name', 'address', 'day_cutoff']).where('company_id', '=', companyId).orderBy('created_at').orderBy('id').execute();
  const accounts = await trx
    .selectFrom('company_bank_account')
    .select(['id', 'account_number', 'bank_name', 'is_default', 'status'])
    .where('company_id', '=', companyId)
    .where('valid_to', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  // Who may be an approver (updateCompanyPolicy): the org's members and the company's.
  const orgMembers = await trx
    .selectFrom('org_membership as m')
    .innerJoin('app_user as u', 'u.id', 'm.user_id')
    .select(['u.id as userId', 'u.display_name as name', 'm.role'])
    .where('m.org_id', '=', co.org_id)
    .where('u.disabled_at', 'is', null)
    .execute();
  const companyMembers = await trx
    .selectFrom('company_membership as m')
    .innerJoin('app_user as u', 'u.id', 'm.user_id')
    .select(['u.id as userId', 'u.display_name as name', 'm.role'])
    .where('m.company_id', '=', companyId)
    .where('u.disabled_at', 'is', null)
    .execute();
  const members: OnboardingStatus['members'] = [...orgMembers, ...companyMembers].sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
  const owner =
    members.some((m) => m.role === 'client_owner') ||
    (await trx
      .selectFrom('invitation')
      .select('id')
      .where('company_id', '=', companyId)
      .where('company_role', '=', 'client_owner')
      .where('accepted_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date())
      .executeTakeFirst()) !== undefined;
  const suppliers = await trx.selectFrom('supplier').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst();
  const priceList = await trx.selectFrom('price_list').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst();
  const sef = await trx.selectFrom('sef_connection').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst();

  const done = co.onboarding_done;
  const ok: Record<ChecklistItem, boolean> = {
    location: locations.length > 0,
    bank_account: accounts.some((a) => a.is_default),
    policy: done.includes('policy'),
    owner,
    suppliers: suppliers !== undefined,
    price_list: priceList !== undefined,
    // TODO(OQ-01, E08-T1): connecting SEF isn't built; this only reads whether a connection exists.
    sef: sef !== undefined,
  };
  return {
    company: { id: co.id, name: co.name, pib: co.pib, mb: co.mb, address: co.address, vatPayer: co.vat_payer },
    steps: ONBOARDING_STEPS.map((id) => ({ id, done: done.includes(id) })),
    next: ONBOARDING_STEPS.find((s) => !done.includes(s)) ?? null,
    locations: locations.map((l) => ({ id: l.id, name: l.name, address: l.address, dayCutoff: l.day_cutoff })),
    bankAccounts: accounts.map((a) => ({ id: a.id, accountNumber: a.account_number, bankName: a.bank_name, isDefault: a.is_default, status: a.status })),
    policy: policyToWire(policy.policy),
    policyVersion: policy.version,
    accessSettings: parseAccessSettings(co.access_settings),
    members,
    checklist: CHECKLIST_ITEMS.map((item) => ({ item, ok: ok[item] })),
  };
}

// The selected organization itself: creating a company in it.
const orgResource: ResourceResolver = async (c) => {
  const orgId = c.get('orgId');
  return orgId ? { orgId } : null;
};

const status = async (c: Context<ApiEnv>, companyId: string, code: 200 | 201 = 200) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await onboardingStatus(tx(c), companyId), code);
};

// tenant: authMiddleware with { tenant: true }. Mounted at /api/companies
// (app.ts); GET /api/companies itself stays in app.ts.
export function companyRoutes(tenant: MiddlewareHandler<ApiEnv>): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const settings = requirePermission('company.settings', companyParam());

  // Step 1: create the company. Defaults are always written, so a company
  // never reaches matching without a policy.
  // TODO(OQ-26): prefill name, MB and address from the APR / NBS registers by PIB.
  r.post('/', tenant, requirePermission('company.settings', orgResource), async (c) => {
    const trx = tx(c);
    const b = await body(c);
    if (!b) return invalid(c, [{ field: 'body', code: 'invalid' }]);
    const problems: Problem[] = [];
    const d = companyDetails(b, problems);
    if (problems.length) return invalid(c, problems);
    if (await pibTaken(trx, d.pib)) return c.json({ error: 'pib_taken', problems: [{ field: 'pib', code: 'pib_taken' }] }, 409);
    const created = await trx
      .insertInto('company')
      .values({
        org_id: c.get('orgId')!,
        name: d.name,
        pib: d.pib,
        mb: d.mb,
        address: d.address,
        vat_payer: d.vatPayer,
        approval_policy: toJsonb(DEFAULT_POLICY),
        onboarding_done: ['company'],
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(trx, { actor: actorOf(c), action: 'company.create', entity: 'company', id: created.id, before: null, after: { ...d, policy: DEFAULT_POLICY, onboardingDone: ['company'] }, ...uaOf(c) });
    return status(c, created.id, 201);
  });

  r.get('/:companyId/onboarding', tenant, settings, (c) => status(c, c.req.param('companyId')));

  r.patch('/:companyId', tenant, settings, async (c) => {
    const trx = tx(c);
    const companyId = c.req.param('companyId');
    const b = await body(c);
    if (!b) return invalid(c, [{ field: 'body', code: 'invalid' }]);
    const problems: Problem[] = [];
    const d = companyDetails(b, problems);
    if (problems.length) return invalid(c, problems);
    if (await pibTaken(trx, d.pib, companyId)) return c.json({ error: 'pib_taken', problems: [{ field: 'pib', code: 'pib_taken' }] }, 409);
    const before = await trx.selectFrom('company').select(['name', 'pib', 'mb', 'address', 'vat_payer']).where('id', '=', companyId).forUpdate().executeTakeFirstOrThrow();
    const was: CompanyDetails = { name: before.name, pib: before.pib, mb: before.mb, address: before.address, vatPayer: before.vat_payer };
    if (JSON.stringify(was) !== JSON.stringify(d)) {
      await trx
        .updateTable('company')
        .set({ name: d.name, pib: d.pib, mb: d.mb, address: d.address, vat_payer: d.vatPayer, version: sql<number>`version + 1` })
        .where('id', '=', companyId)
        .execute();
      await audit(trx, { actor: actorOf(c), action: 'company.update', entity: 'company', id: companyId, before: { ...was }, after: { ...d }, ...uaOf(c) });
    }
    await markDone(trx, companyId, 'company', actorOf(c), uaOf(c));
    return status(c, companyId);
  });

  // Step 2: a location (venue) with its business-day cut-off.
  r.post('/:companyId/locations', tenant, settings, async (c) => {
    const trx = tx(c);
    const companyId = c.req.param('companyId');
    const b = await body(c);
    if (!b) return invalid(c, [{ field: 'body', code: 'invalid' }]);
    const problems: Problem[] = [];
    const name = requiredText(b, 'name', problems);
    const address = optionalText(b, 'address', problems);
    const dayCutoff = b.dayCutoff === undefined || b.dayCutoff === '' ? '00:00' : b.dayCutoff;
    if (typeof dayCutoff !== 'string' || !CUTOFF.test(dayCutoff)) problems.push({ field: 'dayCutoff', code: 'cutoff_format' });
    if (problems.length) return invalid(c, problems);
    const { id } = await trx
      .insertInto('location')
      .values({ org_id: c.get('orgId')!, company_id: companyId, name, address, day_cutoff: dayCutoff as string })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(trx, { actor: actorOf(c), action: 'location.create', entity: 'location', id, before: null, after: { companyId, name, address, dayCutoff }, ...uaOf(c) });
    return status(c, companyId, 201);
  });

  // Step 3: the payer's own bank account, checked with mod 97. The first one
  // is the default for payment orders; isDefault moves the default.
  r.post('/:companyId/bank-accounts', tenant, settings, async (c) => {
    const trx = tx(c);
    const companyId = c.req.param('companyId');
    const b = await body(c);
    if (!b) return invalid(c, [{ field: 'body', code: 'invalid' }]);
    const problems: Problem[] = [];
    const input = typeof b.accountNumber === 'string' ? b.accountNumber : '';
    const account = normalizeAccount(input);
    if (!input.trim()) problems.push({ field: 'accountNumber', code: 'required' });
    else if (!account) problems.push({ field: 'accountNumber', code: 'account_format' });
    else if (!validateAccount(account)) problems.push({ field: 'accountNumber', code: 'account_checksum' });
    const bankName = optionalText(b, 'bankName', problems);
    if (b.isDefault !== undefined && typeof b.isDefault !== 'boolean') problems.push({ field: 'isDefault', code: 'invalid' });
    if (problems.length || !account) return invalid(c, problems);

    const current = await trx.selectFrom('company_bank_account').select(['id', 'account_number', 'is_default']).where('company_id', '=', companyId).execute();
    if (current.some((a) => a.account_number === account)) return c.json({ error: 'account_exists', problems: [{ field: 'accountNumber', code: 'account_exists' }] }, 409);
    const isDefault = b.isDefault === true || !current.some((a) => a.is_default);
    const previousDefault = current.find((a) => a.is_default);
    if (isDefault && previousDefault) {
      await trx.updateTable('company_bank_account').set({ is_default: false, version: sql<number>`version + 1` }).where('id', '=', previousDefault.id).execute();
      await audit(trx, { actor: actorOf(c), action: 'company_bank_account.update', entity: 'company_bank_account', id: previousDefault.id, before: { isDefault: true }, after: { isDefault: false }, ...uaOf(c) });
    }
    // The company's own account, entered by the person onboarding it: confirmed
    // by them. (Supplier accounts have their own confirmation workflow, E07-T2.)
    const userId = c.get('principal').user.id;
    const { id } = await trx
      .insertInto('company_bank_account')
      .values({
        org_id: c.get('orgId')!,
        company_id: companyId,
        account_number: account,
        bank_name: bankName,
        status: 'confirmed',
        is_default: isDefault,
        verified_by: userId,
        verified_at: new Date(),
        valid_from: today(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(trx, { actor: actorOf(c), action: 'company_bank_account.create', entity: 'company_bank_account', id, before: null, after: { companyId, accountNumber: account, bankName, isDefault, status: 'confirmed' }, ...uaOf(c) });
    return status(c, companyId, 201);
  });

  // Step 4: the approval policy, through updateCompanyPolicy (validated, a
  // new policy_version, audited). Saving marks the step done even when the
  // defaults are kept.
  // TODO(E10-T4): on a company with open cases the worker's policyChanged
  // event should follow, so they are re-decided; during onboarding there are none.
  r.put('/:companyId/policy', tenant, settings, async (c) => {
    const trx = tx(c);
    const companyId = c.req.param('companyId');
    const submitted = policyFromWire(await c.req.json().catch(() => null));
    const problems = policyProblems(submitted);
    if (problems.length) return c.json({ error: 'invalid_policy', problems }, 400);
    try {
      await updateCompanyPolicy(trx, companyId, submitted as Policy, actorOf(c));
    } catch (error) {
      // Only the approvers check throws here (nothing is written before it).
      return c.json({ error: 'invalid_policy', problems: [error instanceof Error ? error.message : String(error)] }, 400);
    }
    await markDone(trx, companyId, 'policy', actorOf(c), uaOf(c));
    return status(c, companyId);
  });

  r.put('/:companyId/access-settings', tenant, settings, async (c) => {
    const trx = tx(c);
    const companyId = c.req.param('companyId');
    const b = await body(c);
    const problems: Problem[] = [];
    for (const key of ['ownerSefDecisions', 'confirmAndExport'] as const) if (typeof b?.[key] !== 'boolean') problems.push({ field: key, code: 'required' });
    if (!b || problems.length) return invalid(c, problems);
    const next: AccessSettings = { ownerSefDecisions: b.ownerSefDecisions === true, confirmAndExport: b.confirmAndExport === true };
    const row = await trx.selectFrom('company').select('access_settings').where('id', '=', companyId).forUpdate().executeTakeFirstOrThrow();
    const before = parseAccessSettings(row.access_settings);
    if (before.ownerSefDecisions !== next.ownerSefDecisions || before.confirmAndExport !== next.confirmAndExport) {
      await trx.updateTable('company').set({ access_settings: toJsonb(next), version: sql<number>`version + 1` }).where('id', '=', companyId).execute();
      await audit(trx, { actor: actorOf(c), action: 'company.access_settings_change', entity: 'company', id: companyId, before: { ...before }, after: { ...next }, ...uaOf(c) });
    }
    return status(c, companyId);
  });

  // Marks a step done: the resume point. Locations and bank accounts need at
  // least one location and a default account; the hand-over steps (owner,
  // suppliers, SEF) and the review only record that the person went past them.
  r.post('/:companyId/onboarding/steps/:step', tenant, settings, async (c) => {
    const trx = tx(c);
    const companyId = c.req.param('companyId');
    const step = c.req.param('step');
    if (!isStep(step)) return c.json({ error: 'unknown_step' }, 404);
    if (step === 'locations') {
      const any = await trx.selectFrom('location').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst();
      if (!any) return c.json({ error: 'step_incomplete', problems: [{ field: 'locations', code: 'no_location' }] }, 409);
    }
    if (step === 'bank_accounts') {
      const any = await trx.selectFrom('company_bank_account').select('id').where('company_id', '=', companyId).where('is_default', '=', true).limit(1).executeTakeFirst();
      if (!any) return c.json({ error: 'step_incomplete', problems: [{ field: 'bankAccounts', code: 'no_bank_account' }] }, 409);
    }
    await markDone(trx, companyId, step, actorOf(c), uaOf(c));
    return status(c, companyId);
  });

  return r;
}

// Reading and validating a company's decision policy (E10-T4; the Policy type
// and its defaults are in ap.ts). Used for company.approval_policy and for the
// policy snapshot in every decision_log row, so a decision can be replayed
// with the policy it was made with.
//
// The E10-T1 shape (priceTolerancePara, optional priceTolerancePct, no
// approval or upgrade fields) is still read, as the equivalent policy: the
// price tolerance in para, or in % when priceTolerancePct was set; approval
// only above the limit, by any approver; no warning made blocking. Snapshots in
// decision_log are immutable, so this stays for as long as such rows exist.

import { DEFAULT_POLICY, WARNING_CHECKS, type Policy } from './ap.js';
import type { Minor } from './money.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYS = Object.keys(DEFAULT_POLICY) as (keyof Policy)[];
const MAX_SHORT_EXPIRY_DAYS = 365;

type Data = Record<string, unknown>;

const isRecord = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPara = (v: unknown): v is Minor => typeof v === 'bigint' && v >= 0n;
const duplicates = (xs: readonly unknown[]) => xs.filter((x, i) => xs.indexOf(x) !== i);

// What is wrong with a stored or submitted policy (current shape); [] when
// it is valid. Amounts must be Minor (bigint para, as revived by the codec).
export function policyProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['the policy is not an object'];
  const p = value;
  const problems: string[] = [];
  const unknown = Object.keys(p).filter((k) => !(KEYS as string[]).includes(k));
  if (unknown.length) problems.push(`unknown fields: ${unknown.join(', ')}`);
  const missing = KEYS.filter((k) => !(k in p));
  if (missing.length) problems.push(`missing fields: ${missing.join(', ')}`);

  if ('approvalLimitRsd' in p && !isPara(p.approvalLimitRsd)) problems.push('approvalLimitRsd must be an amount in para, 0 or more');
  if ('approvalBelowLimit' in p && typeof p.approvalBelowLimit !== 'boolean') problems.push('approvalBelowLimit must be true or false');
  if ('approvers' in p) {
    const a = p.approvers;
    if (!Array.isArray(a) || !a.every((x) => typeof x === 'string' && UUID.test(x))) problems.push('approvers must be a list of user ids');
    else if (duplicates(a).length) problems.push(`approvers lists ${duplicates(a).join(', ')} more than once`);
  }
  if ('shortExpiryDays' in p) {
    const d = p.shortExpiryDays;
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > MAX_SHORT_EXPIRY_DAYS) problems.push(`shortExpiryDays must be a whole number of days from 0 to ${MAX_SHORT_EXPIRY_DAYS}`);
  }
  if ('priceTolerance' in p) {
    const t = p.priceTolerance;
    const keys = isRecord(t) ? Object.keys(t) : [];
    const ok =
      isRecord(t) &&
      keys.length === 1 &&
      (('para' in t && isPara(t.para)) || ('pct' in t && typeof t.pct === 'number' && Number.isFinite(t.pct) && t.pct >= 0 && t.pct <= 100));
    if (!ok) problems.push('priceTolerance must be { para: <amount in para, 0 or more> } or { pct: <0 to 100> }');
  }
  if ('amountTolerancePara' in p && !isPara(p.amountTolerancePara)) problems.push('amountTolerancePara must be an amount in para, 0 or more');
  if ('vatRounding' in p) {
    const v = p.vatRounding;
    const ok = isRecord(v) && Object.keys(v).length === 2 && (v.scope === 'line' || v.scope === 'document') && (v.mode === 'half-up' || v.mode === 'half-even');
    if (!ok) problems.push("vatRounding must be { scope: 'line' | 'document', mode: 'half-up' | 'half-even' }");
  }
  if ('blockingWarnings' in p) {
    const w = p.blockingWarnings;
    if (!Array.isArray(w) || !w.every((x) => (WARNING_CHECKS as readonly unknown[]).includes(x))) problems.push(`blockingWarnings may only list ${WARNING_CHECKS.join(', ')}`);
    else if (duplicates(w).length) problems.push(`blockingWarnings lists ${duplicates(w).join(', ')} more than once`);
  }
  return problems;
}

// The E10-T1 shape, as the equivalent current policy (see the top).
function upgradeLegacy(p: Data): Data {
  if (!('priceTolerancePara' in p) || 'priceTolerance' in p) return p;
  const { priceTolerancePara, priceTolerancePct, ...rest } = p;
  return {
    approvalBelowLimit: false,
    approvers: [],
    blockingWarnings: [],
    ...rest,
    priceTolerance: priceTolerancePct !== undefined ? { pct: priceTolerancePct } : { para: priceTolerancePara },
  };
}

// A policy read back from jsonb (or submitted), checked; throws with every
// problem. The result holds only Policy's fields, in a fresh object.
export function parsePolicy(value: unknown, where = 'policy'): Policy {
  const p = isRecord(value) ? upgradeLegacy(value) : value;
  const problems = policyProblems(p);
  if (problems.length) throw new Error(`${where} is not a valid policy: ${problems.join('; ')}`);
  const v = p as unknown as Policy;
  return {
    approvalLimitRsd: v.approvalLimitRsd,
    approvalBelowLimit: v.approvalBelowLimit,
    approvers: [...v.approvers],
    shortExpiryDays: v.shortExpiryDays,
    priceTolerance: 'para' in v.priceTolerance ? { para: v.priceTolerance.para } : { pct: v.priceTolerance.pct },
    amountTolerancePara: v.amountTolerancePara,
    vatRounding: { scope: v.vatRounding.scope, mode: v.vatRounding.mode },
    blockingWarnings: [...v.blockingWarnings],
  };
}

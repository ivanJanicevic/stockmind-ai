// The onboarding endpoints (apps/api/src/routes/companies.ts, E07-T1). The
// server keeps the progress: GET …/onboarding says where the wizard resumes.

import { api, ApiError } from '../../session/api';

export const STEPS = ['company', 'locations', 'bank_accounts', 'policy', 'owner', 'suppliers', 'sef', 'review'] as const;
export type Step = (typeof STEPS)[number];

export type ChecklistItem = 'location' | 'bank_account' | 'policy' | 'owner' | 'suppliers' | 'price_list' | 'sef';

// Amounts in para as digit strings.
export type Policy = {
  approvalLimitRsd: string;
  approvalBelowLimit: boolean;
  approvers: string[];
  shortExpiryDays: number;
  priceTolerance: { para: string } | { pct: number };
  amountTolerancePara: string;
  vatRounding: { scope: 'line' | 'document'; mode: 'half-up' | 'half-even' };
  blockingWarnings: string[];
};

export type AccessSettings = { ownerSefDecisions: boolean; confirmAndExport: boolean };

export type CompanyDetails = { name: string; pib: string; mb: string | null; address: string | null; vatPayer: boolean };

export type OnboardingStatus = {
  company: CompanyDetails & { id: string };
  steps: { id: Step; done: boolean }[];
  next: Step | null;
  locations: { id: string; name: string; address: string | null; dayCutoff: string }[];
  bankAccounts: { id: string; accountNumber: string; bankName: string | null; isDefault: boolean; status: string }[];
  policy: Policy;
  policyVersion: number;
  accessSettings: AccessSettings;
  members: { userId: string; name: string; role: string }[];
  checklist: { item: ChecklistItem; ok: boolean }[];
};

const send = (path: string, method: string, body: unknown) =>
  api<OnboardingStatus>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const base = (companyId: string) => `/api/companies/${encodeURIComponent(companyId)}`;

export const fetchOnboarding = (companyId: string) => api<OnboardingStatus>(`${base(companyId)}/onboarding`);
export const createCompany = (details: CompanyDetails) => send('/api/companies', 'POST', details);
export const updateCompany = (companyId: string, details: CompanyDetails) => send(base(companyId), 'PATCH', details);
export const addLocation = (companyId: string, location: { name: string; address: string; dayCutoff: string }) =>
  send(`${base(companyId)}/locations`, 'POST', location);
export const addBankAccount = (companyId: string, account: { accountNumber: string; bankName: string; isDefault: boolean }) =>
  send(`${base(companyId)}/bank-accounts`, 'POST', account);
export const savePolicy = (companyId: string, policy: Policy) => send(`${base(companyId)}/policy`, 'PUT', policy);
export const saveAccessSettings = (companyId: string, settings: AccessSettings) =>
  send(`${base(companyId)}/access-settings`, 'PUT', settings);
export const completeStep = (companyId: string, step: Step) => send(`${base(companyId)}/onboarding/steps/${step}`, 'POST', {});

// A refused request: the field problems ({ field, code }) and the policy
// problems (plain text from the server's policy check).
export type Problems = { fields: Record<string, string>; policy: string[] };

export function problemsOf(error: unknown): Problems | null {
  if (!(error instanceof ApiError) || typeof error.body !== 'object' || error.body === null) return null;
  const list = (error.body as { problems?: unknown }).problems;
  if (!Array.isArray(list)) return null;
  const fields: Record<string, string> = {};
  const policy: string[] = [];
  for (const p of list as unknown[]) {
    if (typeof p === 'string') policy.push(p);
    else if (typeof p === 'object' && p !== null) {
      const { field, code } = p as { field?: unknown; code?: unknown };
      if (typeof field === 'string' && typeof code === 'string') fields[field] ??= code;
    }
  }
  return { fields, policy };
}

// "50.000", "50.000,00" or "50000" RSD → para as a digit string; null if it
// isn't an amount.
export function parseRsd(input: string): string | null {
  const s = input.trim().replace(/\s/g, '');
  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const whole = (m[1] ?? '').replace(/\./g, '');
  const cents = (m[2] ?? '').padEnd(2, '0');
  return (BigInt(whole) * 100n + BigInt(cents || '0')).toString();
}

// GET /api/owner/home and GET /api/owner/cases/:caseId
// (apps/api/src/routes/owner.ts): the owner's home screen and held-case view. The states are decide()'s, read through the API; the browser only
// formats them. Money is para as a digit string; every figure carries its
// sources.

import { api } from '../session/api';
import type { CaseState } from '../ui/Badge';

// Where a figure comes from (packages/domain/src/sources.ts).
export type SourceRef = {
  documentId?: string;
  sha256?: string;
  locator:
    | { kind: 'ubl'; xpath: string }
    | { kind: 'line'; n: number }
    | { kind: 'ocr'; page: number; line: number; bbox: [number, number, number, number] }
    | { kind: 'row'; table: string; id: string; version?: number }
    | { kind: 'user'; userId: string; at: string };
  quote?: string;
};

export type Figure = { para: string; sources: SourceRef[] };

export type HomeCase = {
  caseId: string;
  companyId: string;
  caseRef: string | null;
  supplier: string | null;
  invoiceNo: string | null;
  state: CaseState;
  version: number;
  amount: Figure | null;
  dueDate: { value: string; sources: SourceRef[] } | null;
  canDecide: boolean;
};

export type ApprovalReason = { kind: 'above_limit'; limit: Figure } | { kind: 'policy' };

export type WaitingCase = HomeCase & { reason: ApprovalReason | null };

// A failed blocking check, as matchInvoice wrote it (name, detail): the
// plain sentences without an explanation are built from these (holdText.ts).
export type FailedCheck = { name: string; detail: string; impact: Figure; sources: SourceRef[] };

export type HeldCase = HomeCase & {
  explanation: { text: string; checks: string[]; sources: SourceRef[] } | null;
  failedChecks: FailedCheck[];
  claimSentAt: string | null;
};

// GET /api/owner/cases/:caseId (E12-T5): one case for the held-case view.
export type OwnerClaim = { status: 'draft' | 'edited' | 'sent'; createdAt: string; sentAt: string | null; sources: SourceRef[] };
export type OwnerCaseDetail = HeldCase & { companyName: string; claim: OwnerClaim | null };

export type Total = { count: number; para: string; sources: SourceRef[] };

export type OwnerHome = {
  companies: { id: string; name: string; canDecide: boolean }[];
  waiting: WaitingCase[];
  held: HeldCase[];
  upcoming: HomeCase[];
  summary: { needsApproval: Total; held: Total; readyToPay: Total; inPayment: Total };
};

const isOwnerHome = (v: unknown): v is OwnerHome => {
  const h = v as Partial<OwnerHome> | null;
  return !!h && Array.isArray(h.companies) && Array.isArray(h.waiting) && Array.isArray(h.held) && Array.isArray(h.upcoming) && !!h.summary;
};

export async function fetchOwnerHome(companyId: string | null): Promise<OwnerHome> {
  const body = await api<unknown>(`/api/owner/home${companyId ? `?companyId=${encodeURIComponent(companyId)}` : ''}`);
  if (!isOwnerHome(body)) throw new Error('unexpected /api/owner/home response');
  return body;
}

const isOwnerCase = (v: unknown): v is OwnerCaseDetail => {
  const c = v as Partial<OwnerCaseDetail> | null;
  return !!c && typeof c.caseId === 'string' && typeof c.state === 'string' && Array.isArray(c.failedChecks);
};

export async function fetchOwnerCase(caseId: string): Promise<OwnerCaseDetail> {
  const body = await api<unknown>(`/api/owner/cases/${encodeURIComponent(caseId)}`);
  if (!isOwnerCase(body)) throw new Error('unexpected /api/owner/cases response');
  return body;
}

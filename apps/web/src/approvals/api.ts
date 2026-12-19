// The approval card's API (E12-T2): GET /api/approvals/pending and
// POST /api/cases/:caseId/approvals (apps/api/src/routes/approvals.ts),
// GET /api/cases/:caseId/evidence and GET /api/documents/:id/content
// (apps/api/src/routes/evidence.ts). The browser decides nothing: the API
// refuses a held case, a stale version and a missing step-up.

import type { Figure, SourceRef } from '../owner/api';
import { api, ApiError } from '../session/api';
import type { CaseState } from '../ui/Badge';

export type PendingApproval = {
  caseId: string;
  companyId: string;
  companyName: string;
  caseRef: string | null;
  invoiceNo: string | null;
  supplierName: string | null;
  amount: string; // para
  currency: string;
  dueDate: string | null;
  version: number;
  decisionId: string;
  reasons: string[];
  approvalLimit: string; // para
  stepUpRequired: boolean;
};

export type Evidence = { ref: SourceRef; label: string; documentId: string | null; quote: string | null };

export type EvidenceCheck = { name: string; ok: boolean; blocking: boolean; detail: string; impact: string; sources: Evidence[] };

export type EvidenceDocument = { id: string; kind: string; number: string | null; mediaType: string; originalName: string | null };

export type CaseEvidence = {
  caseId: string;
  companyId: string;
  caseRef: string | null;
  supplier: string | null;
  invoiceNo: string | null;
  state: CaseState;
  version: number;
  amount: Figure | null;
  dueDate: { value: string; sources: SourceRef[] } | null;
  decision: { id: string; decision: string; reasons: string[]; limit: Figure | null } | null;
  checks: EvidenceCheck[];
  documents: EvidenceDocument[];
};

export type Decision = 'approve' | 'reject';

export const fetchPending = async () => (await api<{ approvals: PendingApproval[] }>('/api/approvals/pending')).approvals;

export const fetchEvidence = (caseId: string) => api<CaseEvidence>(`/api/cases/${encodeURIComponent(caseId)}/evidence`);

// The refusals the card explains; anything else is a generic error.
export type Refusal = 'case_changed' | 'case_held' | 'not_awaiting_approval' | 'step_up_required' | 'not_an_approver' | 'forbidden' | 'invalid_request';
const REFUSALS = new Set<string>(['case_changed', 'case_held', 'not_awaiting_approval', 'step_up_required', 'not_an_approver', 'forbidden', 'invalid_request']);

export const refusalOf = (error: unknown): Refusal | null => {
  if (!(error instanceof ApiError)) return null;
  const code = (error.body as { error?: unknown } | null)?.error;
  return typeof code === 'string' && REFUSALS.has(code) ? (code as Refusal) : null;
};

export type DecisionRequest = { decision: Decision; comment: string; version: number; decisionId: string };

export const submitDecision = (caseId: string, body: DecisionRequest) =>
  api<{ approvalId: string; decision: Decision; decidedAt: string; caseState: CaseState }>(`/api/cases/${encodeURIComponent(caseId)}/approvals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

// The stored original, fetched with the session and X-Org-Id (a plain link
// can't send the header), then opened from memory.
export async function openDocument(id: string, orgId: string | null): Promise<void> {
  const res = await fetch(`/api/documents/${encodeURIComponent(id)}/content`, { headers: orgId ? { 'X-Org-Id': orgId } : {}, credentials: 'same-origin' });
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null));
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// A decision waiting for step-up: kept across the TOTP screen or the magic
// link (which may open in another tab, hence localStorage), retried once on
// return for the same case, version and decision, within RETRY_MS.
const RETRY_KEY = 'stockmind.approval.retry';
const RETRY_MS = 10 * 60_000;

export type PendingRetry = DecisionRequest & { caseId: string; at: number };

export function saveRetry(caseId: string, body: DecisionRequest): void {
  try {
    localStorage.setItem(RETRY_KEY, JSON.stringify({ ...body, caseId, at: Date.now() } satisfies PendingRetry));
  } catch {
    // Storage unavailable: the user decides again after the step-up.
  }
}

// The saved decision for this card, removed as it is taken.
export function takeRetry(caseId: string, version: number, decisionId: string): DecisionRequest | null {
  let saved: PendingRetry | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(RETRY_KEY) ?? 'null') as PendingRetry | null;
  } catch {
    saved = null;
  }
  if (!saved || saved.caseId !== caseId) return null;
  localStorage.removeItem(RETRY_KEY);
  if (saved.version !== version || saved.decisionId !== decisionId || Date.now() - saved.at > RETRY_MS) return null;
  return { decision: saved.decision, comment: saved.comment, version: saved.version, decisionId: saved.decisionId };
}

// Only a path of this app: never another origin.
export const safeReturn = (value: string | null): string | null => (value && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : null);

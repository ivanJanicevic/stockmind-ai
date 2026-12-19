// The API client. `/api/me` is the session: 401 means "not signed in".
// Every request sends the selected organisation in X-Org-Id. A 403 that says
// the session still needs MFA calls the MFA handler (a fallback: the route
// guard already sends such a session to TOTP from /api/me).

import type { Locale } from '../i18n/i18n';

export type MembershipScope = 'org' | 'company' | 'location';

export type Membership = {
  scope: MembershipScope;
  id: string;
  name: string;
  role: string;
  orgId: string; // what X-Org-Id carries for this membership
};

export type Me = {
  user: { id: string; email: string; name: string };
  memberships: Membership[];
  // verified: this session passed TOTP or a backup code.
  mfa: { required: boolean; enrolled: boolean; verified: boolean };
  locale: Locale;
};

export class UnauthorizedError extends Error {
  constructor() {
    super('unauthorized');
  }
}

export class ApiError extends Error {
  // body: the JSON error body, when there is one (e.g. field problems).
  constructor(
    readonly status: number,
    readonly body: unknown = null
  ) {
    super(`API request failed with ${status}`);
  }
}

// One entry of GET /api/companies: the companies the user can see in the
// selected organisation.
export type Company = { id: string; name: string; pib: string };

let orgId: string | null = null;
let onUnauthorized: (() => void) | null = null;
let onMfaRequired: (() => void) | null = null;

export const setOrgId = (id: string | null) => {
  orgId = id;
};

// The session provider registers this, so a 401 from any call (an expired
// or revoked session) sends the user back to sign-in.
export const setUnauthorizedHandler = (handler: (() => void) | null) => {
  onUnauthorized = handler;
};

// The session provider registers this too: it reloads /api/me, and the
// guard then sends the user to TOTP enrolment or verification.
export const setMfaRequiredHandler = (handler: (() => void) | null) => {
  onMfaRequired = handler;
};

const MFA_ERRORS = new Set(['mfa_enrollment_required', 'mfa_verification_required']);

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (orgId) headers.set('X-Org-Id', orgId);
  const response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  if (response.status === 401) {
    onUnauthorized?.();
    throw new UnauthorizedError();
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (response.status === 403 && typeof body?.error === 'string' && MFA_ERRORS.has(body.error)) onMfaRequired?.();
    throw new ApiError(response.status, body);
  }
  return (await response.json()) as T;
}

export const fetchMe = () => api<Me>('/api/me');

export const fetchCompanies = async () => (await api<{ companies: Company[] }>('/api/companies')).companies;

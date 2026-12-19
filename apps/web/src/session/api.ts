// The API client. `/api/me` is the session: 401 means "not signed in".
// Every request sends the selected organisation in X-Org-Id.

import type { Locale } from '../i18n/i18n';

export type MembershipScope = 'org' | 'company' | 'location';

export type Membership = {
  scope: MembershipScope;
  id: string;
  name: string;
  role: string;
};

export type Me = {
  user: { id: string; email: string; name: string };
  memberships: Membership[];
  mfa: { required: boolean; enrolled: boolean };
  locale: Locale;
};

export class UnauthorizedError extends Error {
  constructor() {
    super('unauthorized');
  }
}

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(`API request failed with ${status}`);
  }
}

let orgId: string | null = null;
let onUnauthorized: (() => void) | null = null;

export const setOrgId = (id: string | null) => {
  orgId = id;
};

// The session provider registers this, so a 401 from any call (an expired
// or revoked session) sends the user back to sign-in.
export const setUnauthorizedHandler = (handler: (() => void) | null) => {
  onUnauthorized = handler;
};

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (orgId) headers.set('X-Org-Id', orgId);
  const response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  if (response.status === 401) {
    onUnauthorized?.();
    throw new UnauthorizedError();
  }
  if (!response.ok) throw new ApiError(response.status);
  return (await response.json()) as T;
}

export const fetchMe = () => api<Me>('/api/me');

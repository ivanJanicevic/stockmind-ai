// The invitations API (E04-T3, apps/api/src/routes/invitations.ts).
//
// The inviter's calls go through api() (X-Org-Id, 401 handling). The invite
// page's calls don't: the visitor may have no session and no organisation,
// and the page needs the error code (expired, used, revoked) to say why a
// link no longer works.

import { api } from '../session/api';

export type InviteScope = 'org' | 'company' | 'location';
export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

// One role the user may invite, and where to.
export type InviteTarget = { companyId?: string; locationId?: string; name: string };
export type InviteOption = { role: string; scope: InviteScope; targets: InviteTarget[] };

export type InvitationSummary = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  scope: InviteScope;
  scopeName: string;
  status: InvitationStatus;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
};

export type NewInvitation = { email: string; name: string; role: string; companyId?: string; locationId?: string };
export type CreatedInvitation = { invitation: InvitationSummary; link: string; emailSent: boolean };

// What the invite page shows.
export type InvitationView = {
  email: string;
  name: string | null;
  role: string;
  scope: InviteScope;
  orgName: string;
  scopeName: string | null;
  inviterName: string | null;
  expiresAt: string;
};

const JSON_POST = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const fetchInviteOptions = async () => (await api<{ options: InviteOption[] }>('/api/invitations/options')).options;
export const fetchInvitations = async () => (await api<{ invitations: InvitationSummary[] }>('/api/invitations')).invitations;
export const createInvitation = (input: NewInvitation) => api<CreatedInvitation>('/api/invitations', JSON_POST(input));
export const revokeInvitation = (id: string) => api<{ status: string }>(`/api/invitations/${encodeURIComponent(id)}/revoke`, JSON_POST({}));

// A refused invite call: code is the API's error (invitation_expired, …).
export class InviteError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function inviteCall<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  const response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (!response.ok) throw new InviteError(typeof body?.error === 'string' ? body.error : 'error');
  return body as T;
}

const tokenPath = (token: string) => `/api/invite/${encodeURIComponent(token)}`;

export const fetchInvite = async (token: string) => (await inviteCall<{ invitation: InvitationView }>(tokenPath(token))).invitation;
// Before Google sign-in: creates the invited user if needed.
export const prepareInvite = (token: string) => inviteCall<{ email: string }>(`${tokenPath(token)}/prepare`, JSON_POST({}));
// Mails a sign-in link to the invited email; it comes back to the invite page.
export const sendInviteLink = (token: string) => inviteCall<{ sentTo: string }>(`${tokenPath(token)}/magic-link`, JSON_POST({}));
// Signed in with the invited email: joins with the invitation's role.
export const acceptInvite = (token: string) => inviteCall<{ orgId: string }>(`${tokenPath(token)}/accept`, JSON_POST({}));

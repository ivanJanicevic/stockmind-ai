import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { InvitationSummary, InvitationView, InviteOption } from '../src/invitations/api';
import type { Me, Membership } from '../src/session/api';

// Invitations (E04-T3): the invite form offers only what the API allows, sends
// the role and place chosen, and shows the link once; the invite page explains
// an expired, used or revoked link, and lets the visitor sign in or accept.

const social = vi.hoisted(() => vi.fn(async (_options: unknown) => ({ error: null })));
vi.mock('../src/session/authClient', () => ({ authClient: { signIn: { social } } }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

type Reply = { status: number; body?: unknown };
const reply = (r: Reply) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body });

type Route = (init: RequestInit | undefined) => Reply;

// Answers by "METHOD path"; anything else is a 404.
function mockApi(routes: Record<string, Route | Reply>) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    const route = routes[`${init?.method ?? 'GET'} ${path}`];
    if (!route) return reply({ status: 404, body: { error: 'not_found' } });
    return reply(typeof route === 'function' ? route(init) : route);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const callsTo = (fetchMock: ReturnType<typeof mockApi>, method: string, path: string) =>
  fetchMock.mock.calls.filter(([p, init]) => p === path && (init?.method ?? 'GET') === method);

function me(email: string, memberships: Membership[], mfa = { required: false, enrolled: false, verified: false }): Me {
  return { user: { id: 'u1', email, name: 'Ana' }, memberships, mfa, locale: 'sr-Latn' };
}

const admin: Membership = { scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'agency_admin', orgId: 'org-1' };
const owner: Membership = { scope: 'company', id: 'co-1', name: 'Zrno d.o.o.', role: 'client_owner', orgId: 'org-1' };
const receiver: Membership = { scope: 'location', id: 'loc-1', name: 'Kafe Zrno, Dorćol', role: 'receiver', orgId: 'org-1' };
const ENROLLED = { required: true, enrolled: true, verified: true };

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Providers>
        <AppRoutes />
      </Providers>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  social.mockClear();
});

const pending: InvitationSummary = {
  id: 'inv-1',
  email: 'konobar@kafe.example',
  name: 'Kosta Konobar',
  role: 'receiver',
  scope: 'location',
  scopeName: 'Kafe Zrno, Dorćol',
  status: 'pending',
  invitedBy: 'Ana',
  createdAt: '2026-12-19T10:00:00.000Z',
  expiresAt: '2026-12-26T10:00:00.000Z',
  acceptedAt: null,
};

describe('invite form', () => {
  const ownerOptions: InviteOption[] = [{ role: 'receiver', scope: 'location', targets: [{ locationId: 'loc-1', name: 'Zrno d.o.o. · Dorćol' }] }];

  it('lets an owner invite only a receiver, sends the chosen location, and shows the copyable link once', async () => {
    const fetchMock = mockApi({
      'GET /api/me': { status: 200, body: me('vlasnik@zrno.example', [owner]) },
      'GET /api/invitations/options': { status: 200, body: { options: ownerOptions } },
      'GET /api/invitations': { status: 200, body: { invitations: [] } },
      'POST /api/invitations': {
        status: 201,
        body: { invitation: pending, link: 'http://localhost:5173/invite/abc', emailSent: true },
      },
    });
    renderAt('/team');

    const role = (await screen.findByLabelText(sr('invite.form.role'))) as HTMLSelectElement;
    expect([...role.options].map((o) => o.textContent)).toEqual([sr('role.receiver')]);
    const place = screen.getByLabelText(sr('invite.form.location')) as HTMLSelectElement;
    expect([...place.options].map((o) => o.textContent)).toEqual(['Zrno d.o.o. · Dorćol']);

    fireEvent.change(screen.getByLabelText(sr('invite.form.email')), { target: { value: 'konobar@kafe.example' } });
    fireEvent.change(screen.getByLabelText(sr('invite.form.name')), { target: { value: 'Kosta Konobar' } });
    fireEvent.click(screen.getByRole('button', { name: sr('invite.form.submit') }));

    const link = (await screen.findByLabelText(sr('invite.created.link'))) as HTMLInputElement;
    expect(link.value).toBe('http://localhost:5173/invite/abc');
    expect(link.readOnly).toBe(true);
    expect(screen.getByText(sr('invite.created.sent', { email: 'konobar@kafe.example' }))).toBeTruthy();

    const [call] = callsTo(fetchMock, 'POST', '/api/invitations');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ email: 'konobar@kafe.example', name: 'Kosta Konobar', role: 'receiver', locationId: 'loc-1' });
    expect(new Headers(call?.[1]?.headers).get('X-Org-Id')).toBe('org-1');
    // The list is reloaded after the invitation is created.
    await waitFor(() => expect(callsTo(fetchMock, 'GET', '/api/invitations').length).toBe(2));
  });

  it('for an agency admin: an org role needs no place, a company role sends the company', async () => {
    const options: InviteOption[] = [
      { role: 'bookkeeper', scope: 'org', targets: [{ name: 'Agencija Primer' }] },
      { role: 'client_owner', scope: 'company', targets: [{ companyId: 'co-1', name: 'Zrno d.o.o.' }, { companyId: 'co-2', name: 'Bar Sunce d.o.o.' }] },
    ];
    const fetchMock = mockApi({
      'GET /api/me': { status: 200, body: me('admin@agencija.example', [admin], ENROLLED) },
      'GET /api/companies': { status: 200, body: { companies: [] } },
      'GET /api/invitations/options': { status: 200, body: { options } },
      'GET /api/invitations': { status: 200, body: { invitations: [] } },
      'POST /api/invitations': { status: 201, body: { invitation: pending, link: 'http://localhost:5173/invite/x', emailSent: false } },
    });
    renderAt('/team');

    const role = (await screen.findByLabelText(sr('invite.form.role'))) as HTMLSelectElement;
    expect(screen.queryByLabelText(sr('invite.form.company'))).toBeNull();
    fireEvent.change(role, { target: { value: 'client_owner' } });
    fireEvent.change(screen.getByLabelText(sr('invite.form.company')), { target: { value: 'co-2' } });
    fireEvent.change(screen.getByLabelText(sr('invite.form.email')), { target: { value: 'vlasnik@sunce.example' } });
    fireEvent.change(screen.getByLabelText(sr('invite.form.name')), { target: { value: 'Vesna' } });
    fireEvent.click(screen.getByRole('button', { name: sr('invite.form.submit') }));

    // The email failed: the link is still there to share another way.
    expect(await screen.findByText(sr('invite.created.emailFailed', { email: pending.email }))).toBeTruthy();
    const [call] = callsTo(fetchMock, 'POST', '/api/invitations');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ email: 'vlasnik@sunce.example', name: 'Vesna', role: 'client_owner', companyId: 'co-2' });
  });

  it('says so when the role may invite no one', async () => {
    mockApi({
      'GET /api/me': { status: 200, body: me('vlasnik@zrno.example', [owner]) },
      'GET /api/invitations/options': { status: 200, body: { options: [] } },
      'GET /api/invitations': { status: 200, body: { invitations: [] } },
    });
    renderAt('/team');
    expect(await screen.findByText(sr('invite.form.none'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: sr('invite.form.submit') })).toBeNull();
  });

  it('lists invitations and revokes a pending one', async () => {
    let revoked = false;
    const accepted: InvitationSummary = { ...pending, id: 'inv-2', email: 'stari@kafe.example', status: 'accepted', acceptedAt: '2026-12-20T10:00:00.000Z' };
    const fetchMock = mockApi({
      'GET /api/me': { status: 200, body: me('vlasnik@zrno.example', [owner]) },
      'GET /api/invitations/options': { status: 200, body: { options: ownerOptions } },
      'GET /api/invitations': () => ({ status: 200, body: { invitations: [{ ...pending, status: revoked ? 'revoked' : 'pending' }, accepted] } }),
      'POST /api/invitations/inv-1/revoke': () => {
        revoked = true;
        return { status: 200, body: { status: 'revoked' } };
      },
    });
    renderAt('/team');

    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText(sr('invite.status.pending'))).toBeTruthy();
    expect(within(rows[1]!).queryByRole('button', { name: sr('invite.list.revoke') })).toBeNull();

    fireEvent.click(within(rows[0]!).getByRole('button', { name: sr('invite.list.revoke') }));
    expect(await within(table).findByText(sr('invite.status.revoked'))).toBeTruthy();
    expect(callsTo(fetchMock, 'POST', '/api/invitations/inv-1/revoke')).toHaveLength(1);
    expect(within(table).queryByRole('button', { name: sr('invite.list.revoke') })).toBeNull();
  });
});

describe('invite landing page', () => {
  const view: InvitationView = {
    email: 'konobar@kafe.example',
    name: 'Kosta Konobar',
    role: 'receiver',
    scope: 'location',
    orgName: 'Agencija Primer',
    scopeName: 'Kafe Zrno, Dorćol',
    inviterName: 'Ana',
    expiresAt: '2026-12-26T10:00:00.000Z',
  };
  const heading = () => screen.findByRole('heading', { name: sr('invite.landing.title') });

  it.each([
    ['invitation_expired', 410],
    ['invitation_used', 410],
    ['invitation_revoked', 410],
    ['invitation_invalid', 404],
  ] as const)('explains a link that no longer works: %s', async (code, status) => {
    mockApi({ 'GET /api/me': { status: 401 }, 'GET /api/invite/tok': { status, body: { error: code } } });
    renderAt('/invite/tok');
    expect(await screen.findByText(sr(`invite.gone.${code}`))).toBeTruthy();
    expect(screen.queryByRole('button', { name: sr('invite.landing.google') })).toBeNull();
    expect(screen.queryByRole('button', { name: sr('invite.landing.accept') })).toBeNull();
  });

  it('shows what the invitation is for and mails a sign-in link to the invited address', async () => {
    const fetchMock = mockApi({
      'GET /api/me': { status: 401 },
      'GET /api/invite/tok': { status: 200, body: { invitation: view } },
      'POST /api/invite/tok/magic-link': { status: 200, body: { sentTo: view.email } },
    });
    renderAt('/invite/tok');
    await heading();
    expect(await screen.findByText(sr('invite.landing.summary', { org: 'Agencija Primer', role: sr('role.receiver') }))).toBeTruthy();
    expect(screen.getByText(sr('invite.landing.place', { place: 'Kafe Zrno, Dorćol' }))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: sr('invite.landing.sendLink', { email: view.email }) }));
    expect(await screen.findByText(sr('invite.landing.linkSent', { email: view.email }))).toBeTruthy();
    // The page sends no email address: the API mails the invited one.
    expect(callsTo(fetchMock, 'POST', '/api/invite/tok/magic-link')[0]?.[1]?.body).toBe('{}');
  });

  it('prepares the invitee, then signs in with Google back to this page', async () => {
    const fetchMock = mockApi({
      'GET /api/me': { status: 401 },
      'GET /api/invite/tok': { status: 200, body: { invitation: view } },
      'POST /api/invite/tok/prepare': { status: 200, body: { email: view.email } },
    });
    renderAt('/invite/tok');
    fireEvent.click(await screen.findByRole('button', { name: sr('invite.landing.google') }));
    await waitFor(() => expect(social).toHaveBeenCalledWith({ provider: 'google', callbackURL: '/invite/tok', errorCallbackURL: '/invite/tok' }));
    expect(callsTo(fetchMock, 'POST', '/api/invite/tok/prepare')).toHaveLength(1);
  });

  it('after a failed Google sign-in, says which address the account must use', async () => {
    mockApi({ 'GET /api/me': { status: 401 }, 'GET /api/invite/tok': { status: 200, body: { invitation: view } } });
    renderAt('/invite/tok?error=signup_disabled');
    expect(await screen.findByText(sr('invite.landing.signInFailed', { email: view.email }))).toBeTruthy();
  });

  it('signed in with the invited email: accepts and goes to the new role', async () => {
    let accepted = false;
    const fetchMock = mockApi({
      'GET /api/me': () => ({ status: 200, body: me('konobar@kafe.example', accepted ? [receiver] : []) }),
      'GET /api/invite/tok': { status: 200, body: { invitation: view } },
      'POST /api/invite/tok/accept': () => {
        accepted = true;
        return { status: 200, body: { orgId: 'org-1' } };
      },
    });
    renderAt('/invite/tok');
    fireEvent.click(await screen.findByRole('button', { name: sr('invite.landing.accept') }));
    expect(await screen.findByRole('heading', { name: sr('nav.receive') })).toBeTruthy();
    // Nothing about the role or place is sent.
    expect(callsTo(fetchMock, 'POST', '/api/invite/tok/accept')[0]?.[1]?.body).toBe('{}');
  });

  it('signed in with another email: no accept, a way to sign out', async () => {
    mockApi({
      'GET /api/me': { status: 200, body: me('drugi@gmail.example', [owner]) },
      'GET /api/invite/tok': { status: 200, body: { invitation: view } },
    });
    renderAt('/invite/tok');
    expect(await screen.findByText(sr('invite.landing.wrongAccount', { current: 'drugi@gmail.example', email: view.email }))).toBeTruthy();
    expect(screen.queryByRole('button', { name: sr('invite.landing.accept') })).toBeNull();
    expect(screen.getByRole('button', { name: sr('user.signOut') })).toBeTruthy();
  });

  it('an accept refused because the link was used meanwhile shows the used message', async () => {
    mockApi({
      'GET /api/me': { status: 200, body: me('konobar@kafe.example', []) },
      'GET /api/invite/tok': { status: 200, body: { invitation: view } },
      'POST /api/invite/tok/accept': { status: 410, body: { error: 'invitation_used' } },
    });
    renderAt('/invite/tok');
    fireEvent.click(await screen.findByRole('button', { name: sr('invite.landing.accept') }));
    expect(await screen.findByText(sr('invite.gone.invitation_used'))).toBeTruthy();
  });
});

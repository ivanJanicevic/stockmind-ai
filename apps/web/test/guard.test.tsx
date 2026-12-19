import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type Locale, type MessageKey } from '../src/i18n/i18n';
import type { Company, Me, Membership } from '../src/session/api';

// No auth calls happen in these tests; the session comes from /api/me only.
vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey) => translate('sr-Latn', key);

function me(memberships: Membership[], mfa = { required: false, enrolled: false, verified: false }, locale: Locale = 'sr-Latn'): Me {
  return { user: { id: 'u1', email: 'ana@example.rs', name: 'Ana' }, memberships, mfa, locale };
}

type Reply = { status: number; body?: unknown };
const reply = (r: Reply) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body });

// /api/me answers `status` with `body`; /api/companies answers `companies`.
function mockApiMe(status: number, body?: Me, companies: Reply = { status: 200, body: { companies: [] } }) {
  const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => reply(path === '/api/companies' ? companies : { status, body }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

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

const menuLabels = () =>
  within(screen.getByRole('navigation', { name: sr('nav.label') }))
    .getAllByRole('link')
    .map((a) => a.textContent);

const bookkeeper: Membership = { scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'bookkeeper', orgId: 'org-1' };
const owner: Membership = { scope: 'company', id: 'co-1', name: 'Zrno d.o.o.', role: 'client_owner', orgId: 'org-1' };
const receiver: Membership = { scope: 'location', id: 'loc-1', name: 'Kafe Zrno, Dorćol', role: 'receiver', orgId: 'org-1' };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('route guard', () => {
  it('sends a visitor without a session (401) to sign-in', async () => {
    const fetchMock = mockApiMe(401);
    renderAt('/inbox');
    expect(await screen.findByRole('heading', { name: sr('auth.signIn.title') })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/me', expect.anything());
  });

  it('forces MFA enrolment when it is required and not set up', async () => {
    mockApiMe(200, me([bookkeeper], { required: true, enrolled: false, verified: false }));
    renderAt('/inbox');
    expect(await screen.findByRole('heading', { name: sr('auth.enrol.title') })).toBeTruthy();
  });

  it('lets an enrolled bookkeeper in and lands on the inbox', async () => {
    mockApiMe(200, me([bookkeeper], ENROLLED));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: sr('nav.inbox') })).toBeTruthy();
    expect(menuLabels()).toEqual([sr('nav.inbox'), sr('nav.masterData'), sr('nav.monthEnd'), sr('nav.team')]);
  });

  it('lands a receiver straight on receiving, with no other menu items', async () => {
    mockApiMe(200, me([receiver]));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: sr('nav.receive') })).toBeTruthy();
    expect(menuLabels()).toEqual([sr('nav.receive')]);
  });

  it('uses the locale from /api/me', async () => {
    mockApiMe(200, me([bookkeeper], ENROLLED, 'en'));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: translate('en', 'nav.inbox') })).toBeTruthy();
  });
});

describe('MFA verification in this session', () => {
  it('sends an enrolled user whose session has not passed TOTP to the TOTP screen', async () => {
    mockApiMe(200, me([bookkeeper], { required: true, enrolled: true, verified: false }));
    renderAt('/inbox');
    expect(await screen.findByRole('heading', { name: sr('auth.totp.title') })).toBeTruthy();
  });

  it('does the same for an owner who chose to set up TOTP', async () => {
    mockApiMe(200, me([owner], { required: false, enrolled: true, verified: false }));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: sr('auth.totp.title') })).toBeTruthy();
  });

  it('falls back to a 403 mfa_verification_required from any call: /api/me is reloaded and the guard redirects', async () => {
    let meCalls = 0;
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/companies') return reply({ status: 403, body: { error: 'mfa_verification_required' } });
      if (path === '/api/me') meCalls += 1;
      // The first /api/me was stale (verified); the reload is not.
      return reply({ status: 200, body: me([bookkeeper], { required: true, enrolled: true, verified: meCalls === 1 }) });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/inbox');
    expect(await screen.findByRole('heading', { name: sr('auth.totp.title') })).toBeTruthy();
    expect(meCalls).toBe(2);
  });
});

describe('company switcher', () => {
  const companies: Company[] = [
    { id: 'co-2', name: 'Bar Sunce d.o.o.', pib: '100000029' },
    { id: 'co-1', name: 'Zrno d.o.o.', pib: '100000012' },
  ];
  const switcher = () => screen.findByRole('combobox', { name: sr('switcher.company.label') });

  it('lists the companies from /api/companies for the selected org, and remembers the choice', async () => {
    const fetchMock = mockApiMe(200, me([bookkeeper], ENROLLED), { status: 200, body: { companies } });
    renderAt('/');
    const select = (await switcher()) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([sr('switcher.company.all'), 'Bar Sunce d.o.o.', 'Zrno d.o.o.']);
    expect(select.value).toBe('');

    const call = fetchMock.mock.calls.find(([path]) => path === '/api/companies');
    expect(new Headers(call?.[1]?.headers).get('X-Org-Id')).toBe('org-1');

    fireEvent.change(select, { target: { value: 'co-1' } });
    await waitFor(() => expect(select.value).toBe('co-1'));
    expect(localStorage.getItem('stockmind.company')).toBe('co-1');
  });

  it('drops a remembered company the user can no longer see', async () => {
    localStorage.setItem('stockmind.company', 'co-gone');
    mockApiMe(200, me([bookkeeper], ENROLLED), { status: 200, body: { companies } });
    renderAt('/');
    const select = (await switcher()) as HTMLSelectElement;
    await waitFor(() => expect(localStorage.getItem('stockmind.company')).toBeNull());
    expect(select.value).toBe('');
  });

  it('is not shown for a company or location membership, which never asks for /api/companies', async () => {
    const fetchMock = mockApiMe(200, me([owner]));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: sr('nav.ownerHome') })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: sr('switcher.company.label') })).toBeNull();
    expect(fetchMock.mock.calls.some(([path]) => path === '/api/companies')).toBe(false);
  });
});

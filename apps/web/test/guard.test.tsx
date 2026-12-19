import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type Locale, type MessageKey } from '../src/i18n/i18n';
import type { Me, Membership } from '../src/session/api';

// No auth calls happen in these tests; the session comes from /api/me only.
vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey) => translate('sr-Latn', key);

function me(memberships: Membership[], mfa = { required: false, enrolled: false }, locale: Locale = 'sr-Latn'): Me {
  return { user: { id: 'u1', email: 'ana@example.rs', name: 'Ana' }, memberships, mfa, locale };
}

function mockApiMe(status: number, body?: Me) {
  const fetchMock = vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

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

const bookkeeper: Membership = { scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'bookkeeper' };
const receiver: Membership = { scope: 'location', id: 'loc-1', name: 'Kafe Zrno, Dorćol', role: 'receiver' };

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
    mockApiMe(200, me([bookkeeper], { required: true, enrolled: false }));
    renderAt('/inbox');
    expect(await screen.findByRole('heading', { name: sr('auth.enrol.title') })).toBeTruthy();
  });

  it('lets an enrolled bookkeeper in and lands on the inbox', async () => {
    mockApiMe(200, me([bookkeeper], { required: true, enrolled: true }));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: sr('nav.inbox') })).toBeTruthy();
    expect(menuLabels()).toEqual([sr('nav.inbox'), sr('nav.masterData'), sr('nav.monthEnd')]);
  });

  it('lands a receiver straight on receiving, with no other menu items', async () => {
    mockApiMe(200, me([receiver]));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: sr('nav.receive') })).toBeTruthy();
    expect(menuLabels()).toEqual([sr('nav.receive')]);
  });

  it('uses the locale from /api/me', async () => {
    mockApiMe(200, me([bookkeeper], undefined, 'en'));
    renderAt('/');
    expect(await screen.findByRole('heading', { name: translate('en', 'nav.inbox') })).toBeTruthy();
  });
});

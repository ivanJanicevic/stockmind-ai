import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type Locale, type MessageKey } from '../src/i18n/i18n';
import type { Me, Membership } from '../src/session/api';
import type { NotificationPreferences, NotificationSettings } from '../src/settings/api';

// The notification preferences screen (E12-T3) with a mocked API.
vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey) => translate('sr-Latn', key);

const owner: Membership = { scope: 'company', id: 'co-1', name: 'Plava Šolja d.o.o.', role: 'client_owner', orgId: 'org-1' };
const me = (locale: Locale): Me => ({
  user: { id: 'u1', email: 'vlasnik@plavasolja.example', name: 'Vlasnik' },
  memberships: [owner],
  mfa: { required: false, enrolled: false, verified: false },
  locale,
});

const DEFAULTS: NotificationPreferences = { locale: 'sr-Latn', approvalEmail: 'immediate', digestEmail: true, pushEnabled: false };

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function mockApi(settings: NotificationSettings, locale: Locale = 'sr-Latn') {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/notifications/preferences' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as NotificationPreferences;
      return reply(200, { preferences: body, push: settings.push });
    }
    if (path === '/api/notifications/preferences') return reply(200, settings);
    return reply(200, me(locale));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const puts = (fetchMock: ReturnType<typeof mockApi>) => fetchMock.mock.calls.filter(([path, init]) => path === '/api/notifications/preferences' && init?.method === 'PUT');

function renderSettings() {
  render(
    <MemoryRouter initialEntries={['/settings/notifications']}>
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
});

describe('notification settings', () => {
  it('shows the stored preferences in Serbian; push is unavailable without a key', async () => {
    mockApi({ preferences: DEFAULTS, push: { publicKey: null } });
    renderSettings();
    expect(await screen.findByRole('heading', { level: 1, name: sr('notifications.title') })).toBeTruthy();
    expect((screen.getByLabelText(sr('notifications.approval.immediate')) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(sr('notifications.approval.digest')) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(sr('notifications.digest.label')) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(sr('notifications.push.label')) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(sr('notifications.push.unavailable'))).toBeTruthy();
    // The shell links here from the header.
    expect(screen.getByRole('link', { name: sr('nav.notificationSettings') }).getAttribute('href')).toBe('/settings/notifications');
  });

  it('saves the changed preferences for the selected organisation', async () => {
    const fetchMock = mockApi({ preferences: DEFAULTS, push: { publicKey: null } });
    renderSettings();
    fireEvent.click(await screen.findByLabelText(sr('notifications.approval.digest')));
    fireEvent.change(screen.getByLabelText(sr('notifications.locale')), { target: { value: 'en' } });
    fireEvent.click(screen.getByRole('button', { name: sr('notifications.save') }));

    expect(await screen.findByText(sr('notifications.saved'))).toBeTruthy();
    const [call] = puts(fetchMock);
    expect(call).toBeTruthy();
    const [, init] = call!;
    expect(JSON.parse(String(init?.body))).toEqual({ locale: 'en', approvalEmail: 'digest', digestEmail: true, pushEnabled: false });
    expect(new Headers(init?.headers).get('X-Org-Id')).toBe('org-1');
  });

  it('approval requests can not be switched off: digest only without the digest is refused before saving', async () => {
    const fetchMock = mockApi({ preferences: DEFAULTS, push: { publicKey: null } });
    renderSettings();
    fireEvent.click(await screen.findByLabelText(sr('notifications.approval.digest')));
    fireEvent.click(screen.getByLabelText(sr('notifications.digest.label')));

    expect(screen.getByText(sr('notifications.error.channelRequired'))).toBeTruthy();
    const save = screen.getByRole('button', { name: sr('notifications.save') }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(puts(fetchMock)).toHaveLength(0);
  });

  it('uses English when the session says so', async () => {
    mockApi({ preferences: DEFAULTS, push: { publicKey: null } }, 'en');
    renderSettings();
    expect(await screen.findByRole('heading', { level: 1, name: translate('en', 'notifications.title') })).toBeTruthy();
    expect(screen.getByLabelText(translate('en', 'notifications.digest.label'))).toBeTruthy();
  });

  it('shows an error when the preferences can not be loaded', async () => {
    const fetchMock = vi.fn(async (path: string) => (path === '/api/notifications/preferences' ? reply(500, { error: 'x' }) : reply(200, me('sr-Latn'))));
    vi.stubGlobal('fetch', fetchMock);
    renderSettings();
    expect(await screen.findByText(sr('common.error'))).toBeTruthy();
  });
});

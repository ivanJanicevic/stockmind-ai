import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { formatMoney } from '../src/i18n/format';
import { translate, type Locale, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { OwnerHome } from '../src/owner/api';
import type { Me, Membership } from '../src/session/api';

// The owner home (E12-T1) with a mocked /api/owner/home.
vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

const owner: Membership = { scope: 'company', id: 'co-1', name: 'Plava Šolja d.o.o.', role: 'client_owner', orgId: 'org-1' };
const viewer: Membership = { ...owner, role: 'client_viewer' };

const me = (m: Membership, locale: Locale = 'sr-Latn'): Me => ({
  user: { id: 'u1', email: 'vlasnik@plavasolja.example', name: 'Vlasnik' },
  memberships: [m],
  mfa: { required: false, enrolled: false, verified: false },
  locale,
});

const row = (id: string) => ({ locator: { kind: 'row' as const, table: 'ap_case', id, version: 1 } });
const doc = (quote: string) => ({ documentId: 'doc-1', locator: { kind: 'line' as const, n: 0 }, quote });
const base = (id: string, ref: string, supplier: string, para: string, due: string, canDecide = true) => ({
  caseId: id,
  companyId: 'co-1',
  caseRef: ref,
  supplier,
  invoiceNo: `F-${ref}`,
  version: 1,
  amount: { para, sources: [row(id), doc(formatMoney(para).replace(' RSD', ''))] },
  dueDate: { value: due, sources: [row(id)] },
  canDecide,
});

const check = (id: string, name: string, detail: string, impact: string) => {
  const r = { locator: { kind: 'row' as const, table: 'check_result', id } };
  return { name, detail, impact: { para: impact, sources: [r] }, sources: [r, doc(detail.split(':')[0] ?? '')] };
};
const PRICE = check('k4', 'price OPT-CC-025', 'OPT-CC-025 Coca-Cola 0,25l: invoiced 79,00, agreed 72,00 per kom (excl. VAT)', '20160');
const QUANTITY = check('k5', 'quantity ZP-ESP-1000', 'ZP-ESP-1000 Espresso zrno 1kg: invoiced 22, delivered 20 kg', '320000');

function sample(canDecide = true): OwnerHome {
  return {
    companies: [{ id: 'co-1', name: 'Plava Šolja d.o.o.', canDecide }],
    waiting: [
      { ...base('c1', '01', 'Zrno Plus d.o.o.', '8902400', '2026-12-20', canDecide), state: 'needs_approval', reason: { kind: 'above_limit', limit: { para: '5000000', sources: [{ locator: { kind: 'row', table: 'decision_log', id: 'd1' } }] } } },
    ],
    held: [
      {
        ...base('c4', '04', 'Osvežavajuća pića d.o.o.', '1209600', '2026-12-22', canDecide),
        state: 'held',
        explanation: { text: 'Dobavljač je naplatio 79,00 umesto dogovorenih 72,00 za Coca-Colu.', checks: ['price OPT-CC-025'], sources: [{ locator: { kind: 'row', table: 'hold_explanation', id: 'h1' } }] },
        failedChecks: [PRICE],
        claimSentAt: '2026-12-03T09:00:00.000Z',
      },
      { ...base('c5', '05', 'Zrno Plus d.o.o.', '3528000', '2026-12-24', canDecide), state: 'held', explanation: null, failedChecks: [QUANTITY], claimSentAt: null },
    ],
    upcoming: [{ ...base('c6', '06', 'Mlekara Sever d.o.o.', '1800000', '2026-12-28', canDecide), state: 'ready' }],
    summary: {
      needsApproval: { count: 1, para: '8902400', sources: [row('c1')] },
      held: { count: 2, para: '4737600', sources: [row('c4'), row('c5')] },
      readyToPay: { count: 1, para: '1800000', sources: [row('c6')] },
      inPayment: { count: 0, para: '0', sources: [] },
    },
  };
}

const EMPTY: OwnerHome = {
  companies: [{ id: 'co-1', name: 'Plava Šolja d.o.o.', canDecide: true }],
  waiting: [],
  held: [],
  upcoming: [],
  summary: { needsApproval: { count: 0, para: '0', sources: [] }, held: { count: 0, para: '0', sources: [] }, readyToPay: { count: 0, para: '0', sources: [] }, inPayment: { count: 0, para: '0', sources: [] } },
};

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function mockApi(member: Membership, home: OwnerHome | { status: number }, locale: Locale = 'sr-Latn') {
  const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path.startsWith('/api/owner/home')) return 'status' in home ? reply(home.status, { error: 'x' }) : reply(200, home);
    return reply(200, me(member, locale));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const homeCalls = (fetchMock: ReturnType<typeof mockApi>) => fetchMock.mock.calls.filter(([path]) => path.startsWith('/api/owner/home'));

function renderHome() {
  render(
    <MemoryRouter initialEntries={['/home']}>
      <Providers>
        <AppRoutes />
      </Providers>
    </MemoryRouter>
  );
}

const block = async (titleKey: MessageKey) => (await screen.findByRole('heading', { name: sr(titleKey) })).closest('section') as HTMLElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('owner home', () => {
  it('shows the three blocks in Serbian, from the API, for the selected company', async () => {
    const fetchMock = mockApi(owner, sample());
    renderHome();
    expect(await screen.findByRole('heading', { level: 1, name: sr('nav.ownerHome') })).toBeTruthy();

    const waiting = await block('owner.waiting.title');
    const link = within(waiting).getByRole('link');
    expect(link.getAttribute('href')).toBe('/approvals?case=c1');
    expect(link.textContent).toContain('Zrno Plus d.o.o.');
    expect(link.textContent).toContain('89.024,00 RSD');
    expect(link.textContent).toContain(sr('owner.due', { date: '20.12.2026.' }));
    expect(link.textContent).toContain(sr('owner.waiting.aboveLimit', { limit: '50.000,00 RSD' }));

    const held = await block('owner.held.title');
    expect(within(held).getByText('Dobavljač je naplatio 79,00 umesto dogovorenih 72,00 za Coca-Colu.')).toBeTruthy();
    // Without an explanation, the plain sentence from the check's own data (E12-T5).
    expect(within(held).getByText(sr('owner.hold.quantity', { product: 'Espresso zrno 1kg', invoiced: '22', delivered: '20', unit: 'kg' }))).toBeTruthy();
    expect(within(held).queryByText(/quantity ZP-ESP-1000/)).toBeNull();
    // Each held item opens the held-case view.
    expect(within(held).getAllByRole('link', { name: sr('owner.held.open') }).map((a) => a.getAttribute('href'))).toEqual(['/home/cases/c4', '/home/cases/c5']);
    expect(within(held).getByText(sr('owner.held.claimSent', { date: '03.12.2026.' }))).toBeTruthy();
    // Every figure can be opened to its source.
    expect(within(held).getAllByText(sr('owner.source'))).toHaveLength(2);
    expect(within(held).getAllByText(sr('owner.source.document', { quote: '12.096,00' }))).toHaveLength(1);

    const upcoming = await block('owner.upcoming.title');
    expect(within(upcoming).getByText(sr('caseState.ready'))).toBeTruthy();
    expect(within(upcoming).getByText(sr('owner.upcoming.total', { total: '18.000,00 RSD' }))).toBeTruthy();

    const summary = screen.getByRole('list', { name: sr('owner.summary.label') });
    expect(within(summary).getByText(sr('owner.summary.held')).closest('a')?.textContent).toContain('47.376,00 RSD');

    // The company membership is the company switcher: its id narrows the call.
    const [path, init] = homeCalls(fetchMock)[0] ?? [];
    expect(path).toBe('/api/owner/home?companyId=co-1');
    expect(new Headers(init?.headers).get('X-Org-Id')).toBe('org-1');
    // The disclaimer stays on the page.
    expect(screen.getByText(sr('footer.disclaimer'))).toBeTruthy();
  });

  it('says "nothing needs you today" when nothing waits', async () => {
    mockApi(owner, EMPTY);
    renderHome();
    expect(await screen.findByText(sr('owner.waiting.empty'))).toBeTruthy();
    expect(screen.getByText(sr('owner.held.empty'))).toBeTruthy();
    expect(screen.getByText(sr('owner.upcoming.empty'))).toBeTruthy();
  });

  it('is read-only for a viewer: no approval link', async () => {
    mockApi(viewer, sample(false));
    renderHome();
    const waiting = await block('owner.waiting.title');
    expect(await within(waiting).findByText(sr('owner.waiting.readOnly'))).toBeTruthy();
    expect(within(waiting).queryByRole('link')).toBeNull();
  });

  it('uses English when the session says so', async () => {
    mockApi(owner, sample(), 'en');
    renderHome();
    expect(await screen.findByRole('heading', { name: translate('en', 'owner.held.title') })).toBeTruthy();
    expect(screen.getByRole('heading', { name: translate('en', 'owner.waiting.title') })).toBeTruthy();
    // The agent's text is Serbian: English shows the plain sentences instead.
    expect(screen.queryByText('Dobavljač je naplatio 79,00 umesto dogovorenih 72,00 za Coca-Colu.')).toBeNull();
    expect(screen.getByText(translate('en', 'owner.hold.price', { product: 'Coca-Cola 0,25l', invoiced: '79,00', agreed: '72,00', unit: 'kom' }))).toBeTruthy();
    expect(screen.getByText(translate('en', 'owner.hold.quantity', { product: 'Espresso zrno 1kg', invoiced: '22', delivered: '20', unit: 'kg' }))).toBeTruthy();
  });

  it('shows an error with a retry when the API fails', async () => {
    mockApi(owner, { status: 500 });
    renderHome();
    expect(await screen.findByText(sr('common.error'))).toBeTruthy();
    expect(screen.getByRole('button', { name: sr('common.retry') })).toBeTruthy();
  });

  it('offline: shows the offline banner, fetches nothing, and loads when the connection is back', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetchMock = mockApi(owner, sample());
    renderHome();
    expect(await screen.findByText(sr('common.offline'))).toBeTruthy();
    expect(await screen.findByText(sr('owner.offlineWaiting'))).toBeTruthy();
    expect(homeCalls(fetchMock)).toHaveLength(0);

    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(await screen.findByRole('heading', { name: sr('owner.held.title') })).toBeTruthy();
    expect(screen.queryByText(sr('common.offline'))).toBeNull();
    expect(homeCalls(fetchMock)).toHaveLength(1);
  });
});

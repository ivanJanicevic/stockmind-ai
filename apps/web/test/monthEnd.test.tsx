import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { Me, Membership } from '../src/session/api';
import type { ChecklistItem, MonthEnd } from '../src/pages/monthEndApi';
import { previousMonth } from '../src/pages/monthEndApi';

// No auth calls happen in these tests; the session comes from /api/me only.
vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

const bookkeeper: Membership = { scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'bookkeeper', orgId: 'org-1' };
const me: Me = { user: { id: 'u1', email: 'ana@example.rs', name: 'Ana' }, memberships: [bookkeeper], mfa: { required: true, enrolled: true, verified: true }, locale: 'sr-Latn' };

const item = (kind: ChecklistItem['kind'], o: Partial<ChecklistItem> = {}): ChecklistItem => ({ kind, severity: 'blocker', available: true, pendingTask: null, count: 0, entries: [], byState: null, ...o });

const checklist = (lock: MonthEnd['lock'], permissions = { close: true, reopen: false }): MonthEnd => ({
  companyId: 'co-1',
  checklist: {
    period: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    asOf: '2026-12-19',
    blockers: 2,
    items: [
      item('held', {
        count: 1,
        entries: [{ caseId: 'case-3', receiptId: 'r-3', supplierId: null, state: 'held', number: 'F-MD-2026-55301', supplier: 'Mlečni Dvor', date: '2026-11-26', dueDate: '2026-12-11', amount: '1554000', carriedOver: false }],
      }),
      item('missing_invoice', {
        count: 1,
        entries: [{ caseId: null, receiptId: null, supplierId: null, state: null, number: 'R-47/2026', supplier: 'Pekara', date: '2026-11-26', dueDate: null, amount: '866800', carriedOver: false }],
      }),
      item('sef_without_action', { available: false, pendingTask: 'E08' }),
    ],
  },
  lock,
  history: lock ? [lock] : [],
  permissions,
  export: { available: false, pendingTask: 'E13-T5' },
});

const LOCK = { id: 'l1', lockedBy: { id: 'u1', name: 'Ana' }, lockedAt: '2026-12-19T10:00:00Z', closeReason: 'R-47 dolazi u decembru', reopenedBy: null, reopenedAt: null, reopenReason: null };

type Reply = { status: number; body?: unknown };
const reply = (r: Reply) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body });

function mockApi(monthEnd: () => Reply, post: Reply = { status: 201, body: {} }) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/me') return reply({ status: 200, body: me });
    if (path === '/api/companies') return reply({ status: 200, body: { companies: [{ id: 'co-1', name: 'Plava Šolja', pib: '100000012' }] } });
    if (init?.method === 'POST') return reply(post);
    if (path.startsWith('/api/companies/co-1/month-end/')) return reply(monthEnd());
    return reply({ status: 404 });
  });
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('month-end page', () => {
  it('asks for a company when none is selected', async () => {
    mockApi(() => ({ status: 200, body: checklist(null) }));
    renderAt('/month-end');
    expect(await screen.findByRole('heading', { name: sr('monthEnd.chooseCompany.title') })).toBeTruthy();
  });

  it('shows the checklist of the month, each entry linked to its case, and the seams', async () => {
    localStorage.setItem('stockmind.company', 'co-1');
    const fetchMock = mockApi(() => ({ status: 200, body: checklist(null) }));
    renderAt('/month-end?period=2026-11');
    expect(await screen.findByRole('heading', { name: sr('monthEnd.item.held') })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/companies/co-1/month-end/2026-11', expect.anything());
    expect(screen.getByText(sr('monthEnd.status.open', { count: 2 }))).toBeTruthy();
    expect(screen.getByText('R-47/2026')).toBeTruthy();
    expect(screen.getByText('8.668,00 RSD')).toBeTruthy();
    const link = screen.getByRole('link', { name: sr('monthEnd.openCase') });
    expect(link.getAttribute('href')).toBe('/cases/case-3');
    expect(screen.getByText(sr('monthEnd.unavailable', { task: 'E08' }))).toBeTruthy();
    expect(screen.getByText(sr('monthEnd.export', { task: 'E13-T5' }))).toBeTruthy();
    expect(screen.queryByRole('button', { name: sr('monthEnd.reopen') })).toBeNull();
  });

  it('closes the month with a reason when blockers are open, then shows the lock', async () => {
    localStorage.setItem('stockmind.company', 'co-1');
    let closed = false;
    const fetchMock = mockApi(() => ({ status: 200, body: checklist(closed ? LOCK : null) }));
    renderAt('/month-end?period=2026-11');
    fireEvent.click(await screen.findByRole('button', { name: sr('monthEnd.close') }));

    const dialog = screen.getByRole('dialog', { hidden: true });
    const confirm = within(dialog).getByRole('button', { name: sr('monthEnd.confirm'), hidden: true });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(sr('monthEnd.reason')), { target: { value: 'R-47 dolazi u decembru' } });
    closed = true;
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.getByText(sr('monthEnd.status.closeReason', { reason: 'R-47 dolazi u decembru' }))).toBeTruthy());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(post[0]).toBe('/api/companies/co-1/month-end/2026-11/close');
    expect(JSON.parse(String(post[1]!.body))).toEqual({ reason: 'R-47 dolazi u decembru' });
  });

  it('offers reopening only when the API allows it', async () => {
    localStorage.setItem('stockmind.company', 'co-1');
    mockApi(() => ({ status: 200, body: checklist(LOCK, { close: true, reopen: true }) }));
    renderAt('/month-end?period=2026-11');
    expect(await screen.findByRole('button', { name: sr('monthEnd.reopen') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: sr('monthEnd.close') })).toBeNull();
  });

  it('defaults to the previous month', () => {
    expect(previousMonth(new Date(2026, 0, 15))).toBe('2025-12');
    expect(previousMonth(new Date(2026, 11, 19))).toBe('2026-11');
  });
});

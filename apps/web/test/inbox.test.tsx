import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import { rsdToPara, type InboxResponse, type InboxRow } from '../src/pages/inboxApi';
import type { Company, Me } from '../src/session/api';

vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

const me: Me = {
  user: { id: 'u1', email: 'ana@example.rs', name: 'Ana' },
  memberships: [{ scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'bookkeeper', orgId: 'org-1' }],
  mfa: { required: true, enrolled: true, verified: true },
  locale: 'sr-Latn',
};
const companies: Company[] = [
  { id: 'co-1', name: 'Zrno d.o.o.', pib: '100000012' },
  { id: 'co-2', name: 'Bar Sunce d.o.o.', pib: '100000029' },
];

const row = (over: Partial<InboxRow>): InboxRow => ({
  id: 'case-1',
  companyId: 'co-1',
  companyName: 'Zrno d.o.o.',
  supplierId: 'sup-1',
  supplierName: 'Mlekara Primer d.o.o.',
  caseRef: '03',
  invoiceNo: 'F-MD-2026-55271',
  amount: '924000',
  currency: 'RSD',
  issueDate: '2026-12-01',
  dueDate: '2026-12-16',
  sefDeadline: null,
  state: 'held',
  stateReason: null,
  stateChangedAt: '2026-12-02T08:00:00.000Z',
  reason: {
    check: 'price_agreed',
    detail: 'Coca-Cola 0,25: 79,00 vs agreed 72,00',
    impact: '16800',
    sources: [{ ref: { locator: { kind: 'line', n: 12 } }, label: 'doc-1:12: "Coca-Cola 0,25 79,00"' }],
  },
  failedChecks: ['price_agreed', 'quantity'],
  ...over,
});

const response = (rows: InboxRow[]): InboxResponse => ({
  rows,
  total: rows.length,
  page: 1,
  pageSize: 50,
  counts: {
    awaiting_receipt: 0,
    awaiting_invoice: 0,
    awaiting_pairing: 0,
    needs_manual_reading: 0,
    matching: 0,
    held: 1,
    needs_approval: 0,
    approved: 0,
    ready: 1,
    accepted_in_sef: 0,
    rejected_in_sef: 0,
    in_payment_batch: 0,
    paid: 0,
    closed: 0,
  },
  suppliers: [
    { id: 'sup-1', name: 'Mlekara Primer d.o.o.' },
    { id: 'sup-2', name: 'Pivara Primer d.o.o.' },
  ],
});

const ROWS = [
  row({}),
  row({ id: 'case-2', companyId: 'co-2', companyName: 'Bar Sunce d.o.o.', supplierId: 'sup-2', supplierName: 'Pivara Primer d.o.o.', invoiceNo: 'F-HS-2026-0412', amount: '12345678', state: 'ready', reason: null, failedChecks: [] }),
];

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function mockApi(inbox: (params: URLSearchParams) => InboxResponse = () => response(ROWS)) {
  const fetchMock = vi.fn(async (path: string) => {
    if (path === '/api/me') return reply(200, me);
    if (path === '/api/companies') return reply(200, { companies });
    if (path.startsWith('/api/inbox')) return reply(200, inbox(new URL(path, 'http://x').searchParams));
    return reply(404, { error: 'not_found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const inboxCalls = (fetchMock: ReturnType<typeof mockApi>) =>
  fetchMock.mock.calls.map(([path]) => path).filter((p) => p.startsWith('/api/inbox')).map((p) => new URL(p, 'http://x').searchParams);
const lastInbox = (fetchMock: ReturnType<typeof mockApi>) => inboxCalls(fetchMock).at(-1)!;

function renderInbox() {
  render(
    <MemoryRouter initialEntries={['/inbox']}>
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

describe('inbox', () => {
  it('renders the cases: company, supplier, amount in RSD, state, the held reason with sources and a link to the case', async () => {
    mockApi();
    renderInbox();
    const table = await screen.findByRole('table', { name: sr('inbox.table.caption') });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);

    const held = within(rows[0]!);
    expect(held.getByText('Zrno d.o.o.')).toBeTruthy();
    expect(held.getByText('Mlekara Primer d.o.o.')).toBeTruthy();
    expect(held.getByText('9.240,00 RSD')).toBeTruthy();
    expect(held.getByText(sr('caseState.held'))).toBeTruthy();
    expect(held.getByText('Coca-Cola 0,25: 79,00 vs agreed 72,00')).toBeTruthy();
    expect(held.getByText(sr('inbox.reason.more', { count: 1 }))).toBeTruthy();
    expect(held.getByText(sr('inbox.reason.impact', { amount: '168,00 RSD' }))).toBeTruthy();
    expect(held.getByText('doc-1:12: "Coca-Cola 0,25 79,00"')).toBeTruthy();
    expect(held.getByRole('link', { name: 'F-MD-2026-55271' }).getAttribute('href')).toBe('/cases/case-1');

    const ready = within(rows[1]!);
    expect(ready.getByText('Bar Sunce d.o.o.')).toBeTruthy();
    expect(ready.getByText('123.456,78 RSD')).toBeTruthy();
    expect(ready.getByText(sr('caseState.ready'))).toBeTruthy();

    // The SEF column is there and empty until the SEF sync.
    expect(within(table).getByRole('columnheader', { name: sr('inbox.col.sefDeadline') })).toBeTruthy();
    expect(screen.getByText(sr('inbox.sefComing'))).toBeTruthy();
  });

  it('shows a queue per state with its count, and filters by state', async () => {
    const fetchMock = mockApi();
    renderInbox();
    await screen.findByRole('table');
    const queues = screen.getByRole('group', { name: sr('inbox.queues') });
    expect(within(queues).getByRole('button', { name: sr('inbox.queue.all', { count: 2 }) }).getAttribute('aria-pressed')).toBe('true');
    const heldQueue = within(queues).getByRole('button', { name: sr('inbox.queue.state', { state: sr('caseState.held'), count: 1 }) });
    fireEvent.click(heldQueue);
    await waitFor(() => expect(lastInbox(fetchMock).get('state')).toBe('held'));
    await waitFor(() => expect(heldQueue.getAttribute('aria-pressed')).toBe('true'));
  });

  it('sends the supplier, amount, date and sort filters to the API', async () => {
    const fetchMock = mockApi();
    renderInbox();
    await screen.findByRole('table');

    fireEvent.change(screen.getByLabelText(sr('inbox.filter.supplier')), { target: { value: 'sup-2' } });
    await waitFor(() => expect(lastInbox(fetchMock).get('supplier')).toBe('sup-2'));

    fireEvent.change(screen.getByLabelText(sr('inbox.filter.amountMin')), { target: { value: '1.000,50' } });
    fireEvent.change(screen.getByLabelText(sr('inbox.filter.amountMax')), { target: { value: '50000' } });
    fireEvent.change(screen.getByLabelText(sr('inbox.filter.issuedFrom')), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText(sr('inbox.filter.issuedTo')), { target: { value: '2026-12-31' } });
    fireEvent.click(screen.getByRole('button', { name: sr('inbox.filter.apply') }));
    await waitFor(() => expect(lastInbox(fetchMock).get('amountMin')).toBe('100050'));
    const q = lastInbox(fetchMock);
    expect(q.get('amountMax')).toBe('5000000');
    expect(q.get('issuedFrom')).toBe('2026-12-01');
    expect(q.get('issuedTo')).toBe('2026-12-31');
    expect(q.get('supplier')).toBe('sup-2');

    fireEvent.change(screen.getByLabelText(sr('inbox.sort.label')), { target: { value: 'amount' } });
    await waitFor(() => expect(lastInbox(fetchMock).get('sort')).toBe('amount'));

    fireEvent.click(screen.getByRole('button', { name: sr('inbox.filter.reset') }));
    await waitFor(() => expect([...lastInbox(fetchMock).keys()]).toEqual(['pageSize']));
  });

  it('refuses an amount that is not one, without calling the API', async () => {
    const fetchMock = mockApi();
    renderInbox();
    await screen.findByRole('table');
    const before = inboxCalls(fetchMock).length;
    fireEvent.change(screen.getByLabelText(sr('inbox.filter.amountMin')), { target: { value: 'mnogo' } });
    fireEvent.click(screen.getByRole('button', { name: sr('inbox.filter.apply') }));
    expect(await screen.findByText(sr('inbox.filter.amountInvalid'))).toBeTruthy();
    expect(inboxCalls(fetchMock).length).toBe(before);
  });

  it('sends the company chosen in the shell', async () => {
    localStorage.setItem('stockmind.company', 'co-2');
    const fetchMock = mockApi();
    renderInbox();
    await screen.findByRole('table');
    expect(lastInbox(fetchMock).get('company')).toBe('co-2');
  });

  it('shows the empty state and an error with retry', async () => {
    let fail = true;
    mockApi(() => {
      if (fail) throw new Error('down');
      return response([]);
    });
    renderInbox();
    expect(await screen.findByRole('alert')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: sr('common.retry') }));
    expect(await screen.findByText(sr('inbox.empty'))).toBeTruthy();
  });
});

describe('rsdToPara', () => {
  it('reads RSD as typed in Serbia and plain decimals', () => {
    expect(rsdToPara('1.234,50')).toBe('123450');
    expect(rsdToPara('1234,5')).toBe('123450');
    expect(rsdToPara('1234.50')).toBe('123450');
    expect(rsdToPara('50.000')).toBe('5000000');
    expect(rsdToPara(' 72 ')).toBe('7200');
    expect(rsdToPara('')).toBeNull();
    expect(rsdToPara('12,345')).toBeUndefined();
    expect(rsdToPara('-5')).toBeUndefined();
  });
});

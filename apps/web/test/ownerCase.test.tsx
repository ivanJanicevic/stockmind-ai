import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type Locale, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { OwnerCaseDetail } from '../src/owner/api';
import type { Me, Membership } from '../src/session/api';

// The owner's held-case view (E12-T5) with a mocked /api/owner/cases/:caseId.
vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const owner: Membership = { scope: 'company', id: 'co-1', name: 'Plava Šolja d.o.o.', role: 'client_owner', orgId: 'org-1' };

const me = (locale: Locale): Me => ({
  user: { id: 'u1', email: 'vlasnik@plavasolja.example', name: 'Vlasnik' },
  memberships: [owner],
  mfa: { required: false, enrolled: false, verified: false },
  locale,
});

const row = (table: string, id: string) => ({ locator: { kind: 'row' as const, table, id } });
const doc = (quote: string) => ({ documentId: 'doc-1', locator: { kind: 'line' as const, n: 0 }, quote });

const PRICE = {
  name: 'price OPT-CC-025',
  detail: 'OPT-CC-025 Coca-Cola 0,25l: invoiced 79,00, agreed 72,00 per kom (excl. VAT)',
  impact: { para: '20160', sources: [row('check_result', 'k4')] },
  sources: [row('check_result', 'k4'), doc('Coca-Cola 0,25l 24 kom 79,00')],
};
const QUANTITY = {
  name: 'quantity ZP-ESP-1000',
  detail: 'ZP-ESP-1000 Espresso zrno 1kg: invoiced 22, delivered 20 kg',
  impact: { para: '320000', sources: [row('check_result', 'k5')] },
  sources: [row('check_result', 'k5'), doc('Espresso zrno 1kg 22 kg')],
};
const AGENT_TEXT = 'Dobavljač je naplatio 79,00 umesto dogovorenih 72,00 za Coca-Colu.';

const detail = (id: string, over: Partial<OwnerCaseDetail>): OwnerCaseDetail => ({
  caseId: id,
  companyId: 'co-1',
  companyName: 'Plava Šolja d.o.o.',
  caseRef: id,
  supplier: 'Zrno Plus d.o.o.',
  invoiceNo: `F-${id}`,
  state: 'held',
  version: 1,
  amount: { para: '3528000', sources: [row('ap_case', id), doc('35.280,00')] },
  dueDate: { value: '2026-12-24', sources: [row('ap_case', id)] },
  canDecide: true,
  explanation: null,
  failedChecks: [],
  claimSentAt: null,
  claim: null,
  ...over,
});

const CASES: Record<string, OwnerCaseDetail> = {
  c5: detail('c5', { failedChecks: [QUANTITY], claim: { status: 'draft', createdAt: '2026-12-02T10:00:00.000Z', sentAt: null, sources: [row('claim', 'cl5')] } }),
  c4: detail('c4', {
    supplier: 'Osvežavajuća pića d.o.o.',
    explanation: { text: AGENT_TEXT, checks: ['price OPT-CC-025'], sources: [row('hold_explanation', 'h4'), ...PRICE.sources] },
    failedChecks: [PRICE],
    claimSentAt: '2026-12-03T09:00:00.000Z',
    claim: { status: 'sent', createdAt: '2026-12-02T10:00:00.000Z', sentAt: '2026-12-03T09:00:00.000Z', sources: [row('claim', 'cl4')] },
  }),
  c6: detail('c6', { state: 'ready' }),
};

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function mockApi(locale: Locale = 'sr-Latn') {
  const fetchMock = vi.fn(async (path: string) => {
    const m = /^\/api\/owner\/cases\/([^/?]+)$/.exec(path);
    if (m) {
      const c = CASES[decodeURIComponent(m[1]!)];
      return c ? reply(200, c) : reply(404, { error: 'not_found' });
    }
    return reply(200, me(locale));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderCase(caseId: string) {
  render(
    <MemoryRouter initialEntries={[`/home/cases/${caseId}`]}>
      <Providers>
        <AppRoutes />
      </Providers>
    </MemoryRouter>
  );
}

const section = async (locale: Locale, titleKey: MessageKey) => (await screen.findByRole('heading', { name: translate(locale, titleKey) })).closest('section') as HTMLElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('owner held-case view', () => {
  const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

  it('without an explanation: the plain sentence with its sources, the drafted claim and what the owner can do', async () => {
    const fetchMock = mockApi();
    renderCase('c5');
    expect(await screen.findByRole('heading', { level: 1, name: sr('owner.case.title') })).toBeTruthy();
    expect(screen.getByRole('link', { name: sr('owner.case.back') }).getAttribute('href')).toBe('/home');
    expect(fetchMock.mock.calls.some(([path]) => path === '/api/owner/cases/c5')).toBe(true);

    const why = await section('sr-Latn', 'owner.case.why');
    expect(within(why).getByText(sr('owner.hold.quantity', { product: 'Espresso zrno 1kg', invoiced: '22', delivered: '20', unit: 'kg' }))).toBeTruthy();
    expect(within(why).getByText(sr('owner.case.impact', { amount: '3.200,00 RSD' }))).toBeTruthy();
    expect(within(why).getByText(sr('owner.source.document', { quote: 'Espresso zrno 1kg 22 kg' }))).toBeTruthy();
    expect(within(why).queryByText(sr('owner.case.fromAgent'))).toBeNull();
    expect(within(why).queryByText(/quantity ZP-ESP-1000/)).toBeNull();

    const bookkeeper = await section('sr-Latn', 'owner.case.bookkeeper');
    expect(within(bookkeeper).getByText(sr('owner.case.bookkeeper.drafted', { date: '02.12.2026.' }))).toBeTruthy();

    const you = await section('sr-Latn', 'owner.case.you');
    expect(within(you).getByText(sr('owner.case.action.none'))).toBeTruthy();
    expect(within(you).getByText(sr('owner.case.action.receiving'))).toBeTruthy();
    // A held invoice can't be approved from here: the view has no action.
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull();
  });

  it("Serbian with an explanation: the agent's text, marked and sourced, above the sentences; the sent claim", async () => {
    mockApi();
    renderCase('c4');
    const why = await section('sr-Latn', 'owner.case.why');
    expect(within(why).getByText(AGENT_TEXT)).toBeTruthy();
    expect(within(why).getByText(sr('owner.case.fromAgent'))).toBeTruthy();
    expect(within(why).getByText(sr('owner.source.row', { table: 'hold_explanation' }))).toBeTruthy();
    expect(within(why).getByText(sr('owner.hold.price', { product: 'Coca-Cola 0,25l', invoiced: '79,00', agreed: '72,00', unit: 'kom' }))).toBeTruthy();

    const bookkeeper = await section('sr-Latn', 'owner.case.bookkeeper');
    expect(within(bookkeeper).getByText(sr('owner.case.bookkeeper.sent', { date: '03.12.2026.' }))).toBeTruthy();
    const you = await section('sr-Latn', 'owner.case.you');
    expect(within(you).getAllByRole('listitem').map((li) => li.textContent)).toEqual([sr('owner.case.action.none')]);
  });

  it('English: the plain English sentences instead of the Serbian agent text', async () => {
    mockApi('en');
    renderCase('c4');
    const why = await section('en', 'owner.case.why');
    expect(within(why).queryByText(AGENT_TEXT)).toBeNull();
    expect(within(why).getByText('Coca-Cola 0,25l: the supplier charged 79,00 instead of the agreed 72,00 per kom (excl. VAT).')).toBeTruthy();
    expect(within(why).getByText(translate('en', 'owner.case.impact', { amount: '201,60 RSD' }))).toBeTruthy();
    expect(await section('en', 'owner.case.bookkeeper')).toBeTruthy();
    expect(screen.getByText(translate('en', 'owner.case.bookkeeper.sent', { date: '03.12.2026.' }))).toBeTruthy();
    expect(screen.getByText(translate('en', 'owner.case.action.none'))).toBeTruthy();
  });

  it("a case that isn't held any more says so", async () => {
    mockApi();
    renderCase('c6');
    expect(await screen.findByText(sr('owner.case.notHeld'))).toBeTruthy();
    expect(screen.queryByRole('heading', { name: sr('owner.case.why') })).toBeNull();
  });

  it('an unknown case or one outside the scope: not found', async () => {
    mockApi();
    renderCase('elsewhere');
    expect(await screen.findByText(sr('owner.case.notFound'))).toBeTruthy();
  });
});

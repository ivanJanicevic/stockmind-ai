import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { Me, Membership } from '../src/session/api';
import type { Item, ItemProposal, Permissions, PriceList, PriceListProposal, Supplier, SupplierAccount, SupplierItem } from '../src/pages/masterData/api';

// Master data screens (E11-T4) with mocked API answers: each tab lists its
// data, confirm screens show the evidence next to the value, and the confirm
// buttons follow the permissions the API reports.

vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

const bookkeeper: Membership = { scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'bookkeeper', orgId: 'org-1' };
const me: Me = { user: { id: 'u1', email: 'ana@example.rs', name: 'Ana' }, memberships: [bookkeeper], mfa: { required: true, enrolled: true, verified: true }, locale: 'sr-Latn' };

const ALL: Permissions = { userId: 'u1', supplierEdit: true, priceListEdit: true, bankAccountConfirm: true };
const NONE: Permissions = { userId: 'u1', supplierEdit: false, priceListEdit: false, bankAccountConfirm: false };

const supplier: Supplier = {
  id: 's1',
  name: 'Pržionica Zrno d.o.o.',
  pib: '101234567',
  mb: '21234567',
  address: null,
  emails: ['racuni@zrno.example'],
  phone: null,
  match_type: 'three_way',
  valid_from: '2026-01-01',
  valid_to: null,
  version: 1,
};

const invoice = { id: 'd1', name: 'faktura-77.pdf', kind: 'invoice' };

const account = (over: Partial<SupplierAccount>): SupplierAccount => ({
  id: 'a1',
  supplierId: 's1',
  supplierName: supplier.name,
  supplierPib: supplier.pib,
  accountNumber: '160-0000000004242-07',
  bankName: null,
  status: 'pending_confirmation',
  source: { documentId: 'd1', locator: { kind: 'line', n: 12 }, quote: 'Tekući račun: 160-0000000004242-07' },
  document: invoice,
  proposedBy: null,
  proposedByName: null,
  verifiedBy: null,
  verifiedByName: null,
  verifiedAt: null,
  note: null,
  validFrom: '2026-12-01',
  createdAt: '2026-12-01T09:00:00.000Z',
  ...over,
});

const priceList: PriceList = { id: 'pl1', supplierId: 's1', supplierName: supplier.name, name: 'Cenovnik 2027', validFrom: '2027-01-01', validTo: null, version: 1, document: { id: 'd2', name: 'cenovnik-2027.csv', kind: 'price_list' } };

const sourced = <T,>(value: T, quote: string) => ({ value, quote });
const proposal: PriceListProposal = {
  id: 'p1',
  supplierId: 's1',
  supplierName: supplier.name,
  document: { id: 'd3', name: 'cenovnik-q1.pdf', kind: 'price_list' },
  createdAt: '2026-12-10T08:00:00.000Z',
  rows: [
    {
      code: sourced('KAF-1', 'KAF-1 Kafa espreso 1 kg kom 1.250,00'),
      name: sourced('Kafa espreso 1 kg', 'KAF-1 Kafa espreso 1 kg kom 1.250,00'),
      unit: sourced('kom', 'KAF-1 Kafa espreso 1 kg kom 1.250,00'),
      price: sourced('1250', 'KAF-1 Kafa espreso 1 kg kom 1.250,00'),
      vatRate: sourced(20, 'PDV 20%'),
      validFrom: sourced('2027-01-01', 'Važi od 01.01.2027'),
      line: 4,
      problems: [],
    },
    {
      code: sourced('MLK-2', 'MLK-2 Mleko'),
      name: sourced('Mleko', 'MLK-2 Mleko'),
      unit: sourced('', ''),
      price: sourced('99', '99,00'),
      vatRate: sourced(10, 'PDV 10%'),
      validFrom: sourced('', ''),
      line: 0,
      problems: ['price quote is not a whole line of the document'],
    },
  ],
};

const item: Item = { id: 'i1', code: 'kafa', name: 'Kafa u zrnu', note_name: null, unit: 'kg', recipe_unit: 'g', recipe_factor: '1000', vat_rate: '20', perishable: false, tracks_expiry: false };
const supplierItem: SupplierItem = { id: 'si1', supplier_id: 's1', supplierName: supplier.name, item_id: 'i1', supplier_code: 'KAF-1', supplier_name: 'Kafa espreso 1 kg', unit: 'kom', conversion_factor: '1' };
const itemProposal: ItemProposal = {
  id: 'ip1',
  supplierId: 's1',
  supplierName: supplier.name,
  supplierCode: 'KAF-9',
  name: 'Kafa dekofeinizirana 500 g',
  unit: 'kom',
  lineText: '3 KAF-9 Kafa dekofeinizirana 500 g kom 2 980,00',
  source: { documentId: 'd1', locator: { kind: 'line', n: 21 }, quote: '3 KAF-9 Kafa dekofeinizirana 500 g kom 2 980,00' },
  document: invoice,
  candidateSupplierItemId: null,
  proposedItemId: 'i1',
  confidence: 'medium',
  quote: 'Kafa dekofeinizirana 500 g',
  byAgent: true,
  createdAt: '2026-12-10T08:00:00.000Z',
};

type Reply = { status: number; body?: unknown };
const reply = (r: Reply) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body });

function mockApi({ perms = ALL, accounts = [account({})] }: { perms?: Permissions; accounts?: SupplierAccount[] } = {}) {
  const base = '/api/companies/co-1';
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (path === '/api/me') return reply({ status: 200, body: me });
    if (path === '/api/companies') return reply({ status: 200, body: { companies: [{ id: 'co-1', name: 'Kafe Zrno d.o.o.', pib: '100000012' }] } });
    if (method === 'POST') return reply({ status: 200, body: { matchJobIds: ['j1'] } });
    const answers: Record<string, unknown> = {
      [`${base}/master-data/permissions`]: perms,
      [`${base}/suppliers`]: { suppliers: [supplier] },
      [`${base}/supplier-accounts`]: { accounts },
      [`${base}/price-lists`]: { priceLists: [priceList] },
      [`${base}/price-list-proposals`]: { proposals: [proposal] },
      [`${base}/items`]: { items: [item] },
      [`${base}/supplier-items`]: { supplierItems: [supplierItem] },
      [`${base}/item-proposals`]: { proposals: [itemProposal] },
    };
    return path in answers ? reply({ status: 200, body: answers[path] }) : reply({ status: 404, body: { error: 'not_found' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof mockApi>) =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([path, init]) => ({ path, body: JSON.parse(String(init?.body ?? 'null')) as unknown }));

async function open(tab: MessageKey) {
  localStorage.setItem('stockmind.company', 'co-1');
  render(
    <MemoryRouter initialEntries={['/master-data']}>
      <Providers>
        <AppRoutes />
      </Providers>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('tab', { name: sr(tab) }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('master data', () => {
  it('asks an agency role to choose a company first', async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={['/master-data']}>
        <Providers>
          <AppRoutes />
        </Providers>
      </MemoryRouter>
    );
    expect(await screen.findByText(sr('md.chooseCompany'))).toBeTruthy();
  });

  describe('suppliers', () => {
    it('lists the suppliers and offers adding and editing with supplier.edit', async () => {
      mockApi();
      await open('md.tab.suppliers');
      expect(await screen.findByText(supplier.name)).toBeTruthy();
      expect(screen.getByText('101234567')).toBeTruthy();
      expect(screen.getByText('racuni@zrno.example')).toBeTruthy();
      expect(screen.getByRole('button', { name: sr('md.suppliers.add') })).toBeTruthy();
      expect(screen.getByRole('button', { name: sr('md.edit') })).toBeTruthy();
    });

    it('shows no edit buttons without supplier.edit', async () => {
      mockApi({ perms: NONE });
      await open('md.tab.suppliers');
      expect(await screen.findByText(supplier.name)).toBeTruthy();
      expect(screen.queryByRole('button', { name: sr('md.suppliers.add') })).toBeNull();
      expect(screen.queryByRole('button', { name: sr('md.edit') })).toBeNull();
    });
  });

  describe('bank accounts', () => {
    it('shows the account with its evidence, the four-eyes rule, and confirms only with a note', async () => {
      const fetchMock = mockApi();
      await open('md.tab.accounts');
      expect(await screen.findByText('160-0000000004242-07')).toBeTruthy();
      expect(screen.getByText(sr('md.accounts.status.pending_confirmation'))).toBeTruthy();
      expect(screen.getByText('Tekući račun: 160-0000000004242-07')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: sr('md.accounts.confirm') }));
      const dialog = await screen.findByRole('dialog', { name: sr('md.accounts.confirmTitle') });
      expect(within(dialog).getByText('160-0000000004242-07')).toBeTruthy();
      expect(within(dialog).getByText('Tekući račun: 160-0000000004242-07')).toBeTruthy();
      expect(within(dialog).getByText(sr('md.evidence.document', { name: 'faktura-77.pdf' }), { exact: false })).toBeTruthy();
      expect(within(dialog).getByText(sr('md.accounts.rule'))).toBeTruthy();

      const confirm = within(dialog).getByRole('button', { name: sr('md.accounts.confirm') }) as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      fireEvent.change(within(dialog).getByLabelText(sr('md.accounts.noteLabel')), { target: { value: 'pozvao dobavljača na broj iz ugovora' } });
      expect(confirm.disabled).toBe(false);
      fireEvent.click(confirm);

      expect(await screen.findByText(sr('md.accounts.confirmed', { count: 1 }))).toBeTruthy();
      expect(posts(fetchMock)).toEqual([{ path: '/api/companies/co-1/supplier-accounts/a1/confirm', body: { note: 'pozvao dobavljača na broj iz ugovora' } }]);
    });

    it('does not let the person who entered the account confirm it', async () => {
      mockApi({ accounts: [account({ proposedBy: 'u1', proposedByName: 'Ana' })] });
      await open('md.tab.accounts');
      fireEvent.click(await screen.findByRole('button', { name: sr('md.accounts.confirm') }));
      const dialog = await screen.findByRole('dialog', { name: sr('md.accounts.confirmTitle') });
      expect(within(dialog).getByText(sr('md.accounts.ownEntry'))).toBeTruthy();
      expect((within(dialog).getByRole('button', { name: sr('md.accounts.confirm') }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('shows the history and no confirm buttons without bank_account.confirm', async () => {
      mockApi({
        perms: NONE,
        accounts: [account({}), account({ id: 'a2', accountNumber: '205-0000000001111-19', status: 'confirmed', verifiedBy: 'u2', verifiedByName: 'Marko', verifiedAt: '2026-11-02T10:00:00.000Z', note: 'pozvao dobavljača' })],
      });
      await open('md.tab.accounts');
      expect(await screen.findByText('205-0000000001111-19')).toBeTruthy();
      expect(screen.getByText(sr('md.accounts.note', { note: 'pozvao dobavljača' }))).toBeTruthy();
      expect(screen.queryByRole('button', { name: sr('md.accounts.confirm') })).toBeNull();
    });
  });

  describe('price lists', () => {
    it('lists price lists, and shows each extracted row with its quote; unverified rows cannot be chosen', async () => {
      const fetchMock = mockApi();
      await open('md.tab.priceLists');
      expect(await screen.findByText('Cenovnik 2027')).toBeTruthy();
      expect(screen.getByText('cenovnik-2027.csv')).toBeTruthy();

      expect(await screen.findAllByText('KAF-1 Kafa espreso 1 kg kom 1.250,00')).toHaveLength(1);
      expect(screen.getByText('price quote is not a whole line of the document')).toBeTruthy();
      const ok = screen.getByRole('checkbox', { name: sr('md.proposals.importRow', { code: 'KAF-1' }) }) as HTMLInputElement;
      const unverified = screen.getByRole('checkbox', { name: sr('md.proposals.importRow', { code: 'MLK-2' }) }) as HTMLInputElement;
      expect(ok.checked).toBe(true);
      expect(unverified.disabled).toBe(true);

      fireEvent.click(screen.getByRole('button', { name: sr('md.proposals.confirm', { count: 1 }) }));
      await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(posts(fetchMock)[0]).toEqual({ path: '/api/companies/co-1/price-list-proposals/p1/confirm', body: { name: 'cenovnik-q1.pdf', validFrom: '2027-01-01', rows: [0] } });

      expect(screen.getByRole('heading', { name: sr('md.csv.title') })).toBeTruthy();
    });

    it('shows no import, confirm or price change without price_list.edit', async () => {
      mockApi({ perms: NONE });
      await open('md.tab.priceLists');
      expect(await screen.findByText('Cenovnik 2027')).toBeTruthy();
      await screen.findAllByText('KAF-1 Kafa espreso 1 kg kom 1.250,00');
      expect(screen.queryByRole('heading', { name: sr('md.csv.title') })).toBeNull();
      expect(screen.queryByRole('button', { name: sr('md.proposals.confirm', { count: 1 }) })).toBeNull();
    });
  });

  describe('items', () => {
    it('lists items and supplier items, and confirms a mapping proposal shown with its printed line', async () => {
      const fetchMock = mockApi();
      await open('md.tab.items');
      expect(await screen.findByText(itemProposal.lineText)).toBeTruthy();
      expect(screen.getByText(sr('md.mapping.byAgent', { confidence: sr('md.mapping.confidence.medium') }))).toBeTruthy();
      expect(screen.getByText('Kafa u zrnu')).toBeTruthy();
      expect(screen.getByText('Kafa espreso 1 kg')).toBeTruthy();

      fireEvent.click(screen.getByRole('checkbox', { name: sr('md.mapping.selectRow', { name: itemProposal.name }) }));
      fireEvent.change(screen.getByLabelText(sr('md.mapping.factorFor', { name: itemProposal.name, unit: 'kom' })), { target: { value: '0,5' } });
      fireEvent.click(screen.getByRole('button', { name: sr('md.mapping.confirm', { count: 1 }) }));

      await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const [call] = posts(fetchMock);
      expect(call?.path).toBe('/api/companies/co-1/item-proposals/confirm');
      expect(call?.body).toEqual({ decisions: [{ proposalId: 'ip1', itemId: 'i1', factor: '0,5', validFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }] });
    });

    it('shows no mapping or edit controls without supplier.edit', async () => {
      mockApi({ perms: NONE });
      await open('md.tab.items');
      expect(await screen.findByText(itemProposal.lineText)).toBeTruthy();
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.queryByRole('button', { name: sr('md.edit') })).toBeNull();
    });
  });
});

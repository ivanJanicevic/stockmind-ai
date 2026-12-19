import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import { translate, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { Me } from '../src/session/api';
import { parseRsd, STEPS, type OnboardingStatus, type Step } from '../src/pages/onboarding/api';

vi.mock('../src/session/authClient', () => ({ authClient: {} }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

const me: Me = {
  user: { id: 'u1', email: 'ana@agencija.rs', name: 'Ana' },
  memberships: [{ scope: 'org', id: 'org-1', name: 'Agencija Primer', role: 'agency_admin', orgId: 'org-1' }],
  mfa: { required: true, enrolled: true, verified: true },
  locale: 'sr-Latn',
};

function status(done: Step[], overrides: Partial<OnboardingStatus> = {}): OnboardingStatus {
  return {
    company: { id: 'co-9', name: 'Zrno d.o.o.', pib: '101234567', mb: null, address: null, vatPayer: true },
    steps: STEPS.map((id) => ({ id, done: done.includes(id) })),
    next: STEPS.find((s) => !done.includes(s)) ?? null,
    locations: [],
    bankAccounts: [],
    policy: {
      approvalLimitRsd: '5000000',
      approvalBelowLimit: false,
      approvers: [],
      shortExpiryDays: 7,
      priceTolerance: { para: '1' },
      amountTolerancePara: '0',
      vatRounding: { scope: 'line', mode: 'half-up' },
      blockingWarnings: [],
    },
    policyVersion: 1,
    accessSettings: { ownerSefDecisions: false, confirmAndExport: false },
    members: [],
    checklist: (['location', 'bank_account', 'policy', 'owner', 'suppliers', 'price_list', 'sef'] as const).map((item) => ({ item, ok: false })),
    ...overrides,
  };
}

type Reply = { status: number; body?: unknown };
type Handler = (method: string, path: string, body: unknown) => Reply | undefined;

// /api/me and /api/companies (the switcher) always answer; the rest comes
// from `handler`.
function mockApi(handler: Handler) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const r: Reply =
      path === '/api/me'
        ? { status: 200, body: me }
        : path === '/api/companies' && method === 'GET'
          ? { status: 200, body: { companies: [] } }
          : (handler(method, path, body) ?? { status: 404, body: { error: 'not_found' } });
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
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

const stepHeading = (step: MessageKey) => screen.findByRole('heading', { level: 2, name: sr(step) });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('onboarding wizard', () => {
  it('creates a company: shows the Serbian message for a refused PIB, then moves on to locations', async () => {
    let attempts = 0;
    const fetchMock = mockApi((method, path) => {
      if (method === 'POST' && path === '/api/companies') {
        attempts += 1;
        if (attempts === 1) return { status: 400, body: { error: 'invalid', problems: [{ field: 'pib', code: 'pib_format' }] } };
        return { status: 201, body: status(['company']) };
      }
      if (method === 'GET' && path === '/api/companies/co-9/onboarding') return { status: 200, body: status(['company']) };
      return undefined;
    });
    renderAt('/onboarding/new');
    expect(await screen.findByRole('heading', { level: 1, name: sr('onboarding.titleNew') })).toBeTruthy();
    expect(screen.getByText(sr('onboarding.company.prefill'))).toBeTruthy();

    fireEvent.change(screen.getByLabelText(sr('onboarding.company.name')), { target: { value: 'Zrno d.o.o.' } });
    fireEvent.change(screen.getByLabelText(sr('onboarding.company.pib')), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.save') }));
    expect(await screen.findByText(sr('onboarding.error.pib_format'))).toBeTruthy();

    fireEvent.change(screen.getByLabelText(sr('onboarding.company.pib')), { target: { value: '101234567' } });
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.save') }));
    expect(await stepHeading('onboarding.step.locations')).toBeTruthy();

    const create = fetchMock.mock.calls.filter(([path, init]) => path === '/api/companies' && init?.method === 'POST');
    expect(JSON.parse(String(create.at(-1)?.[1]?.body))).toEqual({ name: 'Zrno d.o.o.', pib: '101234567', mb: null, address: null, vatPayer: true });
    expect(new Headers(create.at(-1)?.[1]?.headers).get('X-Org-Id')).toBe('org-1');
  });

  it('resumes at the first step the server has not recorded as done', async () => {
    mockApi((method, path) => (method === 'GET' && path === '/api/companies/co-9/onboarding' ? { status: 200, body: status(['company', 'locations', 'bank_accounts']) } : undefined));
    renderAt('/onboarding/co-9');
    expect(await stepHeading('onboarding.step.policy')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: sr('onboarding.title', { name: 'Zrno d.o.o.' }) })).toBeTruthy();
    const steps = within(screen.getByRole('navigation', { name: sr('onboarding.steps.label') }));
    expect(steps.getAllByText(sr('onboarding.stepDone'))).toHaveLength(3);
    expect(steps.getByRole('button', { name: sr('onboarding.step.policy') }).getAttribute('aria-current')).toBe('step');
  });

  it('shows the mod 97 message for a refused bank account', async () => {
    mockApi((method, path) => {
      if (method === 'GET' && path === '/api/companies/co-9/onboarding') return { status: 200, body: status(['company', 'locations']) };
      if (method === 'POST' && path === '/api/companies/co-9/bank-accounts')
        return { status: 400, body: { error: 'invalid', problems: [{ field: 'accountNumber', code: 'account_checksum' }] } };
      return undefined;
    });
    renderAt('/onboarding/co-9');
    expect(await stepHeading('onboarding.step.bank_accounts')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(sr('onboarding.bank.account')), { target: { value: '160-0000000000001-00' } });
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.bank.add') }));
    expect(await screen.findByText(sr('onboarding.error.account_checksum'))).toBeTruthy();
  });

  it('adds a location and needs one before continuing', async () => {
    const withLocation = status(['company'], { locations: [{ id: 'l1', name: 'Kafe Dorćol', address: null, dayCutoff: '04:00' }] });
    mockApi((method, path, body) => {
      if (method === 'GET' && path === '/api/companies/co-9/onboarding') return { status: 200, body: status(['company']) };
      if (method === 'POST' && path === '/api/companies/co-9/onboarding/steps/locations')
        return { status: 409, body: { error: 'step_incomplete', problems: [{ field: 'locations', code: 'no_location' }] } };
      if (method === 'POST' && path === '/api/companies/co-9/locations') {
        expect(body).toEqual({ name: 'Kafe Dorćol', address: '', dayCutoff: '04:00' });
        return { status: 201, body: withLocation };
      }
      return undefined;
    });
    renderAt('/onboarding/co-9');
    expect(await stepHeading('onboarding.step.locations')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.continue') }));
    expect(await screen.findByText(sr('onboarding.error.no_location'))).toBeTruthy();

    fireEvent.change(screen.getByLabelText(sr('onboarding.locations.name')), { target: { value: 'Kafe Dorćol' } });
    fireEvent.change(screen.getByLabelText(sr('onboarding.locations.cutoff')), { target: { value: '04:00' } });
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.locations.add') }));
    expect(await screen.findByRole('cell', { name: 'Kafe Dorćol' })).toBeTruthy();
  });

  it('sends the policy with the limit in para and shows the server’s policy problems', async () => {
    let sent: unknown;
    mockApi((method, path, body) => {
      if (method === 'GET' && path === '/api/companies/co-9/onboarding') return { status: 200, body: status(['company', 'locations', 'bank_accounts']) };
      if (method === 'PUT' && path === '/api/companies/co-9/policy') {
        sent = body;
        return { status: 400, body: { error: 'invalid_policy', problems: ['approvers must be a list of user ids'] } };
      }
      return undefined;
    });
    renderAt('/onboarding/co-9');
    expect(await stepHeading('onboarding.step.policy')).toBeTruthy();
    const limit = screen.getByLabelText(sr('onboarding.policy.limit')) as HTMLInputElement;
    expect(limit.value).toBe('50.000,00');

    fireEvent.change(limit, { target: { value: 'pedeset' } });
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.save') }));
    expect(await screen.findByText(sr('onboarding.error.amount_format'))).toBeTruthy();
    expect(sent).toBeUndefined();

    fireEvent.change(limit, { target: { value: '100.000' } });
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.save') }));
    expect(await screen.findByText('approvers must be a list of user ids')).toBeTruthy();
    expect(sent).toMatchObject({ approvalLimitRsd: '10000000', priceTolerance: { para: '1' } });
  });

  it('marks SEF as coming later, links the owner invite, and lists what is missing on review', async () => {
    const reviewed = status(['company', 'locations', 'bank_accounts', 'policy', 'owner', 'suppliers', 'sef']);
    reviewed.checklist = reviewed.checklist.map((c) => ({ ...c, ok: c.item === 'location' || c.item === 'bank_account' || c.item === 'policy' }));
    mockApi((method, path) => {
      if (method === 'GET' && path === '/api/companies/co-9/onboarding') return { status: 200, body: reviewed };
      if (method === 'POST' && path === '/api/companies/co-9/onboarding/steps/review') return { status: 200, body: { ...reviewed, steps: STEPS.map((id) => ({ id, done: true })), next: null } };
      return undefined;
    });
    renderAt('/onboarding/co-9');
    expect(await stepHeading('onboarding.step.review')).toBeTruthy();
    const checklist = within(screen.getByRole('list', { name: sr('onboarding.review.checklist') }));
    expect(checklist.getAllByText(sr('onboarding.review.missing'))).toHaveLength(4);
    expect(checklist.getByText(sr('onboarding.checklist.sef'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.review.finish') }));
    expect(await screen.findByText(sr('onboarding.review.finished'))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.step.sef') }));
    expect(await stepHeading('onboarding.step.sef')).toBeTruthy();
    expect(screen.getByText(sr('onboarding.comingLater'))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: sr('onboarding.step.owner') }));
    expect(await stepHeading('onboarding.step.owner')).toBeTruthy();
    expect(screen.getByRole('link', { name: sr('onboarding.owner.link') }).getAttribute('href')).toBe('/invitations/new');
    await waitFor(() => expect(screen.getByText(sr('onboarding.owner.missing'))).toBeTruthy());
  });
});

describe('parseRsd', () => {
  it('reads Serbian amounts into para', () => {
    expect(parseRsd('50.000')).toBe('5000000');
    expect(parseRsd('50.000,00')).toBe('5000000');
    expect(parseRsd('1234,5')).toBe('123450');
    expect(parseRsd('0')).toBe('0');
    expect(parseRsd('5.00')).toBeNull();
    expect(parseRsd('-1')).toBeNull();
    expect(parseRsd('abc')).toBeNull();
  });
});

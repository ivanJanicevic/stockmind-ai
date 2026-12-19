import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes, Providers } from '../src/App';
import type { CaseEvidence, PendingApproval } from '../src/approvals/api';
import { translate, type MessageKey, type MessageVars } from '../src/i18n/i18n';
import type { Me } from '../src/session/api';

// The approvals page and card (E12-T2) with a mocked API and auth client.
const auth = vi.hoisted(() => ({ magicLink: vi.fn(), verifyTotp: vi.fn() }));
vi.mock('../src/session/authClient', () => ({ authClient: { signIn: { magicLink: auth.magicLink }, twoFactor: { verifyTotp: auth.verifyTotp } } }));

const sr = (key: MessageKey, vars?: MessageVars) => translate('sr-Latn', key, vars);

const me = (enrolled = false): Me => ({
  user: { id: 'u1', email: 'vlasnik@plavasolja.example', name: 'Vlasnik' },
  memberships: [{ scope: 'company', id: 'co-1', name: 'Plava Šolja d.o.o.', role: 'client_owner', orgId: 'org-1' }],
  mfa: { required: false, enrolled, verified: enrolled },
  locale: 'sr-Latn',
});

const pending = (over: Partial<PendingApproval> = {}): PendingApproval => ({
  caseId: 'c1',
  companyId: 'co-1',
  companyName: 'Plava Šolja d.o.o.',
  caseRef: '01',
  invoiceNo: 'F-ZP-2026-01184',
  supplierName: 'Zrno Plus d.o.o.',
  amount: '8902400',
  currency: 'RSD',
  dueDate: '2026-12-20',
  version: 1,
  decisionId: 'd1',
  reasons: ['amount above the approval limit'],
  approvalLimit: '5000000',
  stepUpRequired: false,
  ...over,
});

const evidence = (version = 1): CaseEvidence => ({
  caseId: 'c1',
  companyId: 'co-1',
  caseRef: '01',
  supplier: 'Zrno Plus d.o.o.',
  invoiceNo: 'F-ZP-2026-01184',
  state: 'needs_approval',
  version,
  amount: { para: '8902400', sources: [{ locator: { kind: 'row', table: 'ap_case', id: 'c1', version } }, { documentId: 'doc-inv', locator: { kind: 'line', n: 0 }, quote: '89.024,00' }] },
  dueDate: { value: '2026-12-20', sources: [{ locator: { kind: 'row', table: 'ap_case', id: 'c1', version } }] },
  decision: { id: 'd1', decision: 'needs_approval', reasons: [], limit: { para: '5000000', sources: [{ locator: { kind: 'row', table: 'decision_log', id: 'd1' } }] } },
  checks: [
    {
      name: 'price ZP-ESP-1000',
      ok: true,
      blocking: true,
      detail: 'agreed 2.950,00',
      impact: '0',
      sources: [{ ref: { documentId: 'doc-inv', locator: { kind: 'line', n: 14 }, quote: 'Espresso 1kg 2.950,00' }, label: 'doc-inv:14: "Espresso 1kg 2.950,00"', documentId: 'doc-inv', quote: 'Espresso 1kg 2.950,00' }],
    },
  ],
  documents: [
    { id: 'doc-inv', kind: 'invoice', number: 'F-ZP-2026-01184', mediaType: 'application/pdf', originalName: 'faktura-01.pdf' },
    { id: 'doc-note', kind: 'delivery_note', number: 'OT-01', mediaType: 'application/pdf', originalName: 'otpremnica-01.pdf' },
  ],
});

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body, blob: async () => new Blob(['%PDF']) });

type Api = { me?: Me; pending: () => PendingApproval[]; evidence?: () => CaseEvidence; decide?: (body: unknown) => { status: number; body: unknown } };

function mockApi(a: Api) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/me') return reply(200, a.me ?? me());
    if (path === '/api/approvals/pending') return reply(200, { approvals: a.pending() });
    if (path.endsWith('/evidence')) return reply(200, (a.evidence ?? evidence)());
    if (path.startsWith('/api/documents/') && path.endsWith('/content')) return reply(200, null);
    if (path.endsWith('/approvals') && init?.method === 'POST') {
      const r = a.decide?.(JSON.parse(String(init.body))) ?? { status: 201, body: { approvalId: 'a1', decision: 'approve', decidedAt: '2026-12-19T10:00:00.000Z', caseState: 'needs_approval' } };
      return reply(r.status, r.body);
    }
    return reply(404, { error: 'not_found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof mockApi>) =>
  fetchMock.mock.calls.filter(([path, init]) => path.endsWith('/approvals') && init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
const calls = (fetchMock: ReturnType<typeof mockApi>, path: string) => fetchMock.mock.calls.filter(([p]) => p === path).length;

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Providers>
        <AppRoutes />
      </Providers>
    </MemoryRouter>
  );
}

const card = async () => (await screen.findByRole('article')) as HTMLElement;
const dialog = () => screen.getByRole('dialog');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('approvals', () => {
  it('lists the pending approvals with supplier, amount, due date and why, each linking to its card', async () => {
    mockApi({ pending: () => [pending(), pending({ caseId: 'c2', supplierName: 'Mlekara Sever d.o.o.', amount: '3000000', approvalLimit: '5000000', stepUpRequired: false })] });
    renderAt('/approvals');
    expect(await screen.findByRole('heading', { level: 1, name: sr('nav.approvals') })).toBeTruthy();
    const links = await screen.findAllByRole('link', { name: /Zrno Plus|Mlekara Sever/ });
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/approvals?case=c1', '/approvals?case=c2']);
    expect(links[0]!.textContent).toContain('89.024,00 RSD');
    expect(links[0]!.textContent).toContain(sr('owner.due', { date: '20.12.2026.' }));
    expect(links[0]!.textContent).toContain(sr('owner.waiting.aboveLimit', { limit: '50.000,00 RSD' }));
    expect(links[1]!.textContent).toContain(sr('owner.waiting.policy'));
    expect(screen.getByText(sr('footer.disclaimer'))).toBeTruthy();
  });

  it('says nothing waits when the list is empty', async () => {
    mockApi({ pending: () => [] });
    renderAt('/approvals');
    expect(await screen.findByText(sr('owner.waiting.empty'))).toBeTruthy();
  });

  it('the card shows the evidence: checks with quotes and labels, the documents, the sources', async () => {
    const fetchMock = mockApi({ pending: () => [pending()] });
    renderAt('/approvals?case=c1');
    const c = await card();
    expect(within(c).getByRole('heading', { name: 'Zrno Plus d.o.o.' })).toBeTruthy();
    expect(c.textContent).toContain('89.024,00 RSD');
    expect(c.textContent).toContain(sr('owner.invoice', { number: 'F-ZP-2026-01184' }));
    expect(within(c).getByText(sr('owner.waiting.aboveLimit', { limit: '50.000,00 RSD' }))).toBeTruthy();
    expect(await within(c).findByText('price ZP-ESP-1000')).toBeTruthy();
    expect(within(c).getByText('Espresso 1kg 2.950,00')).toBeTruthy();
    expect(within(c).getByText('doc-inv:14: "Espresso 1kg 2.950,00"')).toBeTruthy();
    expect(within(c).getByText(sr('approvals.check.ok'))).toBeTruthy();
    expect(within(c).getByRole('button', { name: sr('approvals.document.invoice', { number: 'F-ZP-2026-01184' }) })).toBeTruthy();
    expect(within(c).getByRole('button', { name: sr('approvals.document.note', { number: 'OT-01' }) })).toBeTruthy();
    expect(within(c).getAllByText(sr('owner.source')).length).toBeGreaterThan(0);

    // Opening a document fetches it with the org header (a plain link can't send it).
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => 'blob:doc');
    URL.revokeObjectURL = vi.fn();
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.document.note', { number: 'OT-01' }) }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls.find(([p]) => p === '/api/documents/doc-note/content') ?? [];
    expect(new Headers(init?.headers).get('X-Org-Id')).toBe('org-1');
  });

  it('approves after confirmation, with the version and decision the card showed', async () => {
    let list = [pending()];
    const fetchMock = mockApi({ pending: () => list, decide: () => ((list = []), { status: 201, body: { approvalId: 'a1', decision: 'approve', decidedAt: '2026-12-19T10:00:00.000Z', caseState: 'needs_approval' } }) });
    renderAt('/approvals?case=c1');
    const c = await card();
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.approve') }));
    expect(posts(fetchMock)).toHaveLength(0); // nothing is sent before the confirmation
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.approve') }));
    expect(await screen.findByText(sr('approvals.done.approved'))).toBeTruthy();
    expect(posts(fetchMock)).toEqual([{ decision: 'approve', comment: '', version: 1, decisionId: 'd1' }]);
    expect(await screen.findByText(sr('owner.waiting.empty'))).toBeTruthy();
  });

  it('a rejection needs a comment', async () => {
    const fetchMock = mockApi({ pending: () => [pending()], decide: () => ({ status: 201, body: { approvalId: 'a1', decision: 'reject', decidedAt: '2026-12-19T10:00:00.000Z', caseState: 'held' } }) });
    renderAt('/approvals?case=c1');
    const c = await card();
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.reject') }));
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.reject') }));
    expect(within(dialog()).getByText(sr('approvals.comment.missing'))).toBeTruthy();
    expect(posts(fetchMock)).toHaveLength(0);

    fireEvent.change(within(dialog()).getByLabelText(sr('approvals.comment.required')), { target: { value: '  Nismo naručili ovoliko ' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.reject') }));
    expect(await screen.findByText(sr('approvals.done.rejected'))).toBeTruthy();
    expect(posts(fetchMock)).toEqual([{ decision: 'reject', comment: 'Nismo naručili ovoliko', version: 1, decisionId: 'd1' }]);
  });

  it('step-up with TOTP: 403 step_up_required sends the user to the code screen, and the decision is retried on return', async () => {
    let steppedUp = false;
    let list = [pending({ amount: '12000000', stepUpRequired: true })];
    const fetchMock = mockApi({
      me: me(true),
      pending: () => list,
      decide: () => (steppedUp ? ((list = []), { status: 201, body: { approvalId: 'a1', decision: 'approve', decidedAt: '2026-12-19T10:00:00.000Z', caseState: 'needs_approval' } }) : { status: 403, body: { error: 'step_up_required' } }),
    });
    auth.verifyTotp.mockImplementation(async () => {
      steppedUp = true;
      return { data: {}, error: null };
    });
    renderAt('/approvals?case=c1');
    const c = await card();
    expect(within(c).getByText(sr('approvals.stepUp.notice'))).toBeTruthy();
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.approve') }));
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.approve') }));

    // On the TOTP screen.
    const code = await screen.findByLabelText(sr('auth.totp.code'));
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: sr('auth.totp.verify') }));

    // Back on the card, the same decision is sent again, without asking twice.
    expect(await screen.findByText(sr('approvals.done.approved'))).toBeTruthy();
    expect(posts(fetchMock)).toEqual([
      { decision: 'approve', comment: '', version: 1, decisionId: 'd1' },
      { decision: 'approve', comment: '', version: 1, decisionId: 'd1' },
    ]);
    expect(auth.verifyTotp).toHaveBeenCalledWith({ code: '123456' });
  });

  it('step-up without TOTP: a fresh magic link that comes back to the card', async () => {
    mockApi({ pending: () => [pending({ stepUpRequired: true })], decide: () => ({ status: 403, body: { error: 'step_up_required' } }) });
    auth.magicLink.mockResolvedValue({ data: { status: true }, error: null });
    renderAt('/approvals?case=c1');
    const c = await card();
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.reject') }));
    fireEvent.change(within(dialog()).getByLabelText(sr('approvals.comment.required')), { target: { value: 'Previše' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.reject') }));
    expect(await screen.findByText(sr('approvals.stepUp.linkSent', { email: 'vlasnik@plavasolja.example' }))).toBeTruthy();
    expect(auth.magicLink).toHaveBeenCalledWith({ email: 'vlasnik@plavasolja.example', callbackURL: `/auth/magic-link?return=${encodeURIComponent('/approvals?case=c1')}` });
    // The decision waits for the return, kept for the same case and version.
    expect(JSON.parse(localStorage.getItem('stockmind.approval.retry') ?? 'null')).toMatchObject({ caseId: 'c1', decision: 'reject', comment: 'Previše', version: 1, decisionId: 'd1' });
  });

  it('409 case_changed: "the invoice changed, review again", and the card reloads', async () => {
    let version = 1;
    const fetchMock = mockApi({
      pending: () => [pending({ version, decisionId: `d${version}` })],
      evidence: () => evidence(version),
      decide: () => {
        version = 2;
        return { status: 409, body: { error: 'case_changed' } };
      },
    });
    renderAt('/approvals?case=c1');
    const c = await card();
    await within(c).findByText('price ZP-ESP-1000');
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.approve') }));
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.approve') }));
    expect(await screen.findByText(sr('approvals.error.case_changed'))).toBeTruthy();
    await waitFor(() => expect(calls(fetchMock, '/api/approvals/pending')).toBe(2));
    await waitFor(() => expect(calls(fetchMock, '/api/cases/c1/evidence')).toBeGreaterThanOrEqual(2));

    // The next decision carries the new version.
    fireEvent.click(within(await card()).getByRole('button', { name: sr('approvals.approve') }));
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.approve') }));
    await waitFor(() => expect(posts(fetchMock).at(-1)).toEqual({ decision: 'approve', comment: '', version: 2, decisionId: 'd2' }));
  });

  it('409 case_held: a clear message, and the case leaves the list', async () => {
    let list = [pending()];
    mockApi({ pending: () => list, decide: () => ((list = []), { status: 409, body: { error: 'case_held' } }) });
    renderAt('/approvals?case=c1');
    const c = await card();
    fireEvent.click(within(c).getByRole('button', { name: sr('approvals.approve') }));
    fireEvent.click(within(dialog()).getByRole('button', { name: sr('approvals.confirm.approve') }));
    expect(await screen.findByText(sr('approvals.error.case_held'))).toBeTruthy();
    expect(await screen.findByText(sr('approvals.notPending'))).toBeTruthy();
  });

  it('a case that is not pending shows that, with no actions', async () => {
    mockApi({ pending: () => [] });
    renderAt('/approvals?case=c9');
    expect(await screen.findByText(sr('approvals.notPending'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: sr('approvals.approve') })).toBeNull();
  });

  it('uses English when the session says so', async () => {
    mockApi({ me: { ...me(), locale: 'en' }, pending: () => [pending()] });
    renderAt('/approvals?case=c1');
    const c = await card();
    expect(within(c).getByRole('button', { name: translate('en', 'approvals.approve') })).toBeTruthy();
    expect(within(c).getByRole('heading', { name: translate('en', 'approvals.checks') })).toBeTruthy();
  });
});

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { formatDate, formatMoney } from '../i18n/format';
import type { MessageKey } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import { useOnline } from '../layout/RootLayout';
import { ROUTES } from '../nav/menu';
import type { SourceRef } from '../owner/api';
import { authClient } from '../session/authClient';
import { useSession } from '../session/SessionProvider';
import { Badge, CaseStateBadge } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Spinner } from '../ui/Spinner';
import styles from './Approvals.module.css';
import {
  fetchEvidence,
  fetchPending,
  openDocument,
  refusalOf,
  saveRetry,
  submitDecision,
  takeRetry,
  type CaseEvidence,
  type Decision,
  type DecisionRequest,
  type Evidence,
  type PendingApproval,
} from './api';

type Notice = { tone: 'success' | 'warning' | 'danger' | 'info'; key: MessageKey; vars?: Record<string, string> };
type Load<T> = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: T };

// Approvals (E12-T2): the pending list; ?case=<id> opens the approval card
// with its evidence. The API decides what may be approved: a held case, a
// changed invoice and a missing step-up are refused there, and the card
// explains the refusal.
export function ApprovalsPage() {
  const { t } = useT();
  const online = useOnline();
  const [params, setParams] = useSearchParams();
  const caseId = params.get('case');
  const [load, setLoad] = useState<Load<PendingApproval[]>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    if (!online) return;
    let live = true;
    fetchPending().then(
      (data) => live && setLoad({ status: 'ready', data }),
      () => live && setLoad({ status: 'error' })
    );
    return () => {
      live = false;
    };
  }, [online, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  // A recorded decision: back to the list, which no longer has the case.
  const decided = useCallback(
    (decision: Decision) => {
      setNotice({ tone: 'success', key: decision === 'approve' ? 'approvals.done.approved' : 'approvals.done.rejected' });
      setParams({}, { replace: true });
      reload();
    },
    [reload, setParams]
  );

  // A refusal that means the list is stale: reload it, keep the card open.
  const changed = useCallback(
    (n: Notice) => {
      setNotice(n);
      reload();
    },
    [reload]
  );

  const item = caseId && load.status === 'ready' ? load.data.find((p) => p.caseId === caseId) : undefined;

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{t('nav.approvals')}</h1>
      {notice && (
        <Banner
          tone={notice.tone}
          action={
            <Button variant="ghost" onClick={() => setNotice(null)} aria-label={t('common.close')}>
              <span aria-hidden="true">×</span>
            </Button>
          }
        >
          {t(notice.key, notice.vars)}
        </Banner>
      )}
      {load.status === 'ready' ? (
        caseId ? (
          <>
            <Link className={styles.back} to={ROUTES.approvals}>
              {t('approvals.back')}
            </Link>
            {item ? <ApprovalCard key={`${item.caseId}:${item.version}:${item.decisionId}`} item={item} onDecided={decided} onChanged={changed} /> : <p className={styles.empty}>{t('approvals.notPending')}</p>}
          </>
        ) : (
          <PendingList items={load.data} />
        )
      ) : !online ? (
        <p className={styles.muted}>{t('owner.offlineWaiting')}</p>
      ) : load.status === 'error' ? (
        <Banner
          tone="danger"
          action={
            <Button variant="secondary" onClick={reload}>
              {t('common.retry')}
            </Button>
          }
        >
          {t('common.error')}
        </Banner>
      ) : (
        <Spinner label={t('common.loading')} />
      )}
    </div>
  );
}

function PendingList({ items }: { items: PendingApproval[] }) {
  const { t } = useT();
  if (items.length === 0) return <p className={styles.empty}>{t('owner.waiting.empty')}</p>;
  const companies = new Set(items.map((p) => p.companyId)).size;
  return (
    <ul className={styles.list}>
      {items.map((p) => (
        <li key={p.caseId}>
          <Link className={`${styles.item} ${styles.link}`} to={`${ROUTES.approvals}?case=${encodeURIComponent(p.caseId)}`}>
            <div className={styles.head}>
              <span className={styles.supplier}>{p.supplierName ?? t('owner.unknownSupplier')}</span>
              <span className={styles.amount}>{formatMoney(p.amount, p.currency)}</span>
              <span className={styles.meta}>
                {p.dueDate ? t('owner.due', { date: formatDate(p.dueDate) }) : t('owner.noDue')}
                {p.invoiceNo && <> · {t('owner.invoice', { number: p.invoiceNo })}</>}
                {companies > 1 && <> · {p.companyName}</>}
              </span>
            </div>
            <span className={styles.reason}>{whyText(t, p, p.approvalLimit)}</span>
            {p.stepUpRequired && <span className={styles.meta}>{t('approvals.stepUp.notice')}</span>}
          </Link>
        </li>
      ))}
    </ul>
  );
}

type T = ReturnType<typeof useT>['t'];

// Why a person must decide: above the limit, or the policy asks for every invoice.
const whyText = (t: T, p: PendingApproval, limit: string) =>
  BigInt(p.amount) > BigInt(limit) ? t('owner.waiting.aboveLimit', { limit: formatMoney(limit, p.currency) }) : t('owner.waiting.policy');

type Step = { kind: 'idle' } | { kind: 'busy' } | { kind: 'linkSent'; email: string };

function ApprovalCard({ item, onDecided, onChanged }: { item: PendingApproval; onDecided: (d: Decision) => void; onChanged: (n: Notice) => void }) {
  const { t } = useT();
  const { state, selected } = useSession();
  const navigate = useNavigate();
  const [evidence, setEvidence] = useState<Load<CaseEvidence>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState<Decision | null>(null);
  const [comment, setComment] = useState('');
  const [commentMissing, setCommentMissing] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const retried = useRef(false);

  useEffect(() => {
    let live = true;
    fetchEvidence(item.caseId).then(
      (data) => live && setEvidence({ status: 'ready', data }),
      () => live && setEvidence({ status: 'error' })
    );
    return () => {
      live = false;
    };
  }, [item.caseId, attempt]);

  const here = `${ROUTES.approvals}?case=${encodeURIComponent(item.caseId)}`;

  // Re-confirm who is deciding: the TOTP code, or a fresh magic link for a
  // user without TOTP. Both come back here, and the saved decision is retried.
  const stepUp = useCallback(
    async (body: DecisionRequest) => {
      if (state.status !== 'ready') return;
      saveRetry(item.caseId, body);
      const back = encodeURIComponent(here);
      if (state.me.mfa.enrolled) {
        navigate(`${ROUTES.totpVerify}?return=${back}`);
        return;
      }
      const { error: failed } = await authClient.signIn.magicLink({ email: state.me.user.email, callbackURL: `${ROUTES.magicLink}?return=${back}` });
      if (failed) {
        setStep({ kind: 'idle' });
        setError('approvals.stepUp.failed');
      } else setStep({ kind: 'linkSent', email: state.me.user.email });
    },
    [state, item.caseId, here, navigate]
  );

  const submit = useCallback(
    async (body: DecisionRequest) => {
      setStep({ kind: 'busy' });
      setError(null);
      try {
        await submitDecision(item.caseId, body);
        setConfirm(null);
        onDecided(body.decision);
      } catch (err) {
        setConfirm(null);
        const refusal = refusalOf(err);
        if (refusal === 'step_up_required') return void (await stepUp(body));
        setStep({ kind: 'idle' });
        // The list reloads; a new version or decision remounts the card
        // (its key), so the evidence is read again.
        if (refusal === 'case_changed') {
          onChanged({ tone: 'warning', key: 'approvals.error.case_changed' });
        } else if (refusal === 'case_held' || refusal === 'not_awaiting_approval') {
          onChanged({ tone: 'warning', key: refusal === 'case_held' ? 'approvals.error.case_held' : 'approvals.error.not_awaiting_approval' });
        } else if (refusal === 'not_an_approver' || refusal === 'forbidden') {
          setError('approvals.error.not_an_approver');
        } else if (refusal === 'invalid_request') {
          setError('approvals.error.invalid_request');
        } else {
          setError('common.error');
        }
      }
    },
    [item.caseId, onDecided, onChanged, stepUp]
  );

  // Back from the step-up: the decision the user already confirmed, once.
  useEffect(() => {
    if (retried.current) return;
    retried.current = true;
    const retry = takeRetry(item.caseId, item.version, item.decisionId);
    if (retry) void submit(retry);
  }, [item, submit]);

  const ask = (decision: Decision) => {
    setComment('');
    setCommentMissing(false);
    setConfirm(decision);
  };

  const confirmDecision = () => {
    if (!confirm) return;
    if (confirm === 'reject' && comment.trim() === '') {
      setCommentMissing(true);
      return;
    }
    void submit({ decision: confirm, comment: comment.trim(), version: item.version, decisionId: item.decisionId });
  };

  const e = evidence.status === 'ready' ? evidence.data : null;
  const amount = e?.amount;
  const limit = e?.decision?.limit;
  const open = (id: string) => openDocument(id, selected?.orgId ?? null).catch(() => setError('approvals.document.failed'));
  const awaiting = e ? e.state === 'needs_approval' : true;

  return (
    <article className={styles.card} aria-labelledby="approval-title">
      <header className={styles.head}>
        <h2 id="approval-title" className={styles.supplier}>
          {item.supplierName ?? t('owner.unknownSupplier')}
        </h2>
        <span className={styles.amount}>{formatMoney(amount?.para ?? item.amount, item.currency)}</span>
        <span className={styles.meta}>
          {item.invoiceNo && t('owner.invoice', { number: item.invoiceNo })}
          {item.invoiceNo && ' · '}
          {item.dueDate ? t('owner.due', { date: formatDate(item.dueDate) }) : t('owner.noDue')}
          {' · '}
          {item.companyName}
        </span>
      </header>
      {e && <CaseStateBadge state={e.state} />}
      {amount && <Sources refs={[...amount.sources, ...(e?.dueDate?.sources ?? [])]} onOpen={open} />}

      <section className={styles.section} aria-labelledby="why-title">
        <h3 id="why-title" className={styles.sectionTitle}>
          {t('approvals.why')}
        </h3>
        <p className={styles.reason}>{whyText(t, item, limit?.para ?? item.approvalLimit)}</p>
        {limit && <Sources refs={limit.sources} onOpen={open} />}
        {item.stepUpRequired && <p className={styles.muted}>{t('approvals.stepUp.notice')}</p>}
      </section>

      <section className={styles.section} aria-labelledby="checks-title">
        <h3 id="checks-title" className={styles.sectionTitle}>
          {t('approvals.checks')}
        </h3>
        {evidence.status === 'loading' ? (
          <Spinner label={t('common.loading')} />
        ) : evidence.status === 'error' ? (
          <Banner
            tone="danger"
            action={
              <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('common.error')}
          </Banner>
        ) : evidence.data.checks.length === 0 ? (
          <p className={styles.muted}>{t('approvals.checks.none')}</p>
        ) : (
          <ul className={styles.checks}>
            {evidence.data.checks.map((c, i) => (
              <li key={i} className={styles.check}>
                <div className={styles.checkHead}>
                  <Badge tone={c.ok ? 'success' : c.blocking ? 'danger' : 'warning'}>{t(c.ok ? 'approvals.check.ok' : c.blocking ? 'approvals.check.failed' : 'approvals.check.warning')}</Badge>
                  <span className={styles.checkName}>{c.name}</span>
                </div>
                {c.detail && <p className={styles.detail}>{c.detail}</p>}
                <EvidenceList items={c.sources} onOpen={open} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {e && e.documents.length > 0 && (
        <section className={styles.section} aria-labelledby="docs-title">
          <h3 id="docs-title" className={styles.sectionTitle}>
            {t('approvals.documents')}
          </h3>
          <ul className={styles.docs}>
            {e.documents.map((d) => (
              <li key={d.id}>
                <Button variant="secondary" className={styles.docButton} onClick={() => void open(d.id)}>
                  {t(d.kind === 'delivery_note' ? 'approvals.document.note' : 'approvals.document.invoice', { number: d.number ?? d.originalName ?? '' })}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {error && <Banner tone="danger">{t(error)}</Banner>}
      {step.kind === 'linkSent' && <Banner tone="info">{t('approvals.stepUp.linkSent', { email: step.email })}</Banner>}

      {!awaiting ? (
        <Banner tone="warning">{t('approvals.error.not_awaiting_approval')}</Banner>
      ) : (
        <div className={styles.actions}>
          <Button variant="primary" onClick={() => ask('approve')} busy={step.kind === 'busy' && confirm === null} disabled={step.kind !== 'idle'}>
            {t('approvals.approve')}
          </Button>
          <Button variant="danger" onClick={() => ask('reject')} disabled={step.kind !== 'idle'}>
            {t('approvals.reject')}
          </Button>
        </div>
      )}

      <Dialog
        open={confirm !== null}
        title={t(confirm === 'reject' ? 'approvals.confirm.rejectTitle' : 'approvals.confirm.approveTitle')}
        onClose={() => setConfirm(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              {t('approvals.confirm.cancel')}
            </Button>
            <Button variant={confirm === 'reject' ? 'danger' : 'primary'} onClick={confirmDecision} busy={step.kind === 'busy'}>
              {t(confirm === 'reject' ? 'approvals.confirm.reject' : 'approvals.confirm.approve')}
            </Button>
          </>
        }
      >
        <p>
          {t(confirm === 'reject' ? 'approvals.confirm.rejectText' : 'approvals.confirm.approveText', {
            amount: formatMoney(item.amount, item.currency),
            supplier: item.supplierName ?? t('owner.unknownSupplier'),
          })}
        </p>
        <Field label={t(confirm === 'reject' ? 'approvals.comment.required' : 'approvals.comment.optional')} error={commentMissing ? t('approvals.comment.missing') : undefined}>
          {({ invalid, ...control }) => (
            <textarea
              {...control}
              aria-invalid={invalid || undefined}
              className={styles.comment}
              name="comment"
              rows={3}
              maxLength={2000}
              value={comment}
              onChange={(ev) => {
                setComment(ev.target.value);
                setCommentMissing(false);
              }}
            />
          )}
        </Field>
      </Dialog>
    </article>
  );
}

// A check's sources: the quote first, the formatRef label beneath, and the
// document one tap away.
function EvidenceList({ items, onOpen }: { items: Evidence[]; onOpen: (id: string) => void }) {
  const { t } = useT();
  if (items.length === 0) return null;
  return (
    <ul className={styles.evidence}>
      {items.map((s, i) => (
        <li key={i}>
          {s.quote && <q className={styles.quote}>{s.quote}</q>}
          <code className={styles.label}>{s.label}</code>
          {s.documentId && (
            <Button variant="ghost" className={styles.openLink} onClick={() => onOpen(s.documentId!)}>
              {t('approvals.document.open')}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

function Sources({ refs, onOpen }: { refs: SourceRef[]; onOpen: (id: string) => void }) {
  const { t } = useT();
  if (refs.length === 0) return null;
  return (
    <details className={styles.sources}>
      <summary>{t('owner.source')}</summary>
      <ul>
        {refs.map((r, i) => (
          <li key={i}>
            {r.quote ? t('owner.source.document', { quote: r.quote }) : t('owner.source.row', { table: r.locator.kind === 'row' ? r.locator.table : r.locator.kind })}
            {r.documentId && (
              <Button variant="ghost" className={styles.openLink} onClick={() => onOpen(r.documentId!)}>
                {t('approvals.document.open')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

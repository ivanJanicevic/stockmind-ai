import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { formatDate, formatMoney } from '../i18n/format';
import { useT } from '../i18n/LocaleProvider';
import { useOnline } from '../layout/RootLayout';
import { ROUTES } from '../nav/menu';
import { useSession } from '../session/SessionProvider';
import { CaseStateBadge } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { fetchOwnerHome, type HeldCase, type HomeCase, type OwnerHome as Home, type SourceRef, type Total, type WaitingCase } from './api';
import { holdText } from './holdText';
import { useInstall } from './install';
import styles from './OwnerHome.module.css';

type Load = { status: 'loading' } | { status: 'error' } | { status: 'ready'; home: Home };

// The owner's home (E12-T1): what waits for their decision, what their
// bookkeeper holds and why, and what is about to be paid. Mobile first: one
// column, every item a large touch target. Data always needs a connection:
// offline, nothing is fetched (the root layout shows the offline banner) and
// the screen loads as soon as the connection is back.
export function OwnerHome() {
  const { t } = useT();
  const { selected, companyId } = useSession();
  const online = useOnline();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // The shell's context is the company switcher: a company membership, or the
  // company an agency user picked.
  const company = selected?.scope === 'company' ? selected.id : selected?.scope === 'org' ? companyId : null;

  useEffect(() => {
    if (!online) return;
    let live = true;
    fetchOwnerHome(company).then(
      (home) => {
        if (live) setLoad({ status: 'ready', home });
      },
      () => {
        if (live) setLoad({ status: 'error' });
      }
    );
    return () => {
      live = false;
    };
  }, [online, company, attempt]);

  const retry = useCallback(() => {
    setLoad({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{t('nav.ownerHome')}</h1>
      <InstallHint />
      {load.status === 'ready' ? (
        <HomeBlocks home={load.home} />
      ) : !online ? (
        <p className={styles.muted}>{t('owner.offlineWaiting')}</p>
      ) : load.status === 'error' ? (
        <Banner
          tone="danger"
          action={
            <Button variant="secondary" onClick={retry}>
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

function InstallHint() {
  const { t } = useT();
  const install = useInstall();
  if (install.kind === 'prompt')
    return (
      <Button variant="secondary" className={styles.install} onClick={() => void install.install()}>
        {t('owner.install')}
      </Button>
    );
  if (install.kind === 'ios') return <p className={styles.muted}>{t('owner.install.ios')}</p>;
  return null;
}

function HomeBlocks({ home }: { home: Home }) {
  const { t } = useT();
  const names = new Map(home.companies.map((c) => [c.id, c.name]));
  // The company name only matters when the screen shows more than one.
  const companyOf = (c: HomeCase) => (home.companies.length > 1 ? names.get(c.companyId) : undefined);
  const { summary } = home;

  return (
    <>
      <ul className={styles.summary} aria-label={t('owner.summary.label')}>
        <SummaryTile href="#waiting" label={t('owner.summary.needsApproval')} total={summary.needsApproval} />
        <SummaryTile href="#held" label={t('owner.summary.held')} total={summary.held} />
        <SummaryTile href="#upcoming" label={t('owner.summary.readyToPay')} total={summary.readyToPay} />
        <SummaryTile href="#upcoming" label={t('owner.summary.inPayment')} total={summary.inPayment} />
      </ul>

      <section id="waiting" className={styles.block} aria-labelledby="waiting-title">
        <h2 id="waiting-title" className={styles.blockTitle}>
          {t('owner.waiting.title')}
        </h2>
        {home.waiting.length === 0 ? (
          <p className={styles.empty}>{t('owner.waiting.empty')}</p>
        ) : (
          <ul className={styles.list}>
            {home.waiting.map((c) => (
              <li key={c.caseId}>
                <WaitingItem c={c} company={companyOf(c)} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section id="held" className={styles.block} aria-labelledby="held-title">
        <h2 id="held-title" className={styles.blockTitle}>
          {t('owner.held.title')}
        </h2>
        {home.held.length === 0 ? (
          <p className={styles.empty}>{t('owner.held.empty')}</p>
        ) : (
          <ul className={styles.list}>
            {home.held.map((c) => (
              <li key={c.caseId}>
                <HeldItem c={c} company={companyOf(c)} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section id="upcoming" className={styles.block} aria-labelledby="upcoming-title">
        <h2 id="upcoming-title" className={styles.blockTitle}>
          {t('owner.upcoming.title')}
        </h2>
        {home.upcoming.length === 0 ? (
          <p className={styles.empty}>{t('owner.upcoming.empty')}</p>
        ) : (
          <>
            <ul className={styles.list}>
              {home.upcoming.map((c) => (
                <li key={c.caseId}>
                  <div className={styles.item}>
                    <CaseHead c={c} company={companyOf(c)} />
                    <CaseStateBadge state={c.state} />
                    <Sources refs={[...(c.amount?.sources ?? []), ...(c.dueDate?.sources ?? [])]} />
                  </div>
                </li>
              ))}
            </ul>
            <p className={styles.total}>
              {t('owner.upcoming.total', { total: formatMoney(BigInt(summary.readyToPay.para) + BigInt(summary.inPayment.para)) })}
            </p>
          </>
        )}
      </section>
    </>
  );
}

function SummaryTile({ href, label, total }: { href: string; label: string; total: Total }) {
  const { t } = useT();
  return (
    <li>
      <a className={styles.tile} href={href}>
        <span className={styles.tileLabel}>{label}</span>
        <span className={styles.tileCount}>{total.count}</span>
        <span className={styles.tileAmount}>{formatMoney(total.para)}</span>
        <span className="sr-only">{t('owner.count', { count: total.count })}</span>
      </a>
    </li>
  );
}

// Supplier, amount, due date and invoice number: the line every item starts with.
export function CaseHead({ c, company }: { c: HomeCase; company: string | undefined }) {
  const { t } = useT();
  return (
    <div className={styles.head}>
      <span className={styles.supplier}>{c.supplier ?? t('owner.unknownSupplier')}</span>
      {c.amount && <span className={styles.amount}>{formatMoney(c.amount.para)}</span>}
      <span className={styles.meta}>
        {c.dueDate ? t('owner.due', { date: formatDate(c.dueDate.value) }) : t('owner.noDue')}
        {c.invoiceNo && <> · {t('owner.invoice', { number: c.invoiceNo })}</>}
        {company && <> · {company}</>}
      </span>
    </div>
  );
}

function WaitingItem({ c, company }: { c: WaitingCase; company: string | undefined }) {
  const { t } = useT();
  const reason =
    c.reason?.kind === 'above_limit' ? t('owner.waiting.aboveLimit', { limit: formatMoney(c.reason.limit.para) }) : c.reason?.kind === 'policy' ? t('owner.waiting.policy') : null;
  const body = (
    <>
      <CaseHead c={c} company={company} />
      {reason && <span className={styles.reason}>{reason}</span>}
    </>
  );
  // The approval card (E12-T2) shows the evidence behind every figure.
  if (c.canDecide)
    return (
      <Link className={`${styles.item} ${styles.link}`} to={`${ROUTES.approvals}?case=${encodeURIComponent(c.caseId)}`}>
        {body}
      </Link>
    );
  return (
    <div className={styles.item}>
      {body}
      <span className={styles.muted}>{t('owner.waiting.readOnly')}</span>
      <Sources refs={[...(c.amount?.sources ?? []), ...(c.reason?.kind === 'above_limit' ? c.reason.limit.sources : [])]} />
    </div>
  );
}

// The plain-language status (E12-T5): the agent's explanation, or the
// sentences built from the failed checks, each with its sources; the
// held-case view has the rest.
function HeldItem({ c, company }: { c: HeldCase; company: string | undefined }) {
  const { t, locale } = useT();
  const hold = holdText(c, locale);
  const why = hold.fromAgent ? (c.explanation?.sources ?? []) : c.failedChecks.flatMap((f) => f.sources);
  return (
    <div className={styles.item}>
      <CaseHead c={c} company={company} />
      <p className={styles.explanation}>{hold.text}</p>
      {c.claimSentAt && <span className={styles.meta}>{t('owner.held.claimSent', { date: formatDate(c.claimSentAt) })}</span>}
      <Sources refs={[...(c.amount?.sources ?? []), ...why]} />
      <Link className={styles.open} to={ROUTES.ownerCase.replace(':caseId', encodeURIComponent(c.caseId))}>
        {t('owner.held.open')}
      </Link>
    </div>
  );
}

// Every figure can be opened to its source.
export function Sources({ refs }: { refs: SourceRef[] }) {
  const { t } = useT();
  if (refs.length === 0) return null;
  const label = (r: SourceRef) => {
    if (r.quote) return t('owner.source.document', { quote: r.quote });
    if (r.locator.kind === 'row') return t('owner.source.row', { table: r.locator.table });
    return t('owner.source.row', { table: r.locator.kind });
  };
  return (
    <details className={styles.sources}>
      <summary>{t('owner.source')}</summary>
      <ul>
        {refs.map((r, i) => (
          <li key={i}>{label(r)}</li>
        ))}
      </ul>
    </details>
  );
}

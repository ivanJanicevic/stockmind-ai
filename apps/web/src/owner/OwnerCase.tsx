import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { formatDate, formatMoney } from '../i18n/format';
import { useT } from '../i18n/LocaleProvider';
import { useOnline } from '../layout/RootLayout';
import { ROUTES } from '../nav/menu';
import { ApiError } from '../session/api';
import { CaseStateBadge } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { fetchOwnerCase, type OwnerCaseDetail } from './api';
import { holdSentence, holdText, kindOf, ownerActions } from './holdText';
import { CaseHead, Sources } from './OwnerHome';
import styles from './OwnerHome.module.css';

type Load = { status: 'loading' } | { status: 'error' } | { status: 'not_found' } | { status: 'ready'; c: OwnerCaseDetail };

// The owner's held-case view (E12-T5), opened from the home screen: why the
// invoice is held in plain words, what doesn't match (one sentence per failed
// check, each with its sources and the amount at stake), what the bookkeeper
// is doing about it (the claim) and what the owner can do. A held invoice
// can't be approved here or anywhere.
export function OwnerCase() {
  const { t } = useT();
  const { caseId = '' } = useParams();
  const online = useOnline();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!online) return;
    let live = true;
    fetchOwnerCase(caseId).then(
      (c) => {
        if (live) setLoad({ status: 'ready', c });
      },
      (err: unknown) => {
        if (live) setLoad({ status: err instanceof ApiError && err.status === 404 ? 'not_found' : 'error' });
      }
    );
    return () => {
      live = false;
    };
  }, [online, caseId, attempt]);

  const retry = useCallback(() => {
    setLoad({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  return (
    <div className={styles.page}>
      <Link className={styles.open} to={ROUTES.ownerHome}>
        {t('owner.case.back')}
      </Link>
      <h1 className={styles.title}>{t('owner.case.title')}</h1>
      {load.status === 'ready' ? (
        <CaseBody c={load.c} />
      ) : !online ? (
        <p className={styles.muted}>{t('owner.offlineWaiting')}</p>
      ) : load.status === 'not_found' ? (
        <p className={styles.empty}>{t('owner.case.notFound')}</p>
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

const OWN_READING = ['invoice_sources', 'note_sources'];

function CaseBody({ c }: { c: OwnerCaseDetail }) {
  const { t, locale } = useT();
  const head = (
    <div className={styles.item}>
      <CaseHead c={c} company={c.companyName} />
      <CaseStateBadge state={c.state} />
      <Sources refs={[...(c.amount?.sources ?? []), ...(c.dueDate?.sources ?? [])]} />
    </div>
  );
  if (c.state !== 'held')
    return (
      <>
        {head}
        <p className={styles.empty}>{t('owner.case.notHeld')}</p>
      </>
    );

  const hold = holdText(c, locale);
  const bookkeeper =
    c.claim?.status === 'sent' && c.claim.sentAt
      ? t('owner.case.bookkeeper.sent', { date: formatDate(c.claim.sentAt) })
      : c.claim
        ? t('owner.case.bookkeeper.drafted', { date: formatDate(c.claim.createdAt) })
        : c.failedChecks.some((f) => OWN_READING.includes(kindOf(f.name)))
          ? t('owner.case.bookkeeper.rereading')
          : t('owner.case.bookkeeper.checking');

  return (
    <>
      {head}

      <section className={styles.block} aria-labelledby="why-title">
        <h2 id="why-title" className={styles.blockTitle}>
          {t('owner.case.why')}
        </h2>
        {hold.fromAgent && c.explanation && (
          <div className={styles.item}>
            <p className={styles.explanation}>{c.explanation.text}</p>
            <span className={styles.meta}>{t('owner.case.fromAgent')}</span>
            <Sources refs={c.explanation.sources} />
          </div>
        )}
        <h3 className={styles.meta}>{t('owner.case.checks')}</h3>
        {c.failedChecks.length === 0 ? (
          <p className={styles.empty}>{t('owner.hold.none')}</p>
        ) : (
          <ul className={styles.list}>
            {c.failedChecks.map((f, i) => (
              <li key={i} className={styles.item}>
                <p className={styles.explanation}>{holdSentence(f, locale)}</p>
                {f.impact.para !== '0' && <span className={styles.reason}>{t('owner.case.impact', { amount: formatMoney(f.impact.para) })}</span>}
                <Sources refs={f.sources} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.block} aria-labelledby="bookkeeper-title">
        <h2 id="bookkeeper-title" className={styles.blockTitle}>
          {t('owner.case.bookkeeper')}
        </h2>
        <div className={styles.item}>
          <p className={styles.explanation}>{bookkeeper}</p>
          {c.claim && <Sources refs={c.claim.sources} />}
        </div>
      </section>

      <section className={styles.block} aria-labelledby="you-title">
        <h2 id="you-title" className={styles.blockTitle}>
          {t('owner.case.you')}
        </h2>
        <ul className={styles.list}>
          {ownerActions(c.failedChecks).map((key) => (
            <li key={key} className={styles.item}>
              {t(key)}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

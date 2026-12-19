// The company onboarding wizard (E07-T1). /onboarding/new starts with the
// company details; once the company exists the wizard lives at
// /onboarding/:companyId and resumes at the first step the server hasn't
// recorded as done, so it can be left and picked up later.

import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import { useT } from '../../i18n/LocaleProvider';
import { Badge } from '../../ui/Badge';
import { Banner } from '../../ui/Banner';
import { Spinner } from '../../ui/Spinner';
import { fetchOnboarding, STEPS, type OnboardingStatus, type Step } from './api';
import styles from './Onboarding.module.css';
import { BankAccountsStep, CompanyStep, LocationsStep, OwnerStep, PolicyStep, ReviewStep, SefStep, STEP_KEYS, SuppliersStep } from './steps';

export const onboardingPath = (companyId: string) => `/onboarding/${encodeURIComponent(companyId)}`;

const following = (step: Step): Step => STEPS[STEPS.indexOf(step) + 1] ?? 'review';

export function OnboardingWizard() {
  const { t } = useT();
  const navigate = useNavigate();
  const { companyId } = useParams();
  const [status, setStatus] = useState<OnboardingStatus | null>(null);
  const [load, setLoad] = useState<'loading' | 'error' | 'ready'>(companyId ? 'loading' : 'ready');
  const [step, setStep] = useState<Step>('company');

  useEffect(() => {
    if (!companyId) return;
    let live = true;
    setLoad('loading');
    fetchOnboarding(companyId).then(
      (s) => {
        if (!live) return;
        setStatus(s);
        setStep(s.next ?? 'review');
        setLoad('ready');
      },
      () => {
        if (live) setLoad('error');
      }
    );
    return () => {
      live = false;
    };
  }, [companyId]);

  if (load === 'loading') return <Spinner label={t('common.loading')} />;
  if (load === 'error') return <Banner tone="danger">{t('onboarding.loadFailed')}</Banner>;

  const done = (id: Step) => status?.steps.some((s) => s.id === id && s.done) ?? false;
  const advance = (s: OnboardingStatus) => {
    setStatus(s);
    setStep(following(step));
  };

  const content = (() => {
    if (step === 'company' || !status)
      return (
        <CompanyStep
          status={status}
          onSaved={(s, created) => {
            if (created) navigate(onboardingPath(s.company.id));
            else advance(s);
          }}
        />
      );
    const props = { status, onDone: advance };
    switch (step) {
      case 'locations':
        return <LocationsStep {...props} onChange={setStatus} />;
      case 'bank_accounts':
        return <BankAccountsStep {...props} onChange={setStatus} />;
      case 'policy':
        return <PolicyStep {...props} />;
      case 'owner':
        return <OwnerStep {...props} />;
      case 'suppliers':
        return <SuppliersStep {...props} />;
      case 'sef':
        return <SefStep {...props} />;
      case 'review':
        return <ReviewStep {...props} onDone={setStatus} />;
    }
  })();

  return (
    <div className={styles.wizard}>
      <h1>{status ? t('onboarding.title', { name: status.company.name }) : t('onboarding.titleNew')}</h1>
      <nav aria-label={t('onboarding.steps.label')}>
        <ol className={styles.steps}>
          {STEPS.map((id) => (
            <li key={id}>
              <button
                type="button"
                className={styles.stepButton}
                aria-current={id === step ? 'step' : undefined}
                disabled={!status && id !== 'company'}
                onClick={() => setStep(id)}
              >
                {t(STEP_KEYS[id])}
              </button>
              {done(id) && <Badge tone="success">{t('onboarding.stepDone')}</Badge>}
            </li>
          ))}
        </ol>
      </nav>
      {/* A fresh form per step and company, from the latest status. */}
      <div key={`${status?.company.id ?? 'new'}|${step}`}>{content}</div>
    </div>
  );
}

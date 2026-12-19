// The steps of the onboarding wizard (E07-T1). Each step saves to the server
// and hands the new status back; the server's checks are the ones that count
// (PIB / MB format, mod 97, the policy), and their problems are shown at the
// field they belong to.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { formatMoney } from '../../i18n/format';
import type { MessageKey } from '../../i18n/i18n';
import { useT } from '../../i18n/LocaleProvider';
import { ROUTES, roleLabel } from '../../nav/menu';
import { Badge } from '../../ui/Badge';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Field } from '../../ui/Field';
import { Input } from '../../ui/Input';
import { Table } from '../../ui/Table';
import {
  addBankAccount,
  addLocation,
  completeStep,
  createCompany,
  parseRsd,
  problemsOf,
  saveAccessSettings,
  savePolicy,
  updateCompany,
  type ChecklistItem,
  type OnboardingStatus,
  type Policy,
  type Problems,
  type Step,
} from './api';
import styles from './Onboarding.module.css';

// E04-T3's invite form (built in parallel).
export const INVITE_ROUTE = '/invitations/new';

const ERROR_KEYS: Record<string, MessageKey> = {
  required: 'onboarding.error.required',
  too_long: 'onboarding.error.too_long',
  invalid: 'onboarding.error.invalid',
  pib_format: 'onboarding.error.pib_format',
  pib_taken: 'onboarding.error.pib_taken',
  mb_format: 'onboarding.error.mb_format',
  cutoff_format: 'onboarding.error.cutoff_format',
  account_format: 'onboarding.error.account_format',
  account_checksum: 'onboarding.error.account_checksum',
  account_exists: 'onboarding.error.account_exists',
  no_location: 'onboarding.error.no_location',
  no_bank_account: 'onboarding.error.no_bank_account',
  amount_format: 'onboarding.error.amount_format',
  pct_format: 'onboarding.error.pct_format',
};

const CHECKLIST_KEYS: Record<ChecklistItem, MessageKey> = {
  location: 'onboarding.checklist.location',
  bank_account: 'onboarding.checklist.bank_account',
  policy: 'onboarding.checklist.policy',
  owner: 'onboarding.checklist.owner',
  suppliers: 'onboarding.checklist.suppliers',
  price_list: 'onboarding.checklist.price_list',
  sef: 'onboarding.checklist.sef',
};

export const STEP_KEYS: Record<Step, MessageKey> = {
  company: 'onboarding.step.company',
  locations: 'onboarding.step.locations',
  bank_accounts: 'onboarding.step.bank_accounts',
  policy: 'onboarding.step.policy',
  owner: 'onboarding.step.owner',
  suppliers: 'onboarding.step.suppliers',
  sef: 'onboarding.step.sef',
  review: 'onboarding.step.review',
};

// A save in progress, and what the server refused.
function useAction() {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problems | null>(null);
  const [failed, setFailed] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setProblems(null);
    setFailed(false);
    try {
      await fn();
    } catch (error) {
      const p = problemsOf(error);
      if (p) setProblems(p);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const error = (field: string): string | undefined => {
    const code = problems?.fields[field];
    return code ? t(ERROR_KEYS[code] ?? 'onboarding.error.invalid') : undefined;
  };
  // Problems that belong to no input of the form.
  const other = (fields: string[]): string[] =>
    Object.entries(problems?.fields ?? {})
      .filter(([field]) => !fields.includes(field))
      .map(([, code]) => t(ERROR_KEYS[code] ?? 'onboarding.error.invalid'));
  return { busy, failed, problems, setProblems, run, error, other };
}

type Action = ReturnType<typeof useAction>;

function Errors({ action, fields = [] }: { action: Action; fields?: string[] }) {
  const { t } = useT();
  const messages = action.other(fields);
  return (
    <>
      {action.failed && <Banner tone="danger">{t('common.error')}</Banner>}
      {messages.map((m) => (
        <Banner key={m} tone="danger">
          {m}
        </Banner>
      ))}
    </>
  );
}

function TextField({ label, hint, error, value, onChange, ...rest }: { label: string; hint?: string; error?: string; value: string; onChange: (v: string) => void; name: string; autoComplete?: string; inputMode?: 'numeric' | 'decimal' }) {
  return (
    <Field label={label} {...(hint ? { hint } : {})} {...(error ? { error } : {})}>
      {({ invalid, ...control }) => <Input {...control} {...rest} invalid={invalid} value={value} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={styles.check}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function StepCard({ step, children }: { step: Step; children: ReactNode }) {
  const { t } = useT();
  return <Card title={t(STEP_KEYS[step])}>{children}</Card>;
}

// Continue to the next step: marks this one done on the server.
function Continue({ companyId, step, onDone, label }: { companyId: string; step: Step; onDone: (s: OnboardingStatus) => void; label?: MessageKey }) {
  const { t } = useT();
  const action = useAction();
  return (
    <>
      <Errors action={action} />
      <div className={styles.actions}>
        <Button variant="primary" busy={action.busy} onClick={() => void action.run(async () => onDone(await completeStep(companyId, step)))}>
          {t(label ?? 'onboarding.continue')}
        </Button>
      </div>
    </>
  );
}

const checklistOk = (status: OnboardingStatus, item: ChecklistItem) => status.checklist.some((c) => c.item === item && c.ok);

// Step 1: identity. TODO(OQ-26): prefill from the APR / NBS registers by PIB.
export function CompanyStep({ status, onSaved }: { status: OnboardingStatus | null; onSaved: (s: OnboardingStatus, created: boolean) => void }) {
  const { t } = useT();
  const action = useAction();
  const c = status?.company;
  const [name, setName] = useState(c?.name ?? '');
  const [pib, setPib] = useState(c?.pib ?? '');
  const [mb, setMb] = useState(c?.mb ?? '');
  const [address, setAddress] = useState(c?.address ?? '');
  const [vatPayer, setVatPayer] = useState(c?.vatPayer ?? true);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const details = { name, pib: pib.trim(), mb: mb.trim() || null, address: address.trim() || null, vatPayer };
    void action.run(async () => {
      if (status) onSaved(await updateCompany(status.company.id, details), false);
      else onSaved(await createCompany(details), true);
    });
  };

  return (
    <StepCard step="company">
      <Banner tone="info">{t('onboarding.company.prefill')}</Banner>
      <form className={styles.form} onSubmit={submit} noValidate>
        <TextField name="name" label={t('onboarding.company.name')} value={name} onChange={setName} error={action.error('name')} />
        <TextField name="pib" inputMode="numeric" label={t('onboarding.company.pib')} hint={t('onboarding.company.pibHint')} value={pib} onChange={setPib} error={action.error('pib')} />
        <TextField name="mb" inputMode="numeric" label={t('onboarding.company.mb')} hint={t('onboarding.company.mbHint')} value={mb} onChange={setMb} error={action.error('mb')} />
        <TextField name="address" autoComplete="street-address" label={t('onboarding.company.address')} value={address} onChange={setAddress} error={action.error('address')} />
        <Check label={t('onboarding.company.vatPayer')} checked={vatPayer} onChange={setVatPayer} />
        <Errors action={action} fields={['name', 'pib', 'mb', 'address']} />
        <div className={styles.actions}>
          <Button type="submit" variant="primary" busy={action.busy}>
            {t('onboarding.save')}
          </Button>
        </div>
      </form>
    </StepCard>
  );
}

type StepProps = { status: OnboardingStatus; onChange: (s: OnboardingStatus) => void; onDone: (s: OnboardingStatus) => void };

// Step 2: locations (venues) with the business-day cut-off.
export function LocationsStep({ status, onChange, onDone }: StepProps) {
  const { t } = useT();
  const action = useAction();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [dayCutoff, setDayCutoff] = useState('00:00');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      onChange(await addLocation(status.company.id, { name, address, dayCutoff }));
      setName('');
      setAddress('');
      setDayCutoff('00:00');
    });
  };

  return (
    <StepCard step="locations">
      <Table
        caption={t('onboarding.locations.list')}
        columns={[
          { key: 'name', header: t('onboarding.locations.name'), render: (l) => l.name },
          { key: 'address', header: t('onboarding.locations.address'), render: (l) => l.address ?? '' },
          { key: 'cutoff', header: t('onboarding.locations.cutoff'), render: (l) => l.dayCutoff },
        ]}
        rows={status.locations}
        rowKey={(l) => l.id}
        empty={t('onboarding.locations.empty')}
      />
      <form className={styles.form} onSubmit={submit} noValidate>
        <TextField name="locationName" label={t('onboarding.locations.name')} value={name} onChange={setName} error={action.error('name')} />
        <TextField name="locationAddress" label={t('onboarding.locations.address')} value={address} onChange={setAddress} error={action.error('address')} />
        <TextField name="dayCutoff" label={t('onboarding.locations.cutoff')} hint={t('onboarding.locations.cutoffHint')} value={dayCutoff} onChange={setDayCutoff} error={action.error('dayCutoff')} />
        <Errors action={action} fields={['name', 'address', 'dayCutoff']} />
        <div className={styles.actions}>
          <Button type="submit" busy={action.busy}>
            {t('onboarding.locations.add')}
          </Button>
        </div>
      </form>
      <Continue companyId={status.company.id} step="locations" onDone={onDone} />
    </StepCard>
  );
}

// Step 3: the payer's bank accounts, checked with mod 97; one is the default
// for payment orders.
export function BankAccountsStep({ status, onChange, onDone }: StepProps) {
  const { t } = useT();
  const action = useAction();
  const [accountNumber, setAccountNumber] = useState('');
  const [bankName, setBankName] = useState('');
  const [isDefault, setIsDefault] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      onChange(await addBankAccount(status.company.id, { accountNumber, bankName, isDefault }));
      setAccountNumber('');
      setBankName('');
      setIsDefault(false);
    });
  };

  return (
    <StepCard step="bank_accounts">
      <Table
        caption={t('onboarding.bank.list')}
        columns={[
          { key: 'account', header: t('onboarding.bank.account'), render: (a) => a.accountNumber },
          { key: 'bank', header: t('onboarding.bank.bankName'), render: (a) => a.bankName ?? '' },
          { key: 'default', header: t('onboarding.bank.default'), render: (a) => (a.isDefault ? <Badge tone="success">{t('onboarding.bank.default')}</Badge> : null) },
        ]}
        rows={status.bankAccounts}
        rowKey={(a) => a.id}
        empty={t('onboarding.bank.empty')}
      />
      <form className={styles.form} onSubmit={submit} noValidate>
        <TextField name="accountNumber" inputMode="numeric" label={t('onboarding.bank.account')} hint={t('onboarding.bank.accountHint')} value={accountNumber} onChange={setAccountNumber} error={action.error('accountNumber')} />
        <TextField name="bankName" label={t('onboarding.bank.bankName')} value={bankName} onChange={setBankName} error={action.error('bankName')} />
        <Check label={t('onboarding.bank.isDefault')} checked={isDefault} onChange={setIsDefault} />
        <Errors action={action} fields={['accountNumber', 'bankName']} />
        <div className={styles.actions}>
          <Button type="submit" busy={action.busy}>
            {t('onboarding.bank.add')}
          </Button>
        </div>
      </form>
      <Continue companyId={status.company.id} step="bank_accounts" onDone={onDone} />
    </StepCard>
  );
}

const formatPara = (para: string) => formatMoney(para).replace(/\s*RSD$/, '');

type ToleranceMode = 'exact' | 'amount' | 'pct';

// Step 4: approval policy defaults and the access settings.
export function PolicyStep({ status, onDone }: Omit<StepProps, 'onChange'>) {
  const { t } = useT();
  const action = useAction();
  const p = status.policy;
  const [limit, setLimit] = useState(formatPara(p.approvalLimitRsd));
  const [belowLimit, setBelowLimit] = useState(p.approvalBelowLimit);
  const [approvers, setApprovers] = useState<string[]>(p.approvers);
  const initialMode: ToleranceMode = 'pct' in p.priceTolerance ? 'pct' : p.priceTolerance.para === '1' ? 'exact' : 'amount';
  const [mode, setMode] = useState<ToleranceMode>(initialMode);
  const [tolerance, setTolerance] = useState('pct' in p.priceTolerance ? String(p.priceTolerance.pct).replace('.', ',') : initialMode === 'amount' ? formatPara(p.priceTolerance.para) : '');
  const [access, setAccess] = useState(status.accessSettings);
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});

  // One entry per person (a user can be in the org and the company).
  const members = status.members.filter((m, i, all) => all.findIndex((x) => x.userId === m.userId) === i);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const errors: Record<string, string> = {};
    const limitPara = parseRsd(limit);
    if (!limitPara) errors.limit = t('onboarding.error.amount_format');
    let priceTolerance: Policy['priceTolerance'] = { para: '1' };
    if (mode === 'amount') {
      const para = parseRsd(tolerance);
      if (!para) errors.tolerance = t('onboarding.error.amount_format');
      else priceTolerance = { para };
    }
    if (mode === 'pct') {
      const pct = Number(tolerance.trim().replace(',', '.'));
      if (tolerance.trim() === '' || !Number.isFinite(pct) || pct < 0 || pct > 100) errors.tolerance = t('onboarding.error.pct_format');
      else priceTolerance = { pct };
    }
    setLocalErrors(errors);
    if (Object.keys(errors).length || !limitPara) return;
    void action.run(async () => {
      let next = await savePolicy(status.company.id, { ...p, approvalLimitRsd: limitPara, approvalBelowLimit: belowLimit, approvers, priceTolerance });
      const a = status.accessSettings;
      if (a.ownerSefDecisions !== access.ownerSefDecisions || a.confirmAndExport !== access.confirmAndExport) next = await saveAccessSettings(status.company.id, access);
      onDone(next);
    });
  };

  const policyProblems = action.problems?.policy ?? [];

  return (
    <StepCard step="policy">
      <form className={styles.form} onSubmit={submit} noValidate>
        <TextField name="approvalLimit" inputMode="decimal" label={t('onboarding.policy.limit')} hint={t('onboarding.policy.limitHint')} value={limit} onChange={setLimit} error={localErrors.limit} />
        <Check label={t('onboarding.policy.belowLimit')} checked={belowLimit} onChange={setBelowLimit} />

        <fieldset className={styles.fieldset}>
          <legend>{t('onboarding.policy.approvers')}</legend>
          <p className={styles.muted}>{t('onboarding.policy.approversHint')}</p>
          {members.length === 0 && <p className={styles.muted}>{t('onboarding.policy.noMembers')}</p>}
          {members.map((m) => {
            const role = roleLabel(m.role);
            return (
              <Check
                key={m.userId}
                label={role ? t('onboarding.policy.member', { name: m.name, role: t(role) }) : m.name}
                checked={approvers.includes(m.userId)}
                onChange={(on) => setApprovers((list) => (on ? [...list, m.userId] : list.filter((id) => id !== m.userId)))}
              />
            );
          })}
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend>{t('onboarding.policy.tolerance')}</legend>
          {(['exact', 'amount', 'pct'] as const).map((m) => (
            <label key={m} className={styles.check}>
              <input type="radio" name="toleranceMode" value={m} checked={mode === m} onChange={() => setMode(m)} />
              {t(m === 'exact' ? 'onboarding.policy.toleranceExact' : m === 'amount' ? 'onboarding.policy.toleranceAmount' : 'onboarding.policy.tolerancePct')}
            </label>
          ))}
          {mode !== 'exact' && <TextField name="tolerance" inputMode="decimal" label={t('onboarding.policy.toleranceValue')} value={tolerance} onChange={setTolerance} error={localErrors.tolerance} />}
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend>{t('onboarding.policy.access')}</legend>
          <Check label={t('onboarding.policy.ownerSef')} checked={access.ownerSefDecisions} onChange={(v) => setAccess((a) => ({ ...a, ownerSefDecisions: v }))} />
          <Check label={t('onboarding.policy.confirmAndExport')} checked={access.confirmAndExport} onChange={(v) => setAccess((a) => ({ ...a, confirmAndExport: v }))} />
        </fieldset>

        {policyProblems.length > 0 && (
          <Banner tone="danger">
            <p>{t('onboarding.policy.invalid')}</p>
            <ul>
              {policyProblems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </Banner>
        )}
        <Errors action={action} />
        <div className={styles.actions}>
          <Button type="submit" variant="primary" busy={action.busy}>
            {t('onboarding.save')}
          </Button>
        </div>
      </form>
    </StepCard>
  );
}

// Step 5: invite the owner, through E04-T3's invite form.
export function OwnerStep({ status, onDone }: Omit<StepProps, 'onChange'>) {
  const { t } = useT();
  const invited = checklistOk(status, 'owner');
  return (
    <StepCard step="owner">
      <p>{t('onboarding.owner.text')}</p>
      <Banner tone={invited ? 'success' : 'warning'}>{t(invited ? 'onboarding.owner.invited' : 'onboarding.owner.missing')}</Banner>
      <p>
        <Link to={INVITE_ROUTE}>{t('onboarding.owner.link')}</Link>
      </p>
      <Continue companyId={status.company.id} step="owner" onDone={onDone} label={invited ? 'onboarding.continue' : 'onboarding.skip'} />
    </StepCard>
  );
}

// Step 6: suppliers, entered or imported in master data (E11-T4).
export function SuppliersStep({ status, onDone }: Omit<StepProps, 'onChange'>) {
  const { t } = useT();
  const entered = checklistOk(status, 'suppliers');
  return (
    <StepCard step="suppliers">
      <p>{t('onboarding.suppliers.text')}</p>
      <p>
        <Link to={ROUTES.masterData}>{t('onboarding.suppliers.link')}</Link>
      </p>
      {/* TODO(E07-T5): propose suppliers from the SEF history. */}
      <Banner tone="info">{t('onboarding.suppliers.bootstrap')}</Banner>
      <Continue companyId={status.company.id} step="suppliers" onDone={onDone} label={entered ? 'onboarding.continue' : 'onboarding.skip'} />
    </StepCard>
  );
}

// Step 7: SEF connection. TODO(OQ-01, E08-T1): paste and test the company's
// SEF API key here.
export function SefStep({ status, onDone }: Omit<StepProps, 'onChange'>) {
  const { t } = useT();
  return (
    <StepCard step="sef">
      <Banner tone="info">{t('onboarding.comingLater')}</Banner>
      <p>{t('onboarding.sef.text')}</p>
      <Continue companyId={status.company.id} step="sef" onDone={onDone} label="onboarding.skip" />
    </StepCard>
  );
}

// Step 8: review and the checklist of what is still missing.
export function ReviewStep({ status, onDone }: Omit<StepProps, 'onChange'>) {
  const { t } = useT();
  const finished = status.steps.some((s) => s.id === 'review' && s.done);
  const account = status.bankAccounts.find((a) => a.isDefault);
  return (
    <StepCard step="review">
      <dl className={styles.summary}>
        <dt>{t('onboarding.company.name')}</dt>
        <dd>{status.company.name}</dd>
        <dt>{t('onboarding.company.pib')}</dt>
        <dd>{status.company.pib}</dd>
        <dt>{t('onboarding.step.locations')}</dt>
        <dd>{status.locations.map((l) => l.name).join(', ')}</dd>
        <dt>{t('onboarding.bank.default')}</dt>
        <dd>{account?.accountNumber ?? ''}</dd>
        <dt>{t('onboarding.policy.limit')}</dt>
        <dd>{formatMoney(status.policy.approvalLimitRsd)}</dd>
      </dl>
      <p>{t('onboarding.review.text')}</p>
      <ul className={styles.checklist} aria-label={t('onboarding.review.checklist')}>
        {status.checklist.map((c) => (
          <li key={c.item}>
            <Badge tone={c.ok ? 'success' : 'warning'}>{t(c.ok ? 'onboarding.review.ok' : 'onboarding.review.missing')}</Badge>
            {t(CHECKLIST_KEYS[c.item])}
          </li>
        ))}
      </ul>
      {finished ? (
        <Banner tone="success">{t('onboarding.review.finished')}</Banner>
      ) : (
        <Continue companyId={status.company.id} step="review" onDone={onDone} label="onboarding.review.finish" />
      )}
    </StepCard>
  );
}

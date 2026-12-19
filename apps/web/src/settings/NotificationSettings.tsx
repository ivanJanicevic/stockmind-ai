import { useEffect, useState, type FormEvent } from 'react';

import { LOCALES, type Locale } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import { ApiError } from '../session/api';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { fetchNotificationSettings, saveNotificationPreferences, type NotificationPreferences } from './api';
import { PushDeniedError, pushSupported, subscribePush, unsubscribePush } from './push';
import styles from './Settings.module.css';

type Load = { status: 'loading' } | { status: 'error' } | { status: 'ready'; saved: NotificationPreferences; publicKey: string | null };
type Result = { tone: 'success' | 'danger'; key: 'notifications.saved' | 'notifications.error.save' | 'notifications.error.pushDenied' | 'notifications.error.channelRequired' } | null;

// Notification preferences (E12-T3), for the selected organisation: how
// approval requests reach the user, the daily digest, web push and the
// language of the emails. Approval requests can't be switched off: "only in
// the digest" needs the digest (the API refuses it too).
export function NotificationSettings() {
  const { t } = useT();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [form, setForm] = useState<NotificationPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>(null);

  useEffect(() => {
    let live = true;
    fetchNotificationSettings().then(
      (s) => {
        if (!live) return;
        setLoad({ status: 'ready', saved: s.preferences, publicKey: s.push.publicKey });
        setForm(s.preferences);
      },
      () => {
        if (live) setLoad({ status: 'error' });
      }
    );
    return () => {
      live = false;
    };
  }, []);

  if (load.status === 'loading' || (load.status === 'ready' && !form)) return <Spinner label={t('common.loading')} />;
  if (load.status === 'error' || !form)
    return (
      <div className={styles.page}>
        <h1 className={styles.title}>{t('notifications.title')}</h1>
        <Banner tone="danger">{t('common.error')}</Banner>
      </div>
    );

  const pushAvailable = load.publicKey !== null && pushSupported();
  const channelMissing = form.approvalEmail === 'digest' && !form.digestEmail;
  const set = (patch: Partial<NotificationPreferences>) => {
    setForm({ ...form, ...patch });
    setResult(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (channelMissing) return;
    setBusy(true);
    setResult(null);
    try {
      // This browser's subscription follows the switch.
      if (form.pushEnabled && !load.saved.pushEnabled && load.publicKey) await subscribePush(load.publicKey);
      if (!form.pushEnabled && load.saved.pushEnabled && pushSupported()) await unsubscribePush();
      const saved = await saveNotificationPreferences(form);
      setLoad({ status: 'ready', saved: saved.preferences, publicKey: saved.push.publicKey });
      setForm(saved.preferences);
      setResult({ tone: 'success', key: 'notifications.saved' });
    } catch (error) {
      const required = error instanceof ApiError && (error.body as { error?: unknown } | null)?.error === 'approval_channel_required';
      setResult({ tone: 'danger', key: error instanceof PushDeniedError ? 'notifications.error.pushDenied' : required ? 'notifications.error.channelRequired' : 'notifications.error.save' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{t('notifications.title')}</h1>
      <p className={styles.muted}>{t('notifications.intro')}</p>
      <form className={styles.form} onSubmit={(e) => void submit(e)} noValidate>
        <fieldset className={styles.fieldset}>
          <legend>{t('notifications.approval.legend')}</legend>
          {(['immediate', 'digest'] as const).map((mode) => (
            <label key={mode} className={styles.check}>
              <input type="radio" name="approvalEmail" value={mode} checked={form.approvalEmail === mode} onChange={() => set({ approvalEmail: mode })} />
              {t(mode === 'immediate' ? 'notifications.approval.immediate' : 'notifications.approval.digest')}
            </label>
          ))}
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend>{t('notifications.digest.legend')}</legend>
          <label className={styles.check}>
            <input type="checkbox" checked={form.digestEmail} onChange={(e) => set({ digestEmail: e.target.checked })} />
            {t('notifications.digest.label')}
          </label>
          <p className={styles.muted}>{t('notifications.digest.hint')}</p>
        </fieldset>
        {channelMissing && <Banner tone="danger">{t('notifications.error.channelRequired')}</Banner>}

        <fieldset className={styles.fieldset}>
          <legend>{t('notifications.push.legend')}</legend>
          <label className={styles.check}>
            <input type="checkbox" checked={form.pushEnabled} disabled={!pushAvailable && !form.pushEnabled} onChange={(e) => set({ pushEnabled: e.target.checked })} />
            {t('notifications.push.label')}
          </label>
          <p className={styles.muted}>{t(pushAvailable ? 'notifications.push.hint' : 'notifications.push.unavailable')}</p>
        </fieldset>

        <label className={styles.field}>
          <span>{t('notifications.locale')}</span>
          <select className={styles.select} value={form.locale} onChange={(e) => set({ locale: e.target.value as Locale })}>
            {LOCALES.map((l) => (
              <option key={l} value={l} lang={l}>
                {t(`locale.${l}`)}
              </option>
            ))}
          </select>
        </label>

        {result && <Banner tone={result.tone}>{t(result.key)}</Banner>}
        <div>
          <Button type="submit" variant="primary" busy={busy} disabled={channelMissing}>
            {t('notifications.save')}
          </Button>
        </div>
      </form>
    </div>
  );
}

// What the notification jobs (jobs.ts) need from outside, and the defaults
// until it's configured. Set once at start-up with configureNotifications
// (the worker's main, or a test).
//
// - mailer: the shared Mailer (packages/integrations/src/mailer.ts). The
//   default refuses to send, so an unconfigured worker fails the email job
//   (it retries, then lands in its dead-letter queue to be replayed) instead
//   of dropping the message.
// - appUrl: the web app's origin, for the deep links (/approvals?case=<id>).
// - push: the web-push sender. null (the default) = web push is off: no push
//   job is sent at all.
//
// Seams that are not built:
// - TODO(E05, ADR 001): a production email provider. ADR 001 (hosting) is
//   still proposed, so only SMTP exists (Mailpit in dev). Bounce and
//   complaint handling (a hard bounce disables email for the user) needs the
//   provider's webhooks.
// - TODO(web push): a PushSender needs a web-push library (VAPID signing and
//   payload encryption, e.g. the `web-push` package), which is not a
//   dependency yet. Implement PushSender with it and VAPID_PUBLIC_KEY /
//   VAPID_PRIVATE_KEY / VAPID_SUBJECT (.env.example), then pass it here.
// - TODO(OQ-39): Viber Business messages and SMS. Open question: pricing and
//   Serbian providers. Another channel would be another job like notify.push.

import type { Mailer } from '../../../../packages/integrations/src/mailer.js';

// One push message. No amounts or supplier names: lock screens are shared.
export interface PushMessage {
  title: string;
  body: string;
  url: string; // the deep link the notification opens
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

// gone: the push service says the subscription no longer exists (HTTP 404 /
// 410); the job then deletes it. Throw for anything retryable.
export interface PushSender {
  send(target: PushTarget, message: PushMessage): Promise<'sent' | 'gone'>;
}

export const NO_MAILER: Mailer = {
  async send() {
    throw new Error('no mailer configured: set SMTP_HOST, SMTP_PORT and MAIL_FROM for the worker');
  },
};

export const DEFAULT_APP_URL = 'http://localhost:5173';

let mailer: Mailer = NO_MAILER;
let appUrl = DEFAULT_APP_URL;
let push: PushSender | null = null;

export function configureNotifications(deps: { mailer?: Mailer; appUrl?: string; push?: PushSender | null }): void {
  if (deps.mailer) mailer = deps.mailer;
  if (deps.appUrl) appUrl = deps.appUrl;
  if (deps.push !== undefined) push = deps.push;
}

export const currentMailer = (): Mailer => mailer;
export const currentAppUrl = (): string => appUrl;
export const currentPush = (): PushSender | null => push;

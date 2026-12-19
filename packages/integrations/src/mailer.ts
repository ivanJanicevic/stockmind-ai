// Outgoing email, shared by apps/api (magic links) and apps/worker
// (notifications, E12-T3). Mail goes only to our own users, never to
// suppliers.
//
// The one implementation is SMTP: in dev it talks to the Mailpit container
// (docker-compose.yml, web UI on http://localhost:8025). Tests pass a
// recording Mailer instead.
//
// TODO(E05, ADR 001): the production provider. ADR 001 is still proposed, so
// there is no transactional provider yet (SES eu-central-1 is the candidate).
// It plugs in as another Mailer; hard-bounce and complaint handling (E12-T3
// acceptance) needs that provider's webhooks and is not built.

import nodemailer from 'nodemailer';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean; // TLS from the start (port 465); false = STARTTLS if offered
  user: string | undefined;
  password: string | undefined;
  from: string;
}

export function smtpMailer(config: SmtpConfig): Mailer {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    ...(config.user ? { auth: { user: config.user, pass: config.password ?? '' } } : {}),
  });
  return {
    async send(message) {
      await transport.sendMail({ from: config.from, ...message });
    },
  };
}

// The SMTP settings from the environment (the variables of .env.example), or
// null when SMTP_HOST is not set. The API validates them in its own
// loadConfig; the worker uses this.
export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const value = (name: string) => env[name]?.trim() || undefined;
  const host = value('SMTP_HOST');
  if (!host) return null;
  const port = Number(value('SMTP_PORT') ?? '');
  const from = value('MAIL_FROM');
  if (!Number.isInteger(port) || !from) throw new Error('SMTP_PORT (an integer) and MAIL_FROM are required with SMTP_HOST');
  return { host, port, secure: value('SMTP_SECURE') === 'true', user: value('SMTP_USER'), password: value('SMTP_PASSWORD'), from };
}

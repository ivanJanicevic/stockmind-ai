// Outgoing email. The interface is what the auth module needs; in dev the SMTP
// implementation talks to the Mailpit container (docker-compose.yml, web UI on
// http://localhost:8025). Tests pass a recording Mailer instead.

import nodemailer from 'nodemailer';

import type { SmtpConfig } from './config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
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

export type Locale = 'sr-Latn' | 'en';

// Serbian (Latin script) unless the browser prefers English.
export function localeFrom(acceptLanguage: string | null | undefined): Locale {
  for (const part of (acceptLanguage ?? '').split(',')) {
    const tag = part.split(';')[0]?.trim().toLowerCase() ?? '';
    if (tag.startsWith('sr')) return 'sr-Latn';
    if (tag.startsWith('en')) return 'en';
  }
  return 'sr-Latn';
}

export const MAGIC_LINK_MINUTES = 15;

export function magicLinkEmail(locale: Locale, url: string): Omit<MailMessage, 'to'> {
  if (locale === 'en') {
    return {
      subject: 'Sign in to StockMind',
      text: [
        'Hello,',
        '',
        `Open the link below to sign in to StockMind. It is valid for ${MAGIC_LINK_MINUTES} minutes and works only once.`,
        '',
        url,
        '',
        'If you did not ask to sign in, ignore this email.',
        '',
        'StockMind',
      ].join('\n'),
    };
  }
  return {
    subject: 'Prijava u StockMind',
    text: [
      'Zdravo,',
      '',
      `Otvorite link ispod da se prijavite u StockMind. Link važi ${MAGIC_LINK_MINUTES} minuta i može se iskoristiti samo jednom.`,
      '',
      url,
      '',
      'Ako niste tražili prijavu, zanemarite ovu poruku.',
      '',
      'StockMind',
    ].join('\n'),
  };
}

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

// Invitations (E04-T3). The invitee's language isn't known, so one email
// carries both: Serbian (Latin script) first, then English.
export const INVITE_DAYS = 7;

export interface InvitationMail {
  url: string;
  orgName: string;
  role: string; // a Role of packages/domain access.ts
  scopeName: string | null; // the company or location; null for org roles
  inviterName: string;
}

const ROLE_NAMES: Record<Locale, Record<string, string>> = {
  'sr-Latn': {
    agency_admin: 'administrator agencije',
    bookkeeper: 'knjigovođa',
    client_owner: 'vlasnik',
    client_approver: 'odobrava plaćanja',
    client_viewer: 'pregled',
    receiver: 'prijem robe',
  },
  en: {
    agency_admin: 'agency admin',
    bookkeeper: 'bookkeeper',
    client_owner: 'owner',
    client_approver: 'approver',
    client_viewer: 'viewer',
    receiver: 'receiver',
  },
};

export function invitationEmail(m: InvitationMail): Omit<MailMessage, 'to'> {
  const sr = ROLE_NAMES['sr-Latn'][m.role] ?? m.role;
  const en = ROLE_NAMES.en[m.role] ?? m.role;
  const where = m.scopeName ? ` (${m.scopeName})` : '';
  return {
    subject: `Poziv u StockMind / Invitation to StockMind: ${m.orgName}`,
    text: [
      'Zdravo,',
      '',
      `${m.inviterName} vas poziva u StockMind, ${m.orgName}, sa ulogom: ${sr}${where}.`,
      `Otvorite link ispod i prijavite se Google nalogom ili linkom na ovu e-mail adresu. Link važi ${INVITE_DAYS} dana i može se iskoristiti samo jednom.`,
      '',
      m.url,
      '',
      'Ako ne očekujete ovaj poziv, zanemarite ovu poruku.',
      '',
      '---',
      '',
      'Hello,',
      '',
      `${m.inviterName} invites you to StockMind, ${m.orgName}, as ${en}${where}.`,
      `Open the link above and sign in with Google or with a link sent to this email address. It is valid for ${INVITE_DAYS} days and works only once.`,
      '',
      'If you did not expect this invitation, ignore this email.',
      '',
      'StockMind',
    ].join('\n'),
  };
}

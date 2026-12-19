// Outgoing email for the auth module. The Mailer interface and the SMTP
// implementation are shared with the worker (packages/integrations/src/mailer.ts);
// this file keeps the API's own templates. Tests pass a recording Mailer.

import type { MailMessage } from '../../../packages/integrations/src/mailer.js';

export { smtpMailer, type MailMessage, type Mailer } from '../../../packages/integrations/src/mailer.js';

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

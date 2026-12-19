// sr-RS formatting, used in every UI locale (amounts on Serbian documents are
// always printed this way): "9.240,00 RSD", "1.234,5", "03.12.2026.".
// Written out by hand instead of Intl so the output doesn't depend on the
// browser's ICU data (some builds group 4-digit numbers differently).

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

// Money arrives from the API in minor units (para, ADR 004) as an integer:
// a bigint, a safe integer number or a digit string.
export function formatMoney(para: bigint | number | string, currency = 'RSD'): string {
  const value = BigInt(para);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = (abs / 100n).toString();
  const cents = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${group(whole)},${cents} ${currency}`;
}

// A plain number with a fixed number of decimals (quantities, percentages).
export function formatNumber(value: number, decimals = 0): string {
  const fixed = Math.abs(value).toFixed(decimals);
  const [whole = '0', frac] = fixed.split('.');
  const negative = value < 0 && Number(fixed) !== 0;
  return `${negative ? '-' : ''}${group(whole)}${frac ? `,${frac}` : ''}`;
}

const TIME_ZONE = 'Europe/Belgrade';

function belgradeParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return { day: get('day'), month: get('month'), year: get('year'), hour: get('hour'), minute: get('minute') };
}

// A calendar date ("2026-12-03") is formatted as is; a timestamp is shown in
// Belgrade time, where the companies are.
export function formatDate(value: string | Date): string {
  if (typeof value === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (m) return `${m[3]}.${m[2]}.${m[1]}.`;
  }
  const p = belgradeParts(new Date(value));
  return `${p.day}.${p.month}.${p.year}.`;
}

export function formatDateTime(value: string | Date): string {
  const p = belgradeParts(new Date(value));
  return `${p.day}.${p.month}.${p.year}. ${p.hour}:${p.minute}`;
}

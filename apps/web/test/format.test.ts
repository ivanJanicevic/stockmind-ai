import { describe, expect, it } from 'vitest';

import { formatDate, formatDateTime, formatMoney, formatNumber } from '../src/i18n/format';

describe('formatMoney (para → sr-RS RSD)', () => {
  it('formats the prototype amounts', () => {
    expect(formatMoney(924000)).toBe('9.240,00 RSD');
    expect(formatMoney(8902400n)).toBe('89.024,00 RSD');
    expect(formatMoney('7900')).toBe('79,00 RSD');
  });

  it('handles small, zero, negative and large amounts', () => {
    expect(formatMoney(5)).toBe('0,05 RSD');
    expect(formatMoney(0)).toBe('0,00 RSD');
    expect(formatMoney(-80640)).toBe('-806,40 RSD');
    expect(formatMoney(123456789012n)).toBe('1.234.567.890,12 RSD');
  });

  it('rejects amounts that are not whole para', () => {
    expect(() => formatMoney(10.5)).toThrow();
  });
});

describe('formatNumber', () => {
  it('uses dot grouping and a decimal comma', () => {
    expect(formatNumber(1200)).toBe('1.200');
    expect(formatNumber(1234.5, 2)).toBe('1.234,50');
    expect(formatNumber(0.25, 2)).toBe('0,25');
    expect(formatNumber(-88.754, 2)).toBe('-88,75');
    expect(formatNumber(-0.001, 2)).toBe('0,00');
  });
});

describe('formatDate / formatDateTime', () => {
  it('formats a calendar date as is', () => {
    expect(formatDate('2026-12-03')).toBe('03.12.2026.');
  });

  it('shows timestamps in Belgrade time', () => {
    expect(formatDate('2026-12-31T23:30:00Z')).toBe('01.01.2027.');
    expect(formatDateTime('2026-12-19T13:05:00Z')).toBe('19.12.2026. 14:05');
    expect(formatDateTime('2026-07-01T08:00:00Z')).toBe('01.07.2026. 10:00');
  });
});

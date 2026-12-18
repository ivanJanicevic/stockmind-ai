// Business days are calendar dates in Europe/Belgrade, kept as ISO
// `YYYY-MM-DD` strings. Day arithmetic works on the date's year, month and day,
// so neither the host time zone nor daylight saving time can shift a date.

export const BUSINESS_TIME_ZONE = 'Europe/Belgrade';

const ymd = (date: string) => date.split('-').map(Number) as [number, number, number];
const dayNumber = (date: string) => {
  const [y, m, d] = ymd(date);
  return Date.UTC(y, m - 1, d) / 86_400_000;
};

export function addDays(date: string, days: number): string {
  const [y, m, d] = ymd(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Whole days from `from` to `to` (0 for the same date).
export const daysBetween = (from: string, to: string) => dayNumber(to) - dayNumber(from);

const belgrade = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

// Belgrade wall-clock date and time of an instant (e.g. a UTC timestamp from a
// POS export or a database).
export function belgradeLocal(instant: Date | string): { date: string; time: string } {
  const p = Object.fromEntries(belgrade.formatToParts(new Date(instant)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}` };
}

// Business day of a sale at Belgrade local `date` and `time` (HH:MM:SS): a
// sale before the location's day cut-off (HH:MM, 00:00 = calendar day) still
// belongs to the previous business day.
export const businessDay = (date: string, time: string, dayCutoff: string) => (time < dayCutoff ? addDays(date, -1) : date);

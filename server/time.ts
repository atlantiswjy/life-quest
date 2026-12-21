const SHANGHAI_TIME_ZONE = 'Asia/Shanghai';
const DAY_MS = 86_400_000;

const shanghaiDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHANGHAI_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function formatDateInShanghai(date: Date): string {
  const parts = shanghaiDateFormatter.formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value ?? '';
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  const day = parts.find((part) => part.type === 'day')?.value ?? '';
  return `${year}-${month}-${day}`;
}

export function todayInShanghai(now: Date = new Date()): string {
  return formatDateInShanghai(now);
}

function parseDateParts(dateStr: string): [number, number, number] {
  const [year, month, day] = dateStr.split('-').map(Number);
  return [year, month, day];
}

function formatUtcDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = parseDateParts(value);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function addDays(dateStr: string, delta: number): string {
  const [year, month, day] = parseDateParts(dateStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + delta);
  return formatUtcDate(date);
}

export function yesterdayInShanghai(now: Date = new Date()): string {
  return addDays(todayInShanghai(now), -1);
}

export function daysBetween(fromDate: string, toDate: string): number {
  const [fromYear, fromMonth, fromDay] = parseDateParts(fromDate);
  const [toYear, toMonth, toDay] = parseDateParts(toDate);
  const from = Date.UTC(fromYear, fromMonth - 1, fromDay);
  const to = Date.UTC(toYear, toMonth - 1, toDay);
  return Math.round((to - from) / DAY_MS);
}

export function getIsoWeekKey(dateStr: string): string {
  const [year, month, day] = parseDateParts(dateStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayOfWeek = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayOfWeek);
  const isoYear = date.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNumber = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${isoYear}-W${String(weekNumber).padStart(2, '0')}`;
}

export interface IsoWeekBounds {
  weekKey: string;
  start: string;
  end: string;
}

export function getIsoWeekBounds(dateStr: string): IsoWeekBounds {
  const [year, month, day] = parseDateParts(dateStr);
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
  return {
    weekKey: getIsoWeekKey(dateStr),
    start: addDays(dateStr, 1 - dayOfWeek),
    end: addDays(dateStr, 7 - dayOfWeek),
  };
}

export function isFutureDate(dateStr: string, now: Date = new Date()): boolean {
  return daysBetween(todayInShanghai(now), dateStr) > 0;
}

export function isAllowedCheckinDate(dateStr: string, now: Date = new Date()): boolean {
  const today = todayInShanghai(now);
  return dateStr === today || dateStr === addDays(today, -1);
}

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 3_600_000);
}

export function toIsoString(value: Date | string = new Date()): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

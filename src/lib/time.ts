// Time-zone aware helpers. Everything user-facing is computed in the user's
// time zone, never the machine's or the server's clock.
import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz';

export const DEFAULT_TZ = 'Asia/Kolkata';

/** yyyy-MM-dd of an instant, in tz. */
export function dateKey(d: Date | string, tz: string): string {
  return formatInTimeZone(new Date(d), tz, 'yyyy-MM-dd');
}

/** Build an instant from a local date (yyyy-MM-dd) and minutes-after-midnight in tz. */
export function at(date: string, minutes: number, tz: string): Date {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const local = `${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
  return fromZonedTime(local, tz);
}

/** Minutes after local midnight in tz. */
export function minutesOfDay(d: Date | string, tz: string): number {
  const z = toZonedTime(new Date(d), tz);
  return z.getHours() * 60 + z.getMinutes();
}

/** Day of week 0 (Sun) - 6 (Sat) in tz. */
export function weekday(date: string): number {
  // date is a local yyyy-MM-dd; parse as UTC noon to avoid DST edges.
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

export function addDaysKey(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function isWorkday(date: string): boolean {
  const w = weekday(date);
  return w !== 0 && w !== 6;
}

export function nextWorkday(date: string): string {
  let d = addDaysKey(date, 1);
  while (!isWorkday(d)) d = addDaysKey(d, 1);
  return d;
}

/** Monday of the week containing date. */
export function weekStart(date: string): string {
  const w = weekday(date);
  return addDaysKey(date, w === 0 ? -6 : 1 - w);
}

export function weekBounds(monday: string, tz: string) {
  return {
    start: at(monday, 0, tz).toISOString(),
    end: at(addDaysKey(monday, 7), 0, tz).toISOString(),
  };
}

export function fmtTime(d: Date | string, tz: string): string {
  const s = formatInTimeZone(new Date(d), tz, 'h:mm a');
  return s.replace(':00 ', ' ').toLowerCase();
}

/** Compact 12h time without am/pm, e.g. "1:30", "3:00". */
export function fmtClock(d: Date | string, tz: string): string {
  return formatInTimeZone(new Date(d), tz, 'h:mm');
}

export function fmtDay(date: string): string {
  return formatInTimeZone(new Date(`${date}T12:00:00Z`), 'UTC', 'EEE d MMM');
}

export function fmtDayLong(date: string): string {
  return formatInTimeZone(new Date(`${date}T12:00:00Z`), 'UTC', 'EEEE d MMM');
}

export function fmtRange(start: string, end: string, tz: string): string {
  return `${fmtClock(start, tz)}–${fmtTime(end, tz)}`;
}

export function tzAbbrev(tz: string, d: Date = new Date()): string {
  if (tz === 'Asia/Kolkata') return 'IST';
  return formatInTimeZone(d, tz, 'zzz');
}

export function durationMin(start: string, end: string): number {
  return Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60000);
}

export function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return new Date(aStart) < new Date(bEnd) && new Date(bStart) < new Date(aEnd);
}

export function iso(d: Date): string {
  return d.toISOString();
}

export function hoursLabel(h: number): string {
  const r = Math.round(h * 10) / 10;
  return `${r} ${r === 1 ? 'hour' : 'hours'}`;
}

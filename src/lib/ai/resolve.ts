// Deterministic resolution of date/time phrases in the user's time zone.
// The model (or the local parser) extracts phrases; code turns them into
// exact instants, so "tomorrow at 2" never depends on the model's arithmetic.
import { addDaysKey, dateKey, minutesOfDay, nextWorkday, weekday, weekStart } from '../time';

export type Tag = 'stated' | 'inferred' | 'default';

export interface ResolvedDate {
  date: string;
  tag: Tag;
  note?: string;
  /** For ranges like "this week". */
  range?: { from: string; to: string };
}

export interface ResolvedTime {
  minutes: number;
  tag: Tag;
}

export type DayPart = 'morning' | 'afternoon' | 'evening';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_RE = '(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|urday|rsday)?';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function dayIndex(tok: string): number {
  const t = tok.toLowerCase().slice(0, 3);
  return DAYS.findIndex((d) => d.startsWith(t));
}

export function resolveDate(text: string, now: Date, tz: string): ResolvedDate | null {
  const t = text.toLowerCase();
  const today = dateKey(now, tz);
  if (/\b(day after tomorrow|parso)\b/.test(t)) return { date: addDaysKey(today, 2), tag: 'stated' };
  if (/\b(tomorrow|tmrw|tmr|kal)\b/.test(t)) return { date: addDaysKey(today, 1), tag: 'stated' };
  if (/\b(today|tonight|aaj|this (morning|afternoon|evening))\b/.test(t)) return { date: today, tag: 'stated' };
  if (/\bnext week\b/.test(t)) {
    const mon = addDaysKey(weekStart(today), 7);
    return { date: mon, tag: 'stated', range: { from: mon, to: addDaysKey(mon, 4) } };
  }
  if (/\b(this week|rest of (the|my) week|my week|the week)\b/.test(t)) {
    const fri = addDaysKey(weekStart(today), 4);
    return { date: today, tag: 'stated', range: { from: today, to: fri < today ? today : fri } };
  }
  // ISO or "26 Nov" / "Nov 26".
  const iso = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return { date: iso[0], tag: 'stated' };
  const dm = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS.join('|')})[a-z]*\\b`)) ??
    t.match(new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`));
  if (dm) {
    const [a, b] = /\d/.test(dm[1]) ? [dm[1], dm[2]] : [dm[2], dm[1]];
    const month = MONTHS.indexOf(b.slice(0, 3)) + 1;
    let year = Number(today.slice(0, 4));
    let cand = `${year}-${String(month).padStart(2, '0')}-${String(Number(a)).padStart(2, '0')}`;
    if (cand < today) { year += 1; cand = `${year}-${cand.slice(5)}`; }
    return { date: cand, tag: 'stated' };
  }
  const nextDay = t.match(new RegExp(`\\bnext\\s+${DAY_RE}\\b`));
  if (nextDay) {
    const target = dayIndex(nextDay[1]);
    // "next Friday" = Friday of next week.
    const mon = addDaysKey(weekStart(today), 7);
    return { date: addDaysKey(mon, (target + 6) % 7), tag: 'stated', note: 'next week’s' };
  }
  const day = t.match(new RegExp(`\\b(?:this\\s+|on\\s+)?${DAY_RE}\\b`));
  if (day && !/\bmonth\b/.test(day[0])) {
    const target = dayIndex(day[1]);
    if (target >= 0) {
      const cur = weekday(today);
      let diff = (target - cur + 7) % 7;
      if (diff === 0 && !/\btoday\b/.test(t)) diff = minutesOfDay(now, tz) > 17 * 60 ? 7 : 0;
      return { date: addDaysKey(today, diff), tag: 'stated' };
    }
  }
  if (/\bnext workday|next working day\b/.test(t)) return { date: nextWorkday(today), tag: 'stated' };
  return null;
}

/** Parse a clock time. Bare hours in 1–7 are read as pm (business-hours heuristic). */
export function resolveTime(text: string): ResolvedTime | null {
  const t = text.toLowerCase();
  if (/\bnoon|midday\b/.test(t)) return { minutes: 12 * 60, tag: 'stated' };
  if (/\bmidnight\b/.test(t)) return { minutes: 0, tag: 'stated' };
  if (/\b(end of (the )?day|eod)\b/.test(t)) return { minutes: 17 * 60, tag: 'inferred' };
  const m =
    t.match(/\b(?:at|@|by|from|around|se)\s*(\d{1,2})(?::|\.)?(\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?/) ??
    t.match(/\b(\d{1,2})(?::|\.)(\d{2})\s*(am|pm)?\b/) ??
    t.match(/\b(\d{1,2})\s*(am|pm)\b/) ??
    t.match(/\b(\d{1,2})(?::(\d{2}))?\s*baje\b/);
  if (!m) return null;
  let h: number;
  let min = 0;
  let ap: string | undefined;
  if (m.length === 3 && m[2] && /am|pm/.test(m[2])) { h = Number(m[1]); ap = m[2]; }
  else { h = Number(m[1]); min = m[2] ? Number(m[2]) : 0; ap = m[3]; }
  if (Number.isNaN(h) || h > 23 || min > 59) return null;
  // Guard: "for 30 minutes", "2 hours", "30-min" are durations, not times.
  if (!ap && /^(\d{1,2})\s*-?\s*(min|minute|hour|hr|h)\b/.test(t.slice(t.indexOf(m[0]) + m[0].indexOf(m[1])))) return null;
  let tag: Tag = 'stated';
  if (ap?.startsWith('p') && h < 12) h += 12;
  else if (ap?.startsWith('a') && h === 12) h = 0;
  else if (!ap && h >= 1 && h <= 7) { h += 12; tag = 'inferred'; }
  return { minutes: h * 60 + min, tag };
}

export function resolveDayPart(text: string): DayPart | null {
  const t = text.toLowerCase();
  if (/\bmorning|subah\b/.test(t)) return 'morning';
  if (/\bafternoon|after lunch\b/.test(t)) return 'afternoon';
  if (/\bevening|shaam|tonight\b/.test(t)) return 'evening';
  return null;
}

export const PART_WINDOWS: Record<DayPart, [number, number]> = {
  morning: [9 * 60, 12 * 60],
  afternoon: [12 * 60, 17 * 60],
  evening: [17 * 60, 20 * 60],
};

/** Duration in minutes: "30-minute", "1 hour", "an hour", "90 mins", "half an hour", "1.5h". */
export function resolveDuration(text: string): { minutes: number; tag: Tag } | null {
  const t = text.toLowerCase();
  if (/\bhalf an? hour\b/.test(t)) return { minutes: 30, tag: 'stated' };
  if (/\b(an|one) hour\b/.test(t)) return { minutes: 60, tag: 'stated' };
  if (/\bquick\b/.test(t) && !/\d/.test(t)) return { minutes: 15, tag: 'inferred' };
  const h = t.match(/\b(\d+(?:\.\d+)?)\s*-?\s*(hours?|hrs?|h)\b/);
  const m = t.match(/\b(\d+)\s*-?\s*(minutes?|mins?|m)\b/);
  let total = 0;
  if (h) total += Number(h[1]) * 60;
  if (m) total += Number(m[1]);
  if (total > 0) return { minutes: Math.round(total), tag: 'stated' };
  return null;
}

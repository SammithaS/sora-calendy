// Guardrail 4: every time, date and count in a model-written reply must come
// from this turn's tool results (or the user's own message).
import { formatInTimeZone } from 'date-fns-tz';

const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/g;
const LOCAL_RE = /\b\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})\b/g;
const TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])|\b(\d{1,2}):(\d{2})\b/gi;
const COUNT_RE = /\b(\d+)\s+(meetings?|events?|slots?|moves?|changes?|overlaps?)\b/gi;
const DAYNUM_RE = /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/gi;

export interface GroundingResult {
  ok: boolean;
  problems: string[];
}

function collect(value: unknown, out: string[], nums: Set<number>) {
  if (value == null) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (typeof value === 'number') { nums.add(value); return; }
  if (Array.isArray(value)) { nums.add(value.length); value.forEach((v) => collect(v, out, nums)); return; }
  if (typeof value === 'object') Object.values(value as object).forEach((v) => collect(v, out, nums));
}

/** Minutes-of-day values (in tz) that the facts contain. */
function allowedTimes(strings: string[], tz: string): Set<number> {
  const set = new Set<number>();
  for (const s of strings) {
    for (const m of s.matchAll(ISO_RE)) {
      const d = new Date(m[0]);
      if (!Number.isNaN(d.getTime())) {
        const [h, mi] = formatInTimeZone(d, tz, 'H:m').split(':').map(Number);
        set.add(h * 60 + mi);
      }
    }
    for (const m of s.matchAll(LOCAL_RE)) set.add(Number(m[1]) * 60 + Number(m[2]));
    for (const m of s.matchAll(TIME_RE)) {
      const t = parseTime(m);
      if (t != null) set.add(t);
    }
  }
  return set;
}

function parseTime(m: RegExpMatchArray): number | null {
  if (m[3]) {
    let h = Number(m[1]) % 12;
    if (/p/i.test(m[3])) h += 12;
    return h * 60 + Number(m[2] ?? 0);
  }
  if (m[4]) return Number(m[4]) * 60 + Number(m[5]);
  return null;
}

function allowedDays(strings: string[], tz: string): Set<number> {
  const set = new Set<number>();
  for (const s of strings) {
    for (const m of s.matchAll(ISO_RE)) set.add(Number(formatInTimeZone(new Date(m[0]), tz, 'd')));
    for (const m of s.matchAll(/\b\d{4}-\d{2}-(\d{2})(?=T|\b)/g)) set.add(Number(m[1]));
    for (const m of s.matchAll(DAYNUM_RE)) set.add(Number(m[1]));
  }
  return set;
}

export function checkGrounding(reply: string, facts: unknown[], userMessage: string, tz: string): GroundingResult {
  const strings: string[] = [userMessage];
  const nums = new Set<number>();
  collect(facts, strings, nums);
  const times = allowedTimes(strings, tz);
  const days = allowedDays(strings, tz);
  const problems: string[] = [];

  for (const m of reply.matchAll(TIME_RE)) {
    const t = parseTime(m);
    if (t == null) continue;
    // Bare "3:00" may be am or pm.
    const ok = times.has(t) || (!m[3] && (times.has((t + 12 * 60) % (24 * 60)) || times.has(t - 12 * 60)));
    if (!ok) problems.push(`time “${m[0].trim()}” is not in the calendar data`);
  }
  for (const m of reply.matchAll(COUNT_RE)) {
    const n = Number(m[1]);
    if (!nums.has(n) && !userMessage.includes(m[1])) problems.push(`count “${m[0]}” does not match the data`);
  }
  for (const m of reply.matchAll(DAYNUM_RE)) {
    if (!days.has(Number(m[1]))) problems.push(`date “${m[0]}” is not in the data`);
  }
  return { ok: problems.length === 0, problems };
}

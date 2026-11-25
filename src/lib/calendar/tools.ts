// Calendar tools. Pure functions over the store: they read, validate and
// build proposals. None of them writes to the calendar. Applying a proposal
// is done by Store.applyProposal(), reachable only from the Confirm button.
import type {
  Attendee, CalEvent, DayHealth, HealthFlag, Prefs, Proposal, ProposalItem, RippleReport, Slot, WeekHealth,
} from '../types';
import type { Store } from '../store';
import { MAX_BATCH, newId } from '../store';
import {
  addDaysKey, at, dateKey, durationMin, fmtClock, fmtDay, fmtTime, isWorkday, minutesOfDay, overlaps, weekStart,
} from '../time';
import { formatInTimeZone } from 'date-fns-tz';

// ───────────────────────────── reads ─────────────────────────────

export function listEvents(store: Store, start: string, end: string): CalEvent[] {
  return store
    .active()
    .filter((e) => overlaps(e.start, e.end, start, end))
    .sort((a, b) => a.start.localeCompare(b.start));
}

export function eventsOn(store: Store, date: string): CalEvent[] {
  const tz = store.tz;
  return listEvents(store, at(date, 0, tz).toISOString(), at(addDaysKey(date, 1), 0, tz).toISOString());
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9: ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Find events by a loose title/attendee query. Upcoming events (from `from`)
 * rank first; within that, closest in time first.
 */
export function findEvents(store: Store, query: string, opts: { from?: string; date?: string } = {}): CalEvent[] {
  const q = norm(query).replace(/\b(my|the|meeting|event|call)\b/g, '').trim();
  if (!q) return [];
  const words = q.split(' ').filter(Boolean);
  const from = opts.from ?? new Date().toISOString();
  let pool = store.active();
  if (opts.date) pool = eventsOn(store, opts.date);
  const scored = pool
    .map((e) => {
      const hay = norm(`${e.title} ${e.attendees.map((a) => a.name).join(' ')}`);
      const hits = words.filter((w) => hay.includes(w)).length;
      return { e, hits };
    })
    .filter((x) => x.hits === words.length)
    .sort((a, b) => {
      const au = a.e.end >= from ? 0 : 1;
      const bu = b.e.end >= from ? 0 : 1;
      if (au !== bu) return au - bu;
      return Math.abs(new Date(a.e.start).getTime() - new Date(from).getTime()) -
        Math.abs(new Date(b.e.start).getTime() - new Date(from).getTime());
    });
  return scored.map((x) => x.e);
}

export function checkConflicts(store: Store, start: string, end: string, excludeIds: string[] = []): CalEvent[] {
  return listEvents(store, start, end).filter((e) => !e.allDay && !excludeIds.includes(e.id));
}

/** Free intervals (minutes of day) inside working hours on a date. */
export function freeIntervals(
  events: CalEvent[], date: string, prefs: Prefs, opts: { notBefore?: Date } = {},
): { start: number; end: number }[] {
  const tz = prefs.timezone;
  let cursor = prefs.workStart * 60;
  const endOfWork = prefs.workEnd * 60;
  if (opts.notBefore && dateKey(opts.notBefore, tz) === date) {
    const m = minutesOfDay(opts.notBefore, tz);
    cursor = Math.max(cursor, Math.ceil(m / 15) * 15);
  }
  const dayStart = at(date, 0, tz).toISOString();
  const dayEnd = at(addDaysKey(date, 1), 0, tz).toISOString();
  const busy = events
    .filter((e) => e.status !== 'cancelled' && !e.allDay && overlaps(e.start, e.end, dayStart, dayEnd))
    .map((e) => ({
      s: e.start < dayStart ? 0 : minutesOfDay(e.start, tz),
      e: e.end >= dayEnd ? 24 * 60 : minutesOfDay(e.end, tz),
    }))
    .sort((a, b) => a.s - b.s);
  const out: { start: number; end: number }[] = [];
  for (const b of busy) {
    if (b.s > cursor) out.push({ start: cursor, end: Math.min(b.s, endOfWork) });
    cursor = Math.max(cursor, b.e);
    if (cursor >= endOfWork) break;
  }
  if (cursor < endOfWork) out.push({ start: cursor, end: endOfWork });
  return out.filter((i) => i.end - i.start > 0);
}

export interface SlotQuery {
  fromDate: string;
  toDate: string;
  durationMin: number;
  now?: Date;
  step?: number;
  excludeIds?: string[];
}

/** All candidate slots of the given length inside working hours, in the user's time zone. */
export function findFreeSlots(store: Store, q: SlotQuery): Slot[] {
  const prefs = store.state.prefs;
  const tz = prefs.timezone;
  const step = q.step ?? 30;
  const events = store.active().filter((e) => !(q.excludeIds ?? []).includes(e.id));
  const out: Slot[] = [];
  for (let d = q.fromDate; d <= q.toDate; d = addDaysKey(d, 1)) {
    if (!isWorkday(d)) continue;
    for (const iv of freeIntervals(events, d, prefs, { notBefore: q.now })) {
      // Align to the step grid.
      let s = Math.ceil(iv.start / step) * step;
      if (iv.start % 15 === 0 && iv.start % step !== 0 && iv.end - iv.start >= q.durationMin) s = iv.start;
      for (; s + q.durationMin <= iv.end; s += step) {
        out.push({ start: at(d, s, tz).toISOString(), end: at(d, s + q.durationMin, tz).toISOString() });
      }
    }
  }
  return out;
}

// ───────────────────────────── ranking ─────────────────────────────

export interface RankContext {
  /** Requested start, if the user asked for a specific time. */
  target?: string;
  attendees?: Attendee[];
  title?: string;
}

/** Score slots on a few simple, explainable factors and attach a one-line reason. */
export function rankSlots(store: Store, slots: Slot[], ctx: RankContext = {}, limit = 3): Slot[] {
  const prefs = store.state.prefs;
  const tz = prefs.timezone;
  const w = prefs.weights;
  const events = store.active();
  const scored = slots.map((slot) => {
    const reasons: { text: string; v: number }[] = [];
    const m = minutesOfDay(slot.start, tz);
    const mEnd = minutesOfDay(slot.end, tz);
    const date = dateKey(slot.start, tz);
    const dayEvents = events.filter((e) => dateKey(e.start, tz) === date);
    let score = 0;

    if (ctx.target) {
      const dist = Math.abs(new Date(slot.start).getTime() - new Date(ctx.target).getTime()) / 3600000;
      const v = 3 - Math.min(dist, 24) * 0.6;
      score += v;
      if (dist <= 1.01) reasons.push({ text: 'closest to the time you asked for', v: v * 0.5 });
    } else {
      const dayIdx = (new Date(slot.start).getTime() - Date.now()) / 86400000;
      score -= w.soon * Math.max(0, dayIdx) * 0.3;
    }

    if (m >= 12 * 60) {
      score += w.afternoon;
      const morningFree = freeIntervals(events, date, prefs).some((iv) => iv.start < 12 * 60 && iv.end - iv.start >= 60);
      if (morningFree) {
        score += 0.6;
        reasons.push({ text: 'keeps your morning free', v: 0.6 + w.afternoon });
      }
      if (w.afternoon > 0.4) reasons.push({ text: 'you usually pick afternoons', v: w.afternoon });
    } else {
      score += w.morning;
      if (w.morning > 0.4) reasons.push({ text: 'you usually pick mornings', v: w.morning });
    }
    if (m < w.earliestHour * 60) score -= 5;

    const before = dayEvents.find((e) => !e.allDay && e.kind !== 'focus' && minutesOfDay(e.end, tz) === m);
    const after = dayEvents.find((e) => !e.allDay && e.kind !== 'focus' && minutesOfDay(e.start, tz) === mEnd);
    if (before || after) {
      score += 0.5 * w.cluster;
      reasons.push({
        text: before ? `right after ${before.title}, so your free time stays in one piece` : `right before ${after!.title}, so your free time stays in one piece`,
        v: 0.5 * w.cluster,
      });
    }

    // Penalise slots that break the day's longest free stretch.
    const freeBefore = longestFree(events, date, prefs);
    const fake: CalEvent = { id: '_', title: '_', start: slot.start, end: slot.end, attendees: [], organizerSelf: true, source: 'assistant' };
    const freeAfter = longestFree([...events, fake], date, prefs);
    // Penalise slots that create a long back-to-back run (3+ meetings or 2.5h+).
    const run = dayHealth([...events, fake], date, prefs).allRuns.find((r) => r.start <= slot.start && r.end >= slot.end);
    if (run && (run.count >= 3 || durationMin(run.start, run.end) >= 150)) score -= 1.0;
    if (freeBefore >= 120 && freeAfter < 120) {
      score -= 1.2 * w.protectFocus;
    } else if (freeBefore >= 90) {
      reasons.push({ text: `leaves your ${fmtMins(freeAfter)} free block intact`, v: 0.3 });
    }
    if (dayEvents.some((e) => e.kind === 'focus' && overlaps(e.start, e.end, slot.start, slot.end))) score -= 3;

    // Attendee working hours (time-zone fairness).
    const outside = (ctx.attendees ?? []).filter((a) => a.tz && !inWorkingHours(slot.start, a.tz));
    score -= outside.length * 1.5;
    if ((ctx.attendees ?? []).some((a) => a.tz && a.tz !== tz) && outside.length === 0) {
      reasons.push({ text: 'inside working hours for everyone', v: 0.9 });
    }

    reasons.sort((a, b) => b.v - a.v);
    const reason = reasons.slice(0, 2).map((r) => r.text).join(', and ') || 'open slot';
    return { ...slot, score: Math.round(score * 100) / 100, reason };
  });
  return scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.start.localeCompare(b.start)).slice(0, limit);
}

/** Learn from the slot the user picked among the ranked options. */
export function learnFromPick(store: Store, picked: Slot, offered: Slot[]) {
  const tz = store.tz;
  const prefs = store.state.prefs;
  const w = { ...prefs.weights };
  const pm = minutesOfDay(picked.start, tz) >= 12 * 60;
  const offeredOther = offered.some((s) => (minutesOfDay(s.start, tz) >= 12 * 60) !== pm);
  if (offeredOther) {
    if (pm) { w.afternoon = round(w.afternoon + 0.3); w.morning = round(w.morning - 0.15); }
    else { w.morning = round(w.morning + 0.3); w.afternoon = round(w.afternoon - 0.15); }
  }
  const learned: string[] = [];
  if (w.afternoon >= 0.5) learned.push('Prefers afternoon slots');
  if (w.morning >= 0.5) learned.push('Prefers morning slots');
  if (w.earliestHour > prefs.workStart) learned.push(`Never before ${w.earliestHour}:00`);
  store.set({ prefs: { ...prefs, weights: w, learned } });
}

const round = (n: number) => Math.round(n * 100) / 100;

export function inWorkingHours(instant: string, tz: string, startH = 9, endH = 18): boolean {
  const m = minutesOfDay(instant, tz);
  const wd = new Date(`${dateKey(instant, tz)}T12:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && m >= startH * 60 && m < endH * 60;
}

export function attendeeLocalTimes(slotStart: string, attendees: Attendee[], userTz: string) {
  return attendees
    .filter((a) => a.tz && a.tz !== userTz)
    .map((a) => ({
      name: a.name,
      tz: a.tz!,
      local: `${formatInTimeZone(new Date(slotStart), a.tz!, 'EEE h:mm a')} (${cityOf(a.tz!)})`,
      inHours: inWorkingHours(slotStart, a.tz!),
    }));
}

export function cityOf(tz: string) {
  return tz.split('/').pop()!.replace(/_/g, ' ');
}

function fmtMins(m: number) {
  if (m % 60 === 0) return `${m / 60}-hour`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ───────────────────────────── health ─────────────────────────────

function longestFree(events: CalEvent[], date: string, prefs: Prefs): number {
  return Math.max(0, ...freeIntervals(events, date, prefs).map((i) => i.end - i.start));
}

export function dayHealth(events: CalEvent[], date: string, prefs: Prefs): DayHealth {
  const tz = prefs.timezone;
  const day = events
    .filter((e) => e.status !== 'cancelled' && !e.allDay && dateKey(e.start, tz) === date)
    .sort((a, b) => a.start.localeCompare(b.start));
  const meetings = day.filter((e) => e.kind !== 'focus');
  const meetingMinutes = mergedMinutes(meetings);
  // Back-to-back runs: 3+ meetings or 2.5h+ with gaps under 10 minutes.
  const runs: DayHealth['backToBack'] = [];
  const allRuns: DayHealth['backToBack'] = [];
  let run: CalEvent[] = [];
  const flush = () => {
    if (run.length >= 2) {
      const start = run[0].start;
      const end = run.reduce((m, e) => (e.end > m ? e.end : m), run[0].end);
      allRuns.push({ start, end, count: run.length });
      if (run.length >= 3 || durationMin(start, end) >= 150) runs.push({ start, end, count: run.length });
    }
    run = [];
  };
  for (const e of meetings) {
    const last = run[run.length - 1];
    const lastEnd = run.reduce((m, x) => (x.end > m ? x.end : m), last?.end ?? '');
    if (last && (new Date(e.start).getTime() - new Date(lastEnd).getTime()) / 60000 < 10) run.push(e);
    else { flush(); run = [e]; }
  }
  flush();
  const overlapsList: [CalEvent, CalEvent][] = [];
  for (let i = 0; i < day.length; i++)
    for (let j = i + 1; j < day.length; j++)
      if (overlaps(day[i].start, day[i].end, day[j].start, day[j].end)) overlapsList.push([day[i], day[j]]);
  return {
    date,
    meetingHours: meetingMinutes / 60,
    meetingCount: meetings.length,
    backToBack: runs,
    allRuns,
    longestFree: longestFree(events, date, prefs),
    focusMinutes: day.filter((e) => e.kind === 'focus').reduce((s, e) => s + durationMin(e.start, e.end), 0),
    overlaps: overlapsList,
  };
}

function mergedMinutes(evts: CalEvent[]): number {
  const iv = evts.map((e) => [new Date(e.start).getTime(), new Date(e.end).getTime()]).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: number[] | null = null;
  for (const x of iv) {
    if (!cur || x[0] > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [...x]; }
    else cur[1] = Math.max(cur[1], x[1]);
  }
  if (cur) total += cur[1] - cur[0];
  return total / 60000;
}

/** Meeting hours in the Mon–Sun week containing date (user tz). */
export function weekMeetingHours(events: CalEvent[], date: string, prefs: Prefs): number {
  const mon = weekStart(date);
  let h = 0;
  for (let i = 0; i < 7; i++) h += dayHealth(events, addDaysKey(mon, i), prefs).meetingHours;
  return Math.round(h * 100) / 100;
}

export function weekHealth(store: Store, fromDate: string, days = 7): WeekHealth {
  const prefs = store.state.prefs;
  const events = store.active();
  const out: DayHealth[] = [];
  const flags: HealthFlag[] = [];
  for (let i = 0; i < days; i++) {
    const d = addDaysKey(fromDate, i);
    if (!isWorkday(d)) continue;
    const h = dayHealth(events, d, prefs);
    out.push(h);
    const label = fmtDay(d).split(' ')[0];
    for (const [a, b] of h.overlaps) {
      flags.push({ id: `ov-${d}-${a.id}-${b.id}`, date: d, severity: 'warn', fix: 'resolveOverlap',
        text: `${label}: ${b.title} overlaps ${a.title} at ${fmtTime(b.start, prefs.timezone)}` });
    }
    const longRun = h.backToBack.find((r) => durationMin(r.start, r.end) >= 180);
    if (longRun && h.focusMinutes === 0) {
      flags.push({ id: `b2b-${d}`, date: d, severity: 'warn', fix: 'focus',
        text: `${label}: ${fmtHM(durationMin(longRun.start, longRun.end))} back-to-back, no focus time` });
    } else if (h.meetingHours >= 6) {
      flags.push({ id: `load-${d}`, date: d, severity: 'warn', fix: 'spread',
        text: `${label}: ${Math.round(h.meetingHours * 10) / 10} meeting hours` });
    } else if (h.focusMinutes === 0 && h.longestFree >= 90) {
      flags.push({ id: `focus-${d}`, date: d, severity: 'info', fix: 'focus',
        text: `${label}: no focus time booked (${fmtHM(h.longestFree)} free)` });
    }
  }
  return { days: out, totalMeetingHours: Math.round(out.reduce((s, d) => s + d.meetingHours, 0) * 10) / 10, flags };
}

export function fmtHM(min: number) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h} ${h === 1 ? 'hour' : 'hours'}`;
}

// ───────────────────────────── day brief ─────────────────────────────

export interface DayBrief {
  date: string;
  isToday: boolean;
  events: CalEvent[];
  meetingCount: number;
  meetingHours: number;
  next?: CalEvent;
  minutesToNext?: number;
  past: CalEvent[];
  free: { start: string; end: string }[];
  focusMinutes: number;
  overlaps: [CalEvent, CalEvent][];
  backToBack: { start: string; end: string; count: number }[];
}

export function dayBrief(store: Store, date: string, now = new Date()): DayBrief {
  const prefs = store.state.prefs;
  const tz = prefs.timezone;
  const events = eventsOn(store, date);
  const h = dayHealth(store.active(), date, prefs);
  const isToday = date === dateKey(now, tz);
  const nowIso = now.toISOString();
  const next = isToday ? events.find((e) => e.start > nowIso && !e.allDay && e.kind !== 'focus') : undefined;
  const free = freeIntervals(store.active(), date, prefs, { notBefore: isToday ? now : undefined })
    .filter((i) => i.end - i.start >= 30)
    .map((i) => ({ start: at(date, i.start, tz).toISOString(), end: at(date, i.end, tz).toISOString() }));
  return {
    date,
    isToday,
    events,
    meetingCount: h.meetingCount,
    meetingHours: h.meetingHours,
    next,
    minutesToNext: next ? Math.round((new Date(next.start).getTime() - now.getTime()) / 60000) : undefined,
    past: isToday ? events.filter((e) => e.end <= nowIso) : [],
    free,
    focusMinutes: h.focusMinutes,
    overlaps: h.overlaps,
    backToBack: h.backToBack,
  };
}

export interface ChangeNote { kind: 'moved' | 'cancelled' | 'added'; event: CalEvent; from?: string; text: string }

/** Events added, moved or cancelled by others since the last visit. */
export function recentChanges(store: Store): ChangeNote[] {
  const tz = store.tz;
  const snap = store.state.snapshot;
  const out: ChangeNote[] = [];
  for (const e of store.state.events) {
    if (e.source === 'assistant') continue; // our own changes are not news
    const prev = snap[e.id];
    if (!prev) {
      if (Object.keys(snap).length) out.push({ kind: 'added', event: e, text: `${e.title} was added (${fmtDay(dateKey(e.start, tz))} ${fmtTime(e.start, tz)})` });
      continue;
    }
    if (e.status === 'cancelled' && prev.status !== 'cancelled') {
      out.push({ kind: 'cancelled', event: e, text: `${e.title} was cancelled` });
    } else if (e.status !== 'cancelled' && prev.start !== e.start) {
      const who = e.organizerSelf ? 'Someone' : (e.organizer ?? 'The organizer').split(' ')[0];
      out.push({ kind: 'moved', event: e, from: prev.start, text: `${who} moved ${e.title} from ${fmtTime(prev.start, tz)} to ${fmtTime(e.start, tz)}` });
    }
  }
  return out;
}

// ───────────────────────────── proposals ─────────────────────────────

export interface CreateArgs {
  title: string;
  start: string;
  end: string;
  attendees?: Attendee[];
  kind?: 'meeting' | 'focus';
  description?: string;
}

function validateWindow(store: Store, start: string, end: string, now = new Date()): string[] {
  const tz = store.tz;
  const prefs = store.state.prefs;
  const w: string[] = [];
  if (!(new Date(end) > new Date(start))) throw new Error('The end time must be after the start time.');
  if (Number.isNaN(new Date(start).getTime())) throw new Error('Invalid start time.');
  if (new Date(start) < now) w.push('This time is in the past — confirm only if that is intended.');
  if (new Date(start).getTime() - now.getTime() > 365 * 86400000) w.push('This is more than a year away — please double-check the date.');
  const sm = minutesOfDay(start, tz);
  const em = minutesOfDay(end, tz);
  const date = dateKey(start, tz);
  if (!isWorkday(date)) w.push(`${fmtDay(date)} is a weekend.`);
  if (sm < prefs.workStart * 60 || em > prefs.workEnd * 60 || dateKey(end, tz) !== date) {
    w.push(`Outside your working hours (${prefs.workStart}:00–${prefs.workEnd}:00 ${tz === 'Asia/Kolkata' ? 'IST' : tz}).`);
  }
  return w;
}

function makeEvent(args: CreateArgs): CalEvent {
  return {
    id: newId('evt'),
    title: args.title.trim() || 'New meeting',
    start: args.start,
    end: args.end,
    attendees: args.attendees ?? [],
    organizerSelf: true,
    source: 'assistant',
    kind: args.kind ?? 'meeting',
    description: args.description,
    status: 'confirmed',
  };
}

export function buildCreateItem(store: Store, args: CreateArgs, now = new Date()): ProposalItem {
  const warnings = validateWindow(store, args.start, args.end, now);
  const after = makeEvent(args);
  return { kind: 'create', after, conflicts: checkConflicts(store, args.start, args.end), warnings };
}

export function buildMoveItem(store: Store, eventId: string, start: string, end: string, now = new Date()): ProposalItem {
  const ev = store.getEvent(eventId);
  if (!ev) throw new Error(`No event with id ${eventId}.`);
  if (ev.allDay) throw new Error('Move all-day events in Google Calendar.');
  const warnings = validateWindow(store, start, end, now);
  if (!ev.organizerSelf) {
    warnings.push(`You're not the organizer (${ev.organizer ?? 'someone else'} is). Moving it changes only your copy — consider asking them to move it instead.`);
  }
  return {
    kind: 'move',
    eventId,
    before: ev,
    after: { ...ev, start, end, source: ev.source === 'sample' ? 'sample' : ev.source },
    conflicts: checkConflicts(store, start, end, [eventId]),
    warnings,
  };
}

export function buildDeleteItem(store: Store, eventId: string): ProposalItem {
  const ev = store.getEvent(eventId);
  if (!ev) throw new Error(`No event with id ${eventId}.`);
  const warnings = [`Delete “${ev.title}, ${fmtDay(dateKey(ev.start, store.tz))} ${fmtClock(ev.start, store.tz)}”? This removes it from your calendar.`];
  if (!ev.organizerSelf) warnings.push(`You're not the organizer, so this only removes it for you.`);
  return { kind: 'delete', eventId, before: ev, conflicts: [], warnings };
}

export function makeProposal(store: Store, title: string, items: ProposalItem[], opts: { fromEventContent?: boolean } = {}): Proposal {
  if (items.length > MAX_BATCH) {
    throw new Error(`That would change ${items.length} events; the limit for one batch is ${MAX_BATCH}. Narrow the request (for example, one day at a time).`);
  }
  const p: Proposal = { id: newId('prop'), title, items, status: 'pending', fromEventContent: opts.fromEventContent };
  p.ripple = rippleCheck(store, p);
  return store.addProposal(p);
}

export function proposeCreate(store: Store, args: CreateArgs, now = new Date()) {
  return makeProposal(store, `Create ${args.title}`, [buildCreateItem(store, args, now)]);
}

export function proposeMove(store: Store, eventId: string, start: string, end: string, now = new Date()) {
  const ev = store.getEvent(eventId);
  return makeProposal(store, `Move ${ev?.title ?? 'event'}`, [buildMoveItem(store, eventId, start, end, now)]);
}

export function proposeDelete(store: Store, eventId: string) {
  const ev = store.getEvent(eventId);
  return makeProposal(store, `Delete ${ev?.title ?? 'event'}`, [buildDeleteItem(store, eventId)]);
}

/** Find the longest free stretches on each date and propose focus blocks there. */
export function proposeFocusBlocks(store: Store, dates: string[], minutes: number, now = new Date()) {
  const prefs = store.state.prefs;
  const tz = prefs.timezone;
  const items: ProposalItem[] = [];
  const skipped: string[] = [];
  for (const d of dates) {
    const events = store.active();
    const ivs = freeIntervals(events, d, prefs, { notBefore: now }).sort((a, b) => b.end - b.start - (a.end - a.start));
    const best = ivs[0];
    if (!best || best.end - best.start < Math.min(minutes, 60)) { skipped.push(fmtDay(d)); continue; }
    const len = Math.min(minutes, best.end - best.start);
    items.push(buildCreateItem(store, {
      title: 'Focus time', kind: 'focus',
      start: at(d, best.start, tz).toISOString(), end: at(d, best.start + len, tz).toISOString(),
    }, now));
  }
  const p = makeProposal(store, `Block ${fmtHM(minutes)} of focus time`, items);
  return { proposal: p, skipped };
}

export interface BatchMove { eventId: string; start: string; end: string }

export function proposeBatch(store: Store, title: string, moves: BatchMove[], now = new Date()) {
  return makeProposal(store, title, moves.map((m) => buildMoveItem(store, m.eventId, m.start, m.end, now)));
}

/**
 * "Clear my Friday afternoon": move each meeting in the window to the
 * best free slot of the same length on the following workdays.
 */
export function proposeClear(store: Store, date: string, fromMin: number, toMin: number, now = new Date()) {
  const tz = store.tz;
  const targets = eventsOn(store, date).filter((e) => {
    const m = minutesOfDay(e.start, tz);
    return m >= fromMin && m < toMin && !e.allDay && e.kind !== 'focus';
  });
  if (targets.length === 0) return null;
  const moved: string[] = targets.map((t) => t.id);
  const placed: CalEvent[] = [];
  const moves: BatchMove[] = [];
  for (const t of targets) {
    const dur = durationMin(t.start, t.end);
    const tmp = new (store.constructor as typeof Store)({ ...store.state, events: [...store.state.events.filter((e) => !moved.includes(e.id)), ...placed] });
    const slots = findFreeSlots(tmp, { fromDate: addDaysKey(date, 1), toDate: addDaysKey(date, 7), durationMin: dur, now, excludeIds: moved });
    const best = rankSlots(tmp, slots, { attendees: t.attendees }, 1)[0];
    if (!best) continue;
    moves.push({ eventId: t.id, start: best.start, end: best.end });
    placed.push({ ...t, id: `${t.id}-placed`, start: best.start, end: best.end });
  }
  const label = fmtDay(date).split(' ')[0];
  return proposeBatch(store, `Clear ${label} afternoon`, moves, now);
}

// ───────────────────────────── ripple ─────────────────────────────

/** Week health before vs after a proposal: the knock-on effects, budget and attendee times. */
export function rippleCheck(store: Store, p: Pick<Proposal, 'items'>): RippleReport {
  const prefs = store.state.prefs;
  const tz = prefs.timezone;
  const before = store.active();
  let after = [...before];
  for (const it of p.items) {
    if (it.eventId) after = after.filter((e) => e.id !== it.eventId);
    if (it.after) after.push(it.after);
  }
  const dates = new Set<string>();
  for (const it of p.items) {
    if (it.before) dates.add(dateKey(it.before.start, tz));
    if (it.after) dates.add(dateKey(it.after.start, tz));
  }
  const messages: string[] = [];
  for (const d of [...dates].sort()) {
    const hb = dayHealth(before, d, prefs);
    const ha = dayHealth(after, d, prefs);
    const label = fmtDay(d).split(' ')[0];
    // New or longer back-to-back runs.
    for (const r of ha.allRuns.filter((x) => durationMin(x.start, x.end) >= 90)) {
      const prev = hb.allRuns.find((x) => overlaps(x.start, x.end, r.start, r.end));
      if (!prev || durationMin(r.start, r.end) > durationMin(prev.start, prev.end)) {
        messages.push(`This makes ${fmtClock(r.start, tz)}–${fmtTime(r.end, tz)} back-to-back (${r.count} meetings) on ${label}.`);
      }
    }
    if (hb.longestFree >= 120 && ha.longestFree < 120) {
      messages.push(`This removes your only ${fmtHM(Math.floor(hb.longestFree / 60) * 60)} free stretch on ${label}.`);
    }
    const focusAfter = after.filter((e) => e.kind === 'focus' && dateKey(e.start, tz) === d);
    const touchedFocus = p.items.some((it) => it.after && focusAfter.some((f) => f.id !== it.after!.id && overlaps(f.start, f.end, it.after!.start, it.after!.end)));
    if (touchedFocus) messages.push(`This overlaps your focus block on ${label}.`);
    else if (focusAfter.length && p.items.some((it) => it.after?.kind !== 'focus')) {
      const f = focusAfter[0];
      messages.push(`Keeps your ${fmtClock(f.start, tz)}–${fmtTime(f.end, tz)} focus block on ${label}.`);
    }
    const newOverlaps = ha.overlaps.filter(([a, b]) => !hb.overlaps.some(([x, y]) => x.id === a.id && y.id === b.id));
    for (const [a, b] of newOverlaps) messages.push(`Creates an overlap between ${a.title} and ${b.title}.`);
  }

  // Meeting budget for the week of the (first) affected date.
  const anyDate = [...dates][0];
  let budget: RippleReport['budget'];
  if (anyDate) {
    const hBefore = weekMeetingHours(before, anyDate, prefs);
    const hAfter = weekMeetingHours(after, anyDate, prefs);
    const limit = prefs.meetingBudgetHours;
    const over = hAfter > limit && hAfter > hBefore;
    const tradeoffs: string[] = [];
    if (over) {
      const mon = weekStart(anyDate);
      const weekEvents = after.filter((e) => !e.allDay && e.kind !== 'focus' && dateKey(e.start, tz) >= mon && dateKey(e.start, tz) <= addDaysKey(mon, 6) && e.start > new Date().toISOString());
      const optional = weekEvents.find((e) => e.optional);
      if (optional) tradeoffs.push(`Decline the optional ${optional.title} (${fmtDay(dateKey(optional.start, tz)).split(' ')[0]} ${fmtTime(optional.start, tz)})`);
      const longest = weekEvents.filter((e) => e.organizerSelf && durationMin(e.start, e.end) >= 60).sort((a, b) => durationMin(b.start, b.end) - durationMin(a.start, a.end))[0];
      if (longest) tradeoffs.push(`Shorten ${longest.title} to ${durationMin(longest.start, longest.end) / 2} minutes`);
    }
    budget = { before: hBefore, after: hAfter, limit, over, tradeoffs };
    if (over) messages.push(`This puts you at ${round1(hAfter)} meeting hours this week, over your ${limit}-hour budget.`);
  }

  // Attendee local times.
  const created = p.items.find((it) => it.after && it.after.attendees.length);
  const attendeeTimes = created ? attendeeLocalTimes(created.after!.start, created.after!.attendees, tz) : undefined;
  for (const a of attendeeTimes ?? []) {
    if (!a.inHours) messages.push(`This lands at ${a.local.split(' (')[0].replace(/^\w+ /, '')} for ${a.name.split(' ')[0]} in ${cityOf(a.tz)}.`);
  }
  return { messages, budget, attendeeTimes };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// ───────────────────────────── one-click fixes ─────────────────────────────

/** Turn a week-health flag into a concrete proposal (still needs confirmation). */
export function proposeFix(store: Store, flag: HealthFlag, now = new Date()): Proposal | null {
  const prefs = store.state.prefs;
  const tz = prefs.timezone;
  if (flag.fix === 'focus') {
    const { proposal } = proposeFocusBlocks(store, [flag.date], 120, now);
    return proposal.items.length ? proposal : null;
  }
  const h = dayHealth(store.active(), flag.date, prefs);
  if (flag.fix === 'resolveOverlap') {
    const pair = h.overlaps[0];
    if (!pair) return null;
    // Move the one that is easier to move: prefer the one the user organises, else the later one.
    const [a, b] = pair;
    const ev = a.organizerSelf && !b.organizerSelf ? a : b;
    const dur = durationMin(ev.start, ev.end);
    let slots = findFreeSlots(store, { fromDate: flag.date, toDate: flag.date, durationMin: dur, now, excludeIds: [ev.id] });
    if (!slots.length) slots = findFreeSlots(store, { fromDate: addDaysKey(flag.date, 1), toDate: addDaysKey(flag.date, 3), durationMin: dur, now, excludeIds: [ev.id] });
    const best = rankSlots(store, slots, { target: ev.start, attendees: ev.attendees }, 1)[0];
    return best ? proposeMove(store, ev.id, best.start, best.end, now) : null;
  }
  // spread: move one movable meeting to the lightest following day.
  const movable = store.active()
    .filter((e) => dateKey(e.start, tz) === flag.date && !e.allDay && e.kind !== 'focus' && e.organizerSelf && e.start > now.toISOString())
    .sort((x, y) => durationMin(x.start, x.end) - durationMin(y.start, y.end))[0];
  if (!movable) return null;
  const dur = durationMin(movable.start, movable.end);
  const slots = findFreeSlots(store, { fromDate: addDaysKey(flag.date, 1), toDate: addDaysKey(flag.date, 5), durationMin: dur, now });
  const best = rankSlots(store, slots, { attendees: movable.attendees }, 1)[0];
  return best ? proposeMove(store, movable.id, best.start, best.end, now) : null;
}

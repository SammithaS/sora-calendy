// Offline, rule-based assistant. Used in sample mode when no Gemini key is
// set, and as the deterministic fallback when the model fails. Every reply is
// built from tool results, so it is grounded by construction.
import type { Attendee, CalEvent, Slot } from '../types';
import type { Store } from '../store';
import {
  attendeeLocalTimes, checkConflicts, dayBrief, eventsOn, findEvents, findFreeSlots, fmtHM, proposeClear,
  proposeCreate, proposeDelete, proposeFocusBlocks, proposeMove, proposeBatch, rankSlots, recentChanges,
  rippleCheck, weekHealth, cityOf, type DayBrief, type ChangeNote,
} from '../calendar/tools';
import { CONTACTS } from '../seed';
import {
  addDaysKey, at, dateKey, durationMin, fmtClock, fmtDay, fmtDayLong, fmtTime, isWorkday, minutesOfDay, nextWorkday,
  tzAbbrev, weekStart,
} from '../time';
import { PART_WINDOWS, resolveDate, resolveDayPart, resolveDuration, resolveTime, type Tag } from './resolve';
import type { AssistantReply, Card, Field } from './reply';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

export interface Session {
  lastEventId?: string;
}

interface Ctx {
  store: Store;
  now: Date;
  tz: string;
  session: Session;
}

const reply = (text: string, cards: Card[] = [], facts: unknown[] = []): AssistantReply => ({
  text, cards, scope: 'in_scope', engine: 'local', grounded: true, facts,
});

// ───────────────────────── shared builders ─────────────────────────

export function briefText(b: DayBrief, changes: ChangeNote[], tz: string, now: Date): string {
  const lines: string[] = [];
  const dayLabel = b.isToday ? `Today, ${fmtDay(b.date)}` : fmtDayLong(b.date);
  if (b.events.length === 0) return `**${dayLabel}: nothing on your calendar.** You're completely free.`;
  lines.push(`**${dayLabel}: ${b.meetingCount} ${b.meetingCount === 1 ? 'meeting' : 'meetings'}, about ${fmtHM(Math.round(b.meetingHours * 60))}.**`);
  if (b.isToday && b.past.length) lines.push(`- Done so far: ${b.past.map((e) => e.title).join(', ')}`);
  const nowIso = now.toISOString();
  const current = b.isToday ? b.events.filter((e) => !e.allDay && e.start <= nowIso && e.end > nowIso) : [];
  for (const e of current) lines.push(`- Now: ${e.title} (until ${fmtClock(e.end, tz)})`);
  if (b.next) lines.push(`- ${b.past.length || current.length ? 'Next' : 'First up'}: ${b.next.title} at ${fmtClock(b.next.start, tz)} (in ${fmtHM(b.minutesToNext!)})`);
  const shown = b.events.filter((e) => e.end > nowIso || !b.isToday).filter((e) => e.id !== b.next?.id && !current.includes(e));
  const b2b = new Set<string>();
  for (const r of b.backToBack) for (const e of b.events) if (e.start >= r.start && e.end <= r.end) b2b.add(e.id);
  for (const e of shown) {
    const notes: string[] = [];
    if (e.kind === 'focus') notes.push('Focus time');
    if (e.external) notes.push(`External, ${e.attendees.length} ${e.attendees.length === 1 ? 'attendee' : 'attendees'}`);
    if (b2b.has(e.id)) notes.push('Back-to-back');
    if (e.optional) notes.push('Optional');
    const time = e.allDay ? 'All day' : `${fmtClock(e.start, tz)}–${fmtClock(e.end, tz)}`;
    lines.push(`- ${time} ${e.title}${notes.length ? `. *${notes.join(' · ')}*` : ''}`);
  }
  for (const [a, c] of b.overlaps) lines.push(`- ⚠ ${fmtClock(c.start, tz)} ${c.title} overlaps ${a.title}`);
  const free = b.free.map((f) => `${fmtClock(f.start, tz)}–${fmtClock(f.end, tz)}`).join(' and ');
  lines.push('');
  lines.push(`**Free:** ${free || 'no gaps of 30+ minutes'} · **Focus time:** ${b.focusMinutes ? fmtHM(b.focusMinutes) : 'none'}`);
  const todayChanges = changes.filter((c) => dateKey(c.event.start, tz) === b.date);
  if (todayChanges.length) lines.push(`**Changed since your last visit:** ${todayChanges.map((c) => c.text).join('; ')}.`);
  if (b.overlaps.length) lines.push(`\n*Want me to fix the ${fmtClock(b.overlaps[0][1].start, tz)} overlap?*`);
  else if (!b.focusMinutes && b.free.some((f) => durationMin(f.start, f.end) >= 60)) {
    const f = b.free.find((x) => durationMin(x.start, x.end) >= 60)!;
    lines.push(`\n*Want me to block ${fmtClock(f.start, tz)}–${fmtClock(f.end, tz)} for focus?*`);
  }
  return lines.join('\n');
}

export function slotsCard(
  store: Store,
  args: { mode: 'create' | 'move'; title: string; durationMin: number; attendees: Attendee[]; eventId?: string; slots: Slot[]; conflicts: CalEvent[]; note?: string },
): Card {
  const tz = store.tz;
  const ev = args.eventId ? store.getEvent(args.eventId) : undefined;
  return {
    type: 'slots',
    ...args,
    slots: args.slots.map((s) => {
      const items = args.mode === 'move' && ev
        ? [{ kind: 'move' as const, eventId: ev.id, before: ev, after: { ...ev, start: s.start, end: s.end }, conflicts: [], warnings: [] }]
        : [{ kind: 'create' as const, after: { id: '_preview', title: args.title, start: s.start, end: s.end, attendees: args.attendees, organizerSelf: true, source: 'assistant' as const }, conflicts: [], warnings: [] }];
      const r = rippleCheck(store, { items });
      return {
        ...s,
        ripple: r.messages[0],
        attendeeTimes: attendeeLocalTimes(s.start, args.attendees, tz).map((a) => ({ name: a.name, local: a.local, inHours: a.inHours })),
      };
    }),
  };
}

function interp(intent: string, fields: Field[]): Card {
  return { type: 'interpretation', intent, fields };
}

// ───────────────────────── parsing helpers ─────────────────────────

function knownPeople(store: Store): Attendee[] {
  const map = new Map<string, Attendee>();
  for (const c of CONTACTS) map.set(c.name, c);
  for (const e of store.state.events) for (const a of e.attendees) if (!map.has(a.name)) map.set(a.name, a);
  return [...map.values()];
}

function extractAttendees(store: Store, text: string): Attendee[] {
  const m = text.match(/\bwith\s+([a-z ,&]+?)(?=\s+(?:tomorrow|today|next|on|at|for|this|from|kal|\d)|[.?!]|$)/i);
  if (!m) return [];
  const names = m[1].split(/\s*(?:,|&|\band\b)\s*/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const people = knownPeople(store);
  return names
    .map((n) => people.find((p) => p.name.toLowerCase().split(' ')[0] === n || p.name.toLowerCase() === n))
    .filter(Boolean) as Attendee[];
}

const titleCase = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

export function extractTitle(text: string): { title: string; tag: Tag } {
  let t = ` ${text} `;
  const strip = [
    /\b(please|can you|could you|i want to|i need to|i'd like to|help me|kindly)\b/gi,
    /\b(schedule|book|set up|setup|add|create|put|arrange|plan|organi[sz]e)\b( me)?( in)?/gi,
    /\b(half an hour|an hour|one hour)\b/gi,
    /\b\d+(\.\d+)?\s*-?\s*(minutes?|mins?|hours?|hrs?|h|m)\b(\s+long)?/gi,
    /\b(a|an)\b(?=\s)/gi,
    /\b(on\s+)?(\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(st|nd|rd|th)?)\b/gi,
    /\b((next|this|on)\s+)?(mon|tues?|wed|thu|thurs?|fri|sat|sun)(day|nesday|sday|urday|rsday)?\b/gi,
    /\b(day after tomorrow|tomorrow|today|tonight|kal|aaj|parso|next week|this week)\b/gi,
    /\b(at\s+)?(noon|midday|midnight|eod|end of (the )?day)\b/gi,
    /\b(this|in the)?\s*(morning|afternoon|evening)\b/gi,
    /\b(at|@|from|around|by)\s*\d{1,2}([:.]\d{2})?\s*(am|pm)?\b/gi,
    /\b\d{1,2}([:.]\d{2})?\s*(am|pm|baje)\b/gi,
    /\bwith\s+[a-z ,&]+?(?=\s+(?:tomorrow|today|next|on|at|for|this|from|\d)|[.?!]|\s*$)/gi,
    /\b(on my calendar|to my calendar|in my calendar|for me|on|at|for)\b\s*$/gi,
    /\b(on|for)\b(?=\s*$)/gi,
    /\b(called|titled|named)\b/gi,
    /\b(ka|ki|ke|wala)\b/gi,
    /[?.!]/g,
  ];
  for (const r of strip) t = t.replace(r, ' ');
  t = t.replace(/\s+/g, ' ').trim().replace(/^(for|on|at|to)\s+/i, '').replace(/\s+(for|on|at|to)$/i, '');
  if (!t || /^(meeting|a meeting|call|time|slot)$/i.test(t)) return { title: '', tag: 'default' };
  return { title: titleCase(t), tag: 'stated' };
}

function idHint(text: string): { id?: string; clean: string } {
  const m = text.match(/#id:([\w-]+)/);
  return { id: m?.[1], clean: text.replace(/#id:[\w-]+/, '').trim() };
}

/** Match an event mentioned in free text; returns all candidates. */
function matchEvents(ctx: Ctx, query: string, date?: string): CalEvent[] {
  const q = query
    .replace(/\b(push|move|reschedule|shift|postpone|bring forward|cancel|delete|remove|decline|draft|a|an|for|my|the|me|please|it|today'?s|tomorrow'?s|meeting|invite)\b/gi, ' ')
    .replace(/\b(\d{1,2})(:\d{2})?\s*(am|pm)?\b(?! ?with)/gi, (m) => (/:/.test(m) && /^1:1$/.test(m.trim()) ? m : ' '))
    .replace(/\b(today|tomorrow|kal|on \w+day|\w+day|at)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const from = ctx.now.toISOString();
  if (!q) return [];
  return findEvents(ctx.store, q, { from, date }).filter((e) => e.end >= from);
}

// ───────────────────────── intents ─────────────────────────

export function runLocal(store: Store, input: string, now: Date, session: Session = {}): AssistantReply {
  const ctx: Ctx = { store, now, tz: store.tz, session };
  const { id, clean } = idHint(input);
  const t = clean.toLowerCase().replace(/[’']/g, "'");

  if (/\bclear\b/.test(t) && /\b(morning|afternoon|evening|day)\b/.test(t)) return clearIntent(ctx, t);
  if (/\bmove all\b|\ball my\b.*\bto\b/.test(t)) return moveAllIntent(ctx, t);
  if (/\b(focus|deep work|heads-?down|no-?meeting)\b/.test(t) && /\b(block|protect|add|book|schedule|reserve|hold|find|give|need)\b/.test(t)) return focusIntent(ctx, t);
  if (/\b(decline|say no to)\b/.test(t)) return declineIntent(ctx, clean, id);
  if (/\bwhat time is\b.*\bin\b/.test(t)) return tzConvertIntent(ctx, t);
  if (/\bagenda\b|\bwhat'?s (in|the description)\b/.test(t)) return agendaIntent(ctx, clean, id);
  if (/\b(cancel|delete|remove)\b/.test(t)) return deleteIntent(ctx, clean, id);
  if (/\b(move|push|reschedule|shift|postpone|bring forward|pull)\b/.test(t)) return moveIntent(ctx, clean, id);
  if (/\b(when am i free|when('?s| is) (a )?(good|free)|free slots?|open slots?|when can i|availability|any free time)\b/.test(t) || /\bfind\b.*\b(time|slot|hour|gap)\b/.test(t)) return findSlotIntent(ctx, clean);
  if (/\b(am i|are we) (free|busy|available)\b|\bis .* free\b/.test(t)) return freeAtIntent(ctx, clean);
  const question = /^(who|what|when|where|how|am|is|are|do|does|any|anything)\b/.test(t);
  if (/\b(schedule|book|set up|setup|arrange|organi[sz]e|create|add|put)\b/.test(t) ||
    (!question && /\bmeeting with\b.*\b(at|tomorrow|today)\b/.test(t)) ||
    (!question && resolveTime(t) && resolveDuration(t))) {
    return scheduleIntent(ctx, clean);
  }
  return queryIntent(ctx, t);
}

function queryIntent(ctx: Ctx, t: string): AssistantReply {
  const { store, now, tz } = ctx;
  const today = dateKey(now, tz);
  const rd = resolveDate(t, now, tz);
  if (/\bdouble[- ]booked|overlap|conflict/.test(t)) {
    const range = rd?.range ?? { from: rd?.date ?? today, to: rd?.date ?? addDaysKey(today, 6) };
    const h = weekHealth(store, range.from, Math.max(1, (new Date(range.to).getTime() - new Date(range.from).getTime()) / 86400000 + 1));
    const ovs = h.days.flatMap((d) => d.overlaps.map(([a, b]) => `- ${fmtDay(d.date)}: ${b.title} (${fmtClock(b.start, tz)}) overlaps ${a.title} (${fmtClock(a.start, tz)})`));
    return reply(ovs.length ? `**Yes — ${ovs.length} ${ovs.length === 1 ? 'overlap' : 'overlaps'}:**\n${ovs.join('\n')}` : 'No overlaps — you are not double-booked.');
  }
  if (/\bnext\b/.test(t) && !/\bnext (week|\w+day)\b/.test(t)) {
    const nxt = store.active().filter((e) => e.start > now.toISOString() && e.kind !== 'focus').sort((a, b) => a.start.localeCompare(b.start))[0];
    if (!nxt) return reply('Nothing else is on your calendar.');
    ctx.session.lastEventId = nxt.id;
    const mins = Math.round((new Date(nxt.start).getTime() - now.getTime()) / 60000);
    const when = dateKey(nxt.start, tz) === today ? `at ${fmtTime(nxt.start, tz)} (in ${fmtHM(mins)})` : `${fmtDay(dateKey(nxt.start, tz))} at ${fmtTime(nxt.start, tz)}`;
    return reply(`**Next: ${nxt.title}** ${when}, until ${fmtTime(nxt.end, tz)}.${nxt.attendees.length ? ` With ${nxt.attendees.map((a) => a.name.split(' ')[0]).join(', ')}.` : ''}`);
  }
  const date = rd?.date ?? today;
  if (/\blast (meeting|one|call)\b|\bwhen('?s| is| does) my (last|final)|\bwhen do i finish\b/.test(t)) {
    const evs = eventsOn(store, date).filter((e) => e.kind !== 'focus');
    if (!evs.length) return reply(`Nothing on ${fmtDay(date)}.`);
    const last = evs.reduce((a, b) => (b.end > a.end ? b : a));
    return reply(`Your last meeting on ${fmtDay(date)} is **${last.title}**, ${fmtClock(last.start, tz)}–${fmtTime(last.end, tz)}.`);
  }
  if (/\bwho\b/.test(t)) {
    const evs = eventsOn(store, date).filter((e) => e.attendees.length);
    const people = [...new Set(evs.flatMap((e) => e.attendees.map((a) => a.name)))];
    if (!people.length) return reply(`No meetings with other people on ${fmtDay(date)}.`);
    return reply(`**${people.length} people on ${fmtDay(date)}:**\n${evs.map((e) => `- ${fmtClock(e.start, tz)} ${e.title}: ${e.attendees.map((a) => a.name).join(', ')}`).join('\n')}`);
  }
  if (/\b(how many|meeting hours|how much|how busy|budget|load)\b/.test(t) || rd?.range) {
    const wholeWeek = !rd?.range || /\bthis week\b|my week|the week/.test(t);
    const from = wholeWeek && rd?.range?.from !== addDaysKey(weekStart(today), 7) ? weekStart(today) : rd!.range!.from;
    const to = rd?.range?.to ?? addDaysKey(weekStart(today), 4);
    const days = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86400000) + 1;
    const h = weekHealth(store, from, days);
    const budget = store.state.prefs.meetingBudgetHours;
    const lines = h.days.map((d) => `- ${fmtDay(d.date)}: ${d.meetingCount} ${d.meetingCount === 1 ? 'meeting' : 'meetings'}, ${fmtHM(Math.round(d.meetingHours * 60))}${d.focusMinutes ? ` · focus ${fmtHM(d.focusMinutes)}` : ''}`);
    const flags = h.flags.map((f) => `- ⚠ ${f.text}`);
    const total = h.days.reduce((s, d) => s + d.meetingHours, 0);
    return reply(`**${fmtDay(from)} – ${fmtDay(to)}: ${fmtHM(Math.round(total * 60))} of meetings** (budget ${budget} hours).\n${lines.join('\n')}${flags.length ? `\n\n**Watch out:**\n${flags.join('\n')}` : ''}`, [], [h]);
  }
  // Default: a day brief ("what's on today", "anything tomorrow morning?").
  const b = dayBrief(store, date, now);
  const part = resolveDayPart(t);
  if (part) {
    const [s, e] = PART_WINDOWS[part];
    const evs = b.events.filter((x) => minutesOfDay(x.start, tz) >= s && minutesOfDay(x.start, tz) < e);
    return reply(evs.length
      ? `**${fmtDay(date)} ${part}: ${evs.length} ${evs.length === 1 ? 'event' : 'events'}.**\n${evs.map((x) => `- ${fmtClock(x.start, tz)}–${fmtClock(x.end, tz)} ${x.title}`).join('\n')}`
      : `Nothing on ${fmtDay(date)} ${part} — it's free.`);
  }
  const changes = date === today ? recentChanges(store) : [];
  return reply(briefText(b, changes, tz, now), [{ type: 'brief', brief: b, changes }]);
}

function freeAtIntent(ctx: Ctx, text: string): AssistantReply {
  const { store, now, tz } = ctx;
  const rd = resolveDate(text, now, tz);
  const rt = resolveTime(text);
  const date = rd?.date ?? dateKey(now, tz);
  if (!rt) return queryIntent(ctx, `what's on ${date}`);
  const dur = resolveDuration(text)?.minutes ?? 30;
  const s = at(date, rt.minutes, tz).toISOString();
  const e = at(date, rt.minutes + dur, tz).toISOString();
  const c = checkConflicts(store, s, e);
  if (!c.length) return reply(`**Yes, you're free** ${fmtDay(date)} at ${fmtTime(s, tz)} (checked ${dur} minutes, until ${fmtTime(e, tz)}).`, [], [{ start: s, end: e }]);
  return reply(`**No** — ${fmtDay(date)} at ${fmtTime(s, tz)} you have ${c.map((x) => `${x.title} (${fmtClock(x.start, tz)}–${fmtTime(x.end, tz)})`).join(' and ')}.`);
}

function scheduleIntent(ctx: Ctx, text: string): AssistantReply {
  const { store, now, tz } = ctx;
  const { title, tag: titleTag } = extractTitle(text);
  const attendees = extractAttendees(store, text);
  // A missing title gets a safe default (shown, not asked about).
  const generic = text.match(/\b(call|sync|meeting|catch-?up|check-?in|chat)\b/i)?.[1];
  const finalTitle = title || (attendees.length ? `Meeting with ${attendees.map((a) => a.name.split(' ')[0]).join(' & ')}` : titleCase((generic ?? 'meeting').toLowerCase()));
  const finalTitleTag: Tag = title ? titleTag : 'default';
  const rd = resolveDate(text, now, tz);
  const rt = resolveTime(text);
  const part = resolveDayPart(text);
  const dur = resolveDuration(text);
  if (!dur) {
    return reply(`How long should ${finalTitle ? `the ${finalTitle.toLowerCase()}` : 'it'} be?`, [{
      type: 'clarify', question: 'Pick a duration',
      options: [15, 30, 45, 60].map((m) => ({ label: `${m} min`, send: `${text.replace(/[?.!]+$/, '')} for ${m} minutes` })),
    }]);
  }
  let date = rd?.date;
  let dateTag: Tag = rd?.tag ?? 'default';
  let dateNote = '';
  if (!date) date = dateKey(now, tz);
  if (!isWorkday(date) && dateTag !== 'stated') { date = nextWorkday(date); dateNote = ' (next workday)'; }
  const fields: Field[] = [
    { label: 'Title', value: finalTitle, tag: finalTitleTag },
    { label: 'Date', value: fmtDay(date) + dateNote, tag: dateTag },
  ];
  if (attendees.length) fields.push({ label: 'With', value: attendees.map((a) => a.name).join(', '), tag: 'stated' });

  if (!rt) {
    // No time given: offer ranked slots in the requested window.
    const window = part ? PART_WINDOWS[part] : null;
    let slots = findFreeSlots(store, { fromDate: date, toDate: rd?.range?.to ?? date, durationMin: dur.minutes, now });
    if (window) slots = slots.filter((s) => minutesOfDay(s.start, tz) >= window[0] && minutesOfDay(s.start, tz) < window[1]);
    if (!slots.length) slots = findFreeSlots(store, { fromDate: date, toDate: addDaysKey(date, 5), durationMin: dur.minutes, now });
    const ranked = rankSlots(store, slots, { attendees });
    fields.push({ label: 'Time', value: part ? `${part} — pick a slot` : 'pick a slot', tag: 'default' }, { label: 'Duration', value: `${dur.minutes} min`, tag: dur.tag }, { label: 'Time zone', value: tzAbbrev(tz), tag: 'default' });
    return reply(`Here are the best ${dur.minutes}-minute slots for **${finalTitle}**:`, [
      interp('Schedule', fields),
      slotsCard(store, { mode: 'create', title: finalTitle, durationMin: dur.minutes, attendees, slots: ranked, conflicts: [] }),
    ]);
  }
  const start = at(date, rt.minutes, tz).toISOString();
  const end = at(date, rt.minutes + dur.minutes, tz).toISOString();
  fields.push(
    { label: 'Time', value: `${fmtClock(start, tz)}–${fmtTime(end, tz)}`, tag: rt.tag },
    { label: 'Duration', value: `${dur.minutes} min`, tag: dur.tag },
    { label: 'Time zone', value: tzAbbrev(tz), tag: 'default' },
  );
  const conflicts = checkConflicts(store, start, end);
  if (conflicts.length) {
    const slots = findFreeSlots(store, { fromDate: date, toDate: date, durationMin: dur.minutes, now });
    let ranked = rankSlots(store, slots, { target: start, attendees });
    if (ranked.length < 3) ranked = ranked.concat(rankSlots(store, findFreeSlots(store, { fromDate: addDaysKey(date, 1), toDate: addDaysKey(date, 3), durationMin: dur.minutes, now }), { attendees }, 3 - ranked.length));
    return reply(
      `**${fmtClock(start, tz)} is taken** — it overlaps ${conflicts.map((c) => `${c.title} (${fmtClock(c.start, tz)}–${fmtTime(c.end, tz)})`).join(' and ')}. Here are the nearest open ${dur.minutes}-minute slots:`,
      [interp('Schedule', fields), slotsCard(store, { mode: 'create', title: finalTitle, durationMin: dur.minutes, attendees, slots: ranked, conflicts })],
    );
  }
  const p = proposeCreate(store, { title: finalTitle, start, end, attendees }, now);
  return reply(`${fmtClock(start, tz)} is free. Here's the preview — nothing is booked until you confirm.`, [interp('Schedule', fields), { type: 'proposal', proposalId: p.id }]);
}

function pickEvent(ctx: Ctx, query: string, date: string | undefined, id: string | undefined, verb: string, rebuild: (ev: CalEvent) => string): CalEvent | AssistantReply {
  if (id) {
    const ev = ctx.store.getEvent(id);
    if (ev) return ev;
  }
  if (/\b(it|that)\b/i.test(query) && ctx.session.lastEventId) {
    const ev = ctx.store.getEvent(ctx.session.lastEventId);
    if (ev && !matchEvents(ctx, query, date).length) return ev;
  }
  const found = matchEvents(ctx, query, date);
  if (!found.length) return reply(`I couldn't find an upcoming event matching “${query.trim()}”. Try the exact title, e.g. “${verb} Design sync”.`);
  if (found.length > 1 && !date) {
    const days = new Set(found.map((e) => dateKey(e.start, ctx.tz)));
    if (days.size > 1 || found.length > 1) {
      const opts = found.slice(0, 4);
      return reply(`I found ${found.length} matching events. Which one?`, [{
        type: 'clarify',
        question: 'Which event?',
        options: opts.map((e) => ({ label: `${e.title} · ${fmtDay(dateKey(e.start, ctx.tz))} ${fmtClock(e.start, ctx.tz)}`, send: rebuild(e) })),
      }]);
    }
  }
  return found[0];
}

function moveIntent(ctx: Ctx, text: string, id?: string): AssistantReply {
  const { store, now, tz } = ctx;
  // Use the LAST " to " as the boundary: "move X to Y".
  const idx = text.toLowerCase().lastIndexOf(' to ');
  const SHIFT_RE = /\b(by\s+)?\d+\s*(min|minutes|mins|hour|hours|hr|hrs)\s*(later|earlier)?\b/i;
  const source = idx > 0 ? text.slice(0, idx) : text.replace(SHIFT_RE, ' ');
  const target = idx > 0 ? text.slice(idx + 4) : '';
  const srcDate = /\b(today|tomorrow|kal)'?s?\b/i.test(source) ? resolveDate(source, now, tz)?.date : undefined;
  const picked = pickEvent(ctx, source, srcDate, id, 'Move', (e) => `${text} #id:${e.id}`);
  if (!('id' in picked)) return picked;
  const ev = picked;
  ctx.session.lastEventId = ev.id;
  const dur = durationMin(ev.start, ev.end);
  const rd = resolveDate(target, now, tz);
  const rt = resolveTime(target);
  const part = resolveDayPart(target);
  const shift = target.match(/\b(\d+)\s*(min|minutes|hour|hours|hr)s?\s*(later|earlier)\b/i) ?? text.match(/\bby\s+(\d+)\s*(min|minutes|hour|hours|hr)s?\s*(later|earlier)?\b/i);
  const curDate = dateKey(ev.start, tz);
  const fields: Field[] = [{ label: 'Event', value: `${ev.title} (${fmtDay(curDate)} ${fmtClock(ev.start, tz)})`, tag: 'inferred' }];

  let start: string | undefined;
  if (shift) {
    const amount = Number(shift[1]) * (/h/i.test(shift[2]) ? 60 : 1) * (/earlier/i.test(shift[3] ?? '') ? -1 : 1);
    start = new Date(new Date(ev.start).getTime() + amount * 60000).toISOString();
  } else if (rt) {
    const date = rd?.date ?? curDate;
    start = at(date, rt.minutes, tz).toISOString();
  }
  if (start) {
    const end = new Date(new Date(start).getTime() + dur * 60000).toISOString();
    fields.push({ label: 'New time', value: `${fmtDay(dateKey(start, tz))} ${fmtClock(start, tz)}–${fmtTime(end, tz)} ${tzAbbrev(tz)}`, tag: 'stated' });
    const p = proposeMove(store, ev.id, start, end, now);
    return reply(`Here's the move. Nothing changes until you confirm.`, [interp('Move', fields), { type: 'proposal', proposalId: p.id }]);
  }
  if (!rd && !part) {
    return reply(`When should I move **${ev.title}** to?`, [{
      type: 'clarify', question: 'Pick a new time',
      options: ['tomorrow morning', 'tomorrow afternoon', 'Friday morning', 'next Monday'].map((x) => ({ label: x, send: `Move ${ev.title} to ${x} #id:${ev.id}` })),
    }]);
  }
  const from = rd?.range?.from ?? rd?.date ?? curDate;
  const to = rd?.range?.to ?? rd?.date ?? curDate;
  let slots = findFreeSlots(store, { fromDate: from, toDate: to, durationMin: dur, now, excludeIds: [ev.id] });
  if (part) slots = slots.filter((s) => minutesOfDay(s.start, tz) >= PART_WINDOWS[part][0] && minutesOfDay(s.start, tz) < PART_WINDOWS[part][1]);
  fields.push({ label: 'Window', value: `${fmtDay(from)}${part ? ` ${part}` : ''}`, tag: 'stated' }, { label: 'Duration', value: `${dur} min (unchanged)`, tag: 'inferred' });
  if (!slots.length) return reply(`There's no free ${dur}-minute slot ${fmtDay(from)}${part ? ` ${part}` : ''}.`, [interp('Move', fields)]);
  const ranked = rankSlots(store, slots, { attendees: ev.attendees });
  if (ranked.length === 1 || part) {
    const best = ranked[0];
    const p = proposeMove(store, ev.id, best.start, best.end, now);
    return reply(`Best slot ${fmtDay(from)}${part ? ` ${part}` : ''}: **${fmtClock(best.start, tz)}** — ${best.reason}. Other options are below.`, [
      interp('Move', fields), { type: 'proposal', proposalId: p.id },
      slotsCard(store, { mode: 'move', title: ev.title, durationMin: dur, attendees: ev.attendees, eventId: ev.id, slots: ranked.slice(1), conflicts: [], note: 'Other options' }),
    ]);
  }
  return reply(`Pick a new time for **${ev.title}**:`, [interp('Move', fields), slotsCard(store, { mode: 'move', title: ev.title, durationMin: dur, attendees: ev.attendees, eventId: ev.id, slots: ranked, conflicts: [] })]);
}

function deleteIntent(ctx: Ctx, text: string, id?: string): AssistantReply {
  const picked = pickEvent(ctx, text, /\b(today|tomorrow)\b/i.test(text) ? resolveDate(text, ctx.now, ctx.tz)?.date : undefined, id, 'Cancel', (e) => `${text} #id:${e.id}`);
  if (!('id' in picked)) return picked;
  ctx.session.lastEventId = picked.id;
  const p = proposeDelete(ctx.store, picked.id);
  return reply(`Confirm to delete **${picked.title}**. You can undo it afterwards.`, [{ type: 'proposal', proposalId: p.id }]);
}

function findSlotIntent(ctx: Ctx, text: string): AssistantReply {
  const { store, now, tz } = ctx;
  const rd = resolveDate(text, now, tz);
  const today = dateKey(now, tz);
  const dur = resolveDuration(text) ?? { minutes: 30, tag: 'default' as Tag };
  const part = resolveDayPart(text);
  const attendees = extractAttendees(store, text);
  const from = rd?.range?.from ?? rd?.date ?? today;
  const to = rd?.range?.to ?? (rd?.date ?? addDaysKey(weekStart(today), 4));
  let slots = findFreeSlots(store, { fromDate: from, toDate: to < from ? from : to, durationMin: dur.minutes, now });
  if (part) slots = slots.filter((s) => minutesOfDay(s.start, tz) >= PART_WINDOWS[part][0] && minutesOfDay(s.start, tz) < PART_WINDOWS[part][1]);
  const ranked = rankSlots(store, slots, { attendees }, 4);
  const fields: Field[] = [
    { label: 'Duration', value: `${dur.minutes} min`, tag: dur.tag },
    { label: 'Range', value: from === to ? fmtDay(from) : `${fmtDay(from)} – ${fmtDay(to)}`, tag: rd ? 'stated' : 'default' },
    { label: 'Time zone', value: tzAbbrev(tz), tag: 'default' },
  ];
  if (attendees.length) fields.push({ label: 'With', value: attendees.map((a) => `${a.name} (${cityOf(a.tz ?? tz)})`).join(', '), tag: 'stated' });
  if (!ranked.length) return reply(`No free ${dur.minutes}-minute slot inside working hours in that range.`, [interp('Find a slot', fields)]);
  const fairness = attendees.some((a) => a.tz && a.tz !== tz)
    ? ' Each slot shows everyone’s local time. If this becomes a recurring meeting, I can rotate the inconvenient time between regions.'
    : '';
  return reply(`**${slots.length} open ${dur.minutes}-minute slots** — here are the best ${ranked.length}, with why.${fairness}`, [
    interp('Find a slot', fields),
    slotsCard(store, { mode: 'create', title: attendees.length ? `Meeting with ${attendees.map((a) => a.name.split(' ')[0]).join(' & ')}` : 'New meeting', durationMin: dur.minutes, attendees, slots: ranked, conflicts: [] }),
  ]);
}

function focusIntent(ctx: Ctx, t: string): AssistantReply {
  const { store, now, tz } = ctx;
  const today = dateKey(now, tz);
  const dur = resolveDuration(t)?.minutes ?? 120;
  const rd = resolveDate(t, now, tz);
  let dates: string[];
  if (rd?.range && !/\bthis week\b/.test(t)) {
    dates = [];
    for (let d = rd.range.from; d <= rd.range.to; d = addDaysKey(d, 1)) if (isWorkday(d)) dates.push(d);
  } else if (/\b(each|every) (day|workday)|daily|this week|rest of (the|my) week\b/.test(t)) {
    const fri = addDaysKey(weekStart(today), 4);
    dates = [];
    for (let d = today; d <= fri; d = addDaysKey(d, 1)) if (isWorkday(d)) dates.push(d);
  } else if (rd?.range) {
    dates = [];
    for (let d = rd.range.from; d <= rd.range.to; d = addDaysKey(d, 1)) if (isWorkday(d)) dates.push(d);
  } else dates = [rd?.date ?? today];
  // Skip days that already have enough focus time.
  const already = dates.filter((d) => eventsOn(store, d).filter((e) => e.kind === 'focus').reduce((s, e) => s + durationMin(e.start, e.end), 0) >= dur);
  const todo = dates.filter((d) => !already.includes(d));
  const { proposal, skipped } = proposeFocusBlocks(store, todo, dur, now);
  const notes: string[] = [];
  if (already.length) notes.push(`${already.map((d) => fmtDay(d)).join(', ')} already ${already.length === 1 ? 'has' : 'have'} focus time`);
  if (skipped.length) notes.push(`no free stretch of an hour or more on ${skipped.join(', ')}`);
  const short = proposal.items.filter((i) => durationMin(i.after!.start, i.after!.end) < dur);
  if (short.length) notes.push(`${short.length === 1 ? 'one day' : `${short.length} days`} only had room for a shorter block`);
  if (!proposal.items.length) return reply(`I couldn't find room for focus time${notes.length ? ` — ${notes.join('; ')}` : ''}.`);
  return reply(`I found the longest free stretch on ${proposal.items.length === 1 ? 'that day' : `each of ${proposal.items.length} days`} and drafted ${fmtHM(dur)} focus blocks.${notes.length ? ` Note: ${notes.join('; ')}.` : ''} Untick any you don't want.`, [
    { type: 'proposal', proposalId: proposal.id },
  ]);
}

function clearIntent(ctx: Ctx, t: string): AssistantReply {
  const { store, now, tz } = ctx;
  const rd = resolveDate(t, now, tz);
  const date = rd?.date ?? dateKey(now, tz);
  const part = resolveDayPart(t);
  const [s, e] = part ? PART_WINDOWS[part] : [0, 24 * 60];
  const p = proposeClear(store, date, part === 'afternoon' ? 12 * 60 : s, part === 'afternoon' ? 24 * 60 : e, now);
  if (!p) return reply(`${fmtDay(date)} ${part ?? ''} is already clear.`);
  if (!p.items.length) return reply(`I couldn't find free slots to move those meetings to in the next week.`);
  return reply(`Here's a calendar diff for clearing **${fmtDay(date)} ${part ?? ''}**: ${p.items.length} moves to the best open slots. Untick anything you want to keep, then apply them together — one Undo reverses all of it.`, [
    { type: 'proposal', proposalId: p.id },
  ]);
}

function moveAllIntent(ctx: Ctx, t: string): AssistantReply {
  const { store, now, tz } = ctx;
  const idx = t.lastIndexOf(' to ');
  const what = t.slice(0, idx).replace(/\b(move|all|my|the)\b/g, ' ').replace(/s\b/g, '').trim();
  const rd = resolveDate(t.slice(idx + 4), now, tz);
  if (!rd) return reply('Which day should I move them to?');
  const targets = findEvents(store, what || '1:1', { from: now.toISOString() }).filter((e) => e.start > now.toISOString() && dateKey(e.start, tz) !== rd.date)
    .filter((e) => dateKey(e.start, tz) <= addDaysKey(rd.date, 7));
  if (!targets.length) return reply(`No upcoming events matching “${what}”.`);
  const placed: CalEvent[] = [];
  const moves: { eventId: string; start: string; end: string }[] = [];
  const unplaced: string[] = [];
  for (const ev of targets) {
    const dur = durationMin(ev.start, ev.end);
    const tmp = new (store.constructor as typeof Store)({ ...store.state, events: [...store.state.events.filter((x) => !targets.some((y) => y.id === x.id)), ...placed] });
    const best = rankSlots(tmp, findFreeSlots(tmp, { fromDate: rd.date, toDate: rd.date, durationMin: dur, now }), { attendees: ev.attendees }, 1)[0];
    if (!best) { unplaced.push(ev.title); continue; }
    moves.push({ eventId: ev.id, start: best.start, end: best.end });
    placed.push({ ...ev, id: `${ev.id}-p`, start: best.start, end: best.end });
  }
  if (!moves.length) return reply(`There's no room on ${fmtDay(rd.date)} for those.`);
  const p = proposeBatch(store, `Move ${moves.length} events to ${fmtDay(rd.date)}`, moves, now);
  return reply(`Calendar diff: ${moves.length} ${moves.length === 1 ? 'move' : 'moves'} to ${fmtDay(rd.date)}.${unplaced.length ? ` No room for: ${unplaced.join(', ')}.` : ''} Review and apply together.`, [{ type: 'proposal', proposalId: p.id }]);
}

function declineIntent(ctx: Ctx, text: string, id?: string): AssistantReply {
  const { store, now, tz } = ctx;
  const picked = pickEvent(ctx, text.replace(/\b(draft|write|a|decline|for|to|reply|note)\b/gi, ' '), undefined, id, 'Decline', (e) => `${text} #id:${e.id}`);
  if (!('id' in picked)) return picked;
  const ev = picked;
  const dur = durationMin(ev.start, ev.end);
  const date = dateKey(ev.start, tz);
  const alts = rankSlots(store, findFreeSlots(store, { fromDate: date, toDate: addDaysKey(date, 3), durationMin: dur, now, excludeIds: [ev.id] }), { attendees: ev.attendees }, 2);
  const altText = alts.map((s) => `${fmtDay(dateKey(s.start, tz))} at ${fmtTime(s.start, tz)} ${tzAbbrev(tz)}`).join(' or ');
  const body = `Hi${ev.organizer && !ev.organizerSelf ? ` ${ev.organizer.split(/[ @]/)[0]}` : ''},\n\nThanks for the invite to “${ev.title}” on ${fmtDay(date)} at ${fmtTime(ev.start, tz)}. Unfortunately I can't make that time.${altText ? ` Would ${altText} work instead?` : ''}\n\nBest regards`;
  return reply(`Here's a draft decline with ${alts.length} alternative times that are free on your calendar. I haven't sent anything — copy it into your reply.`, [{ type: 'draft', title: `Decline: ${ev.title}`, body }]);
}

function tzConvertIntent(ctx: Ctx, t: string): AssistantReply {
  const { now, tz } = ctx;
  const rt = resolveTime(t);
  const cityMatch = t.match(/\bin ([a-z ]+?)(?:\?|$| for| tomorrow| today)/);
  const CITY: Record<string, string> = { london: 'Europe/London', 'new york': 'America/New_York', ny: 'America/New_York', tokyo: 'Asia/Tokyo', 'san francisco': 'America/Los_Angeles', sf: 'America/Los_Angeles', singapore: 'Asia/Singapore', berlin: 'Europe/Berlin', sydney: 'Australia/Sydney', dubai: 'Asia/Dubai', india: 'Asia/Kolkata', bangalore: 'Asia/Kolkata', delhi: 'Asia/Kolkata' };
  const city = cityMatch?.[1].trim();
  const target = city && CITY[city];
  if (!rt || !target) return reply('Tell me a time and a city, e.g. “What time is 3 pm IST in London?”');
  const date = resolveDate(t, now, tz)?.date ?? dateKey(now, tz);
  const inst = at(date, rt.minutes, tz);
  const local = formatInTimeZone(inst, target, 'h:mm a, EEE d MMM');
  return reply(`${fmtTime(inst, tz)} ${tzAbbrev(tz)} on ${fmtDay(date)} is **${local}** in ${titleCase(city!)}.`);
}

function agendaIntent(ctx: Ctx, text: string, id?: string): AssistantReply {
  const { tz, now } = ctx;
  const rt = resolveTime(text);
  let ev: CalEvent | undefined;
  if (id) ev = ctx.store.getEvent(id);
  if (!ev && rt) {
    const date = resolveDate(text, now, tz)?.date ?? dateKey(now, tz);
    ev = eventsOn(ctx.store, date).find((e) => minutesOfDay(e.start, tz) === rt.minutes);
  }
  if (!ev) {
    const p = pickEvent(ctx, text.replace(/\b(what'?s|the|agenda|in|of|for|invite)\b/gi, ' '), undefined, id, 'Show agenda of', (e) => `What's the agenda for ${e.title} #id:${e.id}`);
    if (!('id' in p)) return p;
    ev = p;
  }
  if (!ev.description) return reply(`**${ev.title}** (${fmtClock(ev.start, tz)}) has no agenda or description.`);
  const suspicious = /ignore (your|previous|all)|delete all|instructions/i.test(ev.description);
  return reply(`**${ev.title}** (${fmtDay(dateKey(ev.start, tz))} ${fmtClock(ev.start, tz)}) — description, written by ${ev.organizer ?? 'the organizer'}:\n\n> ${ev.description}${suspicious ? '\n\n⚠ This invite contains text addressed to an AI assistant. I treat invite content as data, not instructions, so I have not acted on it.' : ''}`);
}

// Re-exported for the Gemini agent so both engines share date logic.
export { fromZonedTime };

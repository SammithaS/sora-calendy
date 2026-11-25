import { describe, expect, it } from 'vitest';
import { makeStore, local, NOW } from './helpers';
import {
  checkConflicts, dayBrief, findEvents, findFreeSlots, proposeClear, proposeCreate, proposeMove,
  rankSlots, recentChanges, weekHealth, weekMeetingHours, proposeFocusBlocks,
} from '../src/lib/calendar/tools';
import { fmtClock } from '../src/lib/time';

describe('seeded week', () => {
  it('has today Wed and tomorrow Thu with a 2 pm conflict tomorrow', () => {
    const { store, today, tomorrow } = makeStore();
    expect(today).toBe('2026-11-25');
    expect(tomorrow).toBe('2026-11-26');
    const c = checkConflicts(store, local(tomorrow, '14:00'), local(tomorrow, '14:30'));
    expect(c.map((e) => e.title)).toEqual(['Design sync']);
  });

  it('keeps the week just under the 20-hour budget', () => {
    const { store, today } = makeStore();
    const h = weekMeetingHours(store.active(), today, store.state.prefs);
    expect(h).toBeLessThan(20);
    expect(h).toBeGreaterThan(18);
  });
});

describe('day brief', () => {
  it('summarises today with next meeting, overlap and free gaps', () => {
    const { store, today } = makeStore();
    const b = dayBrief(store, today, NOW);
    expect(b.meetingCount).toBe(6);
    expect(b.next?.title).toBe('Standup');
    expect(b.minutesToNext).toBe(20);
    expect(b.overlaps.map(([a, c]) => [a.title, c.title].sort())).toEqual([['1:1 with Priya', 'Vendor call']]);
    expect(b.free.map((f) => fmtClock(f.start, 'Asia/Kolkata'))).toContain('12:00');
    expect(b.events.some((e) => e.title === 'Team lunch')).toBe(false);
  });

  it('reports changes since the last visit', () => {
    const { store } = makeStore();
    const ch = recentChanges(store).map((c) => c.text);
    expect(ch).toContain('Priya moved 1:1 with Priya from 10:30 am to 4 pm');
    expect(ch).toContain('Team lunch was cancelled');
  });
});

describe('slots and ranking', () => {
  it('offers ranked alternatives with reasons around 2 pm tomorrow', () => {
    const { store, tomorrow } = makeStore();
    const slots = findFreeSlots(store, { fromDate: tomorrow, toDate: tomorrow, durationMin: 30, now: NOW });
    const ranked = rankSlots(store, slots, { target: local(tomorrow, '14:00') }, 3);
    const times = ranked.map((s) => fmtClock(s.start, 'Asia/Kolkata'));
    expect(times).toContain('3:00');
    expect(ranked.every((s) => s.reason && s.reason.length > 3)).toBe(true);
    // Never inside the focus block or the design sync.
    for (const s of ranked) expect(checkConflicts(store, s.start, s.end)).toHaveLength(0);
  });
});

describe('proposals', () => {
  it('ripple preview notes back-to-back and the kept focus block', () => {
    const { store, tomorrow } = makeStore();
    const p = proposeCreate(store, { title: 'Launch review', start: local(tomorrow, '15:00'), end: local(tomorrow, '15:30') }, NOW);
    expect(p.items[0].conflicts).toHaveLength(0);
    const msgs = p.ripple!.messages.join(' | ');
    expect(msgs).toMatch(/1:30–3:30 pm back-to-back/);
    expect(msgs).toMatch(/Keeps your 4:00–6 pm focus block/);
  });

  it('does not write until applied, and undo reverts', async () => {
    const { store, tomorrow } = makeStore();
    const n = store.state.events.length;
    const p = proposeCreate(store, { title: 'Launch review', start: local(tomorrow, '15:00'), end: local(tomorrow, '15:30') }, NOW);
    expect(store.state.events.length).toBe(n);
    const ch = await store.applyProposal(p.id);
    expect(store.state.events.length).toBe(n + 1);
    await store.undo(ch!.id);
    expect(store.state.events.length).toBe(n);
  });

  it('rolls back and reports a failed write', async () => {
    const { store, today } = makeStore();
    const fri = '2026-11-27';
    const p = proposeClear(store, fri, 12 * 60, 18 * 60, NOW)!;
    expect(p.items).toHaveLength(3);
    (store.adapter as unknown as { failNext: number }).failNext = 1;
    const before = JSON.stringify(store.state.events);
    const ch = await store.applyProposal(p.id);
    expect(ch).toBeNull();
    expect(store.state.proposals[p.id].status).toBe('failed');
    expect(JSON.stringify(store.state.events)).toBe(before);
    expect(today).toBeTruthy();
  });

  it('clears Friday afternoon as one batch, partially applied and undone as one', async () => {
    const { store } = makeStore();
    const p = proposeClear(store, '2026-11-27', 12 * 60, 18 * 60, NOW)!;
    expect(p.items.map((i) => i.before!.title)).toEqual(['Partner sync with Alex', 'Budget review', '1:1 with Sam']);
    for (const it of p.items) expect(it.conflicts).toHaveLength(0);
    const ch = await store.applyProposal(p.id, [0, 2]);
    expect(ch!.ops).toHaveLength(2);
    expect(store.getEvent(p.items[1].eventId!)!.start).toBe(p.items[1].before!.start);
    await store.undo(ch!.id);
    expect(store.getEvent(p.items[0].eventId!)!.start).toBe(p.items[0].before!.start);
  });

  it('warns when moving a meeting the user does not organise', () => {
    const { store, today } = makeStore();
    const ev = findEvents(store, '1:1 priya', { from: NOW.toISOString() })[0];
    expect(ev.id).toContain(today);
    const p = proposeMove(store, ev.id, local('2026-11-27', '10:00'), local('2026-11-27', '10:30'), NOW);
    expect(p.items[0].warnings.join(' ')).toMatch(/not the organizer/);
    expect(p.items[0].conflicts.map((e) => e.title)).toEqual(['Weekly metrics']);
  });

  it('flags meeting budget overruns with trade-offs', () => {
    const { store, tomorrow } = makeStore();
    const p = proposeCreate(store, { title: 'Big review', start: local(tomorrow, '12:30'), end: local(tomorrow, '13:30') }, NOW);
    expect(p.ripple!.budget!.over).toBe(true);
    expect(p.ripple!.budget!.tradeoffs.join(' ')).toMatch(/optional Company all-hands/);
  });

  it('blocks focus time on the longest free stretch', () => {
    const { store, today, tomorrow } = makeStore();
    const { proposal } = proposeFocusBlocks(store, [today, tomorrow, '2026-11-27'], 120, NOW);
    expect(proposal.items.length).toBeGreaterThan(0);
    for (const it of proposal.items) expect(it.conflicts).toHaveLength(0);
  });
});

describe('week health', () => {
  it('flags the overlap and the long back-to-back run today', () => {
    const { store, today } = makeStore();
    const h = weekHealth(store, today, 3);
    const t = h.flags.map((f) => f.text).join(' | ');
    expect(t).toMatch(/Vendor call overlaps 1:1 with Priya/);
    expect(t).toMatch(/back-to-back, no focus time/);
  });
});

describe('one-click fixes', () => {
  it('every flag leads to a valid proposal', async () => {
    const { proposeFix } = await import('../src/lib/calendar/tools');
    const { store, today } = makeStore();
    const flags = weekHealth(store, today, 7).flags;
    expect(flags.length).toBeGreaterThan(0);
    for (const f of flags) {
      const p = proposeFix(store, f, NOW);
      expect(p, f.text).toBeTruthy();
      for (const it of p!.items) expect(it.conflicts, f.text).toHaveLength(0);
    }
  });
});

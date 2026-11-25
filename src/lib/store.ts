// Local event store: the single source of truth the UI renders and the tools
// read. Writes happen ONLY through applyProposal(), which the UI calls from
// the Confirm button. The model has no path to it.
import type { CalEvent, Change, Prefs, Proposal } from './types';
import { DEFAULT_TZ } from './time';
import type { CalendarAdapter } from './adapters/adapter';
import { SampleAdapter } from './adapters/sample';
import { parseGuestEmails } from './calendar/guest-emails';
import { meetingBudgetWeeks, MeetingBudgetConfirmation, weekMeetingHours } from './calendar/meeting-hours';

export const DEFAULT_PREFS: Prefs = {
  timezone: DEFAULT_TZ,
  workStart: 9,
  workEnd: 18,
  meetingBudgetHours: 20,
  weights: { morning: 0, afternoon: 0, cluster: 1, protectFocus: 1, soon: 1, earliestHour: 9 },
  learned: [],
  geminiApiKey: '',
  geminiModel: 'gemini-3.8-flash',
  googleClientId: '',
  googleClientSecret: '',
  mode: 'sample',
};

export interface StoreState {
  events: CalEvent[];
  snapshot: Record<string, Pick<CalEvent, 'start' | 'end' | 'status' | 'title'>>;
  changes: Change[];
  proposals: Record<string, Proposal>;
  prefs: Prefs;
  highlight: string[];
  syncStatus: string;
  googleAuthError: string;
  calendarEpoch: number;
  /** Gemini model the server offers ('' = offline engine). The API key never reaches the browser. */
  aiModel: string;
}

export const MAX_BATCH = 20;

let idCounter = 0;
export function newId(prefix: string) {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export class Store {
  state: StoreState;
  adapter: CalendarAdapter;
  private listeners = new Set<() => void>();
  onPersist?: (s: StoreState) => void;

  constructor(init?: Partial<StoreState>, adapter?: CalendarAdapter) {
    this.state = {
      events: [],
      snapshot: {},
      changes: [],
      proposals: {},
      prefs: { ...DEFAULT_PREFS },
      highlight: [],
      syncStatus: '',
      googleAuthError: '',
      calendarEpoch: 0,
      aiModel: '',
      ...init,
    };
    this.adapter = adapter ?? new SampleAdapter();
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = () => this.state;

  set(patch: Partial<StoreState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
    this.onPersist?.(this.state);
  }

  get tz() {
    return this.state.prefs.timezone;
  }

  /** Active (non-cancelled) events. */
  active(): CalEvent[] {
    return this.state.events.filter((e) => e.status !== 'cancelled');
  }

  getEvent(id: string) {
    return this.state.events.find((e) => e.id === id);
  }

  addProposal(p: Proposal) {
    this.set({ proposals: { ...this.state.proposals, [p.id]: p } });
    return p;
  }

  updateProposal(id: string, patch: Partial<Proposal>) {
    const p = this.state.proposals[id];
    if (!p) return;
    this.set({ proposals: { ...this.state.proposals, [id]: { ...p, ...patch } } });
  }

  private applying = false;

  /**
   * Apply a proposal (optionally only some items). Called from the Confirm
   * button only. Writes go to the adapter first; on any failure, everything
   * already written in this batch is rolled back and the failure is shown.
   */
  async applyProposal(id: string, itemIndexes?: number[], guestList = '', budgetApproval?: string): Promise<Change | null> {
    const p = this.state.proposals[id];
    if (!p || p.status !== 'pending') return null;
    const items = p.items.filter((_, i) => !itemIndexes || itemIndexes.includes(i));
    if (items.length === 0) return null;
    if (this.applying) throw new Error('Wait for the current calendar change to finish.');
    if (items.length > MAX_BATCH) throw new Error(`A batch is limited to ${MAX_BATCH} changes.`);
    const { emails, invalid } = parseGuestEmails(guestList);
    if (invalid.length) throw new Error('Enter valid email addresses separated by commas.');
    if (emails.length && (items.length !== 1 || items[0].kind !== 'create' || items[0].after?.kind === 'focus')) {
      throw new Error('Guest emails can be added to a new meeting.');
    }

    const ops: Change['ops'] = items.map((it) => ({
      before: it.kind === 'create' ? null : (this.getEvent(it.eventId!) ?? it.before ?? null),
      after: it.kind === 'delete' ? null : emails.length ? {
        ...it.after!, attendees: emails.map((email) => ({ email, name: email })),
      } : it.after!,
      ...(emails.length && this.adapter.name === 'google' ? { notifyGuests: true } : {}),
    }));
    const weeks = meetingBudgetWeeks(items, this.tz);
    if (weeks.length) {
      const projected = new Map(this.active().map((event) => [event.id, event]));
      for (const { before, after } of ops) {
        if (before) projected.delete(before.id);
        if (after) projected.set(after.id, after);
      }
      const events = [...projected.values()];
      const limit = this.state.prefs.meetingBudgetHours;
      const over = weeks.map((monday) => ({ monday, hours: weekMeetingHours(events, monday, this.state.prefs), limit }))
        .filter((week) => week.hours > limit);
      if (over.length) {
        const confirmation = new MeetingBudgetConfirmation(over);
        if (budgetApproval !== confirmation.approval) throw confirmation;
      }
    }
    const written: Change['ops'] = [];
    const adapter = this.adapter;
    this.applying = true;
    try {
      for (const op of ops) {
        if (this.adapter !== adapter) return null;
        const result = await adapter.write(op.before, op.after, op);
        written.push({ ...op, after: result });
        op.after = result;
      }
    } catch (err) {
      // Roll back anything that reached the remote calendar in this batch.
      for (const w of written.reverse()) {
        try {
          if (this.adapter === adapter) await adapter.write(w.after, w.before, w);
        } catch {
          /* surfaced below */
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (this.adapter === adapter) this.updateProposal(id, { status: 'failed', error: msg });
      return null;
    } finally {
      this.applying = false;
    }
    if (this.adapter !== adapter) return null;
    const change: Change = { id: newId('chg'), at: new Date().toISOString(), label: p.title, ops };
    this.commitOps(ops);
    this.set({
      changes: [...this.state.changes, change],
      highlight: ops.map((o) => o.after?.id).filter(Boolean) as string[],
    });
    this.updateProposal(id, { status: 'applied', changeId: change.id });
    return change;
  }

  /** Undo a change; a batch is reversed as one unit. */
  async undo(changeId: string): Promise<boolean> {
    const ch = this.state.changes.find((c) => c.id === changeId);
    if (!ch || ch.undone) return false;
    const reversed = ch.ops.map((o) => ({ ...o, before: o.after, after: o.before })).reverse();
    const adapter = this.adapter;
    for (const op of reversed) {
      if (this.adapter !== adapter) return false;
      await adapter.write(op.before, op.after, op);
    }
    if (this.adapter !== adapter) return false;
    this.commitOps(reversed);
    this.set({
      changes: this.state.changes.map((c) => (c.id === changeId ? { ...c, undone: true } : c)),
      highlight: [],
    });
    const prop = Object.values(this.state.proposals).find((p) => p.changeId === changeId);
    if (prop) this.updateProposal(prop.id, { status: 'undone' });
    return true;
  }

  private commitOps(ops: Change['ops']) {
    let events = [...this.state.events];
    for (const { before, after } of ops) {
      if (before) events = events.filter((e) => e.id !== before.id);
      if (after) events = events.filter((e) => e.id !== after.id).concat(after);
    }
    this.set({ events });
  }

  /** Replace events from a sync (remote is authoritative). */
  replaceEvents(events: CalEvent[]) {
    this.set({ events });
  }

  /** Remember the current calendar as "last seen" for recentChanges(). */
  markSeen() {
    const snapshot: StoreState['snapshot'] = {};
    for (const e of this.state.events) snapshot[e.id] = { start: e.start, end: e.end, status: e.status, title: e.title };
    this.set({ snapshot });
  }
}

import type { CalEvent, Prefs, ProposalItem } from '../types';
import { dateKey, weekStart } from '../time';

export function mergedMinutes(events: CalEvent[]): number {
  const intervals = events.map((event) => [Date.parse(event.start), Date.parse(event.end)]).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current: number[] | undefined;
  for (const interval of intervals) {
    if (!current || interval[0] > current[1]) {
      if (current) total += current[1] - current[0];
      current = interval;
    } else {
      current[1] = Math.max(current[1], interval[1]);
    }
  }
  if (current) total += current[1] - current[0];
  return total / 60_000;
}

/** Meeting hours in the Mon–Sun week containing date (user time zone). */
export function weekMeetingHours(events: CalEvent[], date: string, prefs: Prefs): number {
  const monday = weekStart(date);
  const days = new Map<string, CalEvent[]>();
  for (const event of events) {
    if (event.status === 'cancelled' || event.allDay || event.kind === 'focus') continue;
    const eventDay = dateKey(event.start, prefs.timezone);
    if (weekStart(eventDay) !== monday) continue;
    const day = days.get(eventDay) ?? [];
    day.push(event);
    days.set(eventDay, day);
  }
  let minutes = 0;
  for (const day of days.values()) minutes += mergedMinutes(day);
  return Math.round(minutes / 60 * 100) / 100;
}

export function meetingBudgetWeeks(items: ProposalItem[], tz: string) {
  const weeks = new Set<string>();
  for (const item of items) {
    const event = item.after;
    if (item.kind === 'create' && event && !event.allDay && event.kind !== 'focus') {
      weeks.add(weekStart(dateKey(event.start, tz)));
    }
  }
  return [...weeks].sort();
}

export class MeetingBudgetConfirmation extends Error {
  readonly approval: string;

  constructor(readonly weeks: { monday: string; hours: number; limit: number }[]) {
    super('Confirm to add meetings over your weekly budget.');
    this.approval = JSON.stringify(weeks);
  }
}

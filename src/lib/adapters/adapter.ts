import type { CalEvent } from '../types';

/**
 * A calendar backend. write(before, after) covers create (before=null),
 * update (both set) and delete (after=null). It resolves with the event as
 * the backend stored it, or rejects; the store rolls back on rejection.
 */
export interface CalendarAdapter {
  readonly name: 'sample' | 'google';
  write(before: CalEvent | null, after: CalEvent | null, options?: { notifyGuests?: boolean }): Promise<CalEvent | null>;
  /** Pull changes since the last sync. Returns the full event list, or null if nothing changed. */
  sync?(current: CalEvent[]): Promise<CalEvent[] | null>;
}

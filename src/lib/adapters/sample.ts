import type { CalEvent } from '../types';
import type { CalendarAdapter } from './adapter';

/** In-memory backend for sample mode. Can be told to fail, to exercise rollback. */
export class SampleAdapter implements CalendarAdapter {
  readonly name = 'sample' as const;
  failNext = 0;

  async write(_before: CalEvent | null, after: CalEvent | null): Promise<CalEvent | null> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('Sample backend rejected the write (simulated failure).');
    }
    return after ? { ...after, updatedAt: new Date().toISOString() } : null;
  }
}

import { Store, DEFAULT_PREFS } from '../src/lib/store';
import { seedWeek } from '../src/lib/seed';
import { at } from '../src/lib/time';

/** A fixed "now": Wed 25 Nov 2026, 9:10 am IST — the demo moment. */
export const NOW = new Date('2026-11-25T03:40:00Z');
export const TZ = 'Asia/Kolkata';

export function makeStore(now = NOW) {
  const seed = seedWeek(now, TZ);
  const store = new Store({ events: seed.events, snapshot: seed.snapshot, prefs: { ...DEFAULT_PREFS, timezone: TZ } });
  return { store, ...seed };
}

export const local = (date: string, hhmm: string, tz = TZ) => {
  const [h, m] = hhmm.split(':').map(Number);
  return at(date, h * 60 + m, tz).toISOString();
};

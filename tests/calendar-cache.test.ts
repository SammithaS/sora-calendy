import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { expect, it, vi } from 'vitest';
import { loadFeedback, loadState, saveState, wipeAll, type Persisted } from '../src/lib/persistence';
import { DEFAULT_PREFS } from '../src/lib/store';

it('removes legacy live calendar data and keeps future live data out of browser storage', async () => {
  const legacy = new Dexie('sora-calendy');
  legacy.version(1).stores({ kv: 'key' });
  const cached: Persisted = {
    prefs: { ...DEFAULT_PREFS, mode: 'live' },
    events: [{
      id: 'g-old', title: 'Old calendar event', start: '2026-11-25T10:00:00Z', end: '2026-11-25T11:00:00Z',
      organizerSelf: true, attendees: [], source: 'google',
    }],
    snapshot: { 'g-old': { title: 'Old calendar event', start: '2026-11-25T10:00:00Z', end: '2026-11-25T11:00:00Z' } },
    changes: [{ id: 'change', at: '2026-11-25T10:00:00Z', label: 'Old calendar change', ops: [] }],
  };
  await legacy.table('kv').put({ key: 'state', value: cached });
  await legacy.table('kv').put({ key: 'feedback', value: [{ reply: 'Old calendar reply' }] });
  const expected = { prefs: cached.prefs, events: [], snapshot: {}, changes: [] };
  try {
    expect(await loadState()).toEqual(expected);
    expect(await loadFeedback()).toEqual([]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    saveState(cached);
    await vi.advanceTimersByTimeAsync(301);
    expect(await loadState()).toEqual(expected);
  } finally {
    vi.useRealTimers();
    legacy.close();
    await wipeAll();
  }
});

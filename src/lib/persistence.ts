// On-device storage (IndexedDB via Dexie). Nothing leaves the device except
// calls to Google (Calendar, and Gemini when a key is set).
import Dexie, { type Table } from 'dexie';
import type { StoreState } from './store';

interface KV { key: string; value: unknown }

class DB extends Dexie {
  kv!: Table<KV, string>;
  constructor() {
    super('sora-calendy');
    this.version(1).stores({ kv: 'key' });
    this.version(2).stores({ kv: 'key' }).upgrade(async (transaction) => {
      const kv = transaction.table<KV>('kv');
      const row = await kv.get('state');
      if (row?.value) await kv.put({ key: 'state', value: withoutLiveCalendar(row.value as Persisted) });
      // Older feedback could include Chat replies with live event details.
      await kv.delete('feedback');
    });
  }
}

let db: DB | null = null;
function getDb() {
  if (!db) db = new DB();
  return db;
}

export type Persisted = Pick<StoreState, 'events' | 'snapshot' | 'changes' | 'prefs'> & { seededFor?: string };

function withoutLiveCalendar(state: Persisted): Persisted {
  if (state.prefs?.mode !== 'live' && !state.events?.some((event) => event.source === 'google')) return state;
  return { prefs: state.prefs, events: [], snapshot: {}, changes: [] };
}

export async function loadState(): Promise<Persisted | null> {
  try {
    const row = await getDb().kv.get('state');
    return (row?.value as Persisted) ?? null;
  } catch {
    return null;
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
export function saveState(s: Persisted) {
  clearTimeout(timer);
  const safe = withoutLiveCalendar(s);
  timer = setTimeout(() => {
    getDb().kv.put({ key: 'state', value: safe }).catch(() => {});
  }, 300);
}

export interface FeedbackCase { at: string; request: string; reply: string; scope: string; engine: string }

/** Thumbs-down cases, saved without emails or phone numbers, for the eval set. */
export async function saveFeedback(c: FeedbackCase) {
  const scrub = (s: string) => s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>').replace(/\+?\d[\d\s-]{8,}\d/g, '<phone>');
  const row = await getDb().kv.get('feedback');
  const list = (row?.value as FeedbackCase[]) ?? [];
  list.push({ ...c, request: scrub(c.request), reply: scrub(c.reply).slice(0, 600) });
  await getDb().kv.put({ key: 'feedback', value: list });
}

export async function loadFeedback(): Promise<FeedbackCase[]> {
  const row = await getDb().kv.get('feedback');
  return (row?.value as FeedbackCase[]) ?? [];
}

export async function wipeAll() {
  await getDb().delete();
  db = null;
}

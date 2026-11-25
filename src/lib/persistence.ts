// On-device storage (IndexedDB via Dexie). Nothing leaves the device except
// calls to Google (Calendar, and Gemini when a key is set).
import Dexie from 'dexie';
import type { StoreState } from './store';

interface KV { key: string; value: unknown }

const DB_NAME = 'sora-calendy';
let db: Promise<Dexie> | null = null;

async function openDb(): Promise<Dexie> {
  // Opening the existing schema avoids a version upgrade that can wait for other tabs.
  const existing = new Dexie(DB_NAME);
  try {
    return await existing.open();
  } catch (error) {
    if ((error as Error).name !== 'NoSuchDatabaseError') throw error;
    const fresh = new Dexie(DB_NAME);
    fresh.version(1).stores({ kv: 'key' });
    return fresh.open();
  }
}

function getDb() {
  if (!db) db = openDb().catch((error) => { db = null; throw error; });
  return db;
}

export type Persisted = Pick<StoreState, 'events' | 'snapshot' | 'changes' | 'prefs'> & { seededFor?: string };

function withoutLiveCalendar(state: Persisted): Persisted {
  if (state.prefs?.mode !== 'live' && !state.events?.some((event) => event.source === 'google')) return state;
  return { prefs: state.prefs, events: [], snapshot: {}, changes: [] };
}

export async function loadState(): Promise<Persisted | null> {
  try {
    const database = await getDb();
    const kv = database.table<KV>('kv');
    return await database.transaction('rw', kv, async () => {
      const row = await kv.get('state');
      const state = row?.value as Persisted | undefined;
      const safe = state && withoutLiveCalendar(state);
      if (safe && safe !== state) await kv.put({ key: 'state', value: safe });
      if (!(await kv.get('calendar-cache-cleaned'))) {
        // Feedback from older builds could include chat replies with live event details.
        await kv.delete('feedback');
        await kv.put({ key: 'calendar-cache-cleaned', value: true });
      }
      return safe ?? null;
    });
  } catch {
    return null;
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
export function saveState(s: Persisted) {
  clearTimeout(timer);
  const safe = withoutLiveCalendar(s);
  timer = setTimeout(() => {
    getDb().then((database) => database.table<KV>('kv').put({ key: 'state', value: safe })).catch(() => {});
  }, 300);
}

export interface FeedbackCase { at: string; request: string; reply: string; scope: string; engine: string }

/** Thumbs-down cases, saved without emails or phone numbers, for the eval set. */
export async function saveFeedback(c: FeedbackCase) {
  const scrub = (s: string) => s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>').replace(/\+?\d[\d\s-]{8,}\d/g, '<phone>');
  const kv = (await getDb()).table<KV>('kv');
  const row = await kv.get('feedback');
  const list = (row?.value as FeedbackCase[]) ?? [];
  list.push({ ...c, request: scrub(c.request), reply: scrub(c.reply).slice(0, 600) });
  await kv.put({ key: 'feedback', value: list });
}

export async function loadFeedback(): Promise<FeedbackCase[]> {
  const row = await (await getDb()).table<KV>('kv').get('feedback');
  return (row?.value as FeedbackCase[]) ?? [];
}

export async function wipeAll() {
  clearTimeout(timer);
  await (await getDb()).delete();
  db = null;
}

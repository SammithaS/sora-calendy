// App-level singletons and boot logic.
import { useSyncExternalStore } from 'react';
import { Store, DEFAULT_PREFS } from './lib/store';
import { Assistant } from './lib/ai/assistant';
import { seedWeek } from './lib/seed';
import { dateKey, overlaps, weekBounds, weekStart } from './lib/time';
import type { CalEvent } from './lib/types';
import { loadState, saveState } from './lib/persistence';
import { GoogleAdapter, GoogleReconnectRequired, clearGoogleMeetAccess, hostedCalendarSession, signOutGoogle, allowsLocalGoogleClientOverride, gisTokenProvider, desktopTokenProvider, googleClientIdFor, isDesktopApp, isHostedServerAuth, loadSharedGoogleClientId, prepareGoogleSignIn, serverTokenProvider } from './lib/adapters/google';
import { SampleAdapter } from './lib/adapters/sample';
import { startGooglePush, type GooglePushStatus } from './lib/adapters/google-push';
import { clearAgentLog } from './lib/agent-log';

export const store = new Store();
export const localGeminiModel: string = import.meta.env.SORA_LOCAL_GEMINI_MODEL ?? '';
export const assistant = new Assistant(store, localGeminiModel ? {
  model: localGeminiModel,
  baseUrl: `${location.origin}/api/local-gemini`,
} : undefined, refreshAssistantCalendar, verifyHostedCalendar);

/**
 * Gemini runs through a server route that holds the API key: Vercel's /api/gemini in production
 * (GEMINI_API_KEY env var), or the Vite dev proxy with .env.local locally. The browser never has the key.
 */
async function loadServerGemini() {
  if (localGeminiModel) { store.set({ aiModel: localGeminiModel }); return; }
  try {
    const res = await fetch('/api/gemini', { cache: 'no-store' });
    const body = res.ok ? await res.json() : null;
    const model = typeof body?.model === 'string' ? body.model : '';
    assistant.setServerGemini(model ? { model, baseUrl: `${location.origin}/api/gemini` } : undefined);
    store.set({ aiModel: model });
  } catch {
    store.set({ aiModel: '' });
  }
}

export function useStore() {
  return useSyncExternalStore(store.subscribe, store.getState);
}

let seededFor = '';

function persist() {
  const s = store.state;
  saveState({
    events: s.events, snapshot: s.snapshot, changes: s.changes, prefs: s.prefs, seededFor,
  });
}

export function reseedSample(now = new Date()) {
  const seed = seedWeek(now, store.state.prefs.timezone);
  seededFor = dateKey(now, store.state.prefs.timezone);
  store.adapter = new SampleAdapter();
  store.set({
    events: seed.events, snapshot: seed.snapshot, changes: [], proposals: {}, highlight: [],
    prefs: { ...store.state.prefs, mode: 'sample' },
    calendarEpoch: store.state.calendarEpoch + 1,
    googleAuthError: '',
    syncStatus: 'Sample mode — a seeded week, nothing is sent to Google.',
  });
}

export async function boot() {
  const saved = await loadState();
  if (saved) {
    // geminiApiKey is cleared: keys typed into the old Settings field are wiped from this browser.
    store.set({ prefs: { ...DEFAULT_PREFS, ...saved.prefs, geminiApiKey: '', weights: { ...DEFAULT_PREFS.weights, ...saved.prefs?.weights } } });
  }
  await loadServerGemini();
  const today = dateKey(new Date(), store.state.prefs.timezone);
  await loadSharedGoogleClientId();
  const googleClientId = googleClientIdFor(store.state.prefs.googleClientId);
  prepareGoogleSignIn(googleClientId);
  const url = new URL(location.href);
  const outcome = isHostedServerAuth() ? url.searchParams.get('google') : null;
  const reason = url.searchParams.get('reason');
  if (outcome === 'connected' || outcome === 'error') {
    url.searchParams.delete('google');
    url.searchParams.delete('reason');
    history.replaceState(history.state, '', url);
  }
  if (outcome === 'connected') {
    signalCalendarChange();
    void resumeGoogle();
  } else if (store.state.prefs.mode === 'live' && (googleClientId || isHostedServerAuth())) {
    void resumeGoogle();
  } else if (saved && saved.seededFor === today && saved.prefs?.mode !== 'live') {
    seededFor = today;
    store.set({ events: saved.events, snapshot: saved.snapshot, changes: saved.changes, syncStatus: 'Sample mode — a seeded week, nothing is sent to Google.' });
  } else {
    if (store.state.prefs.mode === 'live') store.set({ prefs: { ...store.state.prefs, mode: 'sample' } });
    reseedSample();
  }
  if (outcome === 'error') {
    const message = reason === 'setup' ? 'Ask the admin to check that the saved Google client ID and secret are from the same Web OAuth client.'
      : reason === 'consent' ? 'Google Calendar access wasn’t granted. Try connecting again.'
        : reason === 'state' ? 'Google sign-in expired. Start again from Connect Google Calendar.'
          : 'Google sign-in was temporarily unavailable. Try again.';
    store.set({ googleAuthError: message });
  }
  store.onPersist = persist;
  persist();
  window.addEventListener('storage', (event) => {
    if (event.key === CALENDAR_CHANGE && browserSession) void verifyHostedCalendar().catch(() => {});
  });
  window.addEventListener('pageshow', refreshVisibleWeek);
  document.addEventListener('visibilitychange', refreshVisibleWeek);
  window.addEventListener('pagehide', () => { if (store.state.prefs.mode === 'live') store.markSeen(); });
}

let pollTimer: ReturnType<typeof setInterval> | undefined;
let calendarController: AbortController | undefined;
let browserSession: string | undefined;
const CALENDAR_CHANGE = 'sora-calendar-connection-change';
let sessionCheck: { id: string; task: Promise<void> } | undefined;
let stopPush: (() => void) | undefined;
let pushStatus: GooglePushStatus = { webhookUrl: null, message: 'Connect Google Calendar to check for push support' };
const pushListeners = new Set<() => void>();
function setPushStatus(status: GooglePushStatus) {
  if (status.message === pushStatus.message && status.webhookUrl === pushStatus.webhookUrl) return;
  pushStatus = status;
  pushListeners.forEach((listener) => listener());
}
function subscribePush(listener: () => void) {
  pushListeners.add(listener);
  return () => { pushListeners.delete(listener); };
}
export function useGooglePushStatus() {
  return useSyncExternalStore(subscribePush, () => pushStatus);
}

const WEEK_POLL_MS = 5 * 60_000;
let lastWeekSync: { adapter: GoogleAdapter; monday: string; at: number } | undefined;
let lastAssistantSync: { adapter: GoogleAdapter; at: number } | undefined;
const rangeRequests = new WeakMap<GoogleAdapter, Map<string, Promise<void>>>();

function refreshRange(adapter: GoogleAdapter, start: string, end: string, trace?: number): Promise<void> {
  let pending = rangeRequests.get(adapter);
  if (!pending) {
    pending = new Map();
    rangeRequests.set(adapter, pending);
  }
  const key = start + '/' + end;
  const existing = pending.get(key);
  if (existing) return existing;
  // Serialize snapshots so overlapping ranges cannot overwrite newer results.
  const queue = [...pending.values()];
  const task = Promise.allSettled(queue).then(async () => {
    if (store.adapter !== adapter) return;
    const before = new Map(store.state.events.map((event) => [event.id, event]));
    const { events, cancelled } = await adapter.listRange(start, end, trace);
    if (store.adapter !== adapter) return;
    const current = new Map(store.state.events.map((event) => [event.id, event]));
    const covers = (event: CalEvent) => overlaps(event.start, event.end, start, end);
    const merged = new Map([...current].filter(([id, event]) => !covers(event) || before.get(id) !== event));
    for (const id of cancelled) {
      const event = current.get(id);
      if (event && before.get(id) === event) merged.set(id, { ...event, status: 'cancelled' });
    }
    for (const event of events) {
      // Keep writes committed by the user while Google was answering this read.
      if (before.get(event.id) === current.get(event.id)) merged.set(event.id, event);
    }
    store.replaceEvents([...merged.values()]);
  }).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export async function syncCalendarWeek(monday: string) {
  const adapter = store.adapter;
  if (!(adapter instanceof GoogleAdapter)) throw new Error('Google Calendar is still connecting.');
  const { start, end } = weekBounds(monday, store.tz);
  await refreshRange(adapter, start, end);
}

async function syncNow(allowRecent = false): Promise<boolean> {
  const adapter = store.adapter;
  if (!(adapter instanceof GoogleAdapter)) return false;
  const monday = weekStart(dateKey(new Date(), store.tz));
  if (allowRecent && lastWeekSync?.adapter === adapter && lastWeekSync.monday === monday
    && Date.now() - lastWeekSync.at < 60_000) return true;
  try {
    await syncCalendarWeek(monday);
    if (store.adapter !== adapter) return false;
    lastWeekSync = { adapter, monday, at: Date.now() };
    store.set({ syncStatus: `Live — synced with Google at ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: store.state.prefs.timezone })} (read verified)` });
    return true;
  } catch (err) {
    if (store.adapter === adapter) store.set({ syncStatus: `Live — sync failed: ${(err as Error).message} (not verified)` });
    return false;
  }
}

function refreshVisibleWeek() {
  if (document.hidden || !(store.adapter instanceof GoogleAdapter)) return;
  void verifyHostedCalendar().then(() => syncNow(true)).catch(() => {});
}

async function refreshAssistantCalendar(now: Date, trace: number) {
  const adapter = store.adapter;
  if (store.state.prefs.mode === 'live' && !(adapter instanceof GoogleAdapter)) {
    throw new Error('Connect Google Calendar first.');
  }
  if (!(adapter instanceof GoogleAdapter)) return;
  await verifyHostedCalendar();
  if (store.adapter !== adapter) throw new GoogleReconnectRequired();
  if (lastAssistantSync?.adapter === adapter && Date.now() - lastAssistantSync.at < WEEK_POLL_MS) return;
  const start = new Date(now.getTime() - 30 * 86400000).toISOString();
  const end = new Date(now.getTime() + 90 * 86400000).toISOString();
  await refreshRange(adapter, start, end, trace);
  if (store.adapter === adapter) lastAssistantSync = { adapter, at: Date.now() };
}

function signalCalendarChange() {
  try {
    localStorage.setItem(CALENDAR_CHANGE, crypto.randomUUID());
  } catch { /* Focus and request checks still verify the session. */ }
}

function invalidateHostedSession(id: string) {
  if (browserSession !== id) return;
  useSampleMode();
  store.set({ googleAuthError: 'The Google Calendar connection changed. Connect your account to continue.' });
}

function verifyHostedCalendar(): Promise<void> {
  const id = browserSession;
  if (!id) return Promise.resolve();
  if (sessionCheck?.id === id) return sessionCheck.task;
  const task = hostedCalendarSession().then((current) => {
    if (id !== current || browserSession !== id) throw new GoogleReconnectRequired();
  }).catch((error) => {
    if (error instanceof GoogleReconnectRequired) invalidateHostedSession(id);
    throw error;
  }).finally(() => { if (sessionCheck?.task === task) sessionCheck = undefined; });
  sessionCheck = { id, task };
  return task;
}

async function resumeGoogle() {
  try {
    await connectGoogle(false);
  } catch (err) {
    if (err instanceof GoogleReconnectRequired) {
      useSampleMode();
      return;
    }
    store.set({ syncStatus: `Live — sync failed: ${(err as Error).message} (not verified)` });
  }
}

export async function connectGoogle(interactive = true) {
  const { googleClientId: override, googleClientSecret, timezone } = store.state.prefs;
  const googleClientId = googleClientIdFor(override);
  const hosted = isHostedServerAuth();
  if (!googleClientId && (interactive || !hosted)) throw new Error(allowsLocalGoogleClientOverride()
    ? 'Add a Google OAuth client ID in Settings first.'
    : 'An admin needs to set up Google Calendar sign-in for this site.');
  let getPushToken: (() => Promise<string>) | undefined;
  let getToken: () => Promise<string>;
  let session: string | undefined;
  if (hosted) {
    if (interactive) {
      store.set({ googleAuthError: '' });
      location.assign('/api/google-auth?action=start');
      return;
    }
    session = await hostedCalendarSession();
    const id = session;
    const token = serverTokenProvider(id);
    getToken = async () => {
      try { return await token(); }
      catch (error) {
        if (error instanceof GoogleReconnectRequired) invalidateHostedSession(id);
        throw error;
      }
    };
    getPushToken = getToken;
  } else if (isDesktopApp()) {
    const desktop = desktopTokenProvider(googleClientId, googleClientSecret);
    if (interactive) await desktop(true);
    getToken = () => desktop(false);
  } else {
    const browser = gisTokenProvider(googleClientId);
    // Consent stays tied to the button click. Preserve the existing calendar if the popup is cancelled.
    if (interactive) await browser(true);
    getToken = () => browser(false);
    getPushToken = getToken;
  }
  clearInterval(pollTimer);
  stopPush?.();
  stopPush = undefined;
  calendarController?.abort();
  calendarController = new AbortController();
  browserSession = session;
  clearGoogleMeetAccess();
  assistant.resetCalendar();
  clearAgentLog();
  setPushStatus({ webhookUrl: null, message: 'Checking push support' });
  const ad = new GoogleAdapter(getToken, timezone, undefined, calendarController.signal);
  store.adapter = ad;
  store.set({
    events: [], snapshot: {}, changes: [], proposals: {}, highlight: [],
    calendarEpoch: store.state.calendarEpoch + 1,
    prefs: { ...store.state.prefs, mode: 'live' },
    googleAuthError: '',
    syncStatus: interactive ? 'Connecting to Google…' : 'Live — reconnecting…',
  });
  const synced = await syncNow();
  if (store.adapter !== ad) return;
  if (synced) store.markSeen();
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshVisibleWeek, WEEK_POLL_MS);
  window.addEventListener('focus', refreshVisibleWeek);
  if (getPushToken) stopPush = startGooglePush(getPushToken, syncNow, setPushStatus);
  else setPushStatus({ webhookUrl: null, message: 'Desktop app uses regular sync' });
}

export function useSampleMode() {
  clearInterval(pollTimer);
  stopPush?.();
  stopPush = undefined;
  calendarController?.abort();
  calendarController = undefined;
  browserSession = undefined;
  assistant.resetCalendar();
  clearAgentLog();
  clearGoogleMeetAccess();
  setPushStatus({ webhookUrl: null, message: 'Connect Google Calendar to check for push support' });
  window.removeEventListener('focus', refreshVisibleWeek);
  reseedSample();
}

export async function disconnectGoogle() {
  const id = browserSession;
  try {
    await signOutGoogle(id);
  } catch (error) {
    if (id && error instanceof GoogleReconnectRequired) {
      invalidateHostedSession(id);
      return;
    }
    throw error;
  }
  if (browserSession !== id) return;
  useSampleMode();
  signalCalendarChange();
}

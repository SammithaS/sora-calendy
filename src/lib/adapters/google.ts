// Live mode: Google Calendar API v3, called directly from the device.
// Writes go to Google first; the local copy is replaced with Google's
// version. Reads use incremental sync tokens with a full sync on 410 Gone.
import type { CalEvent } from '../types';
import { at, DEFAULT_TZ } from '../time';
import { MEET_SCOPE, MeetConsentRequired, meetCode } from './meet';
import type { CalendarAdapter } from './adapter';

const API = 'https://www.googleapis.com/calendar/v3';
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

interface GEvent {
  id: string;
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType: string; uri?: string }[] };
  status?: string;
  summary?: string;
  description?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email?: string; displayName?: string; self?: boolean; optional?: boolean; organizer?: boolean }[];
  organizer?: { email?: string; displayName?: string; self?: boolean };
  updated?: string;
  eventType?: string;
}

export function fromGoogle(g: GEvent, tz = DEFAULT_TZ): CalEvent | null {
  const allDay = g.start?.date && g.end?.date ? { start: g.start.date, end: g.end.date } : undefined;
  const start = allDay ? at(allDay.start, 0, tz) : g.start?.dateTime;
  const end = allDay ? at(allDay.end, 0, tz) : g.end?.dateTime;
  if (!start || !end) return null;
  const others = (g.attendees ?? []).filter((a) => !a.self);
  return {
    id: `g-${g.id}`,
    remoteId: g.id,
    title: g.summary ?? '(no title)',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    ...(allDay ? { allDay } : {}),
    attendees: others.map((a) => ({ name: a.displayName ?? a.email ?? 'Guest', email: a.email })),
    organizerSelf: g.organizer?.self ?? true,
    organizer: g.organizer?.displayName ?? g.organizer?.email,
    source: 'google',
    kind: g.eventType === 'focusTime' || /^focus/i.test(g.summary ?? '') ? 'focus' : 'meeting',
    optional: (g.attendees ?? []).some((a) => a.self && a.optional),
    external: others.some((a) => a.email && g.organizer?.email && a.email.split('@')[1] !== g.organizer.email.split('@')[1]),
    description: g.description,
    status: g.status === 'cancelled' ? 'cancelled' : 'confirmed',
    updatedAt: g.updated,
  };
}

export function toGoogle(e: CalEvent, tz: string) {
  return {
    summary: e.title,
    description: e.description,
    start: e.allDay ? { date: e.allDay.start } : { dateTime: e.start, timeZone: tz },
    end: e.allDay ? { date: e.allDay.end } : { dateTime: e.end, timeZone: tz },
    ...(e.kind === 'focus' ? { transparency: 'opaque' } : {}),
  };
}

export class GoogleError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

export class GoogleAdapter implements CalendarAdapter {
  readonly name = 'google' as const;
  syncToken: string | null = null;

  constructor(
    private getToken: () => Promise<string>,
    private tz: string,
    private fetchFn: typeof fetch = (...a) => fetch(...a),
    private calendarId = 'primary',
  ) {}

  async meetingCode(eventId: string) {
    const event: GEvent = await this.call(`/events/${encodeURIComponent(eventId)}?fields=hangoutLink,conferenceData(entryPoints)`);
    const code = meetCode(event.hangoutLink) ?? event.conferenceData?.entryPoints
      ?.filter((point) => point.entryPointType === 'video').map((point) => meetCode(point.uri)).find(Boolean);
    if (!code) throw new Error('This event has no Google Meet link.');
    return code;
  }

  private async call(path: string, init: RequestInit = {}): Promise<any> {
    const token = await this.getToken();
    const res = await this.fetchFn(`${API}/calendars/${encodeURIComponent(this.calendarId)}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
    if (res.status === 401 && tokenCache?.token === token) tokenCache = null;
    if (res.status === 204) return null;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new GoogleError(res.status, body?.error?.message ?? `Google Calendar returned ${res.status}`);
    return body;
  }

  async write(before: CalEvent | null, after: CalEvent | null, { notifyGuests = false } = {}): Promise<CalEvent | null> {
    const updates = notifyGuests ? 'all' : 'none';
    if (!before && after) {
      const attendees = notifyGuests ? after.attendees.flatMap((guest) => guest.email ? [{ email: guest.email }] : []) : [];
      const g = await this.call(`/events?sendUpdates=${updates}`, {
        method: 'POST',
        body: JSON.stringify({ ...toGoogle(after, this.tz), ...(attendees.length ? { attendees } : {}) }),
      });
      return fromGoogle(g, this.tz);
    }
    if (before && after) {
      const id = before.remoteId ?? after.remoteId;
      if (!id) throw new Error('This event has no Google id.');
      const { summary, start, end } = toGoogle(after, this.tz);
      const g = await this.call(`/events/${encodeURIComponent(id)}?sendUpdates=none`, {
        method: 'PATCH',
        body: JSON.stringify({ summary, start, end }),
      });
      return fromGoogle(g, this.tz);
    }
    if (before && !after) {
      if (!before.remoteId) throw new Error('This event has no Google id.');
      await this.call(`/events/${encodeURIComponent(before.remoteId)}?sendUpdates=${updates}`, { method: 'DELETE' });
      return null;
    }
    return null;
  }

  /** Incremental sync; falls back to a full sync when the token is missing or 410 Gone. */
  async sync(current: CalEvent[]): Promise<CalEvent[] | null> {
    if (!this.syncToken) return this.fullSync();
    let changed: GEvent[] = [];
    try {
      changed = await this.pages({ syncToken: this.syncToken, singleEvents: 'true' });
    } catch (err) {
      if (err instanceof GoogleError && err.status === 410) { this.syncToken = null; return this.fullSync(); }
      throw err;
    }
    if (!changed.length) return null;
    const byId = new Map(current.map((e) => [e.id, e]));
    for (const g of changed) {
      const mapped = fromGoogle(g, this.tz);
      if (g.status === 'cancelled') {
        const prev = byId.get(`g-${g.id}`);
        if (prev) byId.set(prev.id, { ...prev, status: 'cancelled' });
      } else if (mapped) byId.set(mapped.id, mapped);
    }
    return [...byId.values()];
  }

  private async fullSync(): Promise<CalEvent[]> {
    const min = new Date(Date.now() - 30 * 86400000).toISOString();
    const max = new Date(Date.now() + 90 * 86400000).toISOString();
    const items = await this.pages({ timeMin: min, timeMax: max, singleEvents: 'true' });
    return items.filter((g) => g.status !== 'cancelled').map((g) => fromGoogle(g, this.tz)).filter(Boolean) as CalEvent[];
  }

  private async pages(params: Record<string, string>): Promise<GEvent[]> {
    const out: GEvent[] = [];
    let pageToken: string | undefined;
    do {
      const q = new URLSearchParams({ ...params, maxResults: '250', ...(pageToken ? { pageToken } : {}) });
      const body = await this.call(`/events?${q}`);
      out.push(...(body.items ?? []));
      pageToken = body.nextPageToken;
      if (body.nextSyncToken) this.syncToken = body.nextSyncToken;
    } while (pageToken);
    return out;
  }
}

// ───────────── Google Identity Services (browser token flow) ─────────────

declare global {
  interface Window {
    google?: any;
    /** Present only inside the Electron desktop app (electron/preload.cjs). */
    soraDesktop?: {
      googleToken(cfg: { clientId: string; clientSecret: string; interactive: boolean; meet?: boolean }): Promise<string>;
      googleSignOut(): Promise<void>;
    };
  }
}

export const isDesktopApp = () => typeof window !== 'undefined' && !!window.soraDesktop;

/** Shared client ID set by the admin on the server (api/google-client.ts); loaded at startup. */
let serverClientId = '';

export function configuredWebGoogleClientId(): string {
  if (isDesktopApp()) return '';
  // Only the ID the admin added in the app (Settings → Admin setup). No build-time or Vercel variable.
  return serverClientId;
}

/** Fetch the client ID the admin added in the app. Empty when none is set or no server is running (local dev, desktop). */
export async function loadSharedGoogleClientId(fetchFn: typeof fetch = (...a) => fetch(...a)): Promise<string> {
  if (isDesktopApp()) return '';
  try {
    const res = await fetchFn('/api/google-client', { cache: 'no-store' });
    const body = res.ok ? await res.json() : null;
    serverClientId = typeof body?.clientId === 'string' ? body.clientId : '';
  } catch {
    serverClientId = '';
  }
  return configuredWebGoogleClientId();
}

export type AdminAction = { action: 'status' }
  | { action: 'set'; clientId: string; clientSecret: string; setupKey: string }
  | { action: 'remove'; setupKey?: string };

export async function adminGoogleClient(req: AdminAction, fetchFn: typeof fetch = (...a) => fetch(...a)): Promise<{ configured: boolean; canRemove: boolean }> {
  let res: Response;
  try {
    res = await fetchFn('/api/google-client', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  } catch {
    throw new Error('Could not reach the server.');
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 404) throw new Error('Admin setup needs the hosted site (the server part isn’t running here).');
  if (!res.ok) throw new Error(body.error ?? `Server returned ${res.status}.`);
  return { configured: Boolean(body.configured), canRemove: Boolean(body.canRemove) };
}

export function allowsLocalGoogleClientOverride(): boolean {
  return isDesktopApp() || (typeof window !== 'undefined'
    && ['localhost', '127.0.0.1', '[::1]'].includes(window.location?.hostname));
}

export function isHostedServerAuth(): boolean {
  return typeof window !== 'undefined' && !!window.location?.hostname && !allowsLocalGoogleClientOverride();
}

export function googleClientIdFor(override: string): string {
  const local = allowsLocalGoogleClientOverride() ? override.trim() : '';
  return local || configuredWebGoogleClientId();
}

/** Desktop app: sign in through the system browser (loopback redirect), handled by the Electron main process. */
export function desktopTokenProvider(clientId: string, clientSecret: string): (interactive?: boolean) => Promise<string> {
  return (interactive = true) => window.soraDesktop!.googleToken({ clientId, clientSecret, interactive });
}

let tokenCache: { token: string; exp: number; clientId: string } | null = null;
let meetTokenCache: { token: string; exp: number; clientId: string } | null = null;
let gisLoading: Promise<void> | undefined;

function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoading) return gisLoading;
  gisLoading = new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();
      reject(new Error('Could not load Google sign-in.'));
    };
    document.head.appendChild(s);
  }).finally(() => { gisLoading = undefined; });
  return gisLoading;
}

export function prepareGoogleSignIn(clientId: string) {
  if (clientId && !isDesktopApp()) void loadGis().catch(() => {});
}

export class GoogleReconnectRequired extends Error {
  constructor() {
    super('Reconnect Google Calendar to sync.');
  }
}

export function serverTokenProvider(fetchFn: typeof fetch = fetch): () => Promise<string> {
  let cached: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  return () => {
    if (cached && cached.expiresAt > Date.now() + 60000) return Promise.resolve(cached.token);
    if (pending) return pending;
    pending = (async () => {
      const res = await fetchFn('/api/google-auth?action=token', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401) throw new GoogleReconnectRequired();
      if (!res.ok) throw new Error('Google Calendar could not refresh access. Try again.');
      const body = await res.json();
      if (typeof body.access_token !== 'string' || !body.access_token || !(Number(body.expires_in) > 0)) {
        throw new Error('Google Calendar returned an invalid access token.');
      }
      cached = { token: body.access_token, expiresAt: Date.now() + Number(body.expires_in) * 1000 };
      return cached.token;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

/** Returns a function that yields a valid access token, prompting sign-in when needed. */
export function gisTokenProvider(clientId: string): (interactive?: boolean) => Promise<string> {
  return async (interactive = true) => {
    const cached = tokenCache?.clientId === clientId ? tokenCache : null;
    if (cached && cached.exp > Date.now() + 60000) return cached.token;
    if (!interactive) throw new GoogleReconnectRequired();
    if (!window.google?.accounts?.oauth2) await loadGis();
    return new Promise<string>((resolve, reject) => {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: CALENDAR_SCOPE,
        callback: (resp: any) => {
          if (resp.error) return reject(new Error(resp.error_description ?? resp.error));
          if (!resp.access_token || !resp.scope?.split(' ').includes(CALENDAR_SCOPE)) {
            return reject(new Error('Google Calendar access was not granted.'));
          }
          tokenCache = { token: resp.access_token, exp: Date.now() + Number(resp.expires_in ?? 3600) * 1000, clientId };
          resolve(resp.access_token);
        },
        error_callback: (e: any) => reject(new Error(e?.message ?? 'Sign-in was cancelled.')),
      });
      client.requestAccessToken({ prompt: cached ? '' : 'consent' });
    });
  };
}

export async function googleMeetToken(clientId: string, clientSecret: string, interactive = false): Promise<string> {
  if (window.soraDesktop) {
    try { return await window.soraDesktop.googleToken({ clientId, clientSecret, interactive, meet: true }); }
    catch (error) {
      if (!interactive) throw new MeetConsentRequired('Authorize Google Meet to continue.');
      throw error;
    }
  }
  if (!interactive && meetTokenCache?.clientId === clientId && meetTokenCache.exp > Date.now() + 60000) return meetTokenCache.token;
  if (!interactive) throw new MeetConsentRequired('Authorize Google Meet to continue.');
  if (!window.google?.accounts?.oauth2) await loadGis();
  return new Promise((resolve, reject) => {
    const oauth = window.google.accounts.oauth2;
    const client = oauth.initTokenClient({
      client_id: clientId, scope: MEET_SCOPE, include_granted_scopes: false,
      callback: (resp: { access_token?: string; expires_in?: string; error?: string; scope?: string }) => {
        if (resp.error || !resp.access_token || !resp.scope?.split(' ').includes(MEET_SCOPE)) {
          reject(new Error('Google Meet access was not granted.'));
          return;
        }
        meetTokenCache = { token: resp.access_token, exp: Date.now() + Number(resp.expires_in ?? 3600) * 1000, clientId };
        resolve(resp.access_token);
      },
      error_callback: () => reject(new Error('Google Meet authorization was cancelled or the popup was blocked.')),
    });
    client.requestAccessToken({ prompt: 'select_account' });
  });
}

export async function signOutGoogle() {
  if (isHostedServerAuth()) {
    const res = await fetch('/api/google-auth?action=signout', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error('Could not disconnect Google Calendar. Try again.');
    meetTokenCache = null;
    return;
  }
  if (window.soraDesktop) { window.soraDesktop.googleSignOut().catch(() => {}); return; }
  if (tokenCache && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(tokenCache.token, () => {});
  tokenCache = null;
  meetTokenCache = null;
}

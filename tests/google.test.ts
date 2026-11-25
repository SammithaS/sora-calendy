// Live mode can't be exercised against real Google here; these tests check the
// adapter against mocked Calendar API responses.
import { describe, expect, it, vi } from 'vitest';
import { CALENDAR_SCOPE, GoogleAdapter, fromGoogle, gisTokenProvider, googleClientIdFor, loadSharedGoogleClientId, signOutGoogle, toGoogle } from '../src/lib/adapters/google';
import { DEFAULT_PREFS, Store } from '../src/lib/store';
import { dayHealth, proposeCreate } from '../src/lib/calendar/tools';

type Call = { url: string; init?: RequestInit };

function mockFetch(responses: ((c: Call) => { status: number; body?: unknown })[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const c = { url: String(url), init };
    calls.push(c);
    const r = responses.shift()!(c);
    return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), { status: r.status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const gEvent = (id: string, start: string, end: string, extra = {}) => ({ id, summary: `Event ${id}`, start: { dateTime: start }, end: { dateTime: end }, organizer: { self: true }, ...extra });

it('uses the client ID the admin added in the app and starts Google consent only on an interactive request', async () => {
  await loadSharedGoogleClientId((async () => Response.json({ clientId: 'prototype.apps.googleusercontent.com' })) as unknown as typeof fetch);
  const start = vi.fn(({ client_id, callback }: { client_id: string; callback: (reply: unknown) => void }) => ({
    requestAccessToken: () => callback({ access_token: `token-for-${client_id}`, expires_in: '3600', scope: CALENDAR_SCOPE }),
  }));
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    google: { accounts: { oauth2: { initTokenClient: start, revoke: vi.fn() } } },
  });
  try {
    const id = googleClientIdFor('');
    expect(id).toBe('prototype.apps.googleusercontent.com');
    expect(googleClientIdFor(' override ')).toBe('override');
    vi.stubGlobal('window', { ...window, location: { hostname: 'sora-calendy.vercel.app' } });
    expect(googleClientIdFor('override')).toBe(id);
    const browser = gisTokenProvider(id);
    await expect(browser(false)).rejects.toThrow('Reconnect Google Calendar');
    expect(start).not.toHaveBeenCalled();
    await expect(browser(true)).resolves.toBe(`token-for-${id}`);
    await expect(browser(false)).resolves.toBe(`token-for-${id}`);
    await expect(gisTokenProvider('other')(false)).rejects.toThrow('Reconnect Google Calendar');
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    vi.stubGlobal('window', { ...window, location: { hostname: 'localhost' } });
    await signOutGoogle();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

describe('GoogleAdapter', () => {
  it('full sync, then incremental sync with the token', async () => {
    const { fn, calls } = mockFetch([
      () => ({ status: 200, body: { items: [gEvent('a', '2026-11-26T08:30:00Z', '2026-11-26T09:00:00Z')], nextSyncToken: 'tok1' } }),
      () => ({ status: 200, body: { items: [{ id: 'a', status: 'cancelled' }, gEvent('b', '2026-11-27T05:00:00Z', '2026-11-27T05:30:00Z')], nextSyncToken: 'tok2' } }),
    ]);
    const ad = new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn);
    const first = await ad.sync([]);
    expect(first!.map((e) => e.id)).toEqual(['g-a']);
    expect(ad.syncToken).toBe('tok1');
    const second = await ad.sync(first!);
    expect(calls[1].url).toContain('syncToken=tok1');
    expect(second!.find((e) => e.id === 'g-a')!.status).toBe('cancelled');
    expect(second!.some((e) => e.id === 'g-b')).toBe(true);
    expect(ad.syncToken).toBe('tok2');
  });

  it('falls back to a full sync on 410 Gone', async () => {
    const { fn, calls } = mockFetch([
      () => ({ status: 410, body: { error: { message: 'Sync token is no longer valid' } } }),
      () => ({ status: 200, body: { items: [], nextSyncToken: 'fresh' } }),
    ]);
    const ad = new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn);
    ad.syncToken = 'old';
    await ad.sync([]);
    expect(calls[1].url).toContain('timeMin=');
    expect(ad.syncToken).toBe('fresh');
  });

  it('writes to Google first and stores Google’s version', async () => {
    const { fn, calls } = mockFetch([
      (c) => ({ status: 200, body: { ...JSON.parse(String(c.init!.body)), id: 'srv1', start: { dateTime: '2026-11-26T09:30:00Z' }, end: { dateTime: '2026-11-26T10:00:00Z' }, organizer: { self: true } } }),
    ]);
    const store = new Store({}, new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn));
    const p = proposeCreate(store, { title: 'Launch review', start: '2026-11-26T09:30:00Z', end: '2026-11-26T10:00:00Z' }, new Date('2026-11-25T00:00:00Z'));
    await store.applyProposal(p.id);
    expect(calls[0].init!.method).toBe('POST');
    expect(calls[0].init!.headers).toMatchObject({ Authorization: 'Bearer T' });
    expect(store.state.events[0].id).toBe('g-srv1');
    expect(store.state.events[0].remoteId).toBe('srv1');
  });

  it('invites only the addresses entered at confirmation and cancels on Undo', async () => {
    const { fn, calls } = mockFetch([
      (c) => ({ status: 200, body: { ...JSON.parse(String(c.init!.body)), id: 'invited' } }),
      () => ({ status: 204 }),
    ]);
    const store = new Store({}, new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn));
    const proposal = proposeCreate(store, {
      title: 'Launch review', start: '2026-11-26T09:30:00Z', end: '2026-11-26T10:00:00Z',
      attendees: [{ name: 'Inferred', email: 'inferred@example.com' }],
    }, new Date('2026-11-25T00:00:00Z'));
    await expect(store.applyProposal(proposal.id, undefined, 'invalid')).rejects.toThrow('valid email');
    expect(calls).toHaveLength(0);
    const change = await store.applyProposal(proposal.id, undefined, 'first@example.com, FIRST@example.com, second@example.com');
    expect(calls[0].url).toContain('sendUpdates=all');
    expect(JSON.parse(String(calls[0].init!.body)).attendees).toEqual([
      { email: 'first@example.com' }, { email: 'second@example.com' },
    ]);
    await store.undo(change!.id);
    expect(calls[1].init!.method).toBe('DELETE');
    expect(calls[1].url).toContain('/events/invited?sendUpdates=all');
  });

  it('shows a rejected write as failed and keeps the local copy unchanged', async () => {
    const { fn } = mockFetch([() => ({ status: 403, body: { error: { message: 'Insufficient permissions' } } })]);
    const store = new Store({}, new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn));
    const p = proposeCreate(store, { title: 'X', start: '2026-11-26T09:30:00Z', end: '2026-11-26T10:00:00Z' }, new Date('2026-11-25T00:00:00Z'));
    const ch = await store.applyProposal(p.id);
    expect(ch).toBeNull();
    expect(store.state.events).toHaveLength(0);
    expect(store.state.proposals[p.id]).toMatchObject({ status: 'failed', error: 'Insufficient permissions' });
  });

  it('maps attendees and preserves all-day calendar dates', () => {
    const allDay = fromGoogle({ id: 'x', start: { date: '2026-11-26' }, end: { date: '2026-11-27' } }, 'Asia/Kolkata')!;
    expect(allDay).toMatchObject({
      allDay: { start: '2026-11-26', end: '2026-11-27' },
      start: '2026-11-25T18:30:00.000Z',
      end: '2026-11-26T18:30:00.000Z',
    });
    expect(toGoogle(allDay, 'Asia/Kolkata')).toMatchObject({ start: { date: '2026-11-26' }, end: { date: '2026-11-27' } });
    expect(dayHealth([allDay], '2026-11-26', DEFAULT_PREFS)).toEqual(dayHealth([], '2026-11-26', DEFAULT_PREFS));
    const e = fromGoogle(gEvent('y', '2026-11-26T08:30:00Z', '2026-11-26T09:00:00Z', { attendees: [{ email: 'me@a.com', self: true }, { email: 'p@b.com', displayName: 'P' }], organizer: { email: 'me@a.com', self: true } }))!;
    expect(e.attendees).toEqual([{ name: 'P', email: 'p@b.com' }]);
    expect(e.external).toBe(true);
  });
});

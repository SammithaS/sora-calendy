// Live mode can't be exercised against real Google here; these tests check the
// adapter against mocked Calendar API responses.
import { describe, expect, it, vi } from 'vitest';
import { CALENDAR_SCOPE, GoogleAdapter, fromGoogle, gisTokenProvider, googleClientIdFor, loadSharedGoogleClientId, signOutGoogle, toGoogle } from '../src/lib/adapters/google';
import { DEFAULT_PREFS, Store } from '../src/lib/store';
import { dayHealth, proposeCreate } from '../src/lib/calendar/tools';
import { weekBounds } from '../src/lib/time';
import { MeetingBudgetConfirmation } from '../src/lib/calendar/meeting-hours';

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
  it('requires approval of the current projected budget before writing a new Google meeting', async () => {
    const start = '2026-11-26T09:30:00Z';
    const end = '2026-11-26T10:30:00Z';
    const { fn, calls } = mockFetch([() => ({ status: 200, body: gEvent('srv1', start, end) })]);
    const store = new Store({ prefs: { ...DEFAULT_PREFS, meetingBudgetHours: 0.5 } },
      new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn));
    const proposal = proposeCreate(store, { title: 'Budget check', start, end }, new Date('2026-11-25T00:00:00Z'));
    const first = await store.applyProposal(proposal.id).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(MeetingBudgetConfirmation);
    expect((first as MeetingBudgetConfirmation).weeks).toEqual([{ monday: '2026-11-23', hours: 1, limit: 0.5 }]);
    expect(calls).toHaveLength(0);
    expect(store.state.proposals[proposal.id].status).toBe('pending');

    store.set({ prefs: { ...store.state.prefs, meetingBudgetHours: 0 } });
    const updated = await store.applyProposal(proposal.id, undefined, '', (first as MeetingBudgetConfirmation).approval)
      .catch((error: unknown) => error);
    expect((updated as MeetingBudgetConfirmation).weeks).toEqual([{ monday: '2026-11-23', hours: 1, limit: 0 }]);
    expect(calls).toHaveLength(0);
    await expect(store.applyProposal(proposal.id, undefined, '', (updated as MeetingBudgetConfirmation).approval)).resolves.toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it('fetches and paginates only the requested local week', async () => {
    const { fn, calls } = mockFetch([
      () => ({ status: 200, body: { items: [gEvent('a', '2026-11-30T08:30:00Z', '2026-11-30T09:00:00Z')], nextPageToken: 'page2' } }),
      () => ({ status: 200, body: { items: [{ id: 'removed', status: 'cancelled' }, gEvent('b', '2026-12-03T05:00:00Z', '2026-12-03T05:30:00Z')] } }),
    ]);
    const ad = new GoogleAdapter(async () => 'T', 'Asia/Kolkata', fn);
    const bounds = weekBounds('2026-11-30', 'Asia/Kolkata');
    const { events, cancelled } = await ad.listRange(bounds.start, bounds.end);
    expect(events.map((e) => e.id)).toEqual(['g-a', 'g-b']);
    expect([...cancelled]).toEqual(['g-removed']);
    expect(calls).toHaveLength(2);
    const queries = calls.map((call) => new URL(call.url).searchParams);
    for (const query of queries) {
      expect(query.get('timeMin')).toBe('2026-11-29T18:30:00.000Z');
      expect(query.get('timeMax')).toBe('2026-12-06T18:30:00.000Z');
      expect(query.has('syncToken')).toBe(false);
    }
    expect(queries[1].get('pageToken')).toBe('page2');
  });

  it('uses local midnights even when clocks change during the week', () => {
    expect(weekBounds('2026-10-26', 'America/New_York')).toEqual({
      start: '2026-10-26T04:00:00.000Z',
      end: '2026-11-02T05:00:00.000Z',
    });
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

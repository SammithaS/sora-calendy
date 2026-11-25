import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from '../api/google-auth';
import { configuration, GOOGLE_CLIENT_KEY, nonce, seal } from '../server/google-oauth';
import { CALENDAR_SCOPE, GoogleReconnectRequired, serverTokenProvider } from '../src/lib/adapters/google';

const origin = 'https://sora-calendy.vercel.app';
const endpoint = `${origin}/api/google-auth`;
const clientId = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const clientSecret = 'GOCSPX-test-client-secret';
const refresh = 'private-test-refresh-token';
let db: Map<string, string>;
let googleCalls: URLSearchParams[];
let revocations: string[];
let revoked: boolean;

beforeEach(() => {
  db = new Map();
  googleCalls = [];
  revocations = [];
  revoked = false;
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.test');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'storage-token');
  vi.stubEnv('SESSION_SECRET', Buffer.alloc(32, 1).toString('base64'));
  saveClient();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === 'https://redis.test') {
      const [command, key, ...args] = JSON.parse(String(init.body)) as (string | number)[];
      let result: unknown = null;
      const id = String(key);
      if (command === 'GET' || command === 'GETDEL') result = db.get(id) ?? null;
      if (command === 'GETDEL') db.delete(id);
      if (command === 'SET') { db.set(id, String(args[0])); result = 'OK'; }
      if (command === 'DEL') for (const item of [id, ...args]) db.delete(String(item));
      if (command === 'EVAL') {
        const rateKey = String(args[1]);
        result = Number(db.get(rateKey) ?? 0) + 1;
        db.set(rateKey, String(result));
      }
      return Response.json({ result });
    }
    const form = new URLSearchParams(String(init.body));
    if (url === 'https://oauth2.googleapis.com/revoke') {
      revocations.push(form.get('token') ?? '');
      return Response.json({});
    }
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(form.get('client_id')).toBe(clientId);
    expect(form.get('client_secret')).toBe(clientSecret);
    googleCalls.push(form);
    if (form.get('grant_type') === 'authorization_code') {
      return Response.json({ refresh_token: refresh, scope: CALENDAR_SCOPE });
    }
    expect(form.get('refresh_token')).toBe(refresh);
    return revoked
      ? Response.json({ error: 'invalid_grant', error_description: 'private test detail' }, { status: 400 })
      : Response.json({ access_token: 'private-test-access-token', expires_in: 3600 });
  }));
});

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function start() { return GET(new Request(`${endpoint}?action=start`)); }
function saveClient() {
  db.set(GOOGLE_CLIENT_KEY, seal({ id: clientId, secret: clientSecret, generation: nonce() }, GOOGLE_CLIENT_KEY, configuration()!.key));
}
function callback(state: string, browserCookie?: string) {
  return GET(new Request(`${endpoint}?action=callback&state=${state}&code=test-code`, {
    headers: browserCookie ? { Cookie: browserCookie } : {},
  }));
}
function sessionBinding(sid: string) {
  return createHash('sha256').update(sid.slice('sora_session='.length)).digest('hex');
}
function POSTWithSession(action: 'token' | 'signout' | 'session', sid: string, requestOrigin = origin, expected = sessionBinding(sid)) {
  return POST(new Request(`${endpoint}?action=${action}`, {
    method: 'POST', headers: { Origin: requestOrigin, Cookie: sid, 'X-Sora-Calendar-Session': expected },
  }));
}
function responseCookie(response: Response, name: string) {
  return response.headers.getSetCookie().find(value => value.startsWith(name + '=')) ?? '';
}
async function authorize(previousSession = '') {
  const initial = await start();
  const params = new URL(initial.headers.get('location')!).searchParams;
  const stateCookie = responseCookie(initial, 'sora_oauth_state').split(';')[0];
  const result = await callback(params.get('state')!, [stateCookie, previousSession].filter(Boolean).join('; '));
  return { params, stateCookie, result, sid: responseCookie(result, 'sora_session').split(';')[0] };
}

it('uses offline OAuth with PKCE and the exact callback URI, and encrypts the session', async () => {
  const { params, result, sid } = await authorize();
  expect(params.get('access_type')).toBe('offline');
  expect(params.get('scope')).toBe(CALENDAR_SCOPE);
  expect(params.get('client_id')).toBe(clientId);
  expect(params.get('redirect_uri')).toBe(`${endpoint}?action=callback`);
  expect(params.get('code_challenge_method')).toBe('S256');
  expect(params.get('code_challenge')).toBe(createHash('sha256').update(googleCalls[0].get('code_verifier')!).digest('base64url'));
  expect(googleCalls[0].get('redirect_uri')).toBe(`${endpoint}?action=callback`);
  expect(result.headers.get('location')).toBe('/?google=connected');
  expect(responseCookie(result, 'sora_session')).toContain('HttpOnly; Secure; SameSite=Lax; Path=/api; Max-Age=604800');
  const sessionKey = `sora:session:${createHash('sha256').update(sid.slice('sora_session='.length)).digest('hex')}`;
  expect(db.get(sessionKey)).toMatch(/^[\w-]+$/);
  expect(db.get(sessionKey)).not.toContain(refresh);
  expect(db.has(`sora:oauth-state:${params.get('state')}`)).toBe(false);
});

it('rejects mismatched browser state and replayed callbacks', async () => {
  const first = await start();
  const state = new URL(first.headers.get('location')!).searchParams.get('state')!;
  expect((await callback(state)).headers.get('location')).toBe('/?google=error&reason=state');
  expect(googleCalls).toHaveLength(0);
  const browserCookie = responseCookie(first, 'sora_oauth_state').split(';')[0];
  expect((await callback(state, browserCookie)).headers.get('location')).toBe('/?google=connected');
  expect((await callback(state, browserCookie)).headers.get('location')).toBe('/?google=error&reason=state');
  expect(googleCalls).toHaveLength(1);
});

it('refreshes access once, then returns the cached access token without reading Google again', async () => {
  const { sid } = await authorize();
  const token = await POSTWithSession('token', sid);
  const body = await token.json();
  expect(body).toEqual({ access_token: 'private-test-access-token', expires_in: 3600 });
  expect(token.headers.get('Cache-Control')).toBe('no-store');
  expect((await (await POSTWithSession('token', sid)).json()).access_token).toBe(body.access_token);
  expect(googleCalls.filter(form => form.get('grant_type') === 'refresh_token')).toHaveLength(1);
});

it('refreshes silently after one hour and limits excess requests per session', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { sid } = await authorize();
    expect((await POSTWithSession('token', sid)).status).toBe(200);
    vi.setSystemTime(Date.now() + 3600 * 1000 + 1);
    expect((await POSTWithSession('token', sid)).status).toBe(200);
    expect(googleCalls.filter(form => form.get('grant_type') === 'refresh_token')).toHaveLength(2);
    const rateKey = [...db.keys()].find(key => key.startsWith('sora:oauth-rate:'))!;
    db.set(rateKey, '30');
    expect((await POSTWithSession('token', sid)).status).toBe(429);
  } finally { vi.useRealTimers(); }
});

it.each(['invalid_grant', 'same credentials re-added', 'credentials removed'])('clears the session and cookie after %s', async condition => {
  const { sid } = await authorize();
  if (condition === 'invalid_grant') revoked = true;
  else if (condition === 'same credentials re-added') saveClient();
  else db.delete(GOOGLE_CLIENT_KEY);
  const res = await POSTWithSession('token', sid);
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ reconnect: true });
  expect(responseCookie(res, 'sora_session')).toContain('Max-Age=0');
  expect([...db.keys()].some(key => key.startsWith('sora:session:'))).toBe(false);
});

it('revokes and clears on sign-out, and denies cross-origin token or sign-out requests', async () => {
  const { sid } = await authorize();
  for (const action of ['token', 'signout'] as const) {
    expect((await POSTWithSession(action, sid, 'https://foreign.test')).status).toBe(403);
  }
  expect((await POSTWithSession('token', sid)).status).toBe(200);
  const result = await POSTWithSession('signout', sid);
  expect(result.status).toBe(200);
  expect(responseCookie(result, 'sora_session')).toContain('Max-Age=0');
  expect(revocations).toEqual([refresh]);
  expect((await POSTWithSession('token', sid)).status).toBe(401);
  expect([...db.keys()].some(key => key.startsWith('sora:access:'))).toBe(false);
});

it('maps a missing server session to the existing browser reconnect error', async () => {
  const fetchToken = vi.fn(async () => Response.json({ reconnect: true }, { status: 401 }));
  await expect(serverTokenProvider('expected-session', fetchToken)()).rejects.toBeInstanceOf(GoogleReconnectRequired);
  expect(fetchToken).toHaveBeenCalledWith('/api/google-auth?action=token', expect.objectContaining({
    method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'X-Sora-Calendar-Session': 'expected-session' },
  }));
});

it('expires the previous session after a switch and refuses stale tabs using the new cookie', async () => {
  const first = await authorize();
  expect(await (await POSTWithSession('session', first.sid)).json()).toEqual({ sessionId: sessionBinding(first.sid) });
  expect((await POSTWithSession('token', first.sid)).status).toBe(200);
  const second = await authorize(first.sid);
  expect(second.sid).not.toBe(first.sid);
  expect((await POSTWithSession('token', first.sid)).status).toBe(401);
  for (const action of ['token', 'signout'] as const) {
    const stale = await POSTWithSession(action, second.sid, origin, sessionBinding(first.sid));
    expect(stale.status).toBe(409);
    expect(stale.headers.getSetCookie()).toHaveLength(0);
  }
  expect(revocations).toEqual([]);
  expect((await POSTWithSession('token', second.sid)).status).toBe(200);
});

it('revalidates a browser session instead of reusing an old browser access token', async () => {
  const fetchToken = vi.fn(async () => Response.json({ access_token: 'test-token', expires_in: 3600 }));
  const read = serverTokenProvider('expected-session', fetchToken);
  await expect(read()).resolves.toBe('test-token');
  await expect(read()).resolves.toBe('test-token');
  expect(fetchToken).toHaveBeenCalledTimes(2);
});

// Shared Google OAuth configuration and app-side loading.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../api/google-client';
import { configuration, GOOGLE_CLIENT_KEY, hash, nonce, seal, SID } from '../server/google-oauth';
import { adminGoogleClient, configuredWebGoogleClientId, googleClientIdFor, loadSharedGoogleClientId } from '../src/lib/adapters/google';

const ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const OTHER = '999999999999-zyxwvutsrqponmlkjihgfedcba543210.apps.googleusercontent.com';
const ORIGIN = 'https://sora.example.app';
const SECRET = 'GOCSPX-test-client-secret';
const setupKey = Buffer.alloc(32, 2).toString('base64');
const credentials = { action: 'set', clientId: ID, clientSecret: SECRET, setupKey };
let db: Map<string, string>;

beforeEach(() => {
  db = new Map();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.test');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('KV_REST_API_URL', '');
  vi.stubEnv('KV_REST_API_TOKEN', '');
  vi.stubEnv('SESSION_SECRET', Buffer.alloc(32, 1).toString('base64'));
  vi.stubEnv('GOOGLE_SETUP_KEY', setupKey);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const [cmd, key, val, flag, expected] = JSON.parse(String(init.body)) as string[];
    let result: unknown = null;
    if (cmd === 'GET') result = db.get(key) ?? null;
    if (cmd === 'SET') {
      if (flag === 'NX' && db.has(key)) result = null;
      else { db.set(key, String(val)); result = 'OK'; }
    }
    if (cmd === 'EVAL') result = db.get(flag) === expected && db.delete(flag) ? 1 : 0;
    return Response.json({ result });
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new Request(`${ORIGIN}/api/google-client`, { method: 'POST', headers: { origin: ORIGIN, ...headers }, body: JSON.stringify(body) }));

describe('api/google-client', () => {
  it('requires the setup key, encrypts both credentials, and only allows adding when empty', async () => {
    expect(await (await post({ action: 'status' })).json()).toEqual({ configured: false, canRemove: false });
    expect((await post({ ...credentials, setupKey: undefined })).status).toBe(403);
    expect(await (await post(credentials)).json()).toEqual({ configured: true, canRemove: false });
    expect(db.get(GOOGLE_CLIENT_KEY)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(db.get(GOOGLE_CLIENT_KEY)).not.toContain(SECRET);
    expect(db.get(GOOGLE_CLIENT_KEY)).not.toContain(ID);

    const status = await (await post({ action: 'status' })).json();
    expect(status).toEqual({ configured: true, canRemove: false });

    // No in-place update: a second set is refused and the original stays.
    const update = await post({ ...credentials, clientId: OTHER, clientSecret: 'GOCSPX-other-client-secret' });
    expect(update.status).toBe(409);
    expect(await (await GET()).json()).toEqual({ clientId: ID });

    // Remove, then add a new one.
    expect((await post({ action: 'remove' })).status).toBe(403);
    expect((await post({ action: 'remove', setupKey })).status).toBe(200);
    expect(await (await GET()).json()).toEqual({ clientId: null });
    expect((await post({ ...credentials, clientId: OTHER })).status).toBe(200);
    expect(await (await GET()).json()).toEqual({ clientId: OTHER });
  });

  it('allows testers with a current Google session to remove but never replace credentials', async () => {
    const { key } = configuration()!;
    const generation = nonce();
    db.set(GOOGLE_CLIENT_KEY, seal({ id: ID, secret: SECRET, generation }, GOOGLE_CLIENT_KEY, key));
    const sid = nonce();
    const sessionKey = 'sora:session:' + hash(sid);
    db.set(sessionKey, seal({ refreshToken: 'stored-token', generation, createdAt: Date.now() }, sessionKey, key));
    const headers = { Cookie: SID + '=' + sid };
    expect(await (await post({ action: 'status' }, headers)).json()).toEqual({ configured: true, canRemove: true });
    expect(await (await post({ action: 'remove' }, headers)).json()).toEqual({ configured: false, canRemove: false });
    expect((await post({ ...credentials, setupKey: undefined }, headers)).status).toBe(403);
    expect((await post(credentials)).status).toBe(200);
    expect((await post({ action: 'remove' }, headers)).status).toBe(403);
  });

  it('refuses incomplete pairs and requests from other sites', async () => {
    expect((await post({ ...credentials, clientId: 'not-an-id' })).status).toBe(400);
    expect((await post({ ...credentials, clientSecret: '' })).status).toBe(400);
    expect((await post(credentials, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await POST(new Request(ORIGIN + '/api/google-client', { method: 'POST', body: JSON.stringify(credentials) }))).status).toBe(403);
    expect(db.size).toBe(0);
  });

  it('explains when server storage is missing', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    expect((await post({ action: 'status' })).status).toBe(503);
  });

  it('uses the Vercel integration URL and write token together when the Upstash pair is incomplete', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    vi.stubEnv('KV_REST_API_URL', 'https://vercel-redis.test');
    vi.stubEnv('KV_REST_API_TOKEN', 'vercel-write-token');
    expect((await post(credentials)).status).toBe(200);
    expect(fetch).toHaveBeenCalledWith('https://vercel-redis.test', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer vercel-write-token' }),
    }));
  });
});

describe('app side', () => {
  it('signs test users in with the shared ID on the hosted site and ignores manual overrides there', async () => {
    vi.stubGlobal('window', { location: { hostname: 'sora.example.app' } });
    const fetchFn = vi.fn(async () => Response.json({ clientId: ID })) as unknown as typeof fetch;
    expect(await loadSharedGoogleClientId(fetchFn)).toBe(ID);
    expect(googleClientIdFor('someone-else.apps.googleusercontent.com')).toBe(ID);
  });

  it('has no client ID until the admin adds one, even if a build variable is set', async () => {
    vi.stubEnv('VITE_GOOGLE_CLIENT_ID', ID);
    vi.stubGlobal('window', { location: { hostname: 'sora.example.app' } });
    const fetchFn = vi.fn(async () => Response.json({ clientId: null })) as unknown as typeof fetch;
    await loadSharedGoogleClientId(fetchFn);
    expect(configuredWebGoogleClientId()).toBe('');
    expect(googleClientIdFor('')).toBe('');
  });

  it('falls back quietly when there is no server (local dev)', async () => {
    vi.stubGlobal('window', { location: { hostname: 'localhost' } });
    const fetchFn = vi.fn(async () => new Response('not found', { status: 404 })) as unknown as typeof fetch;
    await loadSharedGoogleClientId(fetchFn);
    expect(configuredWebGoogleClientId()).toBe('');
  });

  it('shows server errors in the setup popup', async () => {
    const fetchFn = vi.fn(async () => Response.json({ error: 'Credentials are already set. Remove them before adding a new pair.' }, { status: 409 })) as unknown as typeof fetch;
    await expect(adminGoogleClient({ ...credentials, action: 'set' }, fetchFn)).rejects.toThrow('Remove them');
  });
});

// Shared Google client ID: server endpoint (with an in-memory fake Redis) and app-side loading.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../api/google-client';
import { adminGoogleClient, configuredWebGoogleClientId, googleClientIdFor, loadSharedGoogleClientId } from '../src/lib/adapters/google';

const ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const OTHER = '999999999999-zyxwvutsrqponmlkjihgfedcba543210.apps.googleusercontent.com';
const ORIGIN = 'https://sora.example.app';
let db: Map<string, string>;

beforeEach(() => {
  db = new Map();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.test');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const [cmd, key, val, flag] = JSON.parse(String(init.body)) as string[];
    let result: unknown = null;
    if (cmd === 'GET') result = db.get(key) ?? null;
    if (cmd === 'SET') {
      if (flag === 'NX' && db.has(key)) result = null;
      else { db.set(key, String(val)); result = 'OK'; }
    }
    if (cmd === 'DEL') result = db.delete(key) ? 1 : 0;
    return Response.json({ result });
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new Request(`${ORIGIN}/api/google-client`, { method: 'POST', headers: { origin: ORIGIN, ...headers }, body: JSON.stringify(body) }));

describe('api/google-client', () => {
  it('adds an ID without a password, never shows it, and blocks updates until removed', async () => {
    expect(await (await post({ action: 'status' })).json()).toEqual({ configured: false });
    expect((await post({ action: 'set', clientId: ID })).status).toBe(200);

    const status = await (await post({ action: 'status' })).json();
    expect(status).toEqual({ configured: true });
    expect(JSON.stringify(status)).not.toContain(ID);

    // No in-place update: a second set is refused and the original stays.
    const update = await post({ action: 'set', clientId: OTHER });
    expect(update.status).toBe(409);
    expect(await (await GET()).json()).toEqual({ clientId: ID });

    // Remove, then add a new one.
    await post({ action: 'remove' });
    expect(await (await GET()).json()).toEqual({ clientId: null });
    expect((await post({ action: 'set', clientId: OTHER })).status).toBe(200);
    expect(await (await GET()).json()).toEqual({ clientId: OTHER });
  });

  it('refuses invalid IDs and requests from other sites', async () => {
    expect((await post({ action: 'set', clientId: 'not-an-id' })).status).toBe(400);
    expect((await post({ action: 'set', clientId: ID }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(db.size).toBe(0);
  });

  it('explains when server storage is missing', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    expect((await post({ action: 'status' })).status).toBe(503);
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
    const fetchFn = vi.fn(async () => Response.json({ error: 'A client ID is already set. Remove it first to add a new one.' }, { status: 409 })) as unknown as typeof fetch;
    await expect(adminGoogleClient({ action: 'set', clientId: ID }, fetchFn)).rejects.toThrow('Remove it first');
  });
});

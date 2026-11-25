// api/gemini.ts: the Gemini key stays on the server; the route only forwards allowed calls from this site.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../api/gemini';

const ORIGIN = 'https://sora.example.app';
const MODEL = 'gemini-3.5-flash-lite';
let upstream: { url: string; headers: Headers; body: string }[];

beforeEach(() => {
  upstream = [];
  vi.stubEnv('GEMINI_API_KEY', 'server-secret-key');
  vi.stubEnv('GEMINI_MODEL', MODEL);
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    upstream.push({ url, headers: new Headers(init.headers), body: String(init.body) });
    return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const call = (path: string, headers: Record<string, string> = { origin: ORIGIN }, body = '{"contents":[]}') =>
  POST(new Request(`${ORIGIN}/api/gemini?call=${encodeURIComponent(path)}`, { method: 'POST', headers, body }));

describe('api/gemini', () => {
  it('reports the model, never the key', async () => {
    const res = await (await GET()).json();
    expect(res).toEqual({ model: MODEL });
    expect(JSON.stringify(res)).not.toContain('server-secret-key');
  });

  it('reports no model when the key is not set', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    expect(await (await GET()).json()).toEqual({ model: null });
    expect((await call(`${MODEL}:generateContent`)).status).toBe(503);
  });

  it('forwards generateContent with the server key and returns Google’s answer', async () => {
    const res = await call(`${MODEL}:generateContent`, { origin: ORIGIN, 'x-goog-api-key': 'browser-placeholder' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    expect(upstream[0].url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`);
    expect(upstream[0].headers.get('x-goog-api-key')).toBe('server-secret-key');
  });

  it('refuses other sites, other models, other methods and oversized bodies', async () => {
    expect((await call(`${MODEL}:generateContent`, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(`${MODEL}:generateContent`, {})).status).toBe(403);
    expect((await call('gemini-ultra:generateContent')).status).toBe(400);
    expect((await call(`${MODEL}:streamGenerateContent`)).status).toBe(400);
    expect((await call(`${MODEL}:generateContent`, { origin: ORIGIN }, 'x'.repeat(600 * 1024))).status).toBe(413);
    expect(upstream).toHaveLength(0);
  });
});

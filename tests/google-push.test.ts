import { afterEach, expect, it, vi } from 'vitest';
import { GET, POST } from '../api/calendar-push';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('registers a watch and serves a change marker after a signed Google callback', async () => {
  const origin = 'https://calendar.example.com';
  const api = `${origin}/api/calendar-push`;
  vi.stubEnv('GOOGLE_CALENDAR_WEBHOOK_ORIGIN', origin);
  vi.stubEnv('GOOGLE_CALENDAR_WEBHOOK_SECRET', 'test-only-secret');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example.com');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only-token');

  let googleToken = '';
  let revision: string | null = null;
  const network = vi.fn(async (target: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    if (target.startsWith('https://www.googleapis.com/')) {
      googleToken = payload.token;
      expect(payload.address).toBe(`${api}?action=notify`);
      return Response.json({ resourceId: 'resource', expiration: payload.expiration });
    }
    expect(target).toBe('https://redis.example.com');
    if (payload[0] === 'SET') {
      revision = payload[2];
      return Response.json({ result: 'OK' });
    }
    return Response.json({ result: revision });
  });
  vi.stubGlobal('fetch', network);

  expect(await (await GET(new Request(api))).json()).toEqual({ webhookUrl: `${api}?action=notify` });
  const channel = await (await POST(new Request(`${api}?action=subscribe`, {
    method: 'POST', headers: { Origin: origin, Authorization: 'Bearer test-google-token' },
  }))).json();

  const status = (token: string) => GET(new Request(`${api}?action=status&id=${channel.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
  const notify = (token: string) => POST(new Request(`${api}?action=notify`, {
    method: 'POST', headers: {
      'X-Goog-Channel-ID': channel.id, 'X-Goog-Channel-Token': token, 'X-Goog-Resource-State': 'exists',
    },
  }));
  expect((await notify(channel.readToken)).status).toBe(403);
  expect((await status(googleToken)).status).toBe(403);
  expect(await (await status(channel.readToken)).json()).toEqual({ revision: null });
  expect((await notify(googleToken)).status).toBe(204);
  expect((await (await status(channel.readToken)).json()).revision).toMatch(/^[0-9a-f-]{36}$/);
});

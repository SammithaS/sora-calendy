import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { redisRestCredentials } from '../server/redis-env.js';

const GOOGLE = 'https://www.googleapis.com/calendar/v3';
const CHANNEL_SECONDS = 3600;
const response = (data: unknown, status = 200) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store' },
});

function sign(secret: string, purpose: 'google' | 'browser', id: string, expires: number) {
  return `${expires}.${createHmac('sha256', secret).update(`${purpose}:${id}:${expires}`).digest('hex')}`;
}

function verify(secret: string, purpose: 'google' | 'browser', id: string, token: string) {
  if (!/^[0-9a-f-]{36}$/.test(id) || !/^\d{10}\.[0-9a-f]{64}$/.test(token)) return 0;
  const expires = Number(token.split('.')[0]);
  if (expires <= Math.floor(Date.now() / 1000)) return 0;
  return timingSafeEqual(Buffer.from(token), Buffer.from(sign(secret, purpose, id, expires))) ? expires : 0;
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}

async function handle(request: Request) {
  const url = new URL(request.url);
  const origin = process.env.GOOGLE_CALENDAR_WEBHOOK_ORIGIN;
  const secret = process.env.GOOGLE_CALENDAR_WEBHOOK_SECRET;
  const redisConfig = redisRestCredentials();
  const webhookUrl = origin?.startsWith('https://') ? new URL('/api/calendar-push?action=notify', origin).href : '';
  const action = url.searchParams.get('action');
  if (request.method === 'GET' && !action) {
    return response({ webhookUrl: webhookUrl && secret && redisConfig ? webhookUrl : null });
  }
  if (!webhookUrl || !secret || !redisConfig) return response({ error: 'Webhook is not configured.' }, 503);
  const { url: redisUrl, token: redisToken } = redisConfig;

  async function redis(command: (string | number)[]) {
    const result = await fetch(redisUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redisToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(5000),
    });
    const body = await result.json();
    if (!result.ok || body.error) throw new Error('Notification storage unavailable.');
    return body.result;
  }

  const bearer = request.headers.get('authorization') ?? '';
  try {
    if (request.method === 'POST' && action === 'subscribe') {
      if (!bearer.startsWith('Bearer ') || request.headers.get('origin') !== url.origin) {
        return response({ error: 'Connection required.' }, 401);
      }
      const id = randomUUID();
      const expires = Math.floor(Date.now() / 1000) + CHANNEL_SECONDS;
      const google = await fetch(`${GOOGLE}/calendars/primary/events/watch`, {
        method: 'POST',
        headers: { Authorization: bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id, type: 'web_hook', address: webhookUrl, expiration: String(expires * 1000),
          token: sign(secret, 'google', id, expires),
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!google.ok) return response({ error: 'Google could not start the watch channel.' }, 502);
      const channel = await google.json();
      const expiration = Math.min(Number(channel.expiration) || expires * 1000, expires * 1000);
      return response({ id, resourceId: channel.resourceId, readToken: sign(secret, 'browser', id, expires), expiration });
    }
    if (request.method === 'POST' && action === 'notify') {
      const id = request.headers.get('x-goog-channel-id') ?? '';
      const expires = verify(secret, 'google', id, request.headers.get('x-goog-channel-token') ?? '');
      if (!expires) return response({ error: 'Invalid channel.' }, 403);
      if (['exists', 'not_exists'].includes(request.headers.get('x-goog-resource-state') ?? '')) {
        await redis(['SET', `sora:calendar-push:${id}`, randomUUID(), 'EX', Math.max(1, expires - Math.floor(Date.now() / 1000))]);
      }
      return new Response(null, { status: 204 });
    }
    if (request.method === 'GET' && action === 'status') {
      const id = url.searchParams.get('id') ?? '';
      if (!verify(secret, 'browser', id, bearer.slice(7)) || !bearer.startsWith('Bearer ')) {
        return response({ error: 'Invalid channel.' }, 403);
      }
      return response({ revision: await redis(['GET', `sora:calendar-push:${id}`]) });
    }
    return response({ error: 'Unknown action.' }, 404);
  } catch {
    return response({ error: 'Calendar webhook temporarily unavailable.' }, 503);
  }
}

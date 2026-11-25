// Gemini proxy. The API key lives only in Vercel's environment (GEMINI_API_KEY); browsers never see it.
//
// GET  /api/gemini → { model } when Gemini is configured, { model: null } otherwise.
// POST /api/gemini/v1beta/models/<model>:generateContent  (rewritten by vercel.json to /api/gemini?call=…)
//      Forwards the request body to Google with the server's key. Only the configured model and
//      generateContent are allowed, only from this site's own pages, with a small body limit and an
//      optional per-IP rate limit (when Upstash Redis is configured).

import { redisRestCredentials } from '../server/redis-env.js';

const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const MAX_BODY = 512 * 1024;
const PER_MINUTE = 30;

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

function config() {
  const key = (process.env.GEMINI_API_KEY ?? '').trim();
  const model = (process.env.GEMINI_MODEL ?? '').trim() || DEFAULT_MODEL;
  return { key, model: /^gemini-[a-z0-9.-]+$/.test(model) ? model : DEFAULT_MODEL };
}

async function overLimit(request: Request): Promise<boolean> {
  const credentials = redisRestCredentials();
  if (!credentials) return false;
  const { url, token } = credentials;
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  const key = `sora:gemini-rate:${ip}:${Math.floor(Date.now() / 60000)}`;
  try {
    const call = (command: (string | number)[]) => fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(3000),
    }).then((r) => r.json());
    const n = Number((await call(['INCR', key])).result) || 0;
    if (n === 1) await call(['EXPIRE', key, 70]);
    return n > PER_MINUTE;
  } catch {
    return false; // never block the assistant because the limiter is down
  }
}

export async function GET() {
  const { key, model } = config();
  return json({ model: key ? model : null });
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  const { key, model } = config();
  if (!key) return json({ error: { message: 'Gemini is not configured on the server (GEMINI_API_KEY).' } }, 503);

  const origin = request.headers.get('origin');
  if (!origin || origin !== url.origin) return json({ error: { message: 'Not allowed.' } }, 403);

  const call = url.searchParams.get('call') ?? url.pathname.split('/').pop() ?? '';
  if (call !== `${model}:generateContent`) return json({ error: { message: `Only ${model}:generateContent is allowed.` } }, 400);

  const body = await request.text();
  if (body.length > MAX_BODY) return json({ error: { message: 'Request too large.' } }, 413);
  if (await overLimit(request)) return json({ error: { code: 429, message: 'Too many requests. Try again in a minute.', status: 'RESOURCE_EXHAUSTED' } }, 429);

  const upstream = await fetch(`${GOOGLE}/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body,
    signal: AbortSignal.timeout(55000),
  });
  return new Response(await upstream.text(), {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' },
  });
}

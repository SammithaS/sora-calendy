// Shared Google OAuth client ID for the hosted app.
//
// GET  /api/google-client                      → { clientId } for testers' browsers to sign in
//                                                 (a client ID is public by design: browsers send it to Google).
// POST /api/google-client { action: 'status' } → { configured }      never returns the stored ID
//      { action: 'set', clientId }             → { configured: true } only when none is set (no in-place updates)
//      { action: 'remove' }                    → { configured: false }
//
// No password: anyone using the site's setup popup can add or remove the ID, but nobody can view or replace it
// in place. Storage: the same Upstash Redis used by calendar push.

const KEY = 'sora:google-client-id';
export const CLIENT_ID_RE = /^\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com$/;

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

function redisFor() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return async (command: (string | number)[]) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    if (!res.ok || body.error) throw new Error('Storage unavailable.');
    return body.result;
  };
}

export async function GET() {
  const redis = redisFor();
  if (!redis) return json({ clientId: null });
  try {
    const id = await redis(['GET', KEY]);
    return json({ clientId: typeof id === 'string' && id ? id : null });
  } catch {
    return json({ clientId: null }, 503);
  }
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  // Only the site's own pages may change the setting.
  if (origin && origin !== url.origin) return json({ error: 'Not allowed.' }, 403);

  const redis = redisFor();
  if (!redis) return json({ error: 'Setup storage isn’t configured on the server. Add the Upstash Redis variables in Vercel.' }, 503);

  let body: { action?: unknown; clientId?: unknown };
  try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }

  try {
    if (body.action === 'status') {
      return json({ configured: Boolean(await redis(['GET', KEY])) });
    }
    if (body.action === 'set') {
      const id = typeof body.clientId === 'string' ? body.clientId.trim() : '';
      if (!CLIENT_ID_RE.test(id)) return json({ error: 'That doesn’t look like a Google OAuth client ID (…apps.googleusercontent.com).' }, 400);
      // NX: only set when empty, so an existing ID can't be overwritten. Remove it first to add a new one.
      const ok = await redis(['SET', KEY, id, 'NX']);
      if (ok !== 'OK') return json({ error: 'A client ID is already set. Remove it first to add a new one.' }, 409);
      return json({ configured: true });
    }
    if (body.action === 'remove') {
      await redis(['DEL', KEY]);
      return json({ configured: false });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch {
    return json({ error: 'Storage unavailable. Try again.' }, 503);
  }
}

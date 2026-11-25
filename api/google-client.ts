import { timingSafeEqual } from 'node:crypto';
import { CLIENT_ID_RE, configuration, currentSession, GOOGLE_CLIENT_KEY, hash, nonce, readGoogleClient, seal, sessionId, unseal, type GoogleClient, type Session } from '../server/google-oauth.js';

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

function adminAuthorized(value: unknown) {
  const expected = process.env.GOOGLE_SETUP_KEY?.trim() ?? '';
  return /^[A-Za-z0-9+/]{43}=$/.test(expected) && typeof value === 'string' && value.length === expected.length
    && timingSafeEqual(Buffer.from(hash(value), 'hex'), Buffer.from(hash(expected), 'hex'));
}

export async function GET() {
  const cfg = configuration();
  if (!cfg) return json({ clientId: null });
  try {
    const entry = await readGoogleClient(cfg.redis, cfg.key);
    // Google Identity Services uses this public identifier for the separate Meet consent flow.
    return json({ clientId: entry?.client.id ?? null });
  } catch {
    return json({ clientId: null }, 503);
  }
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' || request.headers.get('origin') !== url.origin) {
    return json({ error: 'Not allowed.' }, 403);
  }

  const cfg = configuration();
  if (!cfg) return json({ error: 'Connect Upstash Redis and set SESSION_SECRET in Vercel first.' }, 503);
  const { redis, key } = cfg;
  let body: { action?: unknown; clientId?: unknown; clientSecret?: unknown; setupKey?: unknown } | null;
  try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }

  try {
    if (body?.action === 'set') {
      if (!adminAuthorized(body.setupKey)) return json({ error: 'Enter the Vercel admin setup key.' }, 403);
      const id = typeof body.clientId === 'string' ? body.clientId.trim() : '';
      const secret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
      if (!CLIENT_ID_RE.test(id)) return json({ error: 'Enter a Google Web OAuth client ID ending in .apps.googleusercontent.com.' }, 400);
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(secret)) return json({ error: 'Enter the matching Google Web OAuth client secret.' }, 400);
      const client: GoogleClient = { id, secret, generation: nonce() };
      const ok = await redis(['SET', GOOGLE_CLIENT_KEY, seal(client, GOOGLE_CLIENT_KEY, key), 'NX']);
      if (ok !== 'OK') return json({ error: 'Credentials are already set. Remove them before adding a new pair.' }, 409);
      return json({ configured: true, canRemove: false });
    }

    if (body?.action !== 'status' && body?.action !== 'remove') return json({ error: 'Unknown action.' }, 400);
    const stored = await redis(['GET', GOOGLE_CLIENT_KEY]);
    const client = unseal<GoogleClient>(stored, GOOGLE_CLIENT_KEY, key);
    let testUser = false;
    const sid = sessionId(request);
    if (sid && client) {
      const sessionKey = 'sora:session:' + hash(sid);
      const session = unseal<Session>(await redis(['GET', sessionKey]), sessionKey, key);
      testUser = currentSession(session, client);
    }
    if (body.action === 'status') return json({ configured: Boolean(stored), canRemove: testUser });
    if (!testUser && !adminAuthorized(body.setupKey)) {
      return json({ error: 'Connect Google Calendar or enter the Vercel admin setup key to remove credentials.' }, 403);
    }
    if (typeof stored === 'string') {
      // Delete only the credential pair used for the authorization check.
      await redis(['EVAL', "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", 1, GOOGLE_CLIENT_KEY, stored]);
    }
    return json({ configured: Boolean(await redis(['GET', GOOGLE_CLIENT_KEY])), canRemove: false });
  } catch {
    return json({ error: 'Storage unavailable. Try again.' }, 503);
  }
}

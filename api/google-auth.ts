import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { configuration, currentSession, hash, nonce, readGoogleClient, seal, sessionId, SESSION_TTL, SID, unseal, type Session } from '../server/google-oauth.js';

const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_PATH = '/api/google-auth';
const STATE = 'sora_oauth_state';
const STATE_TTL = 600;
const VALID_STATE = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;
const noStore = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore });
const cookie = (name: string, value: string, age: number) =>
  `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${name === SID ? '/api' : AUTH_PATH}; Max-Age=${age}`;

type Access = { token: string; expiresAt: number };
type GoogleToken = { error?: string; access_token?: string; expires_in?: number; refresh_token?: string; scope?: string };

function stateCookieValue(request: Request): string {
  const raw = (request.headers.get('cookie') ?? '').split(';').map(s => s.trim())
    .find(s => s.startsWith(STATE + '='))?.slice(STATE.length + 1) ?? '';
  return VALID_STATE.test(raw) ? raw : '';
}

function signedState(id: string, key: Buffer) {
  return `${id}.${createHmac('sha256', key).update(`sora-oauth-state:${id}`).digest('base64url')}`;
}

function redirect(location: string, ...cookies: string[]) {
  const headers = new Headers({ ...noStore, Location: location });
  cookies.forEach(value => headers.append('Set-Cookie', value));
  return new Response(null, { status: 302, headers });
}

const authError = (reason: string, ...cookies: string[]) => redirect(`/?google=error&reason=${reason}`, ...cookies);

async function googleToken(params: Record<string, string>): Promise<GoogleToken> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(10000),
  });
  const body = await res.json() as GoogleToken;
  if (!res.ok && body.error !== 'invalid_grant' && body.error !== 'invalid_client') throw new Error('Google OAuth unavailable');
  return body;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  if (action !== 'start' && action !== 'callback') return json({ error: 'Unknown action.' }, 404);
  const clearState = cookie(STATE, '', 0);
  const cfg = configuration();
  if (!cfg || url.protocol !== 'https:') return authError('setup', clearState);
  const { redis, key } = cfg;
  const redirectUri = `${url.origin}${AUTH_PATH}?action=callback`;
  try {
    if (action === 'start') {
      const client = (await readGoogleClient(redis, key))?.client;
      if (!client) return authError('setup');
      const state = signedState(nonce(), key);
      const verifier = nonce();
      const stateKey = `sora:oauth-state:${state}`;
      await redis(['SET', stateKey, seal({ verifier, generation: client.generation, redirectUri }, stateKey, key), 'EX', STATE_TTL]);
      const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      auth.search = new URLSearchParams({
        client_id: client.id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'select_account consent', include_granted_scopes: 'true', state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      }).toString();
      return redirect(auth.href, cookie(STATE, state, STATE_TTL));
    }
    const state = url.searchParams.get('state') ?? '';
    if (!state || state !== stateCookieValue(request)
      || !timingSafeEqual(Buffer.from(state), Buffer.from(signedState(state.slice(0, 43), key)))) {
      return authError('state', clearState);
    }
    const stateKey = `sora:oauth-state:${state}`;
    const pending = unseal<{ verifier: string; generation: string; redirectUri: string }>(await redis(['GETDEL', stateKey]), stateKey, key);
    if (!pending || pending.redirectUri !== redirectUri) return authError('state', clearState);
    const code = url.searchParams.get('code');
    if (url.searchParams.has('error') || !code) return authError('consent', clearState);
    const client = (await readGoogleClient(redis, key))?.client;
    if (!client || pending.generation !== client.generation) return authError('setup', clearState);
    const tokens = await googleToken({
      code, redirect_uri: redirectUri, client_id: client.id, client_secret: client.secret,
      code_verifier: pending.verifier, grant_type: 'authorization_code',
    });
    if (tokens.error === 'invalid_client') return authError('setup', clearState);
    if (!tokens.refresh_token || (tokens.scope && !tokens.scope.split(/\s+/).includes(SCOPE))) return authError('consent', clearState);
    const sid = nonce();
    const sessionKey = `sora:session:${hash(sid)}`;
    const session = { refreshToken: tokens.refresh_token, generation: client.generation, createdAt: Date.now() };
    await redis(['SET', sessionKey, seal(session, sessionKey, key), 'EX', SESSION_TTL]);
    const old = sessionId(request);
    if (old) await redis(['DEL', `sora:session:${hash(old)}`, `sora:access:${hash(old)}`]);
    return redirect('/?google=connected', clearState, cookie(SID, sid, SESSION_TTL));
  } catch { return authError('temporary', clearState); }
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  if (request.headers.get('origin') !== url.origin || url.protocol !== 'https:') return json({ error: 'Not allowed.' }, 403);
  const action = url.searchParams.get('action');
  if (action !== 'token' && action !== 'signout' && action !== 'session') return json({ error: 'Unknown action.' }, 404);
  const cfg = configuration();
  if (!cfg) return json({ error: 'Google OAuth is not configured on the server.' }, 503);
  const { redis, key } = cfg;
  const sid = sessionId(request);
  const digest = sid ? hash(sid) : '';
  const sessionKey = `sora:session:${digest}`;
  const accessKey = `sora:access:${digest}`;
  const clearCookie = (reconnect: boolean) => {
    const res = json(reconnect ? { reconnect: true } : { signedOut: true }, reconnect ? 401 : 200);
    res.headers.append('Set-Cookie', cookie(SID, '', 0));
    return res;
  };
  const reconnect = async () => {
    await redis(['DEL', sessionKey, accessKey]);
    return clearCookie(true);
  };
  try {
    if (!sid) return clearCookie(action !== 'signout');
    if (action !== 'session' && request.headers.get('x-sora-calendar-session') !== digest) {
      return json({ reconnect: true }, 409);
    }
    // GETDEL makes sign-out invalidate the session even when Google's revoke endpoint is unavailable.
    const session = unseal<Session>(await redis([action === 'signout' ? 'GETDEL' : 'GET', sessionKey]), sessionKey, key);
    if (action === 'signout') {
      await redis(['DEL', accessKey]);
      if (session?.refreshToken) {
        await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST', body: new URLSearchParams({ token: session.refreshToken }), signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      }
      return clearCookie(false);
    }
    const client = (await readGoogleClient(redis, key))?.client;
    if (!session || !client || !currentSession(session, client)) return await reconnect();
    if (action === 'session') return json({ sessionId: digest });
    const rate = await redis(['EVAL', "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n", 1, `sora:oauth-rate:${digest}`]);
    if (Number(rate) > 30) return json({ error: 'Too many token requests. Try again in a minute.' }, 429);
    const cached = unseal<Access>(await redis(['GET', accessKey]), accessKey, key);
    if (cached && cached.expiresAt > Date.now() + 60000) {
      return json({ access_token: cached.token, expires_in: Math.floor((cached.expiresAt - Date.now()) / 1000) });
    }
    const refreshed = await googleToken({
      grant_type: 'refresh_token', refresh_token: session.refreshToken, client_id: client.id, client_secret: client.secret,
    });
    if (refreshed.error === 'invalid_grant' || refreshed.error === 'invalid_client') return await reconnect();
    const seconds = Number(refreshed.expires_in);
    if (!refreshed.access_token || !Number.isFinite(seconds) || seconds <= 0) return json({ error: 'Could not refresh Google access.' }, 503);
    const ttl = Math.floor(Math.min(seconds - 60, (session.createdAt + SESSION_TTL * 1000 - Date.now()) / 1000));
    if (ttl > 0) await redis(['SET', accessKey, seal({ token: refreshed.access_token, expiresAt: Date.now() + seconds * 1000 }, accessKey, key), 'EX', ttl]);
    return json({ access_token: refreshed.access_token, expires_in: seconds });
  } catch { return json({ error: 'Google Calendar sign-in is temporarily unavailable.' }, 503); }
}

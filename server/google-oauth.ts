import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { redisRestCredentials } from './redis-env.js';

export const GOOGLE_CLIENT_KEY = 'sora:google-oauth-client';
export const CLIENT_ID_RE = /^\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com$/;
export const SID = 'sora_session';
export const SESSION_TTL = 7 * 24 * 60 * 60;
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const nonce = () => randomBytes(32).toString('base64url');

type Redis = NonNullable<ReturnType<typeof redisFor>>;
export type GoogleClient = { id: string; secret: string; generation: string };
export type Session = { refreshToken: string; generation: string; createdAt: number };

export function redisFor() {
  const credentials = redisRestCredentials();
  if (!credentials) return null;
  const { url, token } = credentials;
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

export function seal(value: unknown, context: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function unseal<T>(value: unknown, context: string, key: Buffer): T | null {
  if (typeof value !== 'string') return null;
  try {
    const bytes = Buffer.from(value, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')) as T;
  } catch { return null; }
}

export function configuration() {
  const redis = redisFor();
  const raw = process.env.SESSION_SECRET?.trim() ?? '';
  const material = /^[A-Za-z0-9+/]+={0,2}$/.test(raw) ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
  if (!redis || material.length < 32) return null;
  return { redis, key: createHash('sha256').update(material).digest() };
}

export function sessionId(request: Request) {
  const raw = (request.headers.get('cookie') ?? '').split(';').map(s => s.trim())
    .find(s => s.startsWith(SID + '='))?.slice(SID.length + 1) ?? '';
  return /^[A-Za-z0-9_-]{43}$/.test(raw) ? raw : '';
}

export function currentSession(session: Session | null, client: GoogleClient) {
  return !!session && session.generation === client.generation
    && session.createdAt + SESSION_TTL * 1000 > Date.now();
}

export async function readGoogleClient(redis: Redis, key: Buffer) {
  const stored = await redis(['GET', GOOGLE_CLIENT_KEY]);
  if (stored === null) return null;
  const client = unseal<GoogleClient>(stored, GOOGLE_CLIENT_KEY, key);
  if (!client || !CLIENT_ID_RE.test(client.id) || !client.secret || !client.generation) {
    throw new Error('Stored Google OAuth configuration is unreadable.');
  }
  return { client, stored: String(stored) };
}

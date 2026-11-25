// Google sign-in for the desktop app, the way Google requires for installed
// apps: open the system browser, receive the code on a 127.0.0.1 loopback
// redirect, exchange it with PKCE. The refresh token is encrypted with the
// OS keychain (Electron safeStorage) and kept in the app's user-data folder.
const { app, shell, safeStorage } = require('electron');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const MEET_SCOPE = 'https://www.googleapis.com/auth/meetings.space.readonly';
const tokenFile = () => path.join(app.getPath('userData'), 'google-token.bin');
let cache = null; // { access_token, exp }
let meetCache = null;

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function saveRefresh(refresh) {
  if (!safeStorage.isEncryptionAvailable()) return; // never store it unencrypted
  fs.writeFileSync(tokenFile(), safeStorage.encryptString(refresh));
}
function loadRefresh() {
  try { return safeStorage.decryptString(fs.readFileSync(tokenFile())); } catch { return null; }
}

async function tokenRequest(params) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error_description || body.error || `Google token endpoint returned ${res.status}`);
  return body;
}

function remember(t) {
  cache = { access_token: t.access_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 };
  if (t.refresh_token) saveRefresh(t.refresh_token);
  return cache.access_token;
}

function browserSignIn(clientId, clientSecret, meet = false) {
  return new Promise((resolve, reject) => {
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') { res.writeHead(404); return res.end(); }
      const done = (ok, msg) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><body style="font-family:system-ui;padding:40px"><h2>${ok ? 'Signed in to Sora Calendy' : 'Sign-in failed'}</h2><p>${msg}</p><p>You can close this tab and return to the app.</p></body></html>`);
        server.close();
      };
      if (url.searchParams.get('state') !== state) { done(false, 'State mismatch.'); return reject(new Error('Sign-in state mismatch.')); }
      const err = url.searchParams.get('error');
      if (err) { done(false, 'Google did not complete authorization.'); return reject(new Error(err === 'access_denied' ? 'Sign-in was cancelled.' : err)); }
      try {
        const t = await tokenRequest({
          code: url.searchParams.get('code'), client_id: clientId, client_secret: clientSecret || '',
          code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri,
        });
        if (meet) {
          if (!t.access_token || !t.scope?.split(' ').includes(MEET_SCOPE)) throw new Error('Google Meet access was not granted.');
          meetCache = { clientId, accessToken: t.access_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 };
          done(true, 'Google Meet is connected.');
          resolve(t.access_token);
        } else {
          done(true, 'Your calendar is connected.');
          resolve(remember(t));
        }
      } catch (e) {
        done(false, 'Google did not complete authorization.');
        reject(e);
      }
    });
    let redirectUri = '';
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
      const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      auth.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: meet ? MEET_SCOPE : SCOPE,
        code_challenge: challenge, code_challenge_method: 'S256', state, access_type: meet ? 'online' : 'offline', prompt: 'consent',
      }).toString();
      shell.openExternal(auth.toString());
    });
    setTimeout(() => { server.close(); reject(new Error('Sign-in timed out after 5 minutes.')); }, 5 * 60 * 1000).unref();
  });
}

/** Returns a valid access token: cached → refreshed silently → browser sign-in (only if interactive). */
async function getToken({ clientId, clientSecret, interactive, meet = false }) {
  if (!clientId) throw new Error('Add a Google OAuth client ID in Settings first.');
  if (meet) {
    if (interactive) return browserSignIn(clientId, clientSecret, true);
    if (meetCache?.clientId === clientId && meetCache.exp > Date.now() + 60000) return meetCache.accessToken;
    throw new Error('Authorize Google Meet to continue.');
  }
  if (cache && cache.exp > Date.now() + 60000) return cache.access_token;
  const refresh = loadRefresh();
  if (refresh) {
    try {
      return remember(await tokenRequest({ client_id: clientId, client_secret: clientSecret || '', refresh_token: refresh, grant_type: 'refresh_token' }));
    } catch { /* expired or revoked: fall through to sign-in */ }
  }
  if (!interactive) throw new Error('Not signed in to Google.');
  return browserSignIn(clientId, clientSecret);
}

async function signOut() {
  const refresh = loadRefresh();
  const token = cache?.access_token || refresh;
  cache = null;
  meetCache = null;
  try { fs.unlinkSync(tokenFile()); } catch { /* none */ }
  if (token) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
}

module.exports = { getToken, signOut };

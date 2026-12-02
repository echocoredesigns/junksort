// Simple private access: one passcode (stored as a Cloudflare secret) unlocks
// the app and returns a signed session token. Photos sent to OpenAI use
// short-lived signed links so the photo store is never public.
import { getMeta, setMeta } from './db.js';

const enc = new TextEncoder();
let keyCache = null;

function b64url(buf) {
  let s = '';
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmacKey(env) {
  if (keyCache && keyCache.pass === env.APP_PASSCODE) return keyCache.key;
  let salt = await getMeta(env, 'session_salt');
  if (!salt) {
    salt = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await setMeta(env, 'session_salt', salt);
  }
  const material = await crypto.subtle.digest('SHA-256', enc.encode(salt + '|' + (env.APP_PASSCODE || '')));
  const key = await crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  keyCache = { pass: env.APP_PASSCODE, key };
  return key;
}

async function sign(env, msg) {
  return b64url(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(msg)));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function login(env, passcode) {
  if (!env.APP_PASSCODE || env.APP_PASSCODE.length < 4) return { error: 'APP_PASSCODE is not set up in Cloudflare yet.', status: 500 };
  const lock = JSON.parse((await getMeta(env, 'login_lock')) || '{"fails":0,"until":0}');
  if (lock.until > Date.now()) return { error: 'Too many wrong attempts. Try again in 15 minutes.', status: 429 };
  const a = await sign(env, 'pass:' + String(passcode || ''));
  const b = await sign(env, 'pass:' + env.APP_PASSCODE);
  if (!safeEqual(a, b)) {
    lock.fails = (lock.fails || 0) + 1;
    if (lock.fails >= 5) { lock.fails = 0; lock.until = Date.now() + 15 * 60000; }
    await setMeta(env, 'login_lock', JSON.stringify(lock));
    return { error: 'Wrong passcode.', status: 401 };
  }
  await setMeta(env, 'login_lock', JSON.stringify({ fails: 0, until: 0 }));
  const exp = Date.now() + 365 * 24 * 3600 * 1000;
  const payload = 'session:' + exp;
  return { token: exp + '.' + (await sign(env, payload)) };
}

export async function checkToken(env, token) {
  if (!token || typeof token !== 'string') return false;
  const [expStr, sig] = token.split('.');
  const exp = parseInt(expStr, 10);
  if (!exp || exp < Date.now() || !sig) return false;
  return safeEqual(sig, await sign(env, 'session:' + exp));
}

export async function signedPhotoUrl(env, origin, photoId) {
  const exp = Date.now() + 2 * 3600 * 1000;
  const sig = await sign(env, `photo:${photoId}:${exp}`);
  return `${origin}/api/photo/${photoId}?e=${exp}&s=${sig}`;
}

export async function checkPhotoSig(env, photoId, exp, sig) {
  const e = parseInt(exp, 10);
  if (!e || e < Date.now() || !sig) return false;
  return safeEqual(sig, await sign(env, `photo:${photoId}:${e}`));
}

// Research screenshots get their own signed links (different prefix and path), so a photo
// link can never be used to fetch a screenshot or the other way round.
export async function signedEvidenceUrl(env, origin, evId) {
  const exp = Date.now() + 2 * 3600 * 1000;
  const sig = await sign(env, `evidence:${evId}:${exp}`);
  return `${origin}/api/evidence/${evId}?e=${exp}&s=${sig}`;
}

export async function checkEvidenceSig(env, evId, exp, sig) {
  const e = parseInt(exp, 10);
  if (!e || e < Date.now() || !sig) return false;
  return safeEqual(sig, await sign(env, `evidence:${evId}:${e}`));
}

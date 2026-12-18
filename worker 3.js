/**
 * ============================================================
 * RideOn v1.2.1 — Cloudflare Worker: Google Login + Sync API (D1)
 * ============================================================
 * เส้นทาง (ทุกเส้นทางตอบ JSON ยกเว้น start/callback ที่ redirect)
 *   GET  /api/health                       เช็กว่า Worker ทำงาน
 *   GET  /api/auth/google/start            เริ่มล็อกอิน Google (OAuth 2.0 + PKCE) ?return_to=<หน้าแอป>
 *   GET  /api/auth/google/callback         Google ส่งกลับมาที่นี่ → แลก code → ตรวจ id_token → ออก session
 *                                          → redirect กลับหน้าแอปพร้อม #rideon_auth=<session>
 *   POST /api/auth/google/verify           (ทางเลือก) ส่ง { credential } จาก Google Identity Services มาตรวจ
 *   GET  /api/me                           meta ของผู้ใช้ (rank, สิทธิ์ Crew, ซิงค์ล่าสุด)
 *   POST /api/crew/claim-trial             รับสิทธิ์ Crew ฟรี 1 เดือน (ครั้งเดียวต่อ google_sub ตลอดไป)
 *   GET  /api/sync/pull?since=<cursor>     ดึงรายการที่เปลี่ยนหลัง cursor (แบ่งหน้า: more=true ให้ดึงต่อ)
 *   GET  /api/profile                      โปรไฟล์ของผู้ใช้ (ฉายา รถที่ขับ รูป สวิตช์แสดงบนรูปแชร์) หรือ null
 *   POST /api/sync/push                    ส่ง { meta, settings?, profile?, entries[] } (Last-Write-Wins ตาม updatedAt)
 *   POST /api/account/delete               ลบบัญชี+ข้อมูลบน Cloud ({ confirm: 'DELETE' }) · เก็บ trial_claim_history ไว้
 *
 * Bindings / ตัวแปร Env
 *   DB                    D1 database
 *   ASSETS                (ไม่บังคับ) static assets — ให้ Worker เสิร์ฟ index.html ด้วย
 *   GOOGLE_CLIENT_ID      OAuth Client ID (ชนิด Web application)
 *   GOOGLE_CLIENT_SECRET  [secret] OAuth Client Secret
 *   SESSION_SECRET        [secret] สุ่มยาว ≥ 32 ตัวอักษร ใช้เซ็น session และคุกกี้ OAuth
 *   ALLOWED_ORIGINS       origin ของหน้าแอปที่อนุญาต คั่นด้วย , (ใช้กับ CORS และ return_to)
 *   APP_URL               (ไม่บังคับ) หน้าแอปสำรองที่จะพากลับหลังล็อกอิน
 *   OAUTH_REDIRECT_URI    (ไม่บังคับ) ค่าเริ่มต้น <origin ของ Worker>/api/auth/google/callback
 *   CREW_TRIAL_DAYS       (ไม่บังคับ) ค่าเริ่มต้น 30
 */

const APP_VERSION = '1.2.1';
const SESSION_TTL_MS = 30 * 864e5;   // session อายุ 30 วัน
const MAX_PUSH = 44;                 // รายการต่อ 1 คำขอ (D1 แผน Free จำกัด 50 query ต่อ 1 การเรียก Worker: 44 + settings + profile + users + ตรวจ session)
const PULL_LIMIT = 400;
const MAX_BODY = 3 * 1024 * 1024;
const TRIAL_TYPE = 'crew_1m';
const PHOTO_MAX = 200000;            // ความยาวสูงสุดของรูปโปรไฟล์ (data URL Base64 ~150KB) · แอปบีบอัดไว้ราว 45KB
const PHOTO_RE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/]+=*$/;
const enc = new TextEncoder(), dec = new TextDecoder();

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    }
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      res = await route(req, env, url);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(err && err.stack || err);
      res = json({ error: err.code || 'server_error', message: status >= 500 ? 'เกิดข้อผิดพลาดที่เซิร์ฟเวอร์' : err.message }, status);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  }
};

async function route(req, env, url) {
  const p = url.pathname, m = req.method;
  if (p === '/api/health') return json({ ok: true, appVersion: APP_VERSION });
  if (p === '/api/auth/google/start' && m === 'GET') return authStart(env, url);
  if (p === '/api/auth/google/callback' && m === 'GET') return authCallback(req, env, url);
  if (p === '/api/auth/google/verify' && m === 'POST') return authVerify(req, env);

  const user = await requireUser(req, env);
  if (p === '/api/me' && m === 'GET') return json({ meta: await metaFor(env, user) });
  if (p === '/api/crew/claim-trial' && m === 'POST') return claimTrial(env, user);
  if (p === '/api/profile' && m === 'GET') return json({ profile: wireProfile(await getProfile(env, user.google_sub, 0)) });
  if (p === '/api/sync/pull' && m === 'GET') return syncPull(env, user, url);
  if (p === '/api/sync/push' && m === 'POST') return syncPush(req, env, user);
  if (p === '/api/account/delete' && m === 'POST') return deleteAccount(req, env, user);
  throw fail(404, 'not_found', 'ไม่พบเส้นทางนี้');
}

/* ---------------- helpers ---------------- */
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }
});
const redirect = (location, headers = {}) => new Response(null, {
  status: 302, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers }
});
const fail = (status, code, message) => Object.assign(new Error(message || code), { status, code });

const b64u = buf => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64uBytes = s => {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const b64uJSON = s => JSON.parse(dec.decode(b64uBytes(s)));
const jsonB64u = o => b64u(enc.encode(JSON.stringify(o)));
const randomB64u = n => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function readJson(req) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) throw fail(413, 'payload_too_large', 'ข้อมูลใหญ่เกินไป');
  const text = await req.text();
  if (text.length > MAX_BODY) throw fail(413, 'payload_too_large', 'ข้อมูลใหญ่เกินไป');
  try { return text ? JSON.parse(text) : {}; } catch { throw fail(400, 'bad_json', 'รูปแบบข้อมูลไม่ถูกต้อง'); }
}

const allowedOrigins = env => String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
function corsHeaders(req, env) {
  const o = req.headers.get('Origin'), h = { Vary: 'Origin' };
  if (o && allowedOrigins(env).includes(o)) Object.assign(h, {
    'Access-Control-Allow-Origin': o,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400'
  });
  return h;
}
/* return_to ต้องเป็น origin ที่อนุญาตเท่านั้น (กัน open redirect ที่ขโมย session ได้) */
function safeReturn(raw, env, url) {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      if (u.origin === url.origin || allowedOrigins(env).includes(u.origin)) { u.hash = ''; return u.toString(); }
    }
  } catch {}
  return env.APP_URL || `${url.origin}/`;
}
const clientId = env => String(env.GOOGLE_CLIENT_ID || '').split(',')[0].trim();
const redirectUri = (env, url) => env.OAUTH_REDIRECT_URI || `${url.origin}/api/auth/google/callback`;

/* ---------------- HMAC: session + คุกกี้ OAuth ---------------- */
const keyCache = new Map();
async function hmacKey(secret) {
  if (!secret || secret.length < 32) throw fail(500, 'config_error', 'SESSION_SECRET ต้องยาวอย่างน้อย 32 ตัวอักษร');
  let k = keyCache.get(secret);
  if (!k) { k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']); keyCache.set(secret, k); }
  return k;
}
const hmacSign = async (env, data) => b64u(await crypto.subtle.sign('HMAC', await hmacKey(env.SESSION_SECRET), enc.encode(data)));
async function hmacVerify(env, data, sig) {
  const key = await hmacKey(env.SESSION_SECRET);
  try { return await crypto.subtle.verify('HMAC', key, b64uBytes(sig), enc.encode(data)); } catch { return false; }
}

async function issueSession(env, sub) {
  const now = Date.now();
  const h = jsonB64u({ alg: 'HS256', typ: 'JWT' });
  const p = jsonB64u({ sub, iat: Math.floor(now / 1000), exp: Math.floor((now + SESSION_TTL_MS) / 1000), v: 1 });
  return `${h}.${p}.${await hmacSign(env, `${h}.${p}`)}`;
}
async function requireUser(req, env) {
  const m = /^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) throw fail(401, 'unauthorized', 'กรุณาเข้าสู่ระบบ');
  if (!(await hmacVerify(env, `${m[1]}.${m[2]}`, m[3]))) throw fail(401, 'invalid_session', 'เซสชันไม่ถูกต้อง');
  let c; try { c = b64uJSON(m[2]); } catch { throw fail(401, 'invalid_session', 'เซสชันไม่ถูกต้อง'); }
  if (!c.sub || !(c.exp * 1000 > Date.now())) throw fail(401, 'session_expired', 'เซสชันหมดอายุ');
  const user = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(c.sub).first();
  if (!user) throw fail(401, 'account_missing', 'ไม่พบบัญชี กรุณาเข้าสู่ระบบใหม่');
  return user;
}

async function packCookie(env, obj) { const p = jsonB64u(obj); return `${p}.${await hmacSign(env, 'oauth:' + p)}`; }
async function unpackCookie(env, v) {
  const [p, s] = String(v || '').split('.');
  if (!p || !s || !(await hmacVerify(env, 'oauth:' + p, s))) return null;
  try { return b64uJSON(p); } catch { return null; }
}
function getCookie(req, name) {
  const hit = (req.headers.get('Cookie') || '').split(/;\s*/).find(x => x.startsWith(name + '='));
  return hit ? hit.slice(name.length + 1) : '';
}
const OAUTH_COOKIE = 'ro_oauth';
const cookieAttrs = 'Path=/api/auth; HttpOnly; Secure; SameSite=Lax';

/* ---------------- Google ID token (RS256 + JWKS) ---------------- */
let jwksCache = { keys: null, exp: 0 };
async function googleKeys(force = false) {
  if (!force && jwksCache.keys && jwksCache.exp > Date.now()) return jwksCache.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw fail(502, 'google_unavailable', 'ติดต่อ Google ไม่ได้');
  const ma = /max-age=(\d+)/.exec(r.headers.get('Cache-Control') || '');
  jwksCache = { keys: (await r.json()).keys || [], exp: Date.now() + (ma ? +ma[1] * 1000 : 3600e3) };
  return jwksCache.keys;
}
async function verifyGoogleIdToken(env, token) {
  const bad = () => fail(401, 'invalid_id_token', 'โทเคน Google ไม่ถูกต้อง');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw bad();
  let header, claims;
  try { header = b64uJSON(parts[0]); claims = b64uJSON(parts[1]); } catch { throw bad(); }
  if (header.alg !== 'RS256' || !header.kid) throw bad();
  let jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true)).find(k => k.kid === header.kid);   // Google หมุนกุญแจ
  if (!jwk) throw bad();
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw bad();
  const now = Date.now() / 1000;
  const auds = String(env.GOOGLE_CLIENT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw bad();
  if (!auds.includes(claims.aud)) throw bad();
  if (!(claims.exp > now - 60) || (claims.iat && claims.iat > now + 300)) throw fail(401, 'id_token_expired', 'โทเคน Google หมดอายุ');
  if (!claims.sub) throw bad();
  if (claims.email && claims.email_verified === false) throw fail(403, 'email_not_verified', 'อีเมล Google ยังไม่ได้ยืนยัน');
  return claims;
}

async function upsertUser(env, c) {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO users (google_sub, email, name, picture, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email, name = excluded.name, picture = excluded.picture, last_login_at = excluded.last_login_at`)
    .bind(c.sub, c.email || null, (c.name || '').slice(0, 120) || null, c.picture || null, now, now).run();
}

/* ---------------- Auth routes ---------------- */
async function authStart(env, url) {
  if (!clientId(env) || !env.GOOGLE_CLIENT_SECRET) throw fail(500, 'config_error', 'ยังไม่ได้ตั้ง GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET');
  const back = safeReturn(url.searchParams.get('return_to') || '', env, url);
  const state = randomB64u(24), verifier = randomB64u(48);
  const challenge = b64u(await sha256(verifier));
  const cookie = await packCookie(env, { s: state, v: verifier, r: back, t: Date.now() });
  const g = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  g.search = new URLSearchParams({
    client_id: clientId(env), redirect_uri: redirectUri(env, url), response_type: 'code',
    scope: 'openid email profile', state, code_challenge: challenge, code_challenge_method: 'S256',
    prompt: 'select_account', access_type: 'online', include_granted_scopes: 'true'
  }).toString();
  return redirect(g.toString(), { 'Set-Cookie': `${OAUTH_COOKIE}=${cookie}; ${cookieAttrs}; Max-Age=600` });
}

async function authCallback(req, env, url) {
  const st = await unpackCookie(env, getCookie(req, OAUTH_COOKIE));
  const back = st && st.r ? st.r : safeReturn('', env, url);
  const clear = { 'Set-Cookie': `${OAUTH_COOKIE}=; ${cookieAttrs}; Max-Age=0` };
  const bail = code => redirect(`${back}#rideon_auth_error=${encodeURIComponent(String(code).slice(0, 60))}`, clear);
  if (url.searchParams.get('error')) return bail(url.searchParams.get('error'));
  if (!st || st.s !== url.searchParams.get('state') || Date.now() - st.t > 600e3) return bail('state_mismatch');
  const code = url.searchParams.get('code');
  if (!code) return bail('missing_code');
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: clientId(env), client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri(env, url), grant_type: 'authorization_code', code_verifier: st.v })
    });
    const tok = await r.json().catch(() => ({}));
    if (!r.ok || !tok.id_token) { console.error('token exchange', r.status, tok.error); return bail('token_exchange_failed'); }
    const claims = await verifyGoogleIdToken(env, tok.id_token);
    await upsertUser(env, claims);
    return redirect(`${back}#rideon_auth=${await issueSession(env, claims.sub)}`, clear);
  } catch (err) {
    console.error(err && err.stack || err);
    return bail(err.code || 'login_failed');
  }
}

/* ทางเลือก: หน้าแอปใช้ปุ่ม Google Identity Services แล้วส่ง credential (ID token) มาตรวจที่นี่ */
async function authVerify(req, env) {
  const body = await readJson(req);
  const claims = await verifyGoogleIdToken(env, body.credential);
  await upsertUser(env, claims);
  const user = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(claims.sub).first();
  return json({ session: await issueSession(env, claims.sub), meta: await metaFor(env, user) });
}

/* ---------------- meta + Crew ---------------- */
async function metaFor(env, user) {
  const t = await env.DB.prepare('SELECT claimed_at, expires_at FROM trial_claim_history WHERE google_sub = ? AND trial_type = ?')
    .bind(user.google_sub, TRIAL_TYPE).first();
  const now = Date.now(), crewActive = (user.crew_expires_at || 0) > now;
  return {
    appVersion: APP_VERSION,
    googleSub: user.google_sub, email: user.email, name: user.name, picture: user.picture,
    rank: crewActive ? 'crew' : (user.rank || 'free'),
    crewTrialClaimed: !!t,
    crewExpiresAt: user.crew_expires_at || null,
    lastSyncedAt: user.last_synced_at || null,
    serverTime: now
  };
}

async function claimTrial(env, user) {
  const days = Math.max(1, Math.min(365, parseInt(env.CREW_TRIAL_DAYS || '30', 10) || 30));
  const now = Date.now(), exp = now + days * 864e5;
  /* PRIMARY KEY (google_sub, trial_type) + ON CONFLICT DO NOTHING = กันรับซ้ำแม้กดพร้อมกันหลายเครื่อง */
  const ins = await env.DB.prepare(`INSERT INTO trial_claim_history (google_sub, trial_type, claimed_at, expires_at, email_at_claim)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (google_sub, trial_type) DO NOTHING`)
    .bind(user.google_sub, TRIAL_TYPE, now, exp, user.email || null).run();
  if (!ins.meta || !ins.meta.changes) throw fail(409, 'trial_already_claimed', 'บัญชี Google นี้เคยรับสิทธิ์ Crew ฟรีไปแล้ว');
  await env.DB.prepare('UPDATE users SET crew_expires_at = MAX(COALESCE(crew_expires_at, 0), ?) WHERE google_sub = ?').bind(exp, user.google_sub).run();
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(user.google_sub).first();
  return json({ ok: true, meta: await metaFor(env, fresh) });
}

/* ---------------- Sync ---------------- */
const wireEntry = r => ({
  id: r.id, date: r.date, type: r.type, amount: r.amount, note: r.note,
  data: r.data ? JSON.parse(r.data) : null, updatedAt: r.updated_at, deletedAt: r.deleted_at, rev: r.rev
});

/* โปรไฟล์ 1 แถวต่อผู้ใช้ (ตาราง profiles) — บัญชีใหม่ยังไม่มีแถว = ค่าว่าง */
const getProfile = (env, sub, since) => env.DB.prepare('SELECT name, car, photo, show_on_image, updated_at, rev FROM profiles WHERE user_sub = ? AND rev > ?').bind(sub, since).first();
const wireProfile = r => r ? { name: r.name, car: r.car, photo: r.photo, showOnImage: !!r.show_on_image, updatedAt: r.updated_at, rev: r.rev } : null;

async function syncPull(env, user, url) {
  const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
  const res = await env.DB.prepare(`SELECT id, date, type, amount, note, data, updated_at, deleted_at, rev
    FROM entries WHERE user_sub = ? AND rev > ? ORDER BY rev LIMIT ?`).bind(user.google_sub, since, PULL_LIMIT + 1).all();
  const rows = res.results || [], more = rows.length > PULL_LIMIT;
  if (more) rows.length = PULL_LIMIT;
  const st = await env.DB.prepare(`SELECT daily_target, fixed_expenses, data, updated_at, rev FROM settings WHERE user_sub = ? AND rev > ?`)
    .bind(user.google_sub, since).first();
  const pf = await getProfile(env, user.google_sub, since);
  /* cursor มาจากแถวที่อ่านได้จริง (ไม่ใช้ users.last_rev) จึงไม่ข้ามแถวของ push ที่กำลังเขียนพร้อมกัน */
  let cursor = since;
  rows.forEach(r => { if (r.rev > cursor) cursor = r.rev; });
  if (!more && st && st.rev > cursor) cursor = st.rev;
  if (!more && pf && pf.rev > cursor) cursor = pf.rev;
  return json({
    meta: await metaFor(env, user),
    settings: st ? { dailyTarget: st.daily_target, fixedExpenses: JSON.parse(st.fixed_expenses || '[]'), data: st.data ? JSON.parse(st.data) : null, updatedAt: st.updated_at, rev: st.rev } : null,
    profile: wireProfile(pf),
    entries: rows.map(wireEntry),
    cursor, more
  });
}

function cleanEntry(x, now) {
  if (!x || typeof x !== 'object') return null;
  const id = String(x.id || ''), date = String(x.date || '');
  if (!/^[\w:.-]{1,64}$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  let updatedAt = Math.floor(Number(x.updatedAt));
  if (!(updatedAt > 0)) return null;
  updatedAt = Math.min(updatedAt, now + 60e3);                  // นาฬิกาเครื่องเดินเร็วเกิน ไม่ให้ชนะตลอดกาล
  const deletedAt = x.deletedAt == null ? null : (Math.min(Math.floor(Number(x.deletedAt)) || updatedAt, now + 60e3));
  let data = null;
  if (!deletedAt) {
    if (!x.data || typeof x.data !== 'object' || Array.isArray(x.data)) return null;
    data = JSON.stringify(x.data);
    if (data.length > 64000) return null;
  }
  const amount = Number(x.amount);
  return { id, date, type: String(x.type || 'daily_log').slice(0, 32), amount: Number.isFinite(amount) ? amount : 0,
    note: String(x.note || '').slice(0, 500), data, updatedAt, deletedAt };
}
function cleanSettings(x, now) {
  if (!x || typeof x !== 'object' || !x.data || typeof x.data !== 'object') return null;
  let updatedAt = Math.floor(Number(x.updatedAt));
  if (!(updatedAt > 0)) return null;
  updatedAt = Math.min(updatedAt, now + 60e3);
  const data = JSON.stringify(x.data), fixed = JSON.stringify(Array.isArray(x.fixedExpenses) ? x.fixedExpenses : []);
  if (data.length > 1500000 || fixed.length > 100000) return null;
  const t = Number(x.dailyTarget);
  return { dailyTarget: Number.isFinite(t) ? t : 0, fixed, data, updatedAt };
}

function cleanProfile(x, now) {
  if (!x || typeof x !== 'object') return null;
  let updatedAt = Math.floor(Number(x.updatedAt));
  if (!(updatedAt > 0)) return null;
  updatedAt = Math.min(updatedAt, now + 60e3);
  const photo = typeof x.photo === 'string' ? x.photo : '';
  if (photo && (photo.length > PHOTO_MAX || !PHOTO_RE.test(photo))) return null;   // รูปต้องเป็น Base64 ที่แอปย่อแล้วเท่านั้น
  return { name: String(x.name || '').slice(0, 30), car: String(x.car || '').slice(0, 40), photo, show: x.showOnImage === false ? 0 : 1, updatedAt };
}

async function syncPush(req, env, user) {
  const body = await readJson(req);
  const raw = Array.isArray(body.entries) ? body.entries : [];
  if (raw.length > MAX_PUSH) throw fail(413, 'too_many_entries', `ส่งได้ครั้งละไม่เกิน ${MAX_PUSH} รายการ`);
  const now = Date.now(), sub = user.google_sub, stmts = [], accepted = [], rejected = [];
  /* rev ของแต่ละแถว = last_rev เดิม + ลำดับในชุดนี้ · ทั้งชุดอยู่ใน batch เดียว (transaction) แล้วค่อยขยับ last_rev ท้ายสุด */
  const REV = '(SELECT last_rev FROM users WHERE google_sub = ?) + ?';
  for (const x of raw) {
    const e = cleanEntry(x, now);
    if (!e) { rejected.push(String(x && x.id || '')); continue; }
    accepted.push(e.id);
    stmts.push(env.DB.prepare(`INSERT INTO entries (user_sub, id, date, type, amount, note, data, updated_at, deleted_at, rev, server_updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${REV}, ?)
      ON CONFLICT (user_sub, id) DO UPDATE SET date = excluded.date, type = excluded.type, amount = excluded.amount, note = excluded.note,
        data = excluded.data, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at, rev = excluded.rev,
        server_updated_at = excluded.server_updated_at
      WHERE excluded.updated_at > entries.updated_at`)
      .bind(sub, e.id, e.date, e.type, e.amount, e.note, e.data, e.updatedAt, e.deletedAt, sub, stmts.length + 1, now));
  }
  const st = cleanSettings(body.settings, now);
  if (st) {
    stmts.push(env.DB.prepare(`INSERT INTO settings (user_sub, daily_target, fixed_expenses, data, updated_at, rev, server_updated_at)
      VALUES (?, ?, ?, ?, ?, ${REV}, ?)
      ON CONFLICT (user_sub) DO UPDATE SET daily_target = excluded.daily_target, fixed_expenses = excluded.fixed_expenses,
        data = excluded.data, updated_at = excluded.updated_at, rev = excluded.rev, server_updated_at = excluded.server_updated_at
      WHERE excluded.updated_at > settings.updated_at`)
      .bind(sub, st.dailyTarget, st.fixed, st.data, st.updatedAt, sub, stmts.length + 1, now));
  }
  const pf = cleanProfile(body.profile, now);
  if (pf) {
    stmts.push(env.DB.prepare(`INSERT INTO profiles (user_sub, name, car, photo, show_on_image, updated_at, rev, server_updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ${REV}, ?)
      ON CONFLICT (user_sub) DO UPDATE SET name = excluded.name, car = excluded.car, photo = excluded.photo,
        show_on_image = excluded.show_on_image, updated_at = excluded.updated_at, rev = excluded.rev, server_updated_at = excluded.server_updated_at
      WHERE excluded.updated_at > profiles.updated_at`)
      .bind(sub, pf.name, pf.car, pf.photo, pf.show, pf.updatedAt, sub, stmts.length + 1, now));
  }
  const ver = String(body.meta && body.meta.appVersion || '').slice(0, 16) || null;
  stmts.push(env.DB.prepare('UPDATE users SET last_rev = last_rev + ?, last_synced_at = ?, app_version = COALESCE(?, app_version) WHERE google_sub = ?')
    .bind(stmts.length, now, ver, sub));
  await env.DB.batch(stmts);
  return json({ ok: true, accepted, rejected, settingsAccepted: !!st, profileAccepted: body.profile ? !!pf : undefined, serverTime: now });
}

async function deleteAccount(req, env, user) {
  const body = await readJson(req);
  if (body.confirm !== 'DELETE') throw fail(400, 'confirm_required', 'ต้องยืนยันการลบ');
  const sub = user.google_sub;
  /* ไม่ลบ trial_claim_history — สมัครใหม่ด้วย Google เดิมจะไม่ได้ Crew ฟรีซ้ำ */
  await env.DB.batch([
    env.DB.prepare('DELETE FROM entries WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM settings WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM profiles WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM users WHERE google_sub = ?').bind(sub)
  ]);
  return json({ ok: true });
}

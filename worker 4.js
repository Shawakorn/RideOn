/**
 * ============================================================
 * RideOn v1.2.2 — Cloudflare Worker: Google Login + Sync API (D1)
 * ============================================================
 * เส้นทาง (ทุกเส้นทางตอบ JSON ยกเว้น start/callback ที่ redirect)
 *   GET  /api/health                       เช็กว่า Worker ทำงาน
 *   GET  /api/auth/google/start            เริ่มล็อกอิน Google (OAuth 2.0 + PKCE) ?return_to=<หน้าแอป>
 *   GET  /api/auth/google/callback         Google ส่งกลับมาที่นี่ → แลก code → ตรวจ id_token → ออก session
 *                                          → redirect กลับหน้าแอปพร้อม #rideon_auth=<session>
 *   POST /api/auth/google/verify           (ทางเลือก) ส่ง { credential } จาก Google Identity Services มาตรวจ
 *   GET  /api/me                           meta ของผู้ใช้ (rank, สิทธิ์ Crew, ซิงค์ล่าสุด)
 *   POST /api/crew/claim-trial             รับสิทธิ์ Crew ฟรี 1 เดือน (ครั้งเดียวต่อ google_sub ตลอดไป · เฉพาะผู้ที่เป็น Cabin Boy)
 *   GET  /api/ranks                        รายการแรงก์ ราคา ระยะเวลา ตัวคูณ และสถานะรอบขาย (isOpen) — ไม่ต้องล็อกอิน
 *   POST /api/admin/rank                   [ผู้ดูแล] ให้แรงก์หลังยืนยันการชำระเงิน / บวกแต้ม (header X-Admin-Token)
 *   POST /api/admin/rank-sale              [ผู้ดูแล] เปิด/ปิดรอบขายรายแรงก์ { rank, isOpen }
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
 *   ADMIN_TOKEN           [secret] (ไม่บังคับ) เปิด /api/admin/rank · ไม่ตั้ง = ปิดเส้นทางนี้
 */

const APP_VERSION = '1.2.2';
const SESSION_TTL_MS = 30 * 864e5;   // session อายุ 30 วัน
const MAX_PUSH = 40;                 // รายการต่อ 1 คำขอ (D1 แผน Free จำกัด 50 query ต่อ 1 การเรียก Worker: 40 + settings + profile + users + แต้ม 2 + ตรวจ session/แรงก์)
const PULL_LIMIT = 400;
const MAX_BODY = 3 * 1024 * 1024;
const TRIAL_TYPE = 'crew_1m';

/* ============================================================
   แรงก์ 6 ระดับ (5 แรงก์ Pro ได้ฟีเจอร์เท่ากัน ต่างกันที่ระยะเวลาและตัวคูณแต้ม)
   pirate_king = Pro ถาวร (days 365 = รอบการขายรายปี ไม่ใช่วันหมดอายุ)
   ============================================================ */
const RANKS = {
  cabin_boy:     { label: 'Cabin Boy',     isPro: false, days: null, price: 0,   multiplier: 1.0, isOpen: false }, // ฟรี ไม่มีการขาย
  crew:          { label: 'Crew',          isPro: true,  days: 30,   price: 29,  multiplier: 1.1, isOpen: true  },
  navigator:     { label: 'Navigator',     isPro: true,  days: 90,   price: 59,  multiplier: 1.2, isOpen: true  },
  quartermaster: { label: 'Quartermaster', isPro: true,  days: 180,  price: 89,  multiplier: 1.3, isOpen: false }, // เปิดเป็นรอบ
  captain:       { label: 'Captain',       isPro: true,  days: 365,  price: 119, multiplier: 1.5, isOpen: true  },
  pirate_king:   { label: 'Pirate King',   isPro: true,  days: 365,  price: 299, multiplier: 2.0, isOpen: false }, // เปิดเป็นรอบ
};
/* isOpen ในตารางนี้ = ค่าตั้งต้น · แอดมินเปิด/ปิดรอบขายได้ทันทีผ่าน POST /api/admin/rank-sale (เก็บในตาราง rank_sales)
   หรือ SQL: INSERT INTO rank_sales (rank, is_open, updated_at) VALUES ('quartermaster', 1, 0)
             ON CONFLICT (rank) DO UPDATE SET is_open = excluded.is_open */
async function rankSales(env) {
  const res = await env.DB.prepare('SELECT rank, is_open FROM rank_sales').all();
  const over = Object.fromEntries((res.results || []).map(r => [r.rank, !!r.is_open]));
  return Object.fromEntries(Object.entries(RANKS).map(([k, r]) => [k, k === FREE_RANK ? false : (k in over ? over[k] : r.isOpen)]));
}
const PERMANENT_RANKS = new Set(['pirate_king']);
const FREE_RANK = 'cabin_boy';
const GRACE_DAYS = 7;          // ช่วงผ่อนผันหลังหมดอายุ: ยังคงแรงก์/ดาว/สิทธิ์ Pro และต่ออายุทันเพื่อรับดาว
const GRACE_KEEPS_PRO = true;  // ระหว่างผ่อนผันยังใช้ฟีเจอร์ Pro ได้ (ตั้ง false = ล็อกฟีเจอร์ทันทีที่หมดอายุ แต่ยังเก็บแรงก์/ดาวไว้)
const MAX_STARS = 5;
const POINTS_PER_DAY = 10;     // แต้มฐานต่อ 1 วันที่บันทึกรายการ × ตัวคูณของแรงก์ ณ ตอนที่ได้แต้ม
const POINTS_WINDOW_DAYS = 7;  // ให้แต้มเฉพาะวันที่ไม่เก่ากว่า 7 วัน (กันการสร้างวันย้อนหลังเพื่อปั๊มแต้ม)
const TZ_OFFSET_MS = 7 * 3600e3; // เวลาไทย (ใช้คำนวณ "วันนี้" ของการให้แต้ม)
const DAY_MS = 864e5;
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
  if (p === '/api/ranks' && m === 'GET') return ranksList(env);
  if (p === '/api/admin/rank' && m === 'POST') return adminRank(req, env);
  if (p === '/api/admin/rank-sale' && m === 'POST') return adminRankSale(req, env);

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
  return withRank(env, user);   // ตรวจแรงก์/วันหมดอายุทุกครั้งที่เช็กสิทธิ์ API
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
  const user = await withRank(env, await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(claims.sub).first());
  return json({ session: await issueSession(env, claims.sub), meta: await metaFor(env, user) });
}

/* ---------------- แรงก์ · ดาว · แต้ม ---------------- */
/* คำนวณแรงก์ที่มีผลจริง ณ เวลา now (ไม่แตะฐานข้อมูล) · patch = ค่าที่ต้องเขียนกลับ (ย้ายข้อมูลเก่า/ลดขั้นเมื่อพ้นผ่อนผัน) */
function resolveUserRank(user, now = Date.now()) {
  let key = RANKS[user.rank] ? user.rank : FREE_RANK;
  let exp = user.rank_expires_at || null, stars = Math.max(0, Math.min(MAX_STARS, user.stars | 0));
  const patch = {};
  if (user.rank !== key) patch.rank = key;                                  // 'free' (v1.2.0) → cabin_boy
  if (key === FREE_RANK && !exp && user.crew_expires_at) {                  // สิทธิ์ Crew ฟรีของ v1.2.0 → แรงก์ crew
    key = 'crew'; exp = user.crew_expires_at; stars = 0;
    Object.assign(patch, { rank: key, rank_expires_at: exp, stars: 0, crew_expires_at: null });
  }
  let status;
  if (key === FREE_RANK) { status = 'free'; exp = null; if (stars) { stars = 0; patch.stars = 0; } }
  else if (PERMANENT_RANKS.has(key)) { status = 'permanent'; exp = null; }
  else if (!exp) { status = 'expired'; }                                     // ข้อมูลไม่ครบ → ถือว่าหมดอายุ
  else if (now < exp) status = 'active';
  else if (now < exp + GRACE_DAYS * DAY_MS) status = 'grace';
  else status = 'expired';
  if (status === 'expired') {                                                // พ้นผ่อนผัน → ลดขั้นเป็น cabin_boy ดาวเป็น 0
    key = FREE_RANK; exp = null; stars = 0; status = 'free';
    Object.assign(patch, { rank: FREE_RANK, rank_expires_at: null, stars: 0, crew_expires_at: null });
  }
  const r = RANKS[key];
  const isPro = r.isPro && (status !== 'grace' || GRACE_KEEPS_PRO);
  return {
    key, label: r.label, isPro, status, multiplier: r.multiplier, stars,
    expiresAt: exp, graceEndsAt: exp ? exp + GRACE_DAYS * DAY_MS : null,
    daysLeft: exp ? Math.max(0, Math.ceil((exp - now) / DAY_MS)) : null,
    points: user.points | 0, patch
  };
}
/* resolve + เขียนกลับเฉพาะเมื่อมีการเปลี่ยน (มีเงื่อนไขกันเขียนทับการซื้อที่เกิดพร้อมกัน) */
async function withRank(env, user) {
  if (!user) return user;
  const info = resolveUserRank(user);
  const keys = Object.keys(info.patch);
  if (keys.length) {
    await env.DB.prepare(`UPDATE users SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE google_sub = ? AND COALESCE(rank, '') = ? AND COALESCE(rank_expires_at, 0) = ?`)
      .bind(...keys.map(k => info.patch[k]), user.google_sub, user.rank || '', user.rank_expires_at || 0).run();
    Object.assign(user, info.patch);
  }
  user.rankInfo = info;
  return user;
}
/* ใช้กับ API ที่เปิดเฉพาะ Pro: await requirePro(user) */
function requirePro(user) {
  if (!user.rankInfo || !user.rankInfo.isPro) throw fail(403, 'pro_required', 'ฟีเจอร์นี้สำหรับสมาชิก Pro');
  return user;
}
/* ซื้อ/ต่ออายุ/อัปเกรด → ค่าใหม่ของ { rank, rank_expires_at, stars }
   - ยังมีวันเหลือ → บวกวันต่อท้ายจากวันหมดอายุเดิม · หมดแล้ว (อยู่ในผ่อนผัน) → เริ่มนับจากวันนี้
   - ต่ออายุแรงก์เดิมทันใน 7 วันหลังหมดอายุ (หรือก่อนหมด) → ดาว +1 (สูงสุด 5)
   - เปลี่ยนแรงก์ → ดาวเริ่มนับใหม่ (0) · pirate_king = ถาวร */
function applyRankPurchase(user, newKey, now = Date.now()) {
  const target = RANKS[newKey];
  if (!target || newKey === FREE_RANK) throw fail(400, 'bad_rank', 'แรงก์ไม่ถูกต้อง');
  const cur = user.rankInfo || resolveUserRank(user, now);
  if (cur.status === 'permanent') throw fail(409, 'already_permanent', 'บัญชีนี้เป็น Pirate King (ถาวร) อยู่แล้ว');
  if (PERMANENT_RANKS.has(newKey)) return { rank: newKey, rank_expires_at: null, stars: 0 };
  const base = cur.expiresAt && cur.expiresAt > now ? cur.expiresAt : now;
  const sameRenew = newKey === cur.key && (cur.status === 'active' || cur.status === 'grace');
  return { rank: newKey, rank_expires_at: base + target.days * DAY_MS, stars: sameRenew ? Math.min(MAX_STARS, cur.stars + 1) : 0 };
}
async function saveRank(env, user, next) {
  await env.DB.prepare('UPDATE users SET rank = ?, rank_expires_at = ?, stars = ?, crew_expires_at = NULL WHERE google_sub = ?')
    .bind(next.rank, next.rank_expires_at, next.stars, user.google_sub).run();
  return withRank(env, await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(user.google_sub).first());
}

async function metaFor(env, user) {
  if (!user.rankInfo) await withRank(env, user);
  const t = await env.DB.prepare('SELECT claimed_at, expires_at FROM trial_claim_history WHERE google_sub = ? AND trial_type = ?')
    .bind(user.google_sub, TRIAL_TYPE).first();
  const k = user.rankInfo;
  return {
    appVersion: APP_VERSION,
    googleSub: user.google_sub, email: user.email, name: user.name, picture: user.picture,
    rank: k.key, rankLabel: k.label, isPro: k.isPro, rankStatus: k.status,      // free | active | grace | permanent
    rankExpiresAt: k.expiresAt, graceEndsAt: k.graceEndsAt, daysLeft: k.daysLeft,
    stars: k.stars, points: k.points, multiplier: k.multiplier,
    crewTrialClaimed: !!t,
    crewExpiresAt: k.key === 'crew' ? k.expiresAt : null,                        // คงไว้ให้แอป v1.2.1
    lastSyncedAt: user.last_synced_at || null,
    serverTime: Date.now()
  };
}

async function claimTrial(env, user) {
  if (user.rankInfo.key !== FREE_RANK) throw fail(409, 'trial_not_eligible', 'สิทธิ์ Crew ฟรีใช้ได้เฉพาะบัญชี Cabin Boy');
  const days = Math.max(1, Math.min(365, parseInt(env.CREW_TRIAL_DAYS || '30', 10) || 30));
  const now = Date.now(), exp = now + days * DAY_MS;
  /* PRIMARY KEY (google_sub, trial_type) + ON CONFLICT DO NOTHING = กันรับซ้ำแม้กดพร้อมกันหลายเครื่อง หรือลบบัญชีแล้วสมัครใหม่ */
  const ins = await env.DB.prepare(`INSERT INTO trial_claim_history (google_sub, trial_type, claimed_at, expires_at, email_at_claim)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (google_sub, trial_type) DO NOTHING`)
    .bind(user.google_sub, TRIAL_TYPE, now, exp, user.email || null).run();
  if (!ins.meta || !ins.meta.changes) throw fail(409, 'trial_already_claimed', 'บัญชี Google นี้เคยรับสิทธิ์ Crew ฟรีไปแล้ว');
  const fresh = await saveRank(env, user, { rank: 'crew', rank_expires_at: exp, stars: 0 });
  return json({ ok: true, meta: await metaFor(env, fresh) });
}

/* [ผู้ดูแล] ให้แรงก์หลังตรวจการชำระเงินแล้ว (ยังไม่มีระบบชำระเงินในแอป · แอปไม่มีทางตั้งแรงก์เองได้)
   POST /api/admin/rank  header X-Admin-Token: <ADMIN_TOKEN>
   body { email | googleSub, rank: 'crew'|'navigator'|'quartermaster'|'captain'|'pirate_king' }            → ซื้อ/ต่ออายุตามกติกา
   body { email | googleSub, action: 'set', rank, rankExpiresAt?, stars?, points? }                      → แก้ไขด้วยมือ
   body { email | googleSub, action: 'add_points', points: 100 }                                         → บวก/ลบแต้มเพิ่ม (ระบบเติมเงิน)
   การซื้อแรงก์ที่ปิดรอบขาย (isOpen = false) จะถูกปฏิเสธ เว้นแต่ส่ง force: true (เช่น ชำระไว้ก่อนปิดรอบ) */
async function requireAdmin(req, env) {
  const token = req.headers.get('X-Admin-Token') || '';
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 24) throw fail(404, 'not_found', 'ไม่พบเส้นทางนี้');
  if (!(await hmacVerify(env, 'admin:' + token, await hmacSign(env, 'admin:' + env.ADMIN_TOKEN)))) throw fail(403, 'forbidden', 'ไม่มีสิทธิ์');
}
async function ranksList(env) {
  const open = await rankSales(env);
  return json({ ranks: Object.entries(RANKS).map(([key, r]) => ({ key, label: r.label, isPro: r.isPro, days: r.days, permanent: PERMANENT_RANKS.has(key),
    price: r.price, multiplier: r.multiplier, isOpen: open[key] })) });
}
/* body { rank, isOpen: true|false } · ตั้งกลับเป็นค่าตั้งต้นใน RANKS: { rank, isOpen: null } */
async function adminRankSale(req, env) {
  await requireAdmin(req, env);
  const body = await readJson(req), key = String(body.rank || '');
  if (!RANKS[key] || key === FREE_RANK) throw fail(400, 'bad_rank', 'แรงก์ไม่ถูกต้อง');
  if (body.isOpen === null) await env.DB.prepare('DELETE FROM rank_sales WHERE rank = ?').bind(key).run();
  else await env.DB.prepare(`INSERT INTO rank_sales (rank, is_open, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (rank) DO UPDATE SET is_open = excluded.is_open, updated_at = excluded.updated_at`).bind(key, body.isOpen ? 1 : 0, Date.now()).run();
  return ranksList(env);
}
async function adminRank(req, env) {
  await requireAdmin(req, env);
  const body = await readJson(req);
  const row = body.googleSub ? await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(String(body.googleSub)).first()
    : await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(String(body.email || '').toLowerCase()).first();
  if (!row) throw fail(404, 'user_not_found', 'ไม่พบผู้ใช้ (ต้องเข้าสู่ระบบในแอปอย่างน้อย 1 ครั้ง)');
  const user = await withRank(env, row);
  let fresh;
  if (body.action === 'set') {
    if (!RANKS[body.rank]) throw fail(400, 'bad_rank', 'แรงก์ไม่ถูกต้อง');
    const permanent = body.rank === FREE_RANK || PERMANENT_RANKS.has(body.rank);
    fresh = await saveRank(env, user, { rank: body.rank, rank_expires_at: permanent ? null : Math.floor(+body.rankExpiresAt) || null,
      stars: body.rank === FREE_RANK ? 0 : Math.max(0, Math.min(MAX_STARS, body.stars | 0)) });
    if (Number.isFinite(+body.points)) await env.DB.prepare('UPDATE users SET points = ? WHERE google_sub = ?').bind(Math.max(0, Math.floor(+body.points)), user.google_sub).run();
  } else if (body.action === 'add_points') {
    const delta = Math.trunc(+body.points);
    if (!Number.isFinite(delta) || !delta) throw fail(400, 'bad_points', 'จำนวนแต้มไม่ถูกต้อง');
    await env.DB.prepare('UPDATE users SET points = MAX(0, points + ?) WHERE google_sub = ?').bind(delta, user.google_sub).run();
  } else {
    const key = String(body.rank || '');
    if (RANKS[key] && !(await rankSales(env))[key] && body.force !== true) throw fail(409, 'rank_sale_closed', `${RANKS[key].label} ปิดรอบขายอยู่`);
    fresh = await saveRank(env, user, applyRankPurchase(user, key));
  }
  return json({ ok: true, meta: await metaFor(env, await withRank(env, await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(user.google_sub).first())) });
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
  /* แต้ม: วันที่บันทึกรายการ (ยังไม่ถูกลบ · ไม่เก่ากว่า 7 วัน ตามเวลาไทย) ได้ครั้งเดียวต่อวันตลอดไป = 10 × ตัวคูณแรงก์ปัจจุบัน
     point_awards มี PRIMARY KEY (user_sub, entry_id) จึงลบแล้วบันทึกใหม่ก็ไม่ได้ซ้ำ
     users.points "บวกเพิ่ม" เฉพาะแถวที่เพิ่งได้ในคำขอนี้ (batch_id) → แอดมิน/ระบบเติมเงินบวกแต้มลงคอลัมน์ points ตรงๆ ได้ ไม่ถูกทับ */
  const batchId = randomB64u(12);
  const today = new Date(now + TZ_OFFSET_MS).toISOString().slice(0, 10);
  const oldest = new Date(now + TZ_OFFSET_MS - POINTS_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const earnIds = raw.map(x => cleanEntry(x, now)).filter(e => e && !e.deletedAt && e.date >= oldest && e.date <= today).map(e => e.id);
  const nRev = stmts.length;   // จำนวน rev ที่ใช้ (แถว entries/settings/profiles) — นับก่อนเพิ่มคำสั่งแต้ม
  if (earnIds.length) {
    const pts = Math.round(POINTS_PER_DAY * user.rankInfo.multiplier);
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO point_awards (user_sub, entry_id, points, multiplier, awarded_at, batch_id)
      SELECT user_sub, id, ?, ?, ?, ? FROM entries WHERE user_sub = ? AND deleted_at IS NULL AND id IN (${earnIds.map(() => '?').join(', ')})`)
      .bind(pts, user.rankInfo.multiplier, now, batchId, sub, ...earnIds));
  }
  if (earnIds.length) stmts.push(env.DB.prepare('UPDATE users SET points = points + (SELECT COALESCE(SUM(points), 0) FROM point_awards WHERE user_sub = ? AND batch_id = ?) WHERE google_sub = ?').bind(sub, batchId, sub));
  const ver = String(body.meta && body.meta.appVersion || '').slice(0, 16) || null;
  stmts.push(env.DB.prepare('UPDATE users SET last_rev = last_rev + ?, last_synced_at = ?, app_version = COALESCE(?, app_version) WHERE google_sub = ?')
    .bind(nRev, now, ver, sub));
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
    env.DB.prepare('DELETE FROM point_awards WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM users WHERE google_sub = ?').bind(sub)
  ]);
  return json({ ok: true });
}

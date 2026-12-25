/**
 * ============================================================
 * RideOn v1.3.0 — Cloudflare Worker: Google Login + Sync API (D1)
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
 *   GET  /api/admin/users?q=               [ผู้ดูแล] ค้นหาสมาชิก · POST /api/admin/user ปรับแรงก์/ดาว/Gold รายคน
 *   POST /api/admin/message                [ผู้ดูแล] ส่งข้อความถึงคนเดียวหรือทุกคน · GET /api/admin/messages
 *   GET  /api/messages · POST /api/messages/read   ข้อความของผู้ใช้ (ทั้งหมด/สำคัญ/ยังไม่ได้อ่าน)
 *   GET  /api/streak                       สถิติ Streak รายเดือน/รายปี · POST /api/export/claim สิทธิ์ส่งออกไฟล์ (ฟรีปีละครั้ง)
 *   หน้า /admin                             ไฟล์ public/admin.html (เสิร์ฟจาก static assets)
 *   GET  /api/sync/pull?since=<cursor>     ดึงรายการที่เปลี่ยนหลัง cursor (แบ่งหน้า: more=true ให้ดึงต่อ)
 *   GET  /api/profile                      โปรไฟล์ของผู้ใช้ (ฉายา รถที่ขับ รูป สวิตช์แสดงบนรูปแชร์) หรือ null
 *   POST /api/sync/push                    ส่ง { meta, settings?, profile?, entries[] } (Last-Write-Wins ตาม updatedAt)
 *   POST /api/account/delete               ลบบัญชี+ข้อมูลบน Cloud ({ confirm: 'DELETE' }) · เก็บ trial_claim_history ไว้
 *   GET  /api/payments/packages            (v2.1.0) แพ็กเกจแรงก์ + Supporter Gold (ราคาจาก D1) + คำสั่งซื้อล่าสุดของผู้ใช้
 *   POST /api/payments/create              { packageCode, requestId } → คำสั่งซื้อ + QR แม่มณีล็อกยอด (Tag 54 + CRC16) + QR สำรอง
 *   POST /api/payments/verify-slip         multipart { orderId, slip } → ตรวจผ่าน SlipOK → เติมแรงก์/Gold (idempotent)
 *   GET  /api/payments/order?id=           สถานะคำสั่งซื้อ · POST /api/payments/cancel { id }
 *   GET  /api/admin/payments?status=       [ผู้ดูแล] คิว manual_review / paid · POST /api/admin/payments/review · POST /api/admin/payment-package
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
 *   SLIPOK_BRANCH_ID      [secret] รหัสสาขา SlipOK · SLIPOK_API_KEY [secret] คีย์ API SlipOK
 *   MAEMANEE_BASE_QR      [secret] ข้อความใน QR แม่มณี (ไม่ล็อกยอด) ของร้าน Traildrive · Worker เติม Tag 54 + CRC ให้เอง
 *   PAYMENT_RECEIVER_NAME [secret] ชื่อผู้รับที่ยอมรับในสลิป คั่นด้วย , (เช่น Traildrive,เทรลไดรฟ์)
 *   PAYMENT_RECEIVER_REF  [secret/var] (แนะนำ) รหัสร้านแม่มณี = ref1 บนสลิป (014000009430604) · ตรงรหัสนี้ถือว่าผู้รับถูก
 */

const APP_VERSION = '2.1.0';
const SESSION_TTL_MS = 30 * 864e5;   // session อายุ 30 วัน
const MAX_PUSH = 24;                 // รายการต่อ 1 คำขอ (D1 แผน Free จำกัด 50 query ต่อ 1 การเรียก Worker: 24 + settings/profile/users + Gold/Streak/วันหยุด ≤ 20 + ตรวจ session/แรงก์)
const PULL_LIMIT = 400;
const MAX_BODY = 3 * 1024 * 1024;
const TRIAL_TYPE = 'crew_1m';

/* ============================================================
   แรงก์ 6 ระดับ (5 แรงก์ Pro ได้ฟีเจอร์เท่ากัน ต่างกันที่ระยะเวลาและตัวคูณแต้ม)
   pirate_king = Pro ถาวร (days 365 = รอบการขายรายปี ไม่ใช่วันหมดอายุ)
   ============================================================ */
const RANKS = {
  cabin_boy:     { label: 'Cabin Boy',     labelTh: 'เด็กรับใช้',     isPro: false, days: null, price: 0,   multiplier: 1.0, isOpen: false }, // ฟรี ไม่มีการขาย
  crew:          { label: 'Crew',          labelTh: 'ลูกเรือ',        isPro: true,  days: 30,   price: 29,  multiplier: 1.1, isOpen: true  },
  navigator:     { label: 'Navigator',     labelTh: 'ต้นหน',          isPro: true,  days: 90,   price: 59,  multiplier: 1.2, isOpen: true  },
  quartermaster: { label: 'Quartermaster', labelTh: 'นายคลัง',    isPro: true,  days: 180,  price: 89,  multiplier: 1.3, isOpen: false }, // เปิดเป็นรอบ
  captain:       { label: 'Captain',       labelTh: 'กัปตัน',         isPro: true,  days: 365,  price: 119, multiplier: 1.5, isOpen: true  },
  pirate_king:   { label: 'Pirate King',   labelTh: 'ราชาโจรสลัด',    isPro: true,  days: 365,  price: 299, multiplier: 2.0, isOpen: false }, // เปิดเป็นรอบ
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
const GOLD_PER_DAY = 10;       // Gold ฐานต่อ 1 วันที่บันทึกรายการ × ตัวคูณแรงก์ (1.0–2.0) ณ วันนั้น
const GOLD_WINDOW_DAYS = 3;    // ได้ Gold/นับ Streak เฉพาะวันที่ย้อนหลังไม่เกิน 3 วัน (บันทึกเก่ากว่านั้นได้ตามปกติแต่ไม่ได้ Gold)
const BONUS_7DAY_GOLD = 20;    // ครบทุก 7 วันต่อเนื่อง +20 Gold คงที่ (ไม่คูณแรงก์)
const STREAK_BOOST_DAYS = 21;  // Streak ตั้งแต่ 21 วันขึ้นไป → ตัวคูณ +0.2x ตลอดที่ยังต่อเนื่อง
const STREAK_BOOST = 0.2;
const FREEZE_PER_MONTH = 8;    // วันหยุด 💤 ที่แช่แข็ง Streak ได้ต่อเดือน (เวลาไทย) · เกินกว่านี้บันทึกได้แต่ไม่เชื่อม Streak
const LEADERBOARD_TTL = 600;   // แคชตาราง 10 อันดับฝั่ง Worker (วินาที)
const RANK_LEVEL = { cabin_boy: 0, crew: 1, navigator: 2, quartermaster: 3, captain: 4, pirate_king: 5 };
const RANK_LEVEL_SQL = "CASE u.rank WHEN 'pirate_king' THEN 5 WHEN 'captain' THEN 4 WHEN 'quartermaster' THEN 3 WHEN 'navigator' THEN 2 WHEN 'crew' THEN 1 ELSE 0 END";
/* ช่องที่ถือว่า "บันทึกจริง" (ได้ Gold/นับ Streak) — ไม่รวม loan (รายจ่ายคงที่), เรต/ค่าที่ระบบเติมเอง */
const ACTIVITY_FIELDS = ['grab', 'grabIn', 'bolt', 'lineman', 'indrive', 'tada', 'maxim', 'otherApps', 'desk', 'outside', 'water', 'tips', 'hours', 'fuel1', 'fuel2', 'km',
  'boltIn', 'linemanIn', 'indriveIn', 'tadaIn', 'maximIn', 'otherAppsIn', 'taxi', 'otherExp', 'trips', 'toll', 'park', 'clean', 'equip', 'odoEnd'];
/* รายได้จากการวิ่งในวันนั้น (การ์ดรายได้สุทธิ) — วันที่มียอดเหล่านี้เป็นวันหยุด 💤 ไม่ได้
   ไม่รวมอินเซนทีฟ (…In) เพราะอาจเป็นของงานวันก่อน · ต้องตรงกับ INCOME_FIELDS ใน index.html */
const INCOME_FIELDS = ['grab', 'bolt', 'lineman', 'indrive', 'tada', 'maxim', 'otherApps', 'desk', 'outside', 'water', 'taxi', 'tips'];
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
  if (p === '/api/admin/rank' && m === 'POST') return adminUser(req, env);          // ชื่อเดิม v1.2.2
  if (p === '/api/admin/user' && m === 'POST') return adminUser(req, env);
  if (p === '/api/admin/users' && m === 'GET') return adminUsers(req, env, url);
  if (p === '/api/admin/rank-sale' && m === 'POST') return adminRankSale(req, env);
  if (p === '/api/admin/message' && m === 'POST') return adminSendMessage(req, env);
  if (p === '/api/admin/messages' && m === 'GET') return adminMessages(req, env);
  if (p === '/api/admin/message/delete' && m === 'POST') return adminDeleteMessage(req, env);
  if (p === '/api/admin/feedback' && m === 'GET') return adminFeedback(req, env, url);
  if (p === '/api/admin/feedback/update' && m === 'POST') return adminFeedbackUpdate(req, env);
  if (p === '/api/admin/feedback/delete' && m === 'POST') return adminFeedbackDelete(req, env);
  if (p === '/api/feedback' && m === 'POST') return feedbackSubmit(req, env);   // ไม่ต้องล็อกอิน
  if (p === '/api/admin/payments' && m === 'GET') return adminPayments(req, env, url);
  if (p === '/api/admin/payments/review' && m === 'POST') return adminPaymentReview(req, env);
  if (p === '/api/admin/payment-package' && m === 'POST') return adminPaymentPackage(req, env);

  const user = await requireUser(req, env);
  if (p === '/api/me' && m === 'GET') return json({ meta: await metaFor(env, user) });
  if (p === '/api/crew/claim-trial' && m === 'POST') return claimTrial(env, user);
  if (p === '/api/export/claim' && m === 'POST') return claimExport(env, user);
  if (p === '/api/streak' && m === 'GET') return streakReport(env, user);
  if (p === '/api/messages' && m === 'GET') return listMessages(env, user);
  if (p === '/api/messages/read' && m === 'POST') return readMessages(req, env, user);
  if (p === '/api/leaderboard' && m === 'GET') return leaderboard(req, env, user);
  if (p === '/api/leaderboard/visibility' && m === 'POST') return leaderboardVisibility(req, env, user);
  if (p === '/api/shop' && m === 'GET') return shopList(env, user);
  if (p === '/api/shop/buy' && m === 'POST') return shopBuy(req, env, user);
  if (p === '/api/payments/packages' && m === 'GET') return paymentsCatalog(env, user);
  if (p === '/api/payments/create' && m === 'POST') return createOrder(req, env, user);
  if (p === '/api/payments/verify-slip' && m === 'POST') return verifySlip(req, env, user);
  if (p === '/api/payments/order' && m === 'GET') return orderStatus(env, user, url);
  if (p === '/api/payments/cancel' && m === 'POST') return cancelOrder(req, env, user);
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

/* ============================================================
   แรงก์ · ดาว 3 ช่อง · Gold · Streak (v1.3.0)
   - ดาวที่แสดง: Pro = min(5, base_stars + rank_streak_stars + purchased_stars) · Cabin Boy = min(5, purchased_stars)
       base_stars        = จำนวนปีที่ถือ Pro ต่อเนื่อง (users.pro_since · ช่วงผ่อนผันนับว่าต่อเนื่อง · หลุดเป็น cabin_boy = เริ่มใหม่)
       rank_streak_stars = users.stars (ต่ออายุแรงก์เดิมทันเวลา +1 · เปลี่ยนแรงก์ = 0)
       purchased_stars   = users.purchased_stars (ซื้อ/แลก ติดตัวถาวร แม้หลุดเป็น cabin_boy)
   - Gold เก็บในคอลัมน์ users.points (เข้ากันได้กับข้อมูลเดิม) · ใช้ในแอปเท่านั้น ไม่มีมูลค่าเป็นเงิน
   ============================================================ */
const STAR_YEAR_MS = 365 * DAY_MS;
const thaiDate = t => new Date(t + TZ_OFFSET_MS).toISOString().slice(0, 10);
const shiftDate = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);

/* คำนวณแรงก์ที่มีผลจริง ณ เวลา now (ไม่แตะฐานข้อมูล) · patch = ค่าที่ต้องเขียนกลับ */
function resolveUserRank(user, now = Date.now()) {
  let key = RANKS[user.rank] ? user.rank : FREE_RANK;
  let exp = user.rank_expires_at || null, rsStars = Math.max(0, Math.min(MAX_STARS, user.stars | 0));
  let proSince = user.pro_since || null;
  const purchased = Math.max(0, Math.min(MAX_STARS, user.purchased_stars | 0));
  const patch = {};
  if (user.rank !== key) patch.rank = key;                                   // 'free' (v1.2.0) → cabin_boy
  if (key === FREE_RANK && !exp && user.crew_expires_at) {                   // สิทธิ์ Crew ฟรีของ v1.2.0 → แรงก์ crew
    key = 'crew'; exp = user.crew_expires_at; rsStars = 0;
    Object.assign(patch, { rank: key, rank_expires_at: exp, stars: 0, crew_expires_at: null });
  }
  let status;
  if (key === FREE_RANK) status = 'free';
  else if (PERMANENT_RANKS.has(key)) { status = 'permanent'; exp = null; }
  else if (!exp) status = 'expired';
  else if (now < exp) status = 'active';
  else if (now < exp + GRACE_DAYS * DAY_MS) status = 'grace';
  else status = 'expired';
  if (status === 'expired') {                                                 // พ้นผ่อนผัน → cabin_boy · ดาวชั่วคราว/ดาวพื้นฐานหาย · ดาวที่ซื้อคงอยู่
    key = FREE_RANK; exp = null; status = 'free';
    Object.assign(patch, { rank: FREE_RANK, rank_expires_at: null, stars: 0, pro_since: null, crew_expires_at: null });
  }
  if (status === 'free') {
    if (rsStars) { rsStars = 0; patch.stars = 0; }
    if (proSince) { proSince = null; patch.pro_since = null; }
  } else if (!proSince) {                                                     // Pro แต่ยังไม่มีจุดเริ่ม (ผู้ใช้เก่าก่อน v1.3.0)
    proSince = legacyProSince(user, now); patch.pro_since = proSince;         // ใช้วันสมัคร (created_at) แทน · ไม่มี/ผิดปกติ = วันนี้
  }
  const r = RANKS[key], pro = status !== 'free';
  const baseStars = pro ? Math.max(0, Math.floor((now - proSince) / STAR_YEAR_MS)) : 0;
  const shown = Math.min(MAX_STARS, pro ? baseStars + rsStars + purchased : purchased);
  const streak = currentStreak(user, now);
  const streakBonus = streak >= STREAK_BOOST_DAYS ? STREAK_BOOST : 0;
  return {
    key, label: r.label, labelTh: r.labelTh, isPro: r.isPro && (status !== 'grace' || GRACE_KEEPS_PRO), status,
    multiplier: r.multiplier, streakBonus, effectiveMultiplier: Math.round((r.multiplier + streakBonus) * 10) / 10,
    stars: shown, starParts: { base: baseStars, rankStreak: pro ? rsStars : 0, purchased },
    expiresAt: exp, graceEndsAt: exp ? exp + GRACE_DAYS * DAY_MS : null,
    daysLeft: exp ? Math.max(0, Math.ceil((exp - now) / DAY_MS)) : null,
    proSince, gold: Math.max(0, user.points | 0),
    streak: { current: streak, best: Math.max(streak, user.best_streak | 0), lastDate: user.last_streak_date || null },
    patch
  };
}
/* pro_since สำรองของผู้ใช้เก่าที่ยังเป็น NULL: ใช้ created_at (มิลลิวินาที) ถ้าสมเหตุสมผล ไม่งั้นใช้ตอนนี้ */
const MIN_VALID_TS = Date.UTC(2020, 0, 1);
function legacyProSince(user, now) {
  const c = Math.floor(+user.created_at || 0);
  return c >= MIN_VALID_TS && c <= now ? c : now;
}
const daysSince = (t, now) => t ? Math.max(0, Math.floor((now - t) / DAY_MS)) : 0;
/* Streak ปัจจุบัน: ยังนับต่อถ้าวันล่าสุดคือวันนี้หรือเมื่อวาน (เวลาไทย) ไม่งั้นถือว่าขาดแล้ว = 0 */
function currentStreak(user, now) {
  const last = user.last_streak_date, today = thaiDate(now);
  if (!last || (last !== today && last !== shiftDate(today, -1))) return 0;
  return user.current_streak | 0;
}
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
function requirePro(user) {
  if (!user.rankInfo || !user.rankInfo.isPro) throw fail(403, 'pro_required', 'ฟีเจอร์นี้สำหรับสมาชิก Pro');
  return user;
}
/* ซื้อ/ต่ออายุ/อัปเกรด → { rank, rank_expires_at, stars (rank_streak), pro_since }
   - ยังมีวันเหลือ → บวกต่อท้ายจากวันหมดอายุเดิม · อยู่ในผ่อนผัน → นับจากวันนี้
   - ต่ออายุแรงก์เดิมทันเวลา → rank_streak_stars +1 · เปลี่ยนแรงก์ → 0 (ดาวพื้นฐาน/ดาวที่ซื้อไม่กระทบ)
   - pirate_king = ถาวร ไม่มีดาวแถม */
function applyRankPurchase(user, newKey, now = Date.now()) {
  const target = RANKS[newKey];
  if (!target || newKey === FREE_RANK) throw fail(400, 'bad_rank', 'แรงก์ไม่ถูกต้อง');
  const cur = user.rankInfo || resolveUserRank(user, now);
  if (cur.status === 'permanent') throw fail(409, 'already_permanent', 'บัญชีนี้เป็น Pirate King (ถาวร) อยู่แล้ว');
  /* pro_since: ต่ออายุ/อัปเกรดขณะยังใช้งานหรืออยู่ในผ่อนผัน 7 วัน = คงค่าเดิม (นับต่อเนื่อง) · หลุดผ่อนผันแล้ว (status free) = เริ่มนับใหม่วันนี้ */
  const proSince = cur.status === 'free' ? now : (cur.proSince || legacyProSince(user, now));
  if (PERMANENT_RANKS.has(newKey)) return { rank: newKey, rank_expires_at: null, stars: 0, pro_since: proSince };
  const base = cur.expiresAt && cur.expiresAt > now ? cur.expiresAt : now;
  const sameRenew = newKey === cur.key && (cur.status === 'active' || cur.status === 'grace');
  return { rank: newKey, rank_expires_at: base + target.days * DAY_MS, stars: sameRenew ? Math.min(MAX_STARS, cur.starParts.rankStreak + 1) : 0, pro_since: proSince };
}
async function saveRank(env, user, next) {
  await env.DB.prepare('UPDATE users SET rank = ?, rank_expires_at = ?, stars = ?, pro_since = ?, crew_expires_at = NULL WHERE google_sub = ?')
    .bind(next.rank, next.rank_expires_at, next.stars, next.pro_since, user.google_sub).run();
  return loadUser(env, user.google_sub);
}
const loadUser = async (env, sub) => withRank(env, await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(sub).first());

async function metaFor(env, user) {
  if (!user.rankInfo) await withRank(env, user);
  const k = user.rankInfo, sub = user.google_sub, now = Date.now();
  const [t, unread] = await Promise.all([
    env.DB.prepare('SELECT claimed_at FROM trial_claim_history WHERE google_sub = ? AND trial_type = ?').bind(sub, TRIAL_TYPE).first(),
    env.DB.prepare(`SELECT COUNT(*) n FROM messages m WHERE (m.target_sub = ? OR (m.target_sub IS NULL AND m.created_at >= ?))
      AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.user_sub = ? AND r.message_id = m.id)`).bind(sub, (user.created_at || 0) - 30 * DAY_MS, sub).first()
  ]);
  /* ข้อความแจ้งเตือนจากระบบ: แรงก์ใกล้หมดอายุ (≤ 3 วัน) / อยู่ในช่วงผ่อนผัน — ส่งครั้งเดียวต่อรอบวันหมดอายุ */
  if (k.expiresAt && (k.status === 'grace' || (k.status === 'active' && k.daysLeft <= 3))) {
    const grace = k.status === 'grace';
    await systemMessage(env, sub, `${grace ? 'grace' : 'expiring'}-${k.expiresAt}`, grace ? `${k.label} หมดอายุแล้ว` : `${k.label} จะหมดอายุใน ${k.daysLeft} วัน`,
      grace ? `ต่ออายุภายใน ${thaiDate(k.graceEndsAt)} เพื่อคงแรงก์ ดาว และความต่อเนื่องของ Pro` : 'ต่ออายุก่อนหมดเพื่อรับดาวต่อเนื่องและวันใช้งานต่อท้าย', true);
  }
  return {
    appVersion: APP_VERSION,
    googleSub: sub, email: user.email, name: user.name, picture: user.picture,
    rank: k.key, rankLabel: k.label, rankLabelTh: k.labelTh, isPro: k.isPro, rankStatus: k.status,
    rankExpiresAt: k.expiresAt, graceEndsAt: k.graceEndsAt, daysLeft: k.daysLeft,
    stars: k.stars, starParts: k.starParts,
    proSince: k.proSince, proDays: k.proSince ? daysSince(k.proSince, now) : 0, boardHidden: !!user.board_hidden, freezeLimit: FREEZE_PER_MONTH,
    createdAt: user.created_at || null, memberDays: daysSince(user.created_at, now),
    gold: k.gold, points: k.gold,                                     // points = ชื่อเดิม (แอป v1.2.2)
    multiplier: k.multiplier, streakBonus: k.streakBonus, effectiveMultiplier: k.effectiveMultiplier,
    streak: k.streak,
    freeExportUsedYear: user.free_export_year || null,
    unreadMessages: unread ? unread.n | 0 : 0,
    crewTrialClaimed: !!t, crewExpiresAt: k.key === 'crew' ? k.expiresAt : null,
    lastSyncedAt: user.last_synced_at || null, serverTime: now
  };
}

async function claimTrial(env, user) {
  if (user.rankInfo.key !== FREE_RANK) throw fail(409, 'trial_not_eligible', 'สิทธิ์ Crew ฟรีใช้ได้เฉพาะบัญชี Cabin Boy');
  const days = Math.max(1, Math.min(365, parseInt(env.CREW_TRIAL_DAYS || '30', 10) || 30));
  const now = Date.now(), exp = now + days * DAY_MS;
  const ins = await env.DB.prepare(`INSERT INTO trial_claim_history (google_sub, trial_type, claimed_at, expires_at, email_at_claim)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (google_sub, trial_type) DO NOTHING`)
    .bind(user.google_sub, TRIAL_TYPE, now, exp, user.email || null).run();
  if (!ins.meta || !ins.meta.changes) throw fail(409, 'trial_already_claimed', 'บัญชี Google นี้เคยรับสิทธิ์ Crew ฟรีไปแล้ว');
  /* Crew ฟรีเดือนแรกนับเป็นอายุ Pro ต่อเนื่องตั้งแต่วันที่กดรับ → ต่ออายุ/อัปเกรดทันภายในผ่อนผัน pro_since จะคงค่านี้ไปเรื่อยๆ */
  const fresh = await saveRank(env, user, { rank: 'crew', rank_expires_at: exp, stars: 0, pro_since: now });
  return json({ ok: true, meta: await metaFor(env, fresh) });
}

/* Export ไฟล์ (CSV ฯลฯ): Pro ไม่จำกัด · ฟรี 1 ครั้ง/ปี (ปีปฏิทินเวลาไทย) */
async function claimExport(env, user) {
  if (user.rankInfo.isPro) return json({ ok: true, unlimited: true });
  const year = +thaiDate(Date.now()).slice(0, 4);
  const r = await env.DB.prepare('UPDATE users SET free_export_year = ? WHERE google_sub = ? AND COALESCE(free_export_year, 0) <> ?').bind(year, user.google_sub, year).run();
  if (!r.meta || !r.meta.changes) throw fail(409, 'export_quota', `ใช้สิทธิ์ส่งออกไฟล์ของปี ${year} ไปแล้ว (ฟรีปีละ 1 ครั้ง)`);
  return json({ ok: true, year });
}

/* ---------------- ข้อความ ---------------- */
function systemMessage(env, sub, key, title, body, important = false) {
  return env.DB.prepare(`INSERT OR IGNORE INTO messages (target_sub, kind, title, body, important, created_at, dedupe_key) VALUES (?, 'system', ?, ?, ?, ?, ?)`)
    .bind(sub, title, body, important ? 1 : 0, Date.now(), `${sub}:${key}`).run();
}
async function listMessages(env, user) {
  const sub = user.google_sub;
  const res = await env.DB.prepare(`SELECT m.id, m.kind, m.title, m.body, m.important, m.created_at, r.read_at FROM messages m
    LEFT JOIN message_reads r ON r.user_sub = ? AND r.message_id = m.id
    WHERE m.target_sub = ? OR (m.target_sub IS NULL AND m.created_at >= ?) ORDER BY m.created_at DESC LIMIT 200`)
    .bind(sub, sub, (user.created_at || 0) - 30 * DAY_MS).all();
  const list = (res.results || []).map(m => ({ id: m.id, kind: m.kind, title: m.title, body: m.body, important: !!m.important, createdAt: m.created_at, read: !!m.read_at }));
  return json({ messages: list, unread: list.filter(m => !m.read).length });
}
async function readMessages(req, env, user) {
  const body = await readJson(req), now = Date.now(), sub = user.google_sub;
  if (body.all === true) {
    await env.DB.prepare(`INSERT OR IGNORE INTO message_reads (user_sub, message_id, read_at) SELECT ?, id, ? FROM messages WHERE target_sub = ? OR (target_sub IS NULL AND created_at >= ?)`)
      .bind(sub, now, sub, (user.created_at || 0) - 30 * DAY_MS).run();
  } else {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(n => Math.floor(+n)).filter(n => n > 0).slice(0, 80);
    if (ids.length) await env.DB.prepare(`INSERT OR IGNORE INTO message_reads (user_sub, message_id, read_at) SELECT ?, id, ? FROM messages
      WHERE id IN (${ids.map(() => '?').join(', ')}) AND (target_sub = ? OR target_sub IS NULL)`).bind(sub, now, ...ids, sub).run();
  }
  return listMessages(env, user);
}

/* ---------------- หลังบ้าน (X-Admin-Token) ---------------- */
/* ---------------- แจ้งปัญหา / แนะนำฟีเจอร์ (v2.0.2) ----------------
   ส่งได้โดยไม่ต้องล็อกอิน · ถ้าล็อกอินอยู่จะผูกกับบัญชี (แอดมินตอบกลับเข้าแท็บข้อความในแอปได้)
   กันสแปม: ช่องดักบอท (website) + จำกัด 5 ครั้ง/10 นาที และ 20 ครั้ง/วัน ต่อ IP (เก็บเป็นค่าแฮช ไม่เก็บ IP จริง) */
const FEEDBACK_KINDS = { bug: 'ใช้งานติดขัด', feature: 'ไอเดียใหม่', general: 'ทักนักพัฒนา' };
const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);
async function optionalUserSub(req, env) {
  const m = /^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  try {
    if (!(await hmacVerify(env, `${m[1]}.${m[2]}`, m[3]))) return null;
    const c = b64uJSON(m[2]); return c.sub && c.exp * 1000 > Date.now() ? String(c.sub) : null;
  } catch { return null; }
}
async function feedbackSubmit(req, env) {
  const body = await readJson(req), now = Date.now();
  if (clip(body.website, 200)) return json({ ok: true });                       // บอทกรอกช่องที่ซ่อนไว้ → ตอบเหมือนสำเร็จแต่ไม่บันทึก
  const kind = FEEDBACK_KINDS[body.kind] ? body.kind : 'general';
  const message = clip(body.message, 1500), contact = clip(body.contact, 120);
  if (message.length < 5) throw fail(400, 'feedback_short', 'กรุณาเล่ารายละเอียดอย่างน้อย 5 ตัวอักษร');
  const t = body.tech && typeof body.tech === 'object' ? body.tech : {};
  const tech = JSON.stringify({ ua: clip(t.ua, 220), mode: clip(t.mode, 20), theme: clip(t.theme, 10), screen: clip(t.screen, 20),
    lang: clip(t.lang, 20), tab: clip(t.tab, 20), online: !!t.online });
  const ipHash = (await hmacSign(env, 'feedback-ip:' + (req.headers.get('CF-Connecting-IP') || 'unknown'))).slice(0, 22);
  const rate = await env.DB.prepare('SELECT SUM(created_at > ?) AS m10, COUNT(*) AS d1 FROM feedback WHERE ip_hash = ? AND created_at > ?')
    .bind(now - 10 * 60e3, ipHash, now - 864e5).first();
  if ((rate && rate.m10 | 0) >= 5 || (rate && rate.d1 | 0) >= 20) throw fail(429, 'rate_limited', 'ส่งข้อความถี่เกินไป ลองใหม่อีกครั้งภายหลัง');
  const sub = await optionalUserSub(req, env);
  const r = await env.DB.prepare(`INSERT INTO feedback (kind, message, contact, user_sub, app_version, tech, ip_hash, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`).bind(kind, message, contact || null, sub, clip(body.appVersion, 20), tech, ipHash, now).run();
  return json({ ok: true, id: r.meta && r.meta.last_row_id, linked: !!sub });
}
async function adminFeedback(req, env, url) {
  await requireAdmin(req, env);
  const status = url.searchParams.get('status') === 'all' ? null : (url.searchParams.get('status') === 'done' ? 'done' : 'open');
  const res = await env.DB.prepare(`SELECT f.id, f.kind, f.message, f.contact, f.user_sub, f.app_version, f.tech, f.status, f.reply, f.replied_at, f.created_at,
    u.email, u.name FROM feedback f LEFT JOIN users u ON u.google_sub = f.user_sub ${status ? 'WHERE f.status = ?' : ''} ORDER BY f.created_at DESC LIMIT 200`)
    .bind(...(status ? [status] : [])).all();
  const cnt = await env.DB.prepare("SELECT SUM(status = 'open') AS open, COUNT(*) AS total FROM feedback").first();
  return json({ items: (res.results || []).map(f => ({ ...f, tech: (() => { try { return JSON.parse(f.tech || '{}'); } catch { return {}; } })() })),
    open: cnt && cnt.open | 0, total: cnt && cnt.total | 0 });
}
async function adminFeedbackUpdate(req, env) {
  await requireAdmin(req, env);
  const body = await readJson(req), id = Math.floor(+body.id), now = Date.now();
  const f = await env.DB.prepare('SELECT id, kind, user_sub FROM feedback WHERE id = ?').bind(id).first();
  if (!f) throw fail(404, 'not_found', 'ไม่พบรายการ');
  const reply = clip(body.reply, 4000), status = body.status === 'open' ? 'open' : 'done';
  const stmts = [env.DB.prepare(`UPDATE feedback SET status = ?, reply = COALESCE(?, reply), replied_at = CASE WHEN ? IS NULL THEN replied_at ELSE ? END WHERE id = ?`)
    .bind(status, reply || null, reply || null, now, id)];
  if (reply) {
    if (!f.user_sub) throw fail(400, 'no_account', 'ผู้ส่งไม่ได้ล็อกอิน ตอบกลับในแอปไม่ได้ (ใช้ช่องทางติดต่อที่ผู้ส่งให้ไว้แทน)');
    stmts.push(env.DB.prepare(`INSERT INTO messages (target_sub, kind, title, body, important, created_at, dedupe_key) VALUES (?, 'admin', ?, ?, 0, ?, ?)`)
      .bind(f.user_sub, `นักพัฒนา RideOn ตอบเรื่อง "${FEEDBACK_KINDS[f.kind] || 'ที่ส่งมา'}"`, reply, now, `feedback:${id}:${now}`));
  }
  await env.DB.batch(stmts);
  return json({ ok: true, replied: !!reply });
}
async function adminFeedbackDelete(req, env) {
  await requireAdmin(req, env);
  await env.DB.prepare('DELETE FROM feedback WHERE id = ?').bind(Math.floor(+(await readJson(req)).id)).run();
  return json({ ok: true });
}

async function requireAdmin(req, env) {
  const token = req.headers.get('X-Admin-Token') || '';
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 24) throw fail(404, 'not_found', 'ไม่พบเส้นทางนี้');
  if (!(await hmacVerify(env, 'admin:' + token, await hmacSign(env, 'admin:' + env.ADMIN_TOKEN)))) throw fail(403, 'forbidden', 'Token ไม่ถูกต้อง');
}
/* ราคาแรงก์: payment_packages (D1) เป็นแหล่งเดียว · ยังไม่ได้รัน migration = ใช้ค่าใน RANKS */
async function rankPrices(env) {
  try { const r = await env.DB.prepare("SELECT target_tier, price_thb FROM payment_packages WHERE category = 'rank'").all();
    return Object.fromEntries((r.results || []).map(x => [x.target_tier, x.price_thb])); } catch { return {}; }
}
async function ranksList(env) {
  const [open, prices] = await Promise.all([rankSales(env), rankPrices(env)]);
  return json({ ranks: Object.entries(RANKS).map(([key, r]) => ({ key, label: r.label, labelTh: r.labelTh, isPro: r.isPro, days: r.days,
    permanent: PERMANENT_RANKS.has(key), price: prices[key] ?? r.price, multiplier: r.multiplier, isOpen: open[key] })) });
}
async function adminRankSale(req, env) {
  await requireAdmin(req, env);
  const body = await readJson(req), key = String(body.rank || '');
  if (!RANKS[key] || key === FREE_RANK) throw fail(400, 'bad_rank', 'แรงก์ไม่ถูกต้อง');
  if (body.isOpen === null) await env.DB.prepare('DELETE FROM rank_sales WHERE rank = ?').bind(key).run();
  else await env.DB.prepare(`INSERT INTO rank_sales (rank, is_open, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (rank) DO UPDATE SET is_open = excluded.is_open, updated_at = excluded.updated_at`).bind(key, body.isOpen ? 1 : 0, Date.now()).run();
  return ranksList(env);
}
const adminRow = u => {
  const k = u.rankInfo;
  return { googleSub: u.google_sub, email: u.email, name: u.name, rank: k.key, rankLabel: k.label, rankStatus: k.status, rankExpiresAt: k.expiresAt,
    stars: k.stars, starParts: k.starParts, gold: k.gold, streak: k.streak.current, bestStreak: k.streak.best,
    createdAt: u.created_at, memberDays: daysSince(u.created_at, Date.now()),
    proSince: k.proSince, proDays: k.proSince ? daysSince(k.proSince, Date.now()) : 0,
    lastSyncedAt: u.last_synced_at, appVersion: u.app_version };
};
async function adminUsers(req, env, url) {
  await requireAdmin(req, env);
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 100), like = `%${q.replace(/[%_]/g, '')}%`;
  const limit = Math.max(1, Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  const res = await env.DB.prepare(`SELECT * FROM users WHERE ? = '' OR google_sub = ? OR email LIKE ? OR name LIKE ? OR rank = ?
    ORDER BY COALESCE(last_synced_at, last_login_at) DESC LIMIT ?`).bind(q, q, like, like, q, limit).all();
  const rows = [];
  for (const u of res.results || []) rows.push(adminRow(await withRank(env, u)));
  const total = await env.DB.prepare('SELECT COUNT(*) n FROM users').first();
  return json({ users: rows, total: total ? total.n : rows.length });
}
/* body { googleSub | email, action, ... }
   purchase { rank, force? } · set_rank { rank, rankExpiresAt? } · set_purchased_stars { stars } · set_rank_streak_stars { stars }
   add_gold { amount } (ติดลบได้) · set_gold { amount } */
async function adminUser(req, env) {
  await requireAdmin(req, env);
  const body = await readJson(req);
  const row = body.googleSub ? await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(String(body.googleSub)).first()
    : await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(String(body.email || '').toLowerCase()).first();
  if (!row) throw fail(404, 'user_not_found', 'ไม่พบผู้ใช้ (ต้องเข้าสู่ระบบในแอปอย่างน้อย 1 ครั้ง)');
  const user = await withRank(env, row), sub = user.google_sub, now = Date.now();
  const action = body.action === 'set' ? 'set_rank' : body.action || (body.rank ? 'purchase' : '');
  const int = (v, lo, hi) => { const n = Math.trunc(+v); if (!Number.isFinite(n)) throw fail(400, 'bad_value', 'ค่าไม่ถูกต้อง'); return Math.max(lo, Math.min(hi, n)); };
  if (action === 'purchase') {
    const key = String(body.rank || '');
    if (RANKS[key] && !(await rankSales(env))[key] && body.force !== true) throw fail(409, 'rank_sale_closed', `${RANKS[key].label} ปิดรอบขายอยู่`);
    await saveRank(env, user, applyRankPurchase(user, key, now));
  } else if (action === 'set_rank') {
    if (!RANKS[body.rank]) throw fail(400, 'bad_rank', 'แรงก์ไม่ถูกต้อง');
    const free = body.rank === FREE_RANK, perm = PERMANENT_RANKS.has(body.rank);
    const exp = free || perm ? null : (Math.floor(+body.rankExpiresAt) || now + RANKS[body.rank].days * DAY_MS);
    await saveRank(env, user, { rank: body.rank, rank_expires_at: exp, stars: body.rank === user.rankInfo.key ? user.rankInfo.starParts.rankStreak : 0,
      pro_since: free ? null : (user.rankInfo.proSince || legacyProSince(user, now)) });
  } else if (action === 'set_purchased_stars') {
    await env.DB.prepare('UPDATE users SET purchased_stars = ? WHERE google_sub = ?').bind(int(body.stars, 0, MAX_STARS), sub).run();
  } else if (action === 'set_rank_streak_stars') {
    await env.DB.prepare('UPDATE users SET stars = ? WHERE google_sub = ?').bind(int(body.stars, 0, MAX_STARS), sub).run();
  } else if (action === 'add_gold' || action === 'add_points') {
    await env.DB.prepare('UPDATE users SET points = MAX(0, points + ?) WHERE google_sub = ?').bind(int(body.amount ?? body.points, -1e9, 1e9), sub).run();
  } else if (action === 'set_gold') {
    await env.DB.prepare('UPDATE users SET points = ? WHERE google_sub = ?').bind(int(body.amount ?? body.points, 0, 1e12), sub).run();
  } else throw fail(400, 'bad_action', 'action ไม่ถูกต้อง');
  const fresh = await loadUser(env, sub);
  return json({ ok: true, user: adminRow(fresh), meta: await metaFor(env, fresh) });
}
/* body { to: 'all' | email | googleSub, title, body, important } */
async function adminSendMessage(req, env) {
  await requireAdmin(req, env);
  const b = await readJson(req), title = String(b.title || '').trim().slice(0, 120), text = String(b.body || '').trim().slice(0, 4000);
  if (!title) throw fail(400, 'title_required', 'ต้องมีหัวข้อ');
  let target = null;
  if (b.to && b.to !== 'all') {
    const u = await env.DB.prepare('SELECT google_sub FROM users WHERE google_sub = ? OR email = ?').bind(String(b.to), String(b.to).toLowerCase()).first();
    if (!u) throw fail(404, 'user_not_found', 'ไม่พบผู้รับ');
    target = u.google_sub;
  }
  const r = await env.DB.prepare(`INSERT INTO messages (target_sub, kind, title, body, important, created_at) VALUES (?, 'admin', ?, ?, ?, ?)`)
    .bind(target, title, text, b.important ? 1 : 0, Date.now()).run();
  return json({ ok: true, id: r.meta && r.meta.last_row_id, target: target || 'all' });
}
async function adminMessages(req, env) {
  await requireAdmin(req, env);
  const res = await env.DB.prepare(`SELECT m.id, m.target_sub, u.email, m.title, m.important, m.created_at,
    (SELECT COUNT(*) FROM message_reads r WHERE r.message_id = m.id) AS reads FROM messages m LEFT JOIN users u ON u.google_sub = m.target_sub
    WHERE m.kind = 'admin' ORDER BY m.created_at DESC LIMIT 100`).all();
  return json({ messages: res.results || [] });
}
async function adminDeleteMessage(req, env) {
  await requireAdmin(req, env);
  const id = Math.floor(+(await readJson(req)).id);
  await env.DB.batch([env.DB.prepare('DELETE FROM message_reads WHERE message_id = ?').bind(id), env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(id)]);
  return json({ ok: true });
}

/* ---------------- Gold + Streak ตอนซิงค์ ----------------
   วันที่ D ได้ Gold/นับ Streak เมื่อมีรายการของวัน D และซิงค์ภายใน 3 วัน (today-3 … today เวลาไทย) · ได้ครั้งเดียวต่อวัน (point_awards)
   Gold รายวัน = 10 × (ตัวคูณแรงก์ + 0.2 ถ้า Streak ณ วันนั้น ≥ 21) · ครบทุก 7 วันต่อเนื่อง +20 Gold คงที่ (bonus7-D) */
/* วันหยุด 💤 (off) เชื่อม Streak ให้ไม่ขาด แต่ไม่นับเพิ่ม และไม่ได้ Gold */
function runLength(days, d, offs = new Set()) { let n = 0; while (days.has(d) || offs.has(d)) { if (days.has(d)) n++; d = shiftDate(d, -1); } return n; }
/* ประเภทของวันจากข้อมูลรายการ: work = บันทึกจริง · off = วันหยุด 💤 (ไม่มียอดรายได้สุทธิ · มีอินเซนทีฟได้) · none = รายจ่ายคงที่อัตโนมัติ/ว่าง */
function dayKind(e) {
  if (!e || e.deletedAt || !e.data) return 'none';
  let d; try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return 'none'; }
  const act = ACTIVITY_FIELDS.some(k => Number(d[k]) > 0);
  if (d.off && !INCOME_FIELDS.some(k => Number(d[k]) > 0)) return 'off';
  if (!act) return 'none';                 // รายจ่ายคงที่อัตโนมัติ (auto) หรือมีแต่ยอดคงที่ = ไม่นับ · ถ้าผู้ใช้กรอกข้อมูลจริงเพิ่มในวันนั้นแล้ว = นับ
  return 'work';
}
function planGold(user, existingDays, eligibleDates, offDays = []) {
  const days = new Set(existingDays), offs = new Set(offDays), plan = [];
  for (const d of [...new Set(eligibleDates)].sort()) {
    if (days.has(d)) continue;
    days.add(d);
    const streak = runLength(days, d, offs), mult = Math.round((user.rankInfo.multiplier + (streak >= STREAK_BOOST_DAYS ? STREAK_BOOST : 0)) * 10) / 10;
    plan.push({ date: d, gold: Math.round(GOLD_PER_DAY * mult), mult, streak, bonus: streak > 0 && streak % 7 === 0 });
  }
  return plan;
}
/* สถิติหลังซิงค์: Streak ปัจจุบัน/ดีที่สุด และรายเดือน/รายปี (จำนวนวันทำงาน + Streak ยาวสุดภายในช่วง)
   วันหยุด 💤 เชื่อมช่วงให้ต่อเนื่อง แต่ไม่นับเป็นวัน · last = วันล่าสุดของสายต่อเนื่อง (รวมวันหยุด) ใช้ตัดสินว่า Streak ยังไม่ขาด */
function streakStats(workDays, offDays = []) {
  const W = new Set(workDays), all = [...new Set([...workDays, ...offDays])].sort();
  let best = 0, run = 0, prev = null;
  const per = {};
  for (const d of all) {
    const w = W.has(d), linked = prev && shiftDate(prev, 1) === d;
    run = (linked ? run : 0) + (w ? 1 : 0); prev = d; best = Math.max(best, run);
    for (const key of [d.slice(0, 7), d.slice(0, 4)]) {
      const p = per[key] || (per[key] = { days: 0, best: 0, run: 0, prev: null });
      p.run = (p.prev && shiftDate(p.prev, 1) === d ? p.run : 0) + (w ? 1 : 0); p.prev = d; if (w) p.days++; p.best = Math.max(p.best, p.run);
    }
  }
  return { best, last: prev, run, per };
}
/* วันหยุดที่ใช้ได้: ไม่เกิน FREEZE_PER_MONTH วันต่อเดือน (เรียงตามวันที่) */
function validOffs(offDays) {
  const n = {};
  return [...new Set(offDays)].sort().filter(d => { const k = d.slice(0, 7); n[k] = (n[k] || 0) + 1; return n[k] <= FREEZE_PER_MONTH; });
}
async function refreshStreak(env, user, touched, now) {
  const sub = user.google_sub;
  const res = await env.DB.prepare("SELECT substr(entry_id, 1, 3) AS k, substr(entry_id, 5) AS d FROM point_awards WHERE user_sub = ? AND (entry_id LIKE 'day-%' OR entry_id LIKE 'off-%') ORDER BY d").bind(sub).all();
  const rows = res.results || [];
  const s = streakStats(rows.filter(r => r.k === 'day').map(r => r.d), validOffs(rows.filter(r => r.k === 'off').map(r => r.d)));
  const keys = new Set([thaiDate(now).slice(0, 7), thaiDate(now).slice(0, 4)]);
  touched.forEach(d => { keys.add(d.slice(0, 7)); keys.add(d.slice(0, 4)); });
  const stmts = [...keys].filter(k => s.per[k]).map(k => env.DB.prepare(`INSERT INTO streak_stats (user_sub, period, days, best_streak, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_sub, period) DO UPDATE SET days = excluded.days, best_streak = excluded.best_streak, updated_at = excluded.updated_at`)
    .bind(sub, k, s.per[k].days, s.per[k].best, now));
  stmts.push(env.DB.prepare('UPDATE users SET current_streak = ?, best_streak = MAX(COALESCE(best_streak, 0), ?), last_streak_date = ? WHERE google_sub = ?')
    .bind(s.last ? s.run : 0, s.best, s.last, sub));
  await env.DB.batch(stmts);
}
async function streakReport(env, user) {
  const res = await env.DB.prepare('SELECT period, days, best_streak FROM streak_stats WHERE user_sub = ? ORDER BY period DESC LIMIT 40').bind(user.google_sub).all();
  const rows = res.results || [];
  return json({ streak: user.rankInfo.streak, months: rows.filter(r => r.period.length === 7), years: rows.filter(r => r.period.length === 4) });
}

/* ---------------- ตาราง 10 อันดับประจำเดือน ----------------
   เรียง: Streak ยาวสุดของเดือนนี้ (streak_stats) → ระดับแรงก์ → ดาว → Gold → สมัครก่อน
   ไม่ส่งอีเมล/google_sub/รายได้ · ตัวตนตามกติการูปแชร์: Pro + เปิดสวิตช์ "แสดงโปรไฟล์บนรูปที่แชร์" = ค่าที่ตั้งเอง ไม่งั้นแอปใช้ชื่อแรงก์/รูปตามหมวดพลังงาน
   ส่วน Top 10 แคชใน Cache API 10 นาที (ทุกคนเห็นชุดเดียวกัน) · แถวของผู้ขอคำนวณสดทุกครั้ง */
const LB_COLS = `u.google_sub, u.rank, u.rank_expires_at, u.stars, u.purchased_stars, u.pro_since, u.points, u.created_at, u.crew_expires_at,
  u.current_streak, u.best_streak, u.last_streak_date, ss.best_streak AS mbest, ss.days AS mdays,
  p.name AS p_name, p.car AS p_car, p.photo AS p_photo, p.show_on_image AS p_show, json_extract(st.data, '$.fuelType') AS fuel`;
const LB_FROM = `FROM streak_stats ss JOIN users u ON u.google_sub = ss.user_sub
  LEFT JOIN profiles p ON p.user_sub = u.google_sub LEFT JOIN settings st ON st.user_sub = u.google_sub`;
function lbRow(r, now) {
  const k = resolveUserRank(r, now), custom = !!(k.isPro && r.p_show !== 0 && r.p_show !== null);
  return {
    sub: r.google_sub, rank: k.key, isPro: !!k.isPro, stars: k.stars, gold: k.gold, streak: r.mbest | 0, days: r.mdays | 0, createdAt: r.created_at || 0,
    custom, name: custom ? (r.p_name || '') : '', car: custom ? (r.p_car || '') : '', photo: custom && r.p_photo ? r.p_photo : '',
    fuel: typeof r.fuel === 'string' ? r.fuel.slice(0, 12) : ''
  };
}
const lbCmp = (a, b) => b.streak - a.streak || RANK_LEVEL[b.rank] - RANK_LEVEL[a.rank] || b.stars - a.stars || b.gold - a.gold || a.createdAt - b.createdAt;
const lbWire = (r, pos, me) => ({ pos, me: !!me, rank: r.rank, isPro: r.isPro, stars: r.stars, gold: r.gold, streak: r.streak, days: r.days,
  custom: r.custom, name: r.name, car: r.car, photo: r.photo, fuel: r.fuel });
async function leaderboardTop(env, period, now, origin) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(`${origin}/__cache/leaderboard/${period}`);
  if (cache) { const hit = await cache.match(key); if (hit) return hit.json(); }
  const res = await env.DB.prepare(`SELECT ${LB_COLS} ${LB_FROM}
    WHERE ss.period = ? AND ss.best_streak >= 1 AND COALESCE(u.board_hidden, 0) = 0
    ORDER BY ss.best_streak DESC, ${RANK_LEVEL_SQL} DESC, (COALESCE(u.purchased_stars, 0) + COALESCE(u.stars, 0)) DESC, u.points DESC, u.created_at ASC LIMIT 40`).bind(period).all();
  const top = (res.results || []).map(r => lbRow(r, now)).sort(lbCmp).slice(0, 10);
  const data = { period, top, cachedAt: now };
  if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${LEADERBOARD_TTL}` } }));
  return data;
}
async function leaderboard(req, env, user) {
  const now = Date.now(), period = thaiDate(now).slice(0, 7), sub = user.google_sub;
  const data = await leaderboardTop(env, period, now, new URL(req.url).origin);
  const idx = data.top.findIndex(r => r.sub === sub);
  const top = data.top.map((r, i) => lbWire(r, i + 1, r.sub === sub));
  let mine = null;
  if (idx < 0) {
    const r = await env.DB.prepare(`SELECT ${LB_COLS} ${LB_FROM} WHERE ss.period = ? AND u.google_sub = ?`).bind(period, sub).first();
    if (r && (r.mbest | 0) >= 1 && !user.board_hidden) {
      const row = lbRow(r, now), lv = RANK_LEVEL[row.rank], st = (r.purchased_stars | 0) + (r.stars | 0);
      const ahead = await env.DB.prepare(`SELECT COUNT(*) n ${LB_FROM} WHERE ss.period = ? AND ss.best_streak >= 1 AND COALESCE(u.board_hidden, 0) = 0 AND u.google_sub <> ? AND (
        ss.best_streak > ? OR (ss.best_streak = ? AND (${RANK_LEVEL_SQL} > ? OR (${RANK_LEVEL_SQL} = ? AND ((COALESCE(u.purchased_stars, 0) + COALESCE(u.stars, 0)) > ?
        OR ((COALESCE(u.purchased_stars, 0) + COALESCE(u.stars, 0)) = ? AND (u.points > ? OR (u.points = ? AND u.created_at < ?))))))))`)
        .bind(period, sub, row.streak, row.streak, lv, lv, st, st, row.gold, row.gold, row.createdAt).first();
      mine = lbWire(row, Math.max(11, (ahead && ahead.n | 0) + 1), true);
    } else mine = { pos: null, me: true, hidden: !!user.board_hidden, streak: r ? r.mbest | 0 : 0 };
  }
  return json({ period, top, me: mine, hidden: !!user.board_hidden, cachedAt: data.cachedAt, ttl: LEADERBOARD_TTL, serverTime: now });
}
async function leaderboardVisibility(req, env, user) {
  const body = await readJson(req), hidden = body.hidden ? 1 : 0;
  await env.DB.prepare('UPDATE users SET board_hidden = ? WHERE google_sub = ?').bind(hidden, user.google_sub).run();
  return json({ ok: true, hidden: !!hidden });
}

/* ---------------- ร้านค้าไอเทม (ใช้ Gold) ----------------
   ราคา/สถานะขาย/เงื่อนไขแรงก์ อ่านจากตาราง shop_items ทุกครั้ง (ไม่ฮาร์ดโค้ด) · Gold = คอลัมน์ users.points
   ซื้อ: D1.batch เดียว = หัก Gold + บวก purchased_stars + บันทึก shop_orders + user_inventory (ทุกคำสั่งมีเงื่อนไขผูกกับ batch_token) */
const SHOP_COLS = 'id, kind, name, description, price_gold, is_active, min_rank, max_per_user, sort_order';
function shopCheck(item, user) {
  const k = user.rankInfo, gold = k.gold, owned = item.kind === 'star' ? k.starParts.purchased : 0;
  const cap = item.kind === 'star' ? Math.min(MAX_STARS, item.max_per_user || MAX_STARS) : (item.max_per_user || Infinity);
  if (!item.is_active) return { ok: false, reason: 'inactive', message: 'ไอเทมนี้ปิดการขายอยู่' };
  if (!user.last_synced_at) return { ok: false, reason: 'not_synced', message: 'ซิงค์ข้อมูลอย่างน้อย 1 ครั้งก่อนใช้ร้านค้า' };
  if (item.min_rank && RANK_LEVEL[k.key] < (RANK_LEVEL[item.min_rank] | 0)) return { ok: false, reason: 'rank', message: `สำหรับแรงก์ ${RANKS[item.min_rank] ? RANKS[item.min_rank].label : item.min_rank} ขึ้นไป` };
  if (owned >= cap) return { ok: false, reason: 'max', message: item.kind === 'star' ? `มีดาวที่ซื้อครบ ${cap} ดวงแล้ว` : 'ครบจำนวนที่ซื้อได้แล้ว' };
  if (gold < item.price_gold) return { ok: false, reason: 'gold', short: item.price_gold - gold, message: `Gold ไม่พอ ขาดอีก ${(item.price_gold - gold).toLocaleString('en-US')}` };
  return { ok: true, owned, cap };
}
const shopWire = (it, user) => ({ id: it.id, kind: it.kind, name: it.name, description: it.description, priceGold: it.price_gold,
  minRank: it.min_rank || null, maxPerUser: it.max_per_user || null, ...shopCheck(it, user) });
async function shopList(env, user) {
  const res = await env.DB.prepare(`SELECT ${SHOP_COLS} FROM shop_items WHERE is_active = 1 ORDER BY sort_order, id`).all();
  const k = user.rankInfo;
  return json({ items: (res.results || []).map(it => shopWire(it, user)), gold: k.gold, stars: k.stars, purchasedStars: k.starParts.purchased, serverTime: Date.now() });
}
async function shopBuy(req, env, user) {
  const body = await readJson(req), itemId = String(body.itemId || '').slice(0, 40), requestId = String(body.requestId || '');
  if (!/^[\w-]{8,64}$/.test(requestId)) throw fail(400, 'bad_request', 'คำขอไม่ถูกต้อง');
  const sub = user.google_sub, now = Date.now();
  const prev = await env.DB.prepare('SELECT item_id, user_sub FROM shop_orders WHERE request_id = ?').bind(requestId).first();
  if (prev) { if (prev.user_sub !== sub) throw fail(409, 'conflict', 'คำขอซ้ำ'); return json({ ok: true, duplicate: true, meta: await metaFor(env, user) }); }
  const it = await env.DB.prepare(`SELECT ${SHOP_COLS} FROM shop_items WHERE id = ?`).bind(itemId).first();
  if (!it) throw fail(404, 'not_found', 'ไม่พบไอเทม');
  const chk = shopCheck(it, user);
  if (!chk.ok) throw Object.assign(fail(409, 'shop_' + chk.reason, chk.message), {});
  const token = randomB64u(12), star = it.kind === 'star' ? 1 : 0;
  const OK = 'EXISTS (SELECT 1 FROM shop_orders WHERE request_id = ? AND batch_token = ?)';
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO shop_orders (request_id, user_sub, item_id, qty, price_gold, total_gold, status, created_at, batch_token)
      SELECT ?, ?, ?, 1, ?, ?, 'done', ?, ? WHERE (SELECT points FROM users WHERE google_sub = ?) >= ?
      AND EXISTS (SELECT 1 FROM shop_items WHERE id = ? AND is_active = 1 AND price_gold = ?)
      AND (? = 0 OR COALESCE((SELECT purchased_stars FROM users WHERE google_sub = ?), 0) < ?)`)
      .bind(requestId, sub, it.id, it.price_gold, it.price_gold, now, token, sub, it.price_gold, it.id, it.price_gold, star, sub, chk.cap === Infinity ? 1e9 : chk.cap),
    env.DB.prepare(`UPDATE users SET points = points - ?, purchased_stars = COALESCE(purchased_stars, 0) + ? WHERE google_sub = ? AND ${OK}`)
      .bind(it.price_gold, star, sub, requestId, token),
    env.DB.prepare(`INSERT INTO user_inventory (user_sub, item_id, qty, updated_at) SELECT ?, ?, 1, ? WHERE ${OK}
      ON CONFLICT (user_sub, item_id) DO UPDATE SET qty = qty + 1, updated_at = excluded.updated_at`).bind(sub, it.id, now, requestId, token),
    env.DB.prepare(`INSERT OR IGNORE INTO messages (target_sub, kind, title, body, important, created_at, dedupe_key) SELECT ?, 'system', ?, ?, 0, ?, ? WHERE ${OK}`)
      .bind(sub, `ซื้อ ${it.name} สำเร็จ`, `ใช้ ${Number(it.price_gold).toLocaleString('en-US')} Gold`, now, `${sub}:shop:${requestId}`, requestId, token)
  ]);
  const done = await env.DB.prepare('SELECT batch_token FROM shop_orders WHERE request_id = ?').bind(requestId).first();
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(sub).first();
  await withRank(env, fresh);
  if (!done || done.batch_token !== token) { const c = shopCheck(it, fresh); throw fail(409, 'shop_' + (c.reason || 'failed'), c.message || 'ซื้อไม่สำเร็จ ลองใหม่อีกครั้ง'); }
  return json({ ok: true, item: it.id, meta: await metaFor(env, fresh) });
}

/* ============================================================
   การชำระเงิน (v2.1.0) — แยก 3 ชั้น
   1) ชั้น Orders     : createOrder / markOrderPaid / sendToReview  (ไม่รู้จัก Gateway)
   2) ชั้น Provider   : PAYMENT_PROVIDERS.slipok.verify()            (สลับ/เพิ่ม Gateway ได้ที่นี่ที่เดียว)
   3) ชั้น Fulfillment: fulfillOrder()                               (เติมแรงก์/Gold แบบ idempotent · ไม่รู้ว่าจ่ายผ่านอะไร)
   ราคา/ของที่ได้อ่านจาก payment_packages เท่านั้น (หน้าเว็บส่งแค่ code) · QR ล็อกยอดสร้างฝั่ง Worker จาก MAEMANEE_BASE_QR
   Secret: SLIPOK_BRANCH_ID, SLIPOK_API_KEY, MAEMANEE_BASE_QR, PAYMENT_RECEIVER_NAME (คั่นหลายชื่อด้วย , เช่น "Traildrive,เทรลไดรฟ์")
   ============================================================ */
const SLIP_MAX_BYTES = 3 * 1024 * 1024;
const SLIP_TYPES = /^image\/(jpeg|png|webp)$/;
const SLIP_MAX_ATTEMPTS = 6;               // อัปสลิปเกินนี้ → เข้าคิวตรวจมือ
const SLIP_MAX_AGE_BEFORE_ORDER = 15 * 60e3; // สลิปที่โอนก่อนสร้างคำสั่งซื้อเกิน 15 นาที → ตรวจมือ (กันใช้สลิปเก่าของรายการอื่น)
const ORDER_PENDING_REUSE_MS = 24 * 3600e3;
const ORDER_MAX_PENDING_PER_DAY = 10;
const PAY_ORDER_COLS = `id, package_code, category, package_name, target_tier, gold_amount, sub_days, is_permanent, amount_satang, status,
  provider, provider_ref, receiver_name, review_reason, attempts, created_at, updated_at, paid_at, fulfilled_at`;

/* ---------- EMVCo / Thai QR: ล็อกยอด (Tag 54) + CRC16-CCITT (Tag 63) ---------- */
function crc16(s) {
  let crc = 0xFFFF;
  for (const b of enc.encode(s)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function tlvParse(s) {
  const out = [];
  for (let i = 0; i < s.length;) {
    const tag = s.slice(i, i + 2), len = parseInt(s.slice(i + 2, i + 4), 10);
    if (!/^\d{2}$/.test(tag) || !(len >= 0) || i + 4 + len > s.length) throw fail(503, 'payment_not_configured', 'MAEMANEE_BASE_QR ไม่ถูกต้อง');
    out.push([tag, s.slice(i + 4, i + 4 + len)]); i += 4 + len;
  }
  return out;
}
const tlv = (tag, v) => tag + String(v.length).padStart(2, '0') + v;
/* amountSatang = null → QR สำรองไม่ล็อกยอด (Static, Tag 01 = 11) */
/* ล้างค่าที่วางมา: ช่องว่าง/ขึ้นบรรทัด/อักษรล่องหน/เครื่องหมายคำพูด (มักติดมาตอนคัดลอกจากมือถือ) */
const cleanQr = s => String(s || '').normalize('NFKC').replace(/[\s\u00A0\u200B-\u200D\u2060\uFEFF"'`“”‘’]/g, '');
function qrProblem(raw) {
  if (!raw) return 'ว่าง';
  if (!/^[\x20-\x7E]+$/.test(raw)) return 'มีอักขระที่ไม่ใช่ ASCII';
  if (!raw.startsWith('000201')) return `ไม่ได้ขึ้นต้นด้วย 000201 (ขึ้นต้นด้วย ${raw.slice(0, 6)})`;
  try { tlvParse(raw); } catch { return `โครงสร้าง TLV ผิด (ยาว ${raw.length} ตัว)`; }
  const i = raw.lastIndexOf('6304');
  if (i < 0 || i + 8 !== raw.length) return 'ไม่มี CRC (Tag 63) ท้ายข้อความ';
  if (crc16(raw.slice(0, i + 4)) !== raw.slice(i + 4).toUpperCase()) return 'CRC ไม่ตรง (ค่าที่วางอาจไม่ครบ/ผิดบางตัว)';
  return '';
}
function buildThaiQr(base, amountSatang) {
  const raw = cleanQr(base), bad = qrProblem(raw);
  if (bad) { console.error(`MAEMANEE_BASE_QR ใช้ไม่ได้: ${bad}`); throw fail(503, 'payment_not_configured', 'ระบบชำระเงินยังไม่พร้อม (ตั้งค่า QR ร้านไม่ถูกต้อง)'); }
  /* คงลำดับ Tag เดิมของ QR ร้าน · เปลี่ยน 01 (11 = Static, 12 = Dynamic) · ใส่ 54 ต่อจาก 53 (สกุลเงิน) · คำนวณ 63 ใหม่ */
  const items = tlvParse(raw).filter(([t]) => t !== '54' && t !== '63').map(([t, v]) => [t, t === '01' ? (amountSatang != null ? '12' : '11') : v]);
  if (amountSatang != null) {
    const amt = ['54', (amountSatang / 100).toFixed(2)];
    let at = items.findIndex(([t]) => t === '53') + 1;
    if (!at) { at = items.findIndex(([t]) => t > '54'); if (at < 0) at = items.length; }
    items.splice(at, 0, amt);
  }
  const body = items.map(([t, v]) => tlv(t, v)).join('') + '6304';
  return body + crc16(body);
}

/* ---------- แพ็กเกจ ---------- */
async function loadPackages(env) {
  const res = await env.DB.prepare(`SELECT code, category, name, subtitle, target_tier, price_thb, gold_amount, sub_days, is_permanent, is_active, sort_order
    FROM payment_packages ORDER BY sort_order, code`).all();
  return res.results || [];
}
/* ซื้อได้ไหม: ตรวจ is_active + รอบขายของแรงก์ (rank_sales) + Pirate King ถาวรแล้ว */
function packageCheck(pk, user, sales) {
  if (!pk.is_active) return { ok: false, reason: 'inactive', message: 'แพ็กเกจนี้ปิดการขายอยู่' };
  if (pk.category === 'rank') {
    if (!RANKS[pk.target_tier] || pk.target_tier === FREE_RANK) return { ok: false, reason: 'bad_rank', message: 'แพ็กเกจไม่ถูกต้อง' };
    if (!sales[pk.target_tier]) return { ok: false, reason: 'sale_closed', message: 'ปิดรอบขายอยู่' };
    if (user.rankInfo.status === 'permanent') return { ok: false, reason: 'already_permanent', message: 'บัญชีนี้เป็น Pirate King (ถาวร) แล้ว' };
  }
  return { ok: true };
}
const packageWire = (pk, chk) => ({ code: pk.code, category: pk.category, name: pk.name, subtitle: pk.subtitle || '', targetTier: pk.target_tier || null,
  price: pk.price_thb, gold: pk.gold_amount | 0, days: pk.sub_days || null, permanent: !!pk.is_permanent, ...chk });
const orderWire = o => o && ({ id: o.id, packageCode: o.package_code, category: o.category, name: o.package_name, targetTier: o.target_tier || null,
  gold: o.gold_amount | 0, days: o.sub_days || null, permanent: !!o.is_permanent, amount: o.amount_satang / 100, status: o.status,
  provider: o.provider || null, reason: o.review_reason || '', attempts: o.attempts | 0,
  createdAt: o.created_at, paidAt: o.paid_at || null, fulfilledAt: o.fulfilled_at || null });
const getOrder = (env, id) => env.DB.prepare(`SELECT * FROM payment_orders WHERE id = ?`).bind(String(id || '')).first();
const receiverNames = env => String(env.PAYMENT_RECEIVER_NAME || '').split(',').map(s => s.trim()).filter(Boolean);
const newOrderId = now => 'RO' + thaiDate(now).slice(2).replace(/-/g, '') + randomB64u(6).replace(/[-_]/g, 'X').toUpperCase().slice(0, 7);

async function paymentsCatalog(env, user) {
  const [pks, sales, orders] = await Promise.all([loadPackages(env), rankSales(env),
    env.DB.prepare(`SELECT ${PAY_ORDER_COLS} FROM payment_orders WHERE user_sub = ? ORDER BY created_at DESC LIMIT 10`).bind(user.google_sub).all()]);
  const names = receiverNames(env);
  return json({
    rank: pks.filter(p => p.category === 'rank').map(p => packageWire(p, packageCheck(p, user, sales))),
    gold: pks.filter(p => p.category === 'gold' && p.is_active).map(p => packageWire(p, packageCheck(p, user, sales))),
    orders: (orders.results || []).map(orderWire),
    receiver: names[0] || '', ready: !!(env.MAEMANEE_BASE_QR && env.SLIPOK_BRANCH_ID && env.SLIPOK_API_KEY && names.length),
    serverTime: Date.now()
  });
}
function qrFor(env, order) {
  return { payload: buildThaiQr(env.MAEMANEE_BASE_QR, order.amount_satang), staticPayload: buildThaiQr(env.MAEMANEE_BASE_QR, null) };
}

/* ---------- ชั้น Orders ---------- */
async function createOrder(req, env, user) {
  const body = await readJson(req), code = String(body.packageCode || '').slice(0, 40), requestId = String(body.requestId || '');
  if (!/^[\w-]{8,64}$/.test(requestId)) throw fail(400, 'bad_request', 'คำขอไม่ถูกต้อง');
  if (!env.MAEMANEE_BASE_QR || !env.SLIPOK_BRANCH_ID || !env.SLIPOK_API_KEY || !receiverNames(env).length) throw fail(503, 'payment_not_configured', 'ระบบชำระเงินยังไม่พร้อม');
  const sub = user.google_sub, now = Date.now();
  const prev = await env.DB.prepare('SELECT * FROM payment_orders WHERE request_id = ?').bind(requestId).first();
  if (prev) { if (prev.user_sub !== sub) throw fail(409, 'conflict', 'คำขอซ้ำ'); return json({ ok: true, order: orderWire(prev), qr: qrFor(env, prev) }); }
  const pk = await env.DB.prepare('SELECT * FROM payment_packages WHERE code = ?').bind(code).first();
  if (!pk) throw fail(404, 'not_found', 'ไม่พบแพ็กเกจ');
  const chk = packageCheck(pk, user, await rankSales(env));
  if (!chk.ok) throw fail(409, 'package_' + chk.reason, chk.message);
  /* แพ็กเกจเดิมที่ยังรอโอนภายใน 24 ชม. → ใช้คำสั่งซื้อเดิม (QR เดิม) ไม่สร้างใหม่ */
  const open = await env.DB.prepare(`SELECT * FROM payment_orders WHERE user_sub = ? AND package_code = ? AND status = 'pending' AND created_at > ? AND amount_satang = ?
    ORDER BY created_at DESC LIMIT 1`).bind(sub, code, now - ORDER_PENDING_REUSE_MS, pk.price_thb * 100).first();
  if (open) return json({ ok: true, reused: true, order: orderWire(open), qr: qrFor(env, open) });
  const cnt = await env.DB.prepare('SELECT COUNT(*) n FROM payment_orders WHERE user_sub = ? AND created_at > ?').bind(sub, now - 864e5).first();
  if ((cnt && cnt.n | 0) >= ORDER_MAX_PENDING_PER_DAY) throw fail(429, 'rate_limited', 'สร้างคำสั่งซื้อถี่เกินไป ลองใหม่พรุ่งนี้');
  const id = newOrderId(now);
  await env.DB.prepare(`INSERT INTO payment_orders (id, request_id, user_sub, package_code, category, package_name, target_tier, gold_amount, sub_days, is_permanent,
      amount_satang, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .bind(id, requestId, sub, pk.code, pk.category, pk.name, pk.target_tier || null, pk.gold_amount | 0, pk.sub_days || null, pk.is_permanent ? 1 : 0,
      pk.price_thb * 100, now, now).run();
  const order = await getOrder(env, id);
  return json({ ok: true, order: orderWire(order), qr: qrFor(env, order) });
}
async function orderStatus(env, user, url) {
  const o = await getOrder(env, url.searchParams.get('id'));
  if (!o || o.user_sub !== user.google_sub) throw fail(404, 'not_found', 'ไม่พบคำสั่งซื้อ');
  return json({ order: orderWire(o), qr: o.status === 'pending' ? qrFor(env, o) : null });
}
async function cancelOrder(req, env, user) {
  const id = String((await readJson(req)).id || '');
  const r = await env.DB.prepare(`UPDATE payment_orders SET status = 'cancelled', updated_at = ? WHERE id = ? AND user_sub = ? AND status = 'pending' AND attempts = 0`)
    .bind(Date.now(), id, user.google_sub).run();
  if (!r.meta || !r.meta.changes) throw fail(409, 'cannot_cancel', 'ยกเลิกไม่ได้ (อัปสลิปแล้วหรือดำเนินการไปแล้ว)');
  return json({ ok: true });
}
/* จอง trans_ref + เปลี่ยนสถานะเป็น paid ใน batch เดียว · trans_ref ที่เคยใช้กับคำสั่งซื้ออื่นจะไม่ผ่าน */
async function markOrderPaid(env, order, p, extra = {}) {
  const now = Date.now(), ref = p.ref ? String(p.ref).slice(0, 80) : null, stmts = [];
  if (ref) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO payment_slip_refs (trans_ref, order_id, user_sub, created_at) VALUES (?, ?, ?, ?)')
    .bind(ref, order.id, order.user_sub, now));
  stmts.push(env.DB.prepare(`UPDATE payment_orders SET status = 'paid', provider = ?, provider_ref = ?, receiver_name = ?, sender_name = ?, slip_amount_satang = ?,
      slip_raw_json = COALESCE(?, slip_raw_json), review_reason = NULL, paid_at = ?, updated_at = ?, reviewed_by = COALESCE(?, reviewed_by)
    WHERE id = ? AND status IN ('pending', 'manual_review', 'rejected')
      ${ref ? 'AND EXISTS (SELECT 1 FROM payment_slip_refs WHERE trans_ref = ? AND order_id = ?)' : ''}`)
    .bind(p.provider, ref, p.receiverName || null, p.senderName || null, p.amountSatang ?? null, p.raw ? JSON.stringify(p.raw).slice(0, 20000) : null,
      now, now, extra.reviewedBy || null, order.id, ...(ref ? [ref, order.id] : [])));
  await env.DB.batch(stmts);
  const fresh = await getOrder(env, order.id);
  if (fresh.status === 'paid' || fresh.status === 'fulfilled') return { ok: true, order: fresh };
  if (ref) {
    const owner = await env.DB.prepare('SELECT order_id FROM payment_slip_refs WHERE trans_ref = ?').bind(ref).first();
    if (owner && owner.order_id !== order.id) return { ok: false, code: 'slip_used', message: 'สลิปนี้ถูกใช้กับคำสั่งซื้ออื่นแล้ว' };
  }
  return { ok: false, code: 'order_state', message: 'สถานะคำสั่งซื้อเปลี่ยนไปแล้ว' };
}
async function sendToReview(env, order, reason, p = {}) {
  await env.DB.prepare(`UPDATE payment_orders SET status = 'manual_review', review_reason = ?, provider = COALESCE(?, provider), provider_ref = COALESCE(provider_ref, ?),
      receiver_name = COALESCE(?, receiver_name), sender_name = COALESCE(?, sender_name), slip_amount_satang = COALESCE(?, slip_amount_satang),
      slip_raw_json = COALESCE(?, slip_raw_json), updated_at = ? WHERE id = ? AND status IN ('pending', 'manual_review')`)
    .bind(String(reason).slice(0, 300), p.provider || null, null, p.receiverName || null, p.senderName || null, p.amountSatang ?? null,
      p.raw ? JSON.stringify(p.raw).slice(0, 20000) : null, Date.now(), order.id).run();
  /* provider_ref ของคิวตรวจมือไม่จองในทะเบียน (แอดมินยืนยันแล้วค่อยจองตอนอนุมัติ) · เก็บ trans_ref ไว้ใน slip_raw_json */
}

/* ---------- ชั้น Provider: SlipOK ----------
   คืนค่า { outcome: 'paid' | 'retry' | 'reject' | 'review', ref, amountSatang, receiverName, senderName, raw, message } */
const PAYMENT_PROVIDERS = {
  slipok: {
    async verify(env, order, file) {
      const fd = new FormData();
      fd.append('files', file, file.name || 'slip.jpg');
      fd.append('log', 'true');                                         // ให้ SlipOK กันสลิปซ้ำ (1012) และตรวจบัญชีผู้รับ (1014) อีกชั้น
      fd.append('amount', (order.amount_satang / 100).toFixed(2));
      let r, body;
      try {
        r = await fetch(`https://api.slipok.com/api/line/apikey/${encodeURIComponent(env.SLIPOK_BRANCH_ID)}`, {
          method: 'POST', headers: { 'x-authorization': env.SLIPOK_API_KEY }, body: fd });
        body = await r.json().catch(() => ({}));
      } catch (e) { return { outcome: 'review', message: 'เชื่อมต่อระบบตรวจสลิปไม่ได้' }; }
      const d = body && body.data && typeof body.data === 'object' ? body.data : null;
      const slip = d ? {
        ref: d.transRef || null, amountSatang: Number.isFinite(+d.amount) ? Math.round(+d.amount * 100) : null,
        receiverName: [d.receiver && d.receiver.displayName, d.receiver && d.receiver.name].filter(Boolean).join(' / ') || null,
        senderName: [d.sender && d.sender.displayName, d.sender && d.sender.name].filter(Boolean).join(' / ') || null,
        at: +d.transTimestamp ? (+d.transTimestamp < 1e12 ? +d.transTimestamp * 1000 : +d.transTimestamp) : slipokTime(d.transDate, d.transTime),
        raw: { code: body.code || null, message: body.message || null, data: d }
      } : { raw: { code: body && body.code, message: body && body.message } };
      const code = +(body && body.code) || 0;
      if (r.ok && body.success && d && d.success !== false) {
        const names = receiverNames(env).map(normName), got = normName(slip.receiverName || '');
        if (!names.length) return { ...slip, outcome: 'review', message: 'ยังไม่ได้ตั้ง PAYMENT_RECEIVER_NAME' };
        /* ร้านแม่มณี/Biller: บัญชีปลายทางใช้ร่วมกันหลายร้าน · ตัวแยกร้านคือ ref1 (รหัสร้านค้า) ตามคู่มือ SlipOK
           รหัสร้านอ่านจาก PAYMENT_RECEIVER_REF หรือดึงจาก QR ร้าน (Tag 30/29 ย่อย 02) ให้อัตโนมัติ */
        const wantRefs = receiverRefs(env), digits = v => String(v || '').replace(/[^\dxX]/g, '');
        const rc = d.receiver || {};
        const refVals = [d.ref1, d.ref2, d.ref3, rc.proxy && rc.proxy.value, rc.account && rc.account.value, rc.displayName, rc.name].map(digits);
        const refHit = wantRefs.some(w => refVals.some(v => v.includes(w)));
        const nameHit = names.some(n => got.includes(n));
        console.log('slipok receiver', order.id, JSON.stringify({ name: slip.receiverName, ref1: d.ref1, ref2: d.ref2, proxy: rc.proxy, account: rc.account, refHit, nameHit }));
        /* ไม่ตรงทั้งชื่อและรหัสร้าน → ไม่ปฏิเสธทันที (อาจเป็นรูปแบบชื่อที่ธนาคารย่อ) ส่งให้นักพัฒนาตรวจยอดเข้าบัญชีเอง */
        if (!refHit && !nameHit) return { ...slip, outcome: 'review', message: `ชื่อผู้รับในสลิปไม่ตรง: ${(slip.receiverName || '—').slice(0, 60)}` };
        if (slip.amountSatang !== order.amount_satang) return { ...slip, outcome: 'reject', message: `ยอดในสลิปไม่ตรง (ต้องโอน ฿${(order.amount_satang / 100).toFixed(2)})` };
        if (!slip.ref) return { ...slip, outcome: 'review', message: 'สลิปไม่มีเลขอ้างอิงรายการ' };
        if (slip.at && slip.at < order.created_at - SLIP_MAX_AGE_BEFORE_ORDER) return { ...slip, outcome: 'review', message: 'สลิปโอนก่อนสร้างคำสั่งซื้อ' };
        return { ...slip, outcome: 'paid' };
      }
      switch (code) {
        case 1012: return { ...slip, outcome: 'duplicate', message: 'สลิปนี้เคยใช้แล้ว' };
        case 1013: return { ...slip, outcome: 'reject', message: `ยอดในสลิปไม่ตรง (ต้องโอน ฿${(order.amount_satang / 100).toFixed(2)})` };
        case 1014: return { ...slip, outcome: 'reject', message: 'บัญชีผู้รับในสลิปไม่ใช่บัญชีของ RideOn' };
        case 1005: case 1006: case 1007: case 1008:
          return { ...slip, outcome: 'retry', message: 'อ่าน QR บนสลิปไม่ได้ ลองอัปรูปสลิปที่ชัดและไม่ถูกครอปอีกครั้ง' };
        case 1009: return { ...slip, outcome: 'retry', message: 'ระบบธนาคารขัดข้องชั่วคราว ลองอัปสลิปเดิมอีกครั้งในอีกสักครู่' };
        case 1010: case 1011:
          /* สลิปจริงบางแบบ (เช่น จ่ายบิลเข้าแม่มณี) ตรวจผ่าน SlipOK ไม่ได้ทันที → ครั้งแรกให้ลองใหม่ · ครั้งถัดไปส่งให้นักพัฒนาตรวจยอดเข้าบัญชีเอง */
          return { ...slip, outcome: (order.attempts | 0) >= 1 ? 'review' : 'retry',
            message: (order.attempts | 0) >= 1 ? `ตรวจอัตโนมัติไม่พบรายการ (${code})` : 'ยังตรวจรายการนี้ไม่ได้ ลองส่งสลิปเดิมอีกครั้ง ถ้ายังไม่ผ่านระบบจะส่งให้นักพัฒนาตรวจยอดให้' };
        default: return { ...slip, outcome: 'review', message: `ตรวจสลิปอัตโนมัติไม่ได้ (${code || r.status})` }; // โควตาหมด/ตั้งค่าผิด → ให้แอดมินตรวจเอง
      }
    }
  }
};
/* รหัสร้านที่ยอมรับ: PAYMENT_RECEIVER_REF (คั่น ,) + ref1 ที่อยู่ใน QR ร้าน (MAEMANEE_BASE_QR) */
function receiverRefs(env) {
  const out = String(env.PAYMENT_RECEIVER_REF || '').split(',').map(x => x.replace(/\D/g, '')).filter(x => x.length >= 6);
  try {
    for (const [t, v] of tlvParse(cleanQr(env.MAEMANEE_BASE_QR))) if (t === '29' || t === '30')
      for (const [st, sv] of tlvParse(v)) if (st === '02' && /^\d{6,}$/.test(sv)) out.push(sv);
  } catch {}
  return [...new Set(out)];
}
const normName = s => String(s || '').toLowerCase().replace(/[\s.\-_()]/g, '');
function slipokTime(date, time) {   // "20241226", "13:45:22" (เวลาไทย)
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(date || '')), t = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(time || ''));
  return m && t ? Date.UTC(+m[1], +m[2] - 1, +m[3], +t[1], +t[2], +(t[3] || 0)) - TZ_OFFSET_MS : null;
}

async function verifySlip(req, env, user) {
  if (!(req.headers.get('Content-Type') || '').includes('multipart/form-data')) throw fail(400, 'bad_request', 'ต้องส่งรูปสลิป');
  if (Number(req.headers.get('Content-Length') || 0) > SLIP_MAX_BYTES + 64 * 1024) throw fail(413, 'payload_too_large', 'รูปใหญ่เกินไป (ไม่เกิน 3MB)');
  let form; try { form = await req.formData(); } catch { throw fail(400, 'bad_request', 'อ่านไฟล์ไม่ได้'); }
  const file = form.get('slip'), order = await getOrder(env, form.get('orderId'));
  if (!order || order.user_sub !== user.google_sub) throw fail(404, 'not_found', 'ไม่พบคำสั่งซื้อ');
  if (order.status === 'fulfilled' || order.status === 'paid') {
    if (order.status === 'paid') await fulfillOrder(env, order.id);
    return payResult(env, user, order.id, 'ชำระเงินแล้ว');
  }
  if (!['pending', 'manual_review'].includes(order.status)) throw fail(409, 'order_state', 'คำสั่งซื้อนี้ปิดไปแล้ว');
  if (!file || typeof file === 'string' || !SLIP_TYPES.test(file.type || '') || !(file.size > 0) || file.size > SLIP_MAX_BYTES) throw fail(400, 'bad_slip', 'รองรับรูป JPG/PNG/WEBP ไม่เกิน 3MB');
  /* นับครั้งก่อนเรียก Gateway (กันยิงวน) */
  await env.DB.prepare('UPDATE payment_orders SET attempts = attempts + 1, updated_at = ? WHERE id = ?').bind(Date.now(), order.id).run();
  if ((order.attempts | 0) + 1 > SLIP_MAX_ATTEMPTS) {
    await sendToReview(env, order, 'อัปสลิปหลายครั้งเกินกำหนด');
    return payResult(env, user, order.id, 'ส่งให้นักพัฒนาตรวจสอบแล้ว จะแจ้งผลในแท็บข้อความ');
  }
  const v = await PAYMENT_PROVIDERS.slipok.verify(env, order, file);
  console.log('slipok', order.id, v.outcome, v.raw && v.raw.code, v.ref || '');
  const pinfo = { provider: 'slipok', ...v };
  if (v.outcome === 'paid') {
    const m = await markOrderPaid(env, order, pinfo);
    if (!m.ok) { if (m.code === 'slip_used') return payResult(env, user, order.id, m.message, true); throw fail(409, m.code, m.message); }
    await fulfillOrder(env, order.id);
    return payResult(env, user, order.id, 'ชำระเงินสำเร็จ ขอบคุณที่ร่วมสนับสนุน RideOn');
  }
  if (v.outcome === 'duplicate') {
    /* SlipOK บอกว่าซ้ำ: ถ้าเลขนี้ผูกกับคำสั่งซื้อนี้อยู่แล้ว (เช่นคำตอบรอบก่อนหลุด) = สำเร็จ · ผูกกับคำสั่งอื่น = ปฏิเสธ · ไม่มีในระบบเรา = ตรวจมือ */
    const owner = v.ref ? await env.DB.prepare('SELECT order_id FROM payment_slip_refs WHERE trans_ref = ?').bind(v.ref).first() : null;
    if (owner && owner.order_id === order.id) { await fulfillOrder(env, order.id); return payResult(env, user, order.id, 'ชำระเงินแล้ว'); }
    if (owner) return payResult(env, user, order.id, 'สลิปนี้ถูกใช้กับคำสั่งซื้ออื่นแล้ว', true);
    await sendToReview(env, order, 'SlipOK แจ้งสลิปซ้ำ แต่ไม่พบในระบบ RideOn', pinfo);
    return payResult(env, user, order.id, 'ส่งให้นักพัฒนาตรวจสอบแล้ว จะแจ้งผลในแท็บข้อความ');
  }
  if (v.outcome === 'review') {
    await sendToReview(env, order, v.message, pinfo);
    return payResult(env, user, order.id, 'ส่งให้นักพัฒนาตรวจสอบแล้ว จะแจ้งผลในแท็บข้อความ');
  }
  /* retry / reject: คำสั่งซื้อยังเปิดอยู่ ให้อัปสลิปที่ถูกต้องใหม่ได้ (บันทึกเหตุผลล่าสุดไว้ให้แอดมินดู) */
  await env.DB.prepare(`UPDATE payment_orders SET review_reason = ?, slip_raw_json = COALESCE(?, slip_raw_json), updated_at = ? WHERE id = ?`)
    .bind(v.message, v.raw ? JSON.stringify(v.raw).slice(0, 20000) : null, Date.now(), order.id).run();
  return payResult(env, user, order.id, v.message, true);
}
async function payResult(env, user, id, message, error = false) {
  const o = await getOrder(env, id), fresh = await loadUser(env, user.google_sub);
  return json({ ok: !error, message, order: orderWire(o), meta: await metaFor(env, fresh) });
}

/* ---------- ชั้น Fulfillment (idempotent) ----------
   1) UPDATE users … pay_lock = token  เงื่อนไข: order ยัง 'paid' + (แรงก์) ค่าแรงก์/วันหมดอายุเดิมยังไม่ถูกคำสั่งอื่นแก้
   2) UPDATE payment_orders → 'fulfilled' เงื่อนไข: users.pay_lock = token (ข้อ 1 สำเร็จจริง)
   3) ข้อความขอบคุณ (dedupe ต่อคำสั่งซื้อ)
   ทั้งหมดใน D1.batch เดียว · เรียกซ้ำกี่ครั้งก็เติมครั้งเดียว · ชนกับคำสั่งซื้ออื่นพร้อมกัน = ลองใหม่ด้วยค่าล่าสุด */
async function fulfillOrder(env, orderId) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const order = await getOrder(env, orderId);
    if (!order || order.status === 'fulfilled') return order;
    if (order.status !== 'paid') return order;
    const user = await loadUser(env, order.user_sub);
    if (!user) { await sendToReview(env, order, 'ไม่พบบัญชีผู้ซื้อ'); return getOrder(env, orderId); }
    const token = randomB64u(12), now = Date.now(), PAID = `EXISTS (SELECT 1 FROM payment_orders WHERE id = ? AND status = 'paid')`;
    const stmts = [];
    let title, text;
    if (order.category === 'rank') {
      let next;
      try { next = applyRankPurchase(user, order.target_tier, now); }
      catch (e) { await env.DB.prepare(`UPDATE payment_orders SET status = 'manual_review', review_reason = ?, updated_at = ? WHERE id = ? AND status = 'paid'`)
        .bind('เติมแรงก์ไม่ได้: ' + e.message, now, order.id).run(); return getOrder(env, orderId); }
      stmts.push(env.DB.prepare(`UPDATE users SET rank = ?, rank_expires_at = ?, stars = ?, pro_since = ?, crew_expires_at = NULL, pay_lock = ?
        WHERE google_sub = ? AND COALESCE(rank, '') = ? AND COALESCE(rank_expires_at, 0) = ? AND COALESCE(stars, 0) = ? AND ${PAID}`)
        .bind(next.rank, next.rank_expires_at, next.stars, next.pro_since, token, user.google_sub, user.rank || '', user.rank_expires_at || 0, user.stars | 0, order.id));
      const r = RANKS[next.rank];
      title = `ได้รับแรงก์ ${r.label} แล้ว`;
      text = PERMANENT_RANKS.has(next.rank) ? 'Pro ถาวรตลอดชีพ · ขอบคุณที่ร่วมสนับสนุนผู้พัฒนา RideOn'
        : `ใช้ได้ถึง ${thaiDate(next.rank_expires_at)} · ขอบคุณที่ร่วมสนับสนุนผู้พัฒนา RideOn`;
    } else {
      stmts.push(env.DB.prepare(`UPDATE users SET points = COALESCE(points, 0) + ?, pay_lock = ? WHERE google_sub = ? AND ${PAID}`)
        .bind(order.gold_amount | 0, token, user.google_sub, order.id));
      title = `ได้รับ ${Number(order.gold_amount).toLocaleString('en-US')} Gold`;
      text = `${order.package_name} · ขอบคุณที่ร่วมสนับสนุนผู้พัฒนา RideOn 💛`;
    }
    stmts.push(env.DB.prepare(`UPDATE payment_orders SET status = 'fulfilled', fulfill_token = ?, fulfilled_at = ?, updated_at = ?
      WHERE id = ? AND status = 'paid' AND EXISTS (SELECT 1 FROM users WHERE google_sub = ? AND pay_lock = ?)`)
      .bind(token, now, now, order.id, user.google_sub, token));
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO messages (target_sub, kind, title, body, important, created_at, dedupe_key)
      SELECT ?, 'system', ?, ?, 1, ?, ? WHERE EXISTS (SELECT 1 FROM payment_orders WHERE id = ? AND fulfill_token = ?)`)
      .bind(user.google_sub, title, `${text}\nเลขที่คำสั่งซื้อ ${order.id}`, now, `${user.google_sub}:pay:${order.id}`, order.id, token));
    await env.DB.batch(stmts);
    const done = await getOrder(env, orderId);
    if (done.status === 'fulfilled') return done;
  }
  console.error('fulfillOrder: retry exhausted', orderId);   // ยังเป็น 'paid' → แอดมินกด "เติมสิทธิ์" ในคิวได้
  return getOrder(env, orderId);
}

/* ---------- หลังบ้าน: คิวตรวจมือ / แพ็กเกจ ---------- */
async function adminPayments(req, env, url) {
  await requireAdmin(req, env);
  const s = url.searchParams.get('status') || 'queue';
  const where = s === 'all' ? '' : s === 'queue' ? "WHERE o.status IN ('manual_review', 'paid')" : 'WHERE o.status = ?';
  const res = await env.DB.prepare(`SELECT o.*, u.email, u.name FROM payment_orders o LEFT JOIN users u ON u.google_sub = o.user_sub ${where}
    ORDER BY o.created_at DESC LIMIT 200`).bind(...(where.includes('?') ? [s] : [])).all();
  const cnt = await env.DB.prepare("SELECT SUM(status = 'manual_review') AS review, SUM(status = 'paid') AS paid, COUNT(*) AS total FROM payment_orders").first();
  return json({
    orders: (res.results || []).map(o => {
      let slip = null; try { const r = JSON.parse(o.slip_raw_json || 'null'); slip = r && r.data ? { transRef: r.data.transRef, amount: r.data.amount, sender: o.sender_name,
        receiver: o.receiver_name, transDate: r.data.transDate, transTime: r.data.transTime, code: r.code } : r; } catch {}
      return { ...orderWire(o), userSub: o.user_sub, email: o.email, userName: o.name, providerRef: o.provider_ref, slip, reviewedBy: o.reviewed_by };
    }),
    review: cnt && cnt.review | 0, paid: cnt && cnt.paid | 0, total: cnt && cnt.total | 0, packages: await loadPackages(env)
  });
}
/* body { id, decision: 'approve' | 'reject' | 'fulfill', transRef?, note? } */
async function adminPaymentReview(req, env) {
  await requireAdmin(req, env);
  const b = await readJson(req), order = await getOrder(env, b.id), note = clip(b.note, 300);
  if (!order) throw fail(404, 'not_found', 'ไม่พบคำสั่งซื้อ');
  if (b.decision === 'reject') {
    const r = await env.DB.prepare(`UPDATE payment_orders SET status = 'rejected', review_reason = ?, reviewed_by = 'admin', updated_at = ? WHERE id = ? AND status IN ('pending', 'manual_review')`)
      .bind(note || 'ไม่ผ่านการตรวจสอบ', Date.now(), order.id).run();
    if (!r.meta || !r.meta.changes) throw fail(409, 'order_state', 'ปฏิเสธไม่ได้ในสถานะนี้');
    await systemMessage(env, order.user_sub, `pay-reject-${order.id}`, 'การชำระเงินไม่ผ่านการตรวจสอบ',
      `คำสั่งซื้อ ${order.id} (${order.package_name})${note ? ` · ${note}` : ''}\nหากโอนเงินแล้ว ติดต่อนักพัฒนาผ่านแบบฟอร์มในแอปพร้อมแนบเลขที่คำสั่งซื้อ`, true);
  } else if (b.decision === 'approve' || b.decision === 'fulfill') {
    if (order.status === 'manual_review' || order.status === 'pending' || order.status === 'rejected') {
      const ref = clip(b.transRef, 80) || null;
      const m = await markOrderPaid(env, order, { provider: ref ? 'slipok' : 'manual', ref, receiverName: order.receiver_name, senderName: order.sender_name,
        amountSatang: order.slip_amount_satang ?? order.amount_satang }, { reviewedBy: 'admin' });
      if (!m.ok) throw fail(409, m.code, m.message);
    }
    await fulfillOrder(env, order.id);
  } else throw fail(400, 'bad_action', 'decision ไม่ถูกต้อง');
  const o = await getOrder(env, order.id);
  return json({ ok: true, order: orderWire(o) });
}
/* body { code, isActive } */
async function adminPaymentPackage(req, env) {
  await requireAdmin(req, env);
  const b = await readJson(req);
  const r = await env.DB.prepare('UPDATE payment_packages SET is_active = ?, updated_at = ? WHERE code = ?').bind(b.isActive ? 1 : 0, Date.now(), String(b.code || '')).run();
  if (!r.meta || !r.meta.changes) throw fail(404, 'not_found', 'ไม่พบแพ็กเกจ');
  return json({ ok: true, packages: await loadPackages(env) });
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
  /* Gold + Streak: ใช้คอลัมน์ users.points เดิม · บวกเพิ่มเฉพาะแถวที่เพิ่งได้ในคำขอนี้ (batch_id) จึงไม่ทับ Gold ที่แอดมินเติมเอง */
  const batchId = randomB64u(12), today = thaiDate(now), oldest = shiftDate(today, -GOLD_WINDOW_DAYS);
  /* แยกประเภทวันในช่วง 3 วัน: work = ได้ Gold/นับ Streak · off = วันหยุด 💤 แช่แข็ง Streak · none = รายจ่ายคงที่อัตโนมัติ (ไม่นับ) */
  const inWin = raw.map(x => cleanEntry(x, now)).filter(e => e && /^day-/.test(e.id) && e.date >= oldest && e.date <= today);
  const kinds = {}; inWin.forEach(e => { kinds[e.date] = dayKind(e); });
  const eligible = Object.keys(kinds).filter(d => kinds[d] === 'work');
  const offIn = Object.keys(kinds).filter(d => kinds[d] === 'off'), offOut = Object.keys(kinds).filter(d => kinds[d] !== 'off');
  const nRev = stmts.length;   // จำนวน rev ที่ใช้ (แถว entries/settings/profiles) — นับก่อนเพิ่มคำสั่ง Gold
  const LIVE_WORK = `deleted_at IS NULL AND (COALESCE(json_extract(data, '$.off'), 0) = 0 OR (${INCOME_FIELDS.map(k => `COALESCE(json_extract(data, '$.${k}'), 0)`).join(' + ')}) > 0)`;
  let plan = [], offAdded = [];
  if (eligible.length || offIn.length || offOut.length) {
    const had = await env.DB.prepare("SELECT substr(entry_id, 1, 3) AS k, substr(entry_id, 5) AS d FROM point_awards WHERE user_sub = ? AND (entry_id LIKE 'day-%' OR entry_id LIKE 'off-%') AND substr(entry_id, 5) >= ?")
      .bind(sub, shiftDate(today, -400)).all();
    const hadRows = had.results || [], hadDays = hadRows.filter(r => r.k === 'day').map(r => r.d);
    const hadOffs = hadRows.filter(r => r.k === 'off').map(r => r.d).filter(d => !offOut.includes(d));
    const offsNow = validOffs([...hadOffs, ...offIn]);
    offAdded = offIn.filter(d => offsNow.includes(d) && !hadOffs.includes(d));
    plan = planGold(user, hadDays, eligible, offsNow);
    for (const d of offAdded) stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO point_awards (user_sub, entry_id, points, multiplier, awarded_at, batch_id)
      SELECT ?, ?, 0, 0, ?, ? WHERE EXISTS (SELECT 1 FROM entries WHERE user_sub = ? AND id = ? AND deleted_at IS NULL AND COALESCE(json_extract(data, '$.off'), 0) = 1)
      AND (SELECT COUNT(*) FROM point_awards WHERE user_sub = ? AND entry_id LIKE ?) < ?`)
      .bind(sub, 'off-' + d, now, batchId, sub, 'day-' + d, sub, 'off-' + d.slice(0, 7) + '-%', FREEZE_PER_MONTH));
    for (const d of offOut.filter(d => hadRows.some(r => r.k === 'off' && r.d === d))) stmts.push(env.DB.prepare(`DELETE FROM point_awards WHERE user_sub = ? AND entry_id = ?
      AND NOT EXISTS (SELECT 1 FROM entries WHERE user_sub = ? AND id = ? AND deleted_at IS NULL AND COALESCE(json_extract(data, '$.off'), 0) = 1)`)
      .bind(sub, 'off-' + d, sub, 'day-' + d));
    for (const g of plan) {
      stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO point_awards (user_sub, entry_id, points, multiplier, awarded_at, batch_id)
        SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM entries WHERE user_sub = ? AND id = ? AND ${LIVE_WORK})`)
        .bind(sub, 'day-' + g.date, g.gold, g.mult, now, batchId, sub, 'day-' + g.date));
      if (g.bonus) {
        stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO point_awards (user_sub, entry_id, points, multiplier, awarded_at, batch_id)
          SELECT ?, ?, ?, 1, ?, ? WHERE EXISTS (SELECT 1 FROM point_awards WHERE user_sub = ? AND entry_id = ? AND batch_id = ?)`)
          .bind(sub, 'bonus7-' + g.date, BONUS_7DAY_GOLD, now, batchId, sub, 'day-' + g.date, batchId));
        stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO messages (target_sub, kind, title, body, important, created_at, dedupe_key)
          SELECT ?, 'system', ?, ?, 0, ?, ? WHERE EXISTS (SELECT 1 FROM point_awards WHERE user_sub = ? AND entry_id = ? AND batch_id = ?)`)
          .bind(sub, `บันทึกต่อเนื่อง ${g.streak} วัน 🔥`, `ได้โบนัส +${BONUS_7DAY_GOLD} Gold${g.streak >= STREAK_BOOST_DAYS ? ' และตัวคูณ +0.2x ตลอดที่ยังบันทึกต่อเนื่อง' : ''}`, now, `${sub}:bonus7-${g.date}`, sub, 'bonus7-' + g.date, batchId));
      }
    }
    if (plan.length) {
      stmts.push(env.DB.prepare('UPDATE users SET points = points + (SELECT COALESCE(SUM(points), 0) FROM point_awards WHERE user_sub = ? AND batch_id = ?) WHERE google_sub = ?').bind(sub, batchId, sub));
      const b7 = plan.filter(g => g.bonus).map(g => g.date).sort().pop();
      if (b7) stmts.push(env.DB.prepare(`UPDATE users SET last_7day_bonus_date = MAX(COALESCE(last_7day_bonus_date, ''), ?) WHERE google_sub = ?
        AND EXISTS (SELECT 1 FROM point_awards WHERE user_sub = ? AND entry_id = ?)`).bind(b7, sub, sub, 'bonus7-' + b7));
    }
  }
  const ver = String(body.meta && body.meta.appVersion || '').slice(0, 16) || null;
  stmts.push(env.DB.prepare('UPDATE users SET last_rev = last_rev + ?, last_synced_at = ?, app_version = COALESCE(?, app_version) WHERE google_sub = ?')
    .bind(nRev, now, ver, sub));
  await env.DB.batch(stmts);
  if (plan.length || offIn.length || offOut.length) await refreshStreak(env, user, [...plan.map(g => g.date), ...offIn, ...offOut], now);
  return json({ ok: true, accepted, rejected, settingsAccepted: !!st, profileAccepted: body.profile ? !!pf : undefined,
    goldDays: plan.map(g => g.date), freezeDays: offAdded, freezeLimit: FREEZE_PER_MONTH, serverTime: now });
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
    env.DB.prepare('DELETE FROM streak_stats WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM message_reads WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM messages WHERE target_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM shop_orders WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM user_inventory WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM feedback WHERE user_sub = ?').bind(sub),
    env.DB.prepare('DELETE FROM payment_orders WHERE user_sub = ?').bind(sub),
    env.DB.prepare('UPDATE payment_slip_refs SET user_sub = NULL WHERE user_sub = ?').bind(sub),   // เก็บเลขสลิปไว้กันใช้ซ้ำ (ไม่ผูกบัญชี)
    env.DB.prepare('DELETE FROM users WHERE google_sub = ?').bind(sub)
  ]);
  return json({ ok: true });
}

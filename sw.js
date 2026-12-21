/* RideOn Service Worker
   VERSION ต้องตรงกับ APP_VERSION ใน index.html · เปลี่ยนเลขนี้ทุกครั้งที่อัปเดตไฟล์ = ล้างแคชเก่าและให้เครื่องผู้ใช้โหลดเวอร์ชันใหม่
   - หน้าเว็บ (navigate): ดึงจากเน็ตก่อน ออฟไลน์ค่อยใช้ index.html ที่แคชไว้ (เฉพาะหน้าแอปหลัก)
   - หน้าแยก /privacy.html, /guide.html และ /admin(.html): ไม่ดักจับ ให้เบราว์เซอร์โหลดจากเซิร์ฟเวอร์ตรง ๆ (ไม่คืนค่าเป็น index.html)
   - ไฟล์ในโดเมนเดียวกัน (รูป/ไอคอน/manifest): ใช้แคชก่อนแล้วอัปเดตเบื้องหลัง
   - /api/ (ซิงค์ · อันดับ · ร้านค้า): ไม่แคชเด็ดขาด
   - ไลบรารีจาก CDN (Tailwind / Chart.js / ฟอนต์): ใช้แคชก่อน */
const VERSION = '2.1.1';
const CACHE = `rideon-v${VERSION}`;          // rideon-v2.0.0
const RUNTIME = `rideon-rt-v${VERSION}`;
const CORE = ['./', './index.html', './manifest.json', './SharkDrive.png'];
const OPTIONAL = ['./avatar_ev.png', './avatar_fuel.png', './avatar_hybrid.png',
  ...['cabin_boy', 'crew', 'navigator', 'quartermaster', 'captain', 'pirate_king'].map(k => `/assets/ranks/${k}.png`)];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const c = await caches.open(CACHE);
    /* ทีละไฟล์: ไฟล์ไหนยังไม่มีบนเซิร์ฟเวอร์ (เช่นรูปที่ยังไม่อัปโหลด) จะข้ามไป ไม่ทำให้การติดตั้งล้ม */
    await Promise.all([...CORE, ...OPTIONAL].map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
  })());
});

/* หน้าแอปส่ง { type: 'SKIP_WAITING' } มาเมื่อพบเวอร์ชันใหม่ → เปิดใช้ทันที แล้วหน้าแอปจะโหลดใหม่เอง */
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keep = new Set([CACHE, RUNTIME]);
    await Promise.all((await caches.keys()).filter(k => k.startsWith('rideon-') && !keep.has(k)).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

/* หน้าแอปหลัก (แคชเป็น index.html ได้) · หน้าแยกที่ต้องโหลดจากเซิร์ฟเวอร์เสมอ */
const APP_SHELL = /^\/(index\.html)?$/;
const STANDALONE_PAGES = /^\/(privacy|admin|guide)(\.html)?\/?$/;
const CDN = /^https:\/\/(cdn\.tailwindcss\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) return;   // ข้อมูลสด ไม่แคช
  if (url.origin === self.location.origin && STANDALONE_PAGES.test(url.pathname)) return;   // หน้าแยก: ไม่แคช ไม่แทนด้วย index.html
  if (req.mode === 'navigate') {
    if (url.origin === self.location.origin && !APP_SHELL.test(url.pathname)) return;      // หน้าอื่นที่ไม่ใช่แอปหลัก: ปล่อยให้เซิร์ฟเวอร์ตอบเอง
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(CACHE)).put('./index.html', res.clone());
        return res;
      } catch {
        return (await caches.match('./index.html')) || (await caches.match('./')) || Response.error();
      }
    })());
    return;
  }
  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      const net = fetch(req).then(async res => { if (res.ok) (await caches.open(RUNTIME)).put(req, res.clone()); return res; }).catch(() => null);
      if (cached) { event.waitUntil(net); return cached; }
      return (await net) || new Response('', { status: 504 });
    })());
    return;
  }
  if (CDN.test(req.url)) {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') (await caches.open(RUNTIME)).put(req, res.clone());
      return res;
    })());
  }
});

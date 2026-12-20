-- ============================================================
-- RideOn v2.1.0 — ร้านค้า + การชำระเงิน (D1: rideon-db)
-- รัน: npx wrangler d1 execute rideon-db --remote --file=migration_payments_v2.1.0.sql
-- (ไฟล์ *.sql อยู่ใน .assetsignore แล้ว ไม่ถูกเสิร์ฟเป็นหน้าเว็บ)
-- ============================================================

-- 1) แพ็กเกจที่ขายด้วยเงินจริง (ราคาอ่านจากตารางนี้เท่านั้น · หน้าเว็บส่งแค่ code)
CREATE TABLE IF NOT EXISTS payment_packages (
  code          TEXT PRIMARY KEY,                       -- เช่น rank_crew, gold_49
  category      TEXT NOT NULL CHECK (category IN ('rank', 'gold')),
  name          TEXT NOT NULL,                          -- ชื่อที่แสดง
  subtitle      TEXT,                                   -- คำโปรย เช่น "เลี้ยงกาแฟสักแก้ว"
  target_tier   TEXT,                                   -- แรงก์ปลายทาง (category = rank)
  price_thb     INTEGER NOT NULL CHECK (price_thb > 0), -- บาทเต็ม
  gold_amount   INTEGER NOT NULL DEFAULT 0,             -- Gold ที่ได้ (category = gold)
  sub_days      INTEGER,                                -- วันใช้งานของแรงก์ (NULL = ถาวร)
  is_permanent  INTEGER NOT NULL DEFAULT 0,
  is_active     INTEGER NOT NULL DEFAULT 1,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL DEFAULT 0,
  CHECK ((category = 'rank' AND target_tier IS NOT NULL) OR (category = 'gold' AND gold_amount > 0))
);

-- 2) คำสั่งซื้อ (ชั้น orders: ไม่รู้จัก Gateway ใด ๆ · provider/provider_ref บอกว่าใครยืนยันการจ่าย)
--    สถานะ: pending → paid → fulfilled
--           pending → manual_review → (แอดมิน) paid → fulfilled | rejected
--           pending → cancelled
CREATE TABLE IF NOT EXISTS payment_orders (
  id              TEXT PRIMARY KEY,                     -- RO2612211A2B3C
  request_id      TEXT NOT NULL UNIQUE,                 -- กันกดสร้างซ้ำ (idempotency key จากหน้าเว็บ)
  user_sub        TEXT NOT NULL,
  package_code    TEXT NOT NULL,
  category        TEXT NOT NULL,                        -- snapshot ณ ตอนสร้าง (ราคา/ของที่ได้ไม่เปลี่ยนตามการแก้แพ็กเกจภายหลัง)
  package_name    TEXT NOT NULL,
  target_tier     TEXT,
  gold_amount     INTEGER NOT NULL DEFAULT 0,
  sub_days        INTEGER,
  is_permanent    INTEGER NOT NULL DEFAULT 0,
  amount_satang   INTEGER NOT NULL,                     -- ยอดที่ต้องโอน (สตางค์) = price_thb × 100
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'paid', 'fulfilled', 'manual_review', 'rejected', 'cancelled')),
  provider        TEXT,                                 -- slipok | manual | (gateway อื่นในอนาคต)
  provider_ref    TEXT,                                 -- trans_ref จากสลิป / เลขอ้างอิงของ gateway
  receiver_name   TEXT,                                 -- ชื่อผู้รับตามสลิป
  sender_name     TEXT,                                 -- ชื่อผู้โอนตามสลิป (ใช้ตรวจย้อนหลังเมื่อมีข้อโต้แย้ง)
  slip_amount_satang INTEGER,
  slip_raw_json   TEXT,                                 -- ผลตอบกลับจากผู้ให้บริการตรวจสลิป (ไม่เก็บรูปสลิป)
  review_reason   TEXT,                                 -- เหตุผลที่ส่งเข้าคิวตรวจมือ / ถูกปฏิเสธ
  attempts        INTEGER NOT NULL DEFAULT 0,           -- จำนวนครั้งที่อัปสลิป
  fulfill_token   TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  paid_at         INTEGER,
  fulfilled_at    INTEGER,
  reviewed_by     TEXT
);
CREATE INDEX IF NOT EXISTS idx_payment_orders_user ON payment_orders (user_sub, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_orders_ref ON payment_orders (provider, provider_ref) WHERE provider_ref IS NOT NULL;

-- 3) ทะเบียนเลขอ้างอิงสลิปที่ใช้ไปแล้ว (1 trans_ref = 1 คำสั่งซื้อ ตลอดไป · จองผ่าน D1.batch)
--    เก็บไว้แม้ลบบัญชี (user_sub ถูกล้างเป็น NULL) เพื่อกันนำสลิปเดิมมาใช้ซ้ำ
CREATE TABLE IF NOT EXISTS payment_slip_refs (
  trans_ref   TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL,
  user_sub    TEXT,
  created_at  INTEGER NOT NULL
);

-- 4) ตัวล็อกการเติมสิทธิ์ (fulfillOrder ใช้ยืนยันว่าแถว users ถูกอัปเดตในชุดคำสั่งเดียวกัน)
ALTER TABLE users ADD COLUMN pay_lock TEXT;

-- 5) แพ็กเกจตั้งต้น (ราคา = ราคาแรงก์เดิมใน RANKS ของ worker.js · แก้ราคาที่นี่ที่เดียว /api/ranks จะอ่านตาม)
INSERT INTO payment_packages (code, category, name, subtitle, target_tier, price_thb, gold_amount, sub_days, is_permanent, is_active, sort_order, updated_at) VALUES
  ('rank_crew',          'rank', 'Crew (ลูกเรือ)',              '30 วัน',                    'crew',          29,  0,     30,   0, 1, 10, 0),
  ('rank_navigator',     'rank', 'Navigator (ต้นหน)',           '90 วัน',                    'navigator',     59,  0,     90,   0, 1, 20, 0),
  ('rank_quartermaster', 'rank', 'Quartermaster (นายคลัง)',     '180 วัน',                   'quartermaster', 89,  0,     180,  0, 1, 30, 0),
  ('rank_captain',       'rank', 'Captain (กัปตัน)',            '365 วัน',                   'captain',       119, 0,     365,  0, 1, 40, 0),
  ('rank_pirate_king',   'rank', 'Pirate King (ราชาโจรสลัด)',   'ถาวร',                      'pirate_king',   299, 0,     NULL, 1, 1, 50, 0),
  ('gold_49',            'gold', 'เลี้ยงกาแฟสักแก้ว',            'ร่วมสนับสนุนผู้พัฒนา RideOn', NULL,            49,  1000,  NULL, 0, 1, 110, 0),
  ('gold_99',            'gold', 'เติมพลังพัฒนา',                'ร่วมสนับสนุนผู้พัฒนา RideOn', NULL,            99,  2200,  NULL, 0, 1, 120, 0),
  ('gold_199',           'gold', 'ร่วมขับเคลื่อนแอป',            'ร่วมสนับสนุนผู้พัฒนา RideOn', NULL,            199, 5000,  NULL, 0, 1, 130, 0),
  ('gold_499',           'gold', 'ผู้สนับสนุนหลัก',               'ร่วมสนับสนุนผู้พัฒนา RideOn', NULL,            499, 15000, NULL, 0, 1, 140, 0)
ON CONFLICT (code) DO NOTHING;

-- หมายเหตุ: แพ็กเกจแรงก์ "ซื้อได้" เมื่อ payment_packages.is_active = 1 และรอบขายของแรงก์นั้นเปิดอยู่ (rank_sales / ค่าตั้งต้นใน RANKS)
-- ปิดขายแพ็กเกจชั่วคราว: UPDATE payment_packages SET is_active = 0 WHERE code = 'gold_499';

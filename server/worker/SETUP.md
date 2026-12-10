# ติดตั้ง Worker + D1 (ทำครั้งเดียว ผ่าน Cloudflare dashboard)

Worker ตัวนี้**แยกจาก** `ahth-monitor` ของ AHTH Graph Generator ทั้งหมด (คนละ Worker คนละฐานข้อมูล คนละ secret)

## 1. สร้างฐานข้อมูล D1
1. dash.cloudflare.com → **Storage & Databases → D1 SQL Database → Create**
2. ชื่อ `eeprom-programmer-db` → Create
3. เข้าไปที่ฐานข้อมูล → แท็บ **Console** → วางข้อความทั้งหมดใน `schema.sql` → **Execute**
   เช็คตาราง: พิมพ์ `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;` ใน Console → Execute
   (หรือปุ่ม **Explore Data** มุมขวาบน) ต้องเห็น users, devices, pair_codes, files, jobs
   ถ้าเว็บขึ้น `no such table: users` = ยังไม่ได้รันข้อนี้ หรือ binding `DB` ชี้ผิดฐานข้อมูล

## 2. สร้าง Worker
1. **Compute (Workers) → Workers & Pages → Create → Create Worker** (Hello World)
2. ชื่อ **`eeprom-programmer-device`** → Deploy
   ที่อยู่จะเป็น `https://eeprom-programmer-device.<บัญชี>.workers.dev`
   (บัญชีเดิมของคุณคือ `apiwatkamsiri` → `https://eeprom-programmer-device.apiwatkamsiri.workers.dev`)
3. **Edit code** → ลบโค้ดเดิมทั้งหมด → วาง `worker.js` ทั้งไฟล์ → **Deploy**

## 3. ผูกฐานข้อมูล + ตั้ง secret
Worker → **Settings → Bindings → Add → D1 database**
- Variable name: `DB` (ตัวใหญ่ตามนี้) → Database: `eeprom-programmer-db`

Worker → **Settings → Variables and Secrets → Add** (Type = **Secret**)
| ชื่อ | ค่า |
|---|---|
| `SESSION_SECRET` | ข้อความสุ่มยาวๆ อย่างน้อย 32 ตัว (ห้ามใช้ซ้ำกับ Worker เดิม) |
| `ADMIN_EMAIL` | อีเมลของ Extra ADMIN (มีคนเดียว: สมัครด้วยอีเมลนี้ = Extra ADMIN + อนุมัติทันที, ไม่มีใครเปลี่ยน role ได้) |

กด **Deploy** อีกครั้งหลังตั้งค่า

ทดสอบ: เปิด `https://eeprom-programmer-device.apiwatkamsiri.workers.dev/` ต้องเห็น
`{"service":"eeprom-programmer-device","ok":true}`

## 4. ผูกเว็บกับ Worker
ถ้าชื่อ Worker หรือชื่อบัญชีต่างจากข้างบน ให้แก้ `API_URL` ใน `config.js` (root ของ repo) แล้ว commit / push
และแก้ `CLOUD_API_URL` ใน firmware (`source/application/cloud.h`) แล้ว build ใหม่

## 5. สมัครแอดมินคนแรก
เปิดเว็บ → **Register** ด้วยอีเมลที่ตั้งเป็น `ADMIN_EMAIL` → login ได้ทันทีพร้อมแท็บ **Admin**
คนอื่นสมัครแล้วสถานะ = รออนุมัติ → แอดมินกด Approve ในแท็บ Admin

## อัปเดตเป็น W3 (หน้าแก้ EEPROM + ส่งเป็น Master)
Worker → Edit code → วาง `worker.js` ใหม่ → Deploy เท่านั้น
ไม่ต้องรัน `schema.sql` ซ้ำ: Worker เพิ่มคอลัมน์ `files.preset` ให้เองตอนใช้งานครั้งแรก

## อัปเดตเป็น W4 (แยกหน้า Computer / หน้าของแต่ละเครื่อง)
Worker → Edit code → วาง `worker.js` ใหม่ → Deploy เท่านั้น
ไม่ต้องรัน `schema.sql` ซ้ำ: Worker เพิ่มคอลัมน์ `jobs.file_name` ให้เอง และเติมชื่อไฟล์ให้งานเก่าที่ไฟล์ยังอยู่
(งานเก่าที่ลบไฟล์ไปก่อนอัปเดตจะไม่มีชื่อ ขึ้นเป็น "(file)")

## อัปเดตเป็น W5 (คอลัมน์ Checksum)
Worker → Edit code → วาง `worker.js` ใหม่ → Deploy เท่านั้น
ไม่ต้องรัน `schema.sql` ซ้ำ: Worker เพิ่มคอลัมน์ `files.sum` / `files.sum_ok` ให้เอง และคำนวณ checksum ของไฟล์เก่าให้ (ครั้งละ 200 ไฟล์)
**Deploy Worker ก่อน push เว็บ** ไม่งั้นช่อง Checksum จะขึ้น "-" ทุกไฟล์จนกว่าจะ deploy

## อัปเดตโค้ดครั้งต่อไป
Worker → Edit code → วาง `worker.js` ใหม่ → Deploy (ข้อมูลใน D1 ไม่หาย)
ถ้า `schema.sql` มีตารางใหม่ ให้รันใน Console อีกรอบ (ใช้ `IF NOT EXISTS` รันซ้ำได้)

## แถบบอกการใช้งานรายวัน (หัวเว็บ ใต้ชื่อผู้ใช้)
เว็บแสดงว่าวันนี้ใช้โควตาฟรีไปกี่ % (Database read, Database write, Worker requests) อ่านจาก Cloudflare Analytics ไม่กิน D1 / ไม่เสียเงิน
ไม่ตั้งค่า = ไม่มีแถบ (เว็บใช้ได้ปกติ)

1. สร้าง token: รูปคนมุมขวาบน → **My Profile → API Tokens → Create Token → Custom token (Get started)**
   - Token name: `epd-usage-read`
   - Permissions: **Account** · **Account Analytics** · **Read** (อย่างเดียวพอ อ่านสถิติได้อย่างเดียว แก้อะไรไม่ได้)
   - Account Resources: Include · บัญชีของคุณ
   - Continue → Create Token → คัดลอก token (โชว์ครั้งเดียว)
2. หา Account ID: หน้า **Workers & Pages** (หรือหน้าแรกของบัญชี) แถบขวามี **Account ID** → คัดลอก
3. Worker `eeprom-programmer-device` → **Settings → Variables and Secrets → Add** (Type = **Secret**)
| ชื่อ | ค่า |
|---|---|
| `CF_API_TOKEN` | token จากข้อ 1 |
| `CF_ACCOUNT_ID` | Account ID จากข้อ 2 |
4. Deploy แล้วรีเฟรชเว็บ: แถบขึ้นใต้ชื่อ (อัปเดตทุก 5 นาที, Cloudflare นับช้ากว่าจริง 2–5 นาที, รีเซ็ต 07:00 เวลาไทย)
   - ขึ้น "usage: not available" = token / Account ID ผิด หรือสิทธิ์ไม่ใช่ Account Analytics: Read (เอาเมาส์ชี้ดูข้อความ error)
   - ตัวเลขเป็นของ**ทั้งบัญชี** (ทุก Worker / ทุก D1 ในบัญชีเดียวกันรวมกัน ตรงกับลิมิตจริง)
   - แถบ **Storage** (2026-12-09) = ขนาดฐานข้อมูล D1 ที่ใหญ่สุด เทียบ 500 MB (ฟรีต่อฐานข้อมูล) ไม่รีเซ็ตรายวัน, ชี้เมาส์ = รวมทุก D1 เทียบ 5 GB
     ใช้ token เดิม ไม่ต้องตั้งค่าเพิ่ม, ถ้าดึงไม่ได้แถบนี้จะไม่ขึ้น (3 แถบที่เหลือยังขึ้น)

## ลืมรหัสผ่าน (2026-12-09)
- หน้า Sign in → **Forgot password?** → อีเมล + รหัสใหม่ → แอดมินเห็นป้าย "new password asked" ในแท็บ Admin → **Allow new password** (ควรถามเจ้าตัวก่อน ใครก็พิมพ์อีเมลได้)
- ADMIN อนุมัติได้เฉพาะ Design / RQA / Service, Extra ADMIN อนุมัติได้ทุกคน
- **Extra ADMIN ลืมรหัสเอง** (ไม่มีใครอยู่เหนือ): D1 `eeprom-programmer-db` → **Console** → `DELETE FROM users WHERE email = '<อีเมลใน ADMIN_EMAIL>';`
  แล้ว Register ใหม่ด้วยอีเมลเดิม (ได้ Extra ADMIN ทันที, ไฟล์ / เครื่องไม่หาย แต่ช่อง Paired by / Added by ของของเดิมจะไม่มีชื่อ)

## PWRs โครงใหม่ Series → Software → Model + Master .bin (2026-12-09)
1. วาง `worker.js` ใหม่ใน dashboard → **Deploy** (ตาราง `rp_masters`, `rp_stage`, คอลัมน์ `rp_families.grp` สร้างเองตอน request แรก ไม่ต้องรัน schema)
2. push เว็บ (index.html, help.html, assets/app.js, famedit.js, approve.js, report.js, app.css)
3. Extra ADMIN เปิดแท็บ **Settings** → **PWRs** → **Delete all settings…** → พิมพ์ `PWRS` (ต้องไม่มีคำขอรออยู่)
4. **Import JSON** ไฟล์ profile ชุดใหม่ (76 software, 571 รุ่น) → เลือกผู้อนุมัติ หรือติ๊ก override
5. (ถ้าต้องการ) **Import masters** ไฟล์ master → คำขอเดียว รออนุมัติ
- ไฟล์ทั้งสองเป็นข้อมูลบริษัท **ห้าม commit / ห้ามวางใน repo**
- master ที่อัปโหลดแล้วรออนุมัติเก็บใน `rp_stage` ได้นาน 30 วัน (เกิน = ต้องอัปโหลดใหม่)
- master 571 ไฟล์ ≈ 2 MB ใน D1 (ฟรี 500 MB)

## ขีดจำกัดของแผนฟรี (พอสำหรับเครื่องไม่กี่เครื่อง)
- Worker: 100,000 request / วัน **รวมทั้งบัญชี** → เครื่อง 1 เครื่อง poll ทุก 10 s = 8,640 / วัน, หน้าเว็บเปิดค้าง 1 หน้า (sync ทุก 10 s) = 8,640 / วัน ต่อชั่วโมงที่เปิดบนจอ ≈ 360
- D1: อ่าน 5,000,000 แถว / วัน (นับทุกแถวที่ query สแกน)
- D1: เขียน 100,000 แถว / วัน (last_seen เขียนไม่เกินทุก 30 s ต่อเครื่อง), พื้นที่ 5 GB, ไฟล์ .bin ละไม่เกิน 32 KB

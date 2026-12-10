// EEPROM Programmer Device — Cloudflare Worker (separate from AHTH Graph Generator)
//
// Bindings (Worker > Settings):
//   D1 database binding  DB              (tables: schema.sql)
//   Secret               SESSION_SECRET  (long random text, signs login tokens)
//   Secret               ADMIN_EMAIL     (this email = the one Extra ADMIN, approved on register; nobody can change it)
//
// Roles (users.role): super (Extra ADMIN, only ADMIN_EMAIL) > admin > design = rqa > service
//   super / admin : approve users, set roles below their own (admin: design / rqa / service only), block / delete lower users
//   design / rqa  : everything on the web except managing users (no Admin tab)
//   service       : read only: pair devices, see / download files of devices paired by service users, no edit / send / delete / upload
//
// Web  (Authorization: Bearer <token>)          Device (Authorization: Device <id>:<secret>)
//   POST /api/register {email,name,password}      POST /dev/pair/start {id, secret, fw} -> {code, expires}
//   POST /api/login    {email,password}           GET  /dev/pair/check  -> {paired, name}
//   GET  /api/me                                  GET  /dev/poll?fw=    -> {name, job|null}  (fw updated when it differs)
//   POST /api/password {old,new}                  GET  /dev/files/:id   -> bytes (only for its pending job)
//   GET  /api/devices                             POST /dev/jobs/:id {result: accepted|rejected, note}
//   POST /api/devices/pair {code}                 POST /dev/files?name=x.bin  (body = bytes)
//   POST /api/devices/:id {name}                  POST /dev/unpair
//                                                 (POST /dev/files also takes &preset= and &kind=adc|pwrs)
//   DELETE /api/devices/:id
//   GET  /api/files   POST /api/files?name=x.bin&preset=16k%2016A (bytes)   GET/DELETE /api/files/:id
//   GET  /api/jobs    POST /api/jobs {device_id,file_id,kind: file|master}  POST /api/jobs/:id/resend   DELETE /api/jobs/:id
//   (W3) files.preset = EEPROM preset name ("16k 16A"); job kind "master" = device loads it as Master (M) on its EEPROM page
//   (W4) POST /api/files?...&from=<file id>: a file edited on the web keeps the device_id of the file it came from
//        (files.device_id NULL = computer file); jobs.file_name keeps the name after the file is deleted
//   GET  /api/admin/users (super / admin only)
//   POST /api/admin/users/:id {status?, role?}   DELETE /api/admin/users/:id   (super / admin, lower roles only)
//   (2026-12-09) forgotten password: POST /api/forgot {email, password} (no login) = request, the new password waits hashed in pw_resets
//        POST /api/admin/users/:id/reset {decision: approve|reject} (super / admin, lower roles only) - approve = new password works
//        the Extra ADMIN has nobody above: delete its users row in the D1 console and register again with ADMIN_EMAIL
//   (R1) report profiles: GET /api/rp/families, /api/rp/families/:id, /api/rp/models (everyone)
//        super / admin: POST /api/rp/families {kind,name,profile} | PUT /api/rp/families/:id {name?, draft} | DELETE | POST .../publish
//        GET .../versions | POST .../revert {version} | POST /api/rp/models | PUT/DELETE /api/rp/models/:id | GET /api/rp/export?kind= | POST /api/rp/import?kind=
//        GET /api/rp/files?kind=adc|pwrs (everyone; service = service zone only) | POST /api/files?...&kind=adc|pwrs = upload in that tab (zone "upload")
//   (2026-12-09) PWRs: family = one software (RX-20HNB1), rp_families.grp = its series (HNB) for the tree / one master .bin per model (rp_masters),
//        super / admin only: POST /api/rp/stage?kind= {stage?, items: [{key, data: base64}]} -> {stage} (file waits here until its request is applied),
//        model op {..., master: {stage} | "delete"} = approval like any model change, GET /api/rp/masters/:model_id = bytes, GET /api/rp/stage/:stage/:key,
//        POST /api/rp/wipe?kind=pwrs {confirm: "PWRS"} (Extra ADMIN: delete every family / model / master / request of that kind)
//   POST /api/me {name} = change my name, POST /api/admin/users/:id {name} too

const ALLOWED_ORIGINS = [
  "https://eeprom-programmer-device.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];
const SESSION_S  = 7 * 24 * 3600;   // login lasts 7 days
const PAIR_TTL_S = 600;             // pairing code valid 10 min
const ONLINE_S   = 150;             // device polls every 10 s (60 s on its saver screen); seen within 150 s = online (same in app.js)
const SEEN_EVERY = 30;              // write last_seen at most every 30 s (saves Database writes)
const FILE_MAX   = 32768;           // largest EEPROM = 256 kbit = 32 KB
const PBKDF2_IT  = 100000;          // Workers allow up to 100000

// same list and order as kPresets[] in the firmware (eeprom.c); sum = checksum address, 0 = no checksum
const PRESETS = [
  ["16k 16A", 16, 0x16A], ["32k 16A", 32, 0x16A], ["16k 2E2", 16, 0x2E2], ["32k 2E2", 32, 0x2E2],
  ["32k 362", 32, 0x362], ["32k 3FE", 32, 0x3FE], ["64k 4FE", 64, 0x4FE],
  ["8k", 8, 0], ["16k", 16, 0], ["32k", 32, 0], ["64k", 64, 0], ["128k", 128, 0], ["256k", 256, 0],
];

const RANK = { super: 5, admin: 4, design: 2, rqa: 2, service: 1 };
const rank = (r) => RANK[r] || 0;
const canManage = (u) => u.role === "super" || u.role === "admin";
const assignable = (u) => (u.role === "super" ? ["admin", "design", "rqa", "service"] : u.role === "admin" ? ["design", "rqa", "service"] : []);
const superEmail = (env) => String(env.ADMIN_EMAIL || "").trim().toLowerCase();
const isSuperEmail = (env, email) => !!superEmail(env) && String(email || "").toLowerCase() === superEmail(env);
// devices in the service users' area: paired by a user whose role is service
const SVC_DEVS = "SELECT sd.id FROM devices sd JOIN users su ON su.id = sd.paired_by WHERE su.role = 'service'";

const now = () => Math.floor(Date.now() / 1000);
const enc = new TextEncoder();

// ---------- helpers ----------
function cors(req) {
  const o = req.headers.get("Origin");
  const h = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",   // PUT = save a report family draft / model (R1)
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (o && ALLOWED_ORIGINS.includes(o)) h["Access-Control-Allow-Origin"] = o;
  return h;
}
const json = (req, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
const fail = (req, status, error) => json(req, { error }, status);

function b64(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const b64url = (buf) => b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sha256hex(text) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function same(a, b) {                       // constant-time string compare
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function body(req) {
  try { return await req.json(); } catch { return {}; }
}
function cleanName(n) {                     // file names: letters, digits, _ - . only
  n = String(n || "").split(/[\\/]/).pop().replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 47);
  n = n.toLowerCase().endsWith(".bin") ? n.slice(0, -4) + ".bin" : n.slice(0, 43) + ".bin";   // device lists *.bin only
  return n;
}
/* preset for a file: the one asked for (if valid and the size fits), else guessed from a "_16k_16A.bin" name ending,
   else "" (web editor then picks one by size) */
function presetFor(asked, name, size) {
  const fits = (p) => p && p[1] * 128 === size;
  const a = PRESETS.find((p) => p[0] === String(asked || ""));
  if (fits(a)) return a[0];
  const low = String(name || "").toLowerCase();
  const g = [...PRESETS].sort((x, y) => y[0].length - x[0].length)       // "16k 16A" before "16k"
    .find((p) => fits(p) && low.endsWith("_" + p[0].replace(" ", "_").toLowerCase() + ".bin"));
  return g ? g[0] : "";
}

/* checksum of a file for the lists (W5): "AB10" = SUM bytes stored at the preset's SUM address, "" = preset has none.
   sum_ok = stored matches (0xFFFF - sum of bytes before the SUM address) & 0xFFFF, same formula as the firmware */
function sumOf(data, preset) {
  const p = PRESETS.find((x) => x[0] === preset);
  const sa = p ? p[2] : 0;
  if (!sa || sa + 1 >= data.length) return { sum: "", ok: 0 };
  let t = 0;
  for (let i = 0; i < sa; i++) t += data[i];
  const stored = (data[sa] << 8) | data[sa + 1];
  return { sum: stored.toString(16).toUpperCase().padStart(4, "0"), ok: stored === ((0xFFFF - t) & 0xFFFF) ? 1 : 0 };
}

// columns added after the first release: add them on first use (no need to rerun schema.sql on an existing database)
let schemaOk = false;
async function addColumn(env, sql) {               // true = column was just added
  try { await env.DB.prepare(sql).run(); return true; }
  catch (e) { if (!/duplicate column/i.test(String(e && e.message || e))) throw e; return false; }
}
async function ensureSchema(env) {
  if (schemaOk) return;
  await addColumn(env, "ALTER TABLE files ADD COLUMN preset TEXT NOT NULL DEFAULT ''");          // W3
  if (await addColumn(env, "ALTER TABLE jobs ADD COLUMN file_name TEXT NOT NULL DEFAULT ''"))   // W4: fill in for old jobs
    await env.DB.prepare("UPDATE jobs SET file_name = COALESCE((SELECT name FROM files f WHERE f.id = jobs.file_id), '') WHERE file_name = ''").run();
  await addColumn(env, "ALTER TABLE files ADD COLUMN sum TEXT");                                  // W5: NULL = not worked out yet
  await addColumn(env, "ALTER TABLE files ADD COLUMN sum_ok INTEGER NOT NULL DEFAULT 0");
  await addColumn(env, "ALTER TABLE files ADD COLUMN rp_kind TEXT NOT NULL DEFAULT ''");          // R1: '' | adc | pwrs (uploaded in that tab)
  await addColumn(env, "ALTER TABLE files ADD COLUMN rp_key TEXT");                                // R1: ADC model key from the chip, NULL = not worked out
  const nk = await env.DB.prepare("SELECT id, data FROM files WHERE rp_key IS NULL LIMIT 200").all();
  for (const f of nk.results) await env.DB.prepare("UPDATE files SET rp_key = ? WHERE id = ?").bind(adcKey(bytesOf(f.data)), f.id).run();
  const old = await env.DB.prepare("SELECT id, data, preset FROM files WHERE sum IS NULL LIMIT 200").all();
  for (const f of old.results) {                                                                 // files from before W5
    const c = sumOf(bytesOf(f.data), f.preset);
    await env.DB.prepare("UPDATE files SET sum = ?, sum_ok = ? WHERE id = ?").bind(c.sum, c.ok, f.id).run();
  }
  // roles (2026-12-02): old "user" -> design, ADMIN_EMAIL -> super, any other super -> admin (only one Extra ADMIN)
  await env.DB.prepare("UPDATE users SET role = 'design' WHERE role = 'user'").run();
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE role = 'super' AND email <> ?").bind(superEmail(env)).run();
  if (superEmail(env)) await env.DB.prepare("UPDATE users SET role = 'super' WHERE email = ?").bind(superEmail(env)).run();
  // R1 (2026-12-02): report profiles. family = EEPROM map + how to decode / draw (JSON), model = id read from the chip -> family
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_families (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT '{}', draft TEXT, version INTEGER NOT NULL DEFAULT 0, updated_by INTEGER, updated_at INTEGER NOT NULL DEFAULT 0, UNIQUE(kind, name))`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_family_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, family_id INTEGER NOT NULL, version INTEGER NOT NULL,
    profile TEXT NOT NULL, user_id INTEGER, created_at INTEGER NOT NULL)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_models (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
    family_id INTEGER NOT NULL, overrides TEXT NOT NULL DEFAULT '{}', user_id INTEGER, updated_at INTEGER NOT NULL DEFAULT 0, UNIQUE(kind, key))`).run();
  // version = major (+1 on Publish, minor back to 0) . minor (+1 when a model of the family is added / changed / removed, 3.9 -> 3.10)
  await addColumn(env, "ALTER TABLE rp_families ADD COLUMN minor INTEGER NOT NULL DEFAULT 0");
  await addColumn(env, "ALTER TABLE rp_families ADD COLUMN ver_by INTEGER");                  // who made the last version change (publish or model)
  await addColumn(env, "ALTER TABLE rp_families ADD COLUMN ver_at INTEGER NOT NULL DEFAULT 0");
  // R3 (2026-12-08): Publish a family / change models = a request that 1-5 other ADMIN / Extra ADMIN all approve (Extra ADMIN may override)
  // type family: data = the draft as it was sent (the family draft is locked while pending) / models: data = [{op add|edit|delete, ...}]
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, type TEXT NOT NULL,
    family_id INTEGER, data TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', override INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '', user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, done_by INTEGER, done_at INTEGER)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_reviews (request_id INTEGER NOT NULL, user_id INTEGER NOT NULL, decision TEXT NOT NULL DEFAULT 'pending',
    comment TEXT NOT NULL DEFAULT '', at INTEGER, PRIMARY KEY (request_id, user_id))`).run();
  await addColumn(env, "ALTER TABLE rp_family_versions ADD COLUMN request_id INTEGER");       // which request published it (NULL = before R3)
  // (2026-12-08) D1 free tier = 5 M rows read / day and every row a query scans counts: indexes so lookups read only what they need
  for (const sql of [
    "CREATE INDEX IF NOT EXISTS rp_models_fam ON rp_models(family_id)",
    "CREATE INDEX IF NOT EXISTS rp_fv_fam ON rp_family_versions(family_id, version)",
    "CREATE INDEX IF NOT EXISTS rp_req_fam ON rp_requests(family_id, status)",
    "CREATE INDEX IF NOT EXISTS rp_req_kind ON rp_requests(kind, status)",
    "CREATE INDEX IF NOT EXISTS rp_rev_user ON rp_reviews(user_id, decision)",
    "CREATE INDEX IF NOT EXISTS files_rp ON files(rp_kind, created_at)",
    "CREATE INDEX IF NOT EXISTS files_rpkey ON files(rp_key)",
    "CREATE INDEX IF NOT EXISTS files_sum ON files(sum)",
    "CREATE INDEX IF NOT EXISTS files_dev ON files(device_id)",
    "CREATE INDEX IF NOT EXISTS jobs_file ON jobs(file_id)",
  ]) await env.DB.prepare(sql).run();
  // rp_meta gen = +1 on every change of families / models / requests: a PWRs file whose model is unknown is worked out again
  // only when gen moved on (files.rp_gen = gen it was last checked at), and the web reloads the model lists only then
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS rp_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0)").run();
  await addColumn(env, "ALTER TABLE files ADD COLUMN rp_gen INTEGER");
  // forgotten password requests (2026-12-09): one pending per user, pass = PBKDF2 hash of the new password
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS pw_resets (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, pass TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, done_by INTEGER, done_at INTEGER)`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS pw_resets_user ON pw_resets (user_id, status)").run();
  // (2026-12-09) PWRs: group of a family (series, e.g. HNB) / master .bin per model, changed only by an approved request
  await addColumn(env, "ALTER TABLE rp_families ADD COLUMN grp TEXT NOT NULL DEFAULT ''");
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_masters (model_id INTEGER PRIMARY KEY, data BLOB NOT NULL, size INTEGER NOT NULL,
    user_id INTEGER, updated_at INTEGER NOT NULL)`).run();
  // master checksum (2026-12-09): stored value at the software's ident.sum + ok, NULL = work it out at the next model list
  await addColumn(env, "ALTER TABLE rp_masters ADD COLUMN sum TEXT");
  await addColumn(env, "ALTER TABLE rp_masters ADD COLUMN sum_ok INTEGER");
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS rp_masters_sum ON rp_masters(sum)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_stage (stage TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL,
    user_id INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (stage, key))`).run();
  // (2026-12-09) model changes wait as drafts of a family (shared by every ADMIN), Publish of the family sends them with its graph draft
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rp_model_drafts (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, family_id INTEGER NOT NULL,
    model_id INTEGER, key TEXT NOT NULL, op TEXT NOT NULL, user_id INTEGER, updated_at INTEGER NOT NULL)`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS rp_mdraft_fam ON rp_model_drafts(family_id)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS rp_mdraft_kind ON rp_model_drafts(kind, key)").run();
  await addColumn(env, "ALTER TABLE rp_requests ADD COLUMN models TEXT");     // family Publish: model ops sent with it (NULL = none)
  await addColumn(env, "ALTER TABLE devices ADD COLUMN hw TEXT NOT NULL DEFAULT ''");   // (2026-12-09) hardware, e.g. ESP32-S3-2.8-V1
  // (2026-12-09) PWRs WRITE on a device: master written to 0..SUM+1 (trace + log kept) -> history on the device page
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS pwrs_writes (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
    key TEXT NOT NULL, model_name TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS pwrs_writes_dev ON pwrs_writes(device_id, created_at)").run();
  await env.DB.prepare(`DELETE FROM rp_stage WHERE created_at < ? AND stage NOT IN
      (SELECT json_extract(op, '$.master.stage') FROM rp_model_drafts WHERE json_extract(op, '$.master.stage') IS NOT NULL)`)
    .bind(now() - RP_STAGE_S).run();   // never sent / waited too long (a draft still using it keeps it)
  schemaOk = true;
}

/* ADC log EEPROM (4 KB): main software stock no. at 0xF55 = 3 big-endian words W0 W1 W2, written W2 W1 W0 -> 10 digits.
   model key = first 5 digits, '' = not an ADC log */
function adcKey(b) {
  if (!b || b.length !== 4096) return "";
  const w = (a) => (b[a] << 8) | b[a + 1];
  const st = String(w(0xF59)).padStart(2, "0") + String(w(0xF57)).padStart(4, "0") + String(w(0xF55)).padStart(4, "0");
  return /^\d{10}$/.test(st) && !/^0+$/.test(st) ? st.slice(0, 5) : "";   // all zero = empty / not an ADC log
}

/* PWRs (R2): model key = EEPROM drawing no. read from the chip. Where it sits depends on the board, so try the place
   each PWRs family gives (profile.size + profile.ident {sum, dwg, grp}) when the size matches and that checksum is right.
   key = "HH" + 24-bit number as 7 digits + group letter (1 = A .. no I); a model matches on the 9-char number only
   (the group byte in old masters does not always follow the letter) */
const PW_LET = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const hexN = (v) => (typeof v === "number" ? v : parseInt(String(v), 16));
const RP_LIVE = "CASE WHEN version > 0 THEN profile ELSE COALESCE(draft, profile) END";       // published, or the draft of a new family
async function pwrsLayouts(env) {
  const r = await env.DB.prepare(`SELECT json_extract(${RP_LIVE}, '$.size') AS size, json_extract(${RP_LIVE}, '$.ident') AS ident
     FROM rp_families WHERE kind = 'pwrs'`).all();
  const seen = new Map();
  for (const x of r.results) {
    let id; try { id = JSON.parse(x.ident || "null"); } catch { id = null; }
    if (!id || !x.size) continue;
    const l = { size: Number(x.size), sum: hexN(id.sum), dwg: hexN(id.dwg), grp: hexN(id.grp) };
    if ([l.sum, l.dwg, l.grp].every(Number.isInteger)) seen.set(Object.values(l).join(","), l);
  }
  return [...seen.values()];
}
function pwrsRead(b, layouts) {                  // -> [{num: "HH0014550", key: "HH0014550A"}] for every layout that fits
  const out = [];
  for (const l of layouts) {
    if (l.size !== b.length || l.sum + 1 >= b.length || l.dwg + 2 >= b.length || l.grp >= b.length) continue;
    let t = 0;
    for (let i = 0; i < l.sum; i++) t += b[i];
    if (((0xFFFF - t) & 0xFFFF) !== ((b[l.sum] << 8) | b[l.sum + 1])) continue;
    out.fits = (out.fits || 0) + 1;
    const n = (b[l.dwg] << 16) | (b[l.dwg + 1] << 8) | b[l.dwg + 2];
    if (!n || n > 9999999) continue;
    const num = "HH" + String(n).padStart(7, "0");
    if (!out.some((x) => x.num === num)) out.push({ num, key: num + (PW_LET[b[l.grp] - 1] || "") });
  }
  return out;                                    // out.fits = layouts whose checksum is right (blank drawing no. counted too)
}
async function pwrsKey(env, b, layouts) {        // model key if a model has this number, else the key read from the chip, "" = none
  const c = pwrsRead(b, layouts || await pwrsLayouts(env));
  for (const x of c) {
    const m = await env.DB.prepare("SELECT key FROM rp_models WHERE kind = 'pwrs' AND key >= ? AND key < ? LIMIT 1").bind(x.num, x.num + "~").first();   // range = index, substr() scans all
    if (m) return m.key;
  }
  return c.length && c.fits === 1 ? c[0].key : "";     // no model + more than one layout fits = can't tell which number is real
}
const rpKeyOf = async (env, kind, data) => (kind === "pwrs" ? pwrsKey(env, data) : adcKey(data));

function bytesOf(v) {                       // D1 returns BLOB as Array<number> or ArrayBuffer
  return v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v || []);
}

// ---------- passwords ----------
async function hashPass(pw, saltB64, it = PBKDF2_IT) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: it }, key, 256);
  return `pbkdf2$${it}$${b64(salt)}$${b64(bits)}`;
}
async function checkPass(pw, stored) {
  const [alg, it, salt] = String(stored).split("$");
  if (alg !== "pbkdf2") return false;
  return same(await hashPass(pw, salt, Number(it)), stored);
}

// ---------- sessions (signed token, no Database write) ----------
async function hmac(env, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
async function makeToken(env, uid) {
  const p = `${uid}.${now() + SESSION_S}`;
  return `${p}.${await hmac(env, p)}`;
}
async function webUser(req, env) {
  const m = (req.headers.get("Authorization") || "").match(/^Bearer (\d+)\.(\d+)\.([\w-]+)$/);
  if (!m || Number(m[2]) < now()) return null;
  if (!same(await hmac(env, `${m[1]}.${m[2]}`), m[3])) return null;
  const u = await env.DB.prepare("SELECT id, email, name, role, status FROM users WHERE id = ?").bind(Number(m[1])).first();
  if (!u || u.status !== "approved") return null;
  if (isSuperEmail(env, u.email)) u.role = "super";
  return u;
}

// ---------- device auth ----------
function devCred(req) {
  const m = (req.headers.get("Authorization") || "").match(/^Device ([A-Z0-9-]{1,64}):([0-9a-f]{32,64})$/);
  return m ? { id: m[1], secret: m[2] } : null;
}
async function devAuth(req, env) {
  const c = devCred(req);
  if (!c) return null;
  const d = await env.DB.prepare("SELECT * FROM devices WHERE id = ?").bind(c.id).first();
  if (!d || !same(d.token_hash, await sha256hex(c.secret))) return null;
  return d;
}

// ---------- routes: account ----------
async function register(req, env) {
  const b = await body(req);
  const email = String(b.email || "").trim().toLowerCase();
  const name = String(b.name || "").trim().slice(0, 60);
  const pw = String(b.password || "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(req, 400, "bad_email");
  if (pw.length < 8) return fail(req, 400, "short_password");
  if (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) return fail(req, 409, "email_taken");
  const admin = isSuperEmail(env, email);
  await env.DB.prepare("INSERT INTO users (email, name, pass, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(email, name, await hashPass(pw), admin ? "super" : "service", admin ? "approved" : "pending", now()).run();
  return json(req, { ok: true, status: admin ? "approved" : "pending" });
}

async function login(req, env) {
  const b = await body(req);
  const email = String(b.email || "").trim().toLowerCase();
  const u = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!u || !(await checkPass(String(b.password || ""), u.pass))) return fail(req, 401, "wrong_login");
  if (u.status !== "approved") return fail(req, 403, u.status);     // pending | rejected
  const role = isSuperEmail(env, u.email) ? "super" : u.role;
  return json(req, { token: await makeToken(env, u.id), user: { id: u.id, email: u.email, name: u.name, role } });
}

/* forgotten password (2026-12-09): no email on this site, so an ADMIN approves it in the Admin tab.
   Same answer whether the email exists or not (no account guessing); a new request replaces the waiting one */
async function forgot(req, env) {
  const b = await body(req);
  const email = String(b.email || "").trim().toLowerCase(), pw = String(b.password || "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(req, 400, "bad_email");
  if (pw.length < 8) return fail(req, 400, "short_password");
  const u = await env.DB.prepare("SELECT id, status FROM users WHERE email = ?").bind(email).first();
  if (u && u.status === "approved" && !isSuperEmail(env, email)) {
    await env.DB.prepare("DELETE FROM pw_resets WHERE user_id = ? AND status = 'pending'").bind(u.id).run();
    await env.DB.prepare("INSERT INTO pw_resets (user_id, pass, created_at) VALUES (?, ?, ?)").bind(u.id, await hashPass(pw), now()).run();
  }
  return json(req, { ok: true });
}

const cleanUserName = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 60);
async function changeName(req, env, u) {                 // (2026-12-09) everyone: my own name
  const name = cleanUserName((await body(req)).name);
  if (!name) return fail(req, 400, "empty_name");
  await env.DB.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, u.id).run();
  return json(req, { ok: true, name });
}

async function changePass(req, env, u) {
  const b = await body(req);
  const row = await env.DB.prepare("SELECT pass FROM users WHERE id = ?").bind(u.id).first();
  if (!(await checkPass(String(b.old || ""), row.pass))) return fail(req, 401, "wrong_password");
  if (String(b.new || "").length < 8) return fail(req, 400, "short_password");
  await env.DB.prepare("UPDATE users SET pass = ? WHERE id = ?").bind(await hashPass(String(b.new)), u.id).run();
  return json(req, { ok: true });
}

// ---------- routes: admin ----------
async function adminUsers(req, env, u) {
  const r = await env.DB.prepare("SELECT id, email, name, role, status, created_at, " +
    "(SELECT r.created_at FROM pw_resets r WHERE r.user_id = users.id AND r.status = 'pending') AS reset_at FROM users " +
    (u.role === "service" ? "WHERE role = 'service' " : "") + "ORDER BY status = 'pending' DESC, created_at").all();
  return json(req, { users: r.results, assignable: assignable(u) });
}
/* the user u may change / delete: not yourself, not the Extra ADMIN, and only roles below your own */
async function targetFor(req, env, u, id) {
  if (id === u.id) return { err: fail(req, 400, "not_yourself") };
  const t = await env.DB.prepare("SELECT id, email, role FROM users WHERE id = ?").bind(id).first();
  if (!t) return { err: fail(req, 404, "not_found") };
  if (isSuperEmail(env, t.email) || rank(t.role) >= rank(u.role)) return { err: fail(req, 403, "not_allowed") };
  return { t };
}
async function adminSet(req, env, u, id) {
  const { err } = await targetFor(req, env, u, id);
  if (err) return err;
  const b = await body(req);
  if (b.role !== undefined && !assignable(u).includes(b.role)) return fail(req, 403, "not_allowed");
  if (b.status !== undefined && !["pending", "approved", "rejected"].includes(b.status)) return fail(req, 400, "bad_request");
  if (b.name !== undefined) {                            // (2026-12-09) rename a lower user
    const name = cleanUserName(b.name);
    if (!name) return fail(req, 400, "empty_name");
    await env.DB.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, id).run();
  }
  if (b.role) await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(b.role, id).run();
  if (b.status) await env.DB.prepare("UPDATE users SET status = ? WHERE id = ?").bind(b.status, id).run();
  return json(req, { ok: true });
}
async function adminReset(req, env, u, id) {          // approve / reject a forgotten-password request
  const { err } = await targetFor(req, env, u, id);
  if (err) return err;
  const b = await body(req);
  if (!["approve", "reject"].includes(b.decision)) return fail(req, 400, "bad_request");
  const r = await env.DB.prepare("SELECT id, pass FROM pw_resets WHERE user_id = ? AND status = 'pending'").bind(id).first();
  if (!r) return fail(req, 409, "not_pending");
  if (b.decision === "approve") await env.DB.prepare("UPDATE users SET pass = ? WHERE id = ?").bind(r.pass, id).run();
  await env.DB.prepare("UPDATE pw_resets SET status = ?, pass = '', done_by = ?, done_at = ? WHERE id = ?")
    .bind(b.decision === "approve" ? "approved" : "rejected", u.id, now(), r.id).run();
  return json(req, { ok: true });
}
async function adminDelete(req, env, u, id) {
  const { err } = await targetFor(req, env, u, id);
  if (err) return err;
  await env.DB.prepare("DELETE FROM pw_resets WHERE user_id = ?").bind(id).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
  return json(req, { ok: true });
}

// ---------- routes: report profiles (R1) ----------
// kind: adc | pwrs / model key: ADC = stock no. 5 digits, PWRs = EEPROM drawing no. (HH0009122B)
const RP_KINDS = ["adc", "pwrs"];
const RP_MAX = 200000;                                  // largest profile JSON (bytes)
const RP_STAGE_S = 30 * 86400;                          // a staged master .bin is dropped after 30 days (its request then fails: master_gone)
const rpGrp = (v) => String(v || "").trim().slice(0, 40);
function rpJson(v) {                                    // object or JSON text -> canonical text, null = bad
  try {
    const o = typeof v === "string" ? JSON.parse(v) : v;
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const t = JSON.stringify(o);
    return t.length <= RP_MAX ? t : null;
  } catch { return null; }
}
const rpKey = (kind, k) => (kind === "adc" ? String(k || "").replace(/\D/g, "").slice(0, 5) : String(k || "").trim().toUpperCase().slice(0, 20));
const rpKeyOk = (kind, k) => (kind === "adc" ? /^\d{5}$/.test(k) : /^[A-Z0-9]{4,20}$/.test(k));
async function rpFamilies(req, env) {
  const r = await env.DB.prepare(`SELECT f.id, f.kind, f.name, f.grp, f.version, (f.draft IS NOT NULL) AS has_draft, f.updated_at, u.name AS updated_by_name,
      (SELECT v.created_at FROM rp_family_versions v WHERE v.family_id = f.id ORDER BY v.version DESC LIMIT 1) AS published_at,
      (SELECT pu.name FROM rp_family_versions v JOIN users pu ON pu.id = v.user_id WHERE v.family_id = f.id ORDER BY v.version DESC LIMIT 1) AS published_by,
      (SELECT COUNT(*) FROM rp_models m WHERE m.family_id = f.id) AS models,
      (SELECT q.id FROM rp_requests q WHERE q.type = 'family' AND q.family_id = f.id AND q.status = 'pending') AS pending_req,
      (SELECT COUNT(*) FROM rp_model_drafts d WHERE d.family_id = f.id) AS model_drafts,
      f.minor, f.ver_at, vu.name AS ver_by_name,
      json_extract(CASE WHEN f.version > 0 THEN f.profile ELSE COALESCE(f.draft, f.profile) END, '$.size') AS size,
      json_extract(CASE WHEN f.version > 0 THEN f.profile ELSE COALESCE(f.draft, f.profile) END, '$.ident') AS ident
     FROM rp_families f LEFT JOIN users u ON u.id = f.updated_by LEFT JOIN users vu ON vu.id = f.ver_by ORDER BY f.kind, f.grp, f.name`).all();
  return json(req, { families: r.results });
}
async function rpFamily(req, env, id) {
  const f = await env.DB.prepare(`SELECT f.id, f.kind, f.name, f.grp, f.profile, f.draft, f.version, f.minor, f.updated_at, u.name AS updated_by_name
     FROM rp_families f LEFT JOIN users u ON u.id = f.updated_by WHERE f.id = ?`).bind(id).first();
  if (!f) return fail(req, 404, "not_found");
  return json(req, { family: { ...f, profile: JSON.parse(f.profile), draft: f.draft ? JSON.parse(f.draft) : null } });
}
async function rpFamilyCreate(req, env, u) {
  const b = await body(req);
  const kind = String(b.kind || ""), name = String(b.name || "").trim().slice(0, 40);
  const prof = rpJson(b.profile || {});
  if (!RP_KINDS.includes(kind) || !name || !prof) return fail(req, 400, "bad_request");
  if (await env.DB.prepare("SELECT id FROM rp_families WHERE kind = ? AND name = ?").bind(kind, name).first()) return fail(req, 409, "name_taken");
  const r = await env.DB.prepare("INSERT INTO rp_families (kind, name, grp, profile, draft, version, updated_by, updated_at) VALUES (?, ?, ?, '{}', ?, 0, ?, ?)")
    .bind(kind, name, rpGrp(b.group), prof, u.id, now()).run();
  return json(req, { ok: true, id: r.meta.last_row_id });
}
async function rpFamilySave(req, env, u, id) {          // save draft (and / or rename); published profile stays until Publish
  const b = await body(req);
  const f = await env.DB.prepare("SELECT id, kind, updated_at FROM rp_families WHERE id = ?").bind(id).first();
  if (!f) return fail(req, 404, "not_found");
  // family editor sends base = updated_at it loaded: someone else saved in between -> 409, no silent overwrite
  if (b.base !== undefined && Number(b.base) !== f.updated_at) return fail(req, 409, "changed");
  if (await rpFamLocked(env, id)) return fail(req, 409, "locked");
  const t = now();
  if (b.name !== undefined) {
    const name = String(b.name).trim().slice(0, 40);
    if (!name) return fail(req, 400, "empty_name");
    if (await env.DB.prepare("SELECT id FROM rp_families WHERE kind = ? AND name = ? AND id <> ?").bind(f.kind, name, id).first()) return fail(req, 409, "name_taken");
    await env.DB.prepare("UPDATE rp_families SET name = ? WHERE id = ?").bind(name, id).run();
  }
  if (b.group !== undefined) await env.DB.prepare("UPDATE rp_families SET grp = ? WHERE id = ?").bind(rpGrp(b.group), id).run();   // tree only: no approval
  if (b.draft !== undefined) {
    const d = b.draft === null ? null : rpJson(b.draft);
    if (b.draft !== null && !d) return fail(req, 400, "bad_profile");
    await env.DB.prepare("UPDATE rp_families SET draft = ?, updated_by = ?, updated_at = ? WHERE id = ?").bind(d, u.id, t, id).run();
    await env.DB.prepare("UPDATE rp_masters SET sum = NULL WHERE model_id IN (SELECT id FROM rp_models WHERE family_id = ?)").bind(id).run();
  } else if (b.name !== undefined || b.group !== undefined) await env.DB.prepare("UPDATE rp_families SET updated_by = ?, updated_at = ? WHERE id = ?").bind(u.id, t, id).run();
  return json(req, { ok: true, updated_at: t });
}
async function rpPublish(req, env, u, id) {              // R3: Publish = request (or Extra ADMIN override)
  const b = await body(req);
  const f = await env.DB.prepare("SELECT kind, draft FROM rp_families WHERE id = ?").bind(id).first();
  if (!f) return fail(req, 404, "not_found");
  if (await rpFamLocked(env, id)) return fail(req, 409, "locked");
  // (2026-12-09) one request = the graph draft (if any) + every model change waiting in this family
  const d = (await env.DB.prepare("SELECT id, op FROM rp_model_drafts WHERE family_id = ? ORDER BY id").bind(id).all()).results;
  if (!f.draft && !d.length) return fail(req, 409, "no_draft");
  const ops = d.map((x) => ({ ...JSON.parse(x.op), draft_id: x.id }));
  return rpRequestNew(req, env, u, b, { kind: f.kind, type: "family", family_id: id, data: f.draft || "", models: ops.length ? JSON.stringify(ops) : null });
}
/* apply an approved family request: the draft sent -> profile, version + 1, keep a copy in the history */
async function rpApplyFamily(env, q, by) {
  const f = await env.DB.prepare("SELECT version FROM rp_families WHERE id = ?").bind(q.family_id).first();
  if (!f) return "not_found";
  if (q.models) {                                          // model changes: minor + 1 (once); a graph change below makes it major + 1 / .0
    const e = await rpApplyModels(env, q, JSON.parse(q.models));
    if (e) return e;
  }
  if (!q.data) return "";
  const v = f.version + 1, t = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE rp_families SET profile = ?, draft = NULL, version = ?, minor = 0, ver_by = ?, ver_at = ?, updated_by = ?, updated_at = ? WHERE id = ?").bind(q.data, v, q.user_id, t, by, t, q.family_id),
    env.DB.prepare("INSERT INTO rp_family_versions (family_id, version, profile, user_id, created_at, request_id) VALUES (?, ?, ?, ?, ?, ?)").bind(q.family_id, v, q.data, q.user_id, t, q.id),
    env.DB.prepare("UPDATE rp_masters SET sum = NULL WHERE model_id IN (SELECT id FROM rp_models WHERE family_id = ?)").bind(q.family_id),   // checksum address may have moved
  ]);
  return "";
}
async function rpVersions(req, env, id) {
  const r = await env.DB.prepare(`SELECT v.version, v.created_at, u.name AS user_name, LENGTH(v.profile) AS size, v.request_id,
       q.override, q.reason, q.note, ou.name AS override_by,
       (SELECT GROUP_CONCAT(ru.name, ', ') FROM rp_reviews w JOIN users ru ON ru.id = w.user_id WHERE w.request_id = v.request_id AND w.decision = 'approved') AS approved_by
     FROM rp_family_versions v LEFT JOIN users u ON u.id = v.user_id LEFT JOIN rp_requests q ON q.id = v.request_id LEFT JOIN users ou ON ou.id = q.done_by
     WHERE v.family_id = ? ORDER BY v.version DESC LIMIT 100`).bind(id).all();
  return json(req, { versions: r.results });
}
async function rpRevert(req, env, u, id) {               // an old version becomes the draft (Publish to use it)
  const v = Number((await body(req)).version);
  if (await rpFamLocked(env, id)) return fail(req, 409, "locked");
  const r = await env.DB.prepare("SELECT profile FROM rp_family_versions WHERE family_id = ? AND version = ?").bind(id, v).first();
  if (!r) return fail(req, 404, "not_found");
  await env.DB.prepare("UPDATE rp_families SET draft = ?, updated_by = ?, updated_at = ? WHERE id = ?").bind(r.profile, u.id, now(), id).run();
  return json(req, { ok: true });
}
async function rpFamilyDelete(req, env, id) {
  if (await rpFamLocked(env, id)) return fail(req, 409, "locked");
  if (await env.DB.prepare("SELECT id FROM rp_models WHERE family_id = ? LIMIT 1").bind(id).first()) return fail(req, 409, "family_in_use");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rp_family_versions WHERE family_id = ?").bind(id),
    env.DB.prepare("DELETE FROM rp_model_drafts WHERE family_id = ?").bind(id),
    env.DB.prepare("DELETE FROM rp_families WHERE id = ?").bind(id),
  ]);
  return json(req, { ok: true });
}
async function rpModels(req, env, u) {                   // master .bin: only super / admin see that it exists (user 2026-12-09)
  if (canManage(u)) await rpMasterSums(env);
  const r = await env.DB.prepare(`SELECT m.id, m.kind, m.key, m.name, m.family_id, f.name AS family_name, m.overrides, m.updated_at, u.name AS user_name
       ${canManage(u) ? ", x.size AS master_size, x.updated_at AS master_at, x.sum AS master_sum, x.sum_ok AS master_sum_ok" : ""}
     FROM rp_models m LEFT JOIN rp_families f ON f.id = m.family_id LEFT JOIN users u ON u.id = m.user_id
     ${canManage(u) ? "LEFT JOIN rp_masters x ON x.model_id = m.id" : ""} ORDER BY m.kind, m.key`).all();
  const drafts = canManage(u) ? (await env.DB.prepare(`SELECT d.id, d.kind, d.family_id, d.model_id, d.key, d.op, d.updated_at, u.name AS user_name
      FROM rp_model_drafts d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.id`).all()).results.map((d) => ({ ...d, op: JSON.parse(d.op) })) : undefined;
  return json(req, { models: r.results.map((m) => ({ ...m, overrides: JSON.parse(m.overrides || "{}") })), drafts });
}
/* checksum of masters not worked out yet: (0xFFFF - sum of bytes before SUM) & 0xFFFF vs the 2 bytes at SUM (address = ident.sum of the
   software, published profile or else draft). sum "" = the software has no checksum address */
async function rpMasterSums(env) {
  const r = (await env.DB.prepare(`SELECT x.model_id, x.data, f.profile, f.draft FROM rp_masters x JOIN rp_models m ON m.id = x.model_id
      JOIN rp_families f ON f.id = m.family_id WHERE x.sum IS NULL LIMIT 600`).all()).results;
  if (!r.length) return;
  const st = [];
  for (const x of r) {
    let id = {};
    try { const pr = JSON.parse(x.profile || "{}"); id = (Object.keys(pr).length ? pr : JSON.parse(x.draft || "{}")).ident || {}; } catch {}
    const v = id.sum, sa = typeof v === "number" ? v : /^0x[0-9a-f]+$/i.test(String(v || "")) ? parseInt(String(v).slice(2), 16) : 0;
    const d = new Uint8Array(x.data);
    let sum = "", ok = 0;
    if (sa > 0 && sa + 1 < d.length) {
      let t = 0;
      for (let i = 0; i < sa; i++) t += d[i];
      const stored = (d[sa] << 8) | d[sa + 1];
      sum = stored.toString(16).toUpperCase().padStart(4, "0"); ok = stored === ((0xFFFF - t) & 0xFFFF) ? 1 : 0;
    }
    st.push(env.DB.prepare("UPDATE rp_masters SET sum = ?, sum_ok = ? WHERE model_id = ?").bind(sum, ok, x.model_id));
  }
  for (let i = 0; i < st.length; i += 100) await env.DB.batch(st.slice(i, i + 100));
}
/* R3: add / edit / delete a model = a request with one op (applied when every approver says yes, or Extra ADMIN override) */
/* master of a model op: undefined = keep, "delete", {stage} = a file staged with POST /api/rp/stage under this key -> {stage, size} or an error code */
async function rpMasterOf(env, kind, key, ms) {
  if (ms === undefined || ms === null) return undefined;
  if (ms === "delete") return "delete";
  const st = await env.DB.prepare("SELECT size FROM rp_stage WHERE stage = ? AND key = ? AND kind = ?").bind(String(ms.stage || ""), key, kind).first();
  return st ? { stage: String(ms.stage), size: st.size } : "master_gone";
}
async function rpModelOp(env, kind, m, id) {             // checked op or an error code
  const key = rpKey(kind, m.key), name = String(m.name || "").trim().slice(0, 60);
  const fam = Number(m.family_id), ov = rpJson(m.overrides || {});
  if (!RP_KINDS.includes(kind) || !rpKeyOk(kind, key) || !name || !ov) return "bad_request";
  const f = await env.DB.prepare("SELECT kind FROM rp_families WHERE id = ?").bind(fam).first();
  if (!f || f.kind !== kind) return "bad_family";
  if (await env.DB.prepare("SELECT id FROM rp_models WHERE kind = ? AND key = ? AND id <> ?").bind(kind, key, id).first()) return "key_taken";
  const master = await rpMasterOf(env, kind, key, m.master);
  if (master === "master_gone") return master;
  const mo = master === undefined ? {} : { master };
  if (!id) return { op: "add", kind, key, name, family_id: fam, overrides: ov, ...mo };
  const old = await env.DB.prepare("SELECT key, name, family_id, overrides, (SELECT size FROM rp_masters WHERE model_id = rp_models.id) AS master_size FROM rp_models WHERE id = ?").bind(id).first();
  if (!old) return "not_found";
  if (master === "delete" && !old.master_size) delete mo.master;          // nothing to delete
  if (old.key === key && old.name === name && old.family_id === fam && old.overrides === ov && !mo.master) return "no_change";
  return { op: "edit", id, kind, key, name, family_id: fam, overrides: ov, old, ...mo };
}
/* (2026-12-09) Add / Edit / Delete model = a draft of its family (no approval yet); Publish of the family sends them all in one request.
   draft family: edit / delete = the model's family now, add = the family picked. One draft per model (saved again = replaced);
   no change from the live model = the draft goes. Master: not sent = keep the draft's master change */
async function rpDraftFor(env, kind, id, key) {
  return id ? env.DB.prepare("SELECT id, family_id, op FROM rp_model_drafts WHERE model_id = ?").bind(id).first()
    : null;
}
async function rpDraftPut(req, env, u, op, fid, old, did) {
  if (await rpFamLocked(env, fid)) return fail(req, 409, "locked");
  if (await rpModelsLocked(env, op.kind, [op])) return fail(req, 409, "model_locked");
  const t = now(), data = JSON.stringify(op);
  if (old && old.op) {                                     // replaced: a staged master it had and this one does not use goes
    const om = JSON.parse(old.op).master;
    if (om && om.stage && !(op.master && op.master.stage === om.stage)) await env.DB.prepare("DELETE FROM rp_stage WHERE stage = ?").bind(om.stage).run();
  }
  if (did) {
    await env.DB.prepare("UPDATE rp_model_drafts SET family_id = ?, key = ?, op = ?, user_id = ?, updated_at = ? WHERE id = ?").bind(fid, op.key, data, u.id, t, did).run();
    return json(req, { ok: true, draft: did });
  }
  const r = await env.DB.prepare("INSERT INTO rp_model_drafts (kind, family_id, model_id, key, op, user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(op.kind, fid, op.id || null, op.key, data, u.id, t).run();
  return json(req, { ok: true, draft: r.meta.last_row_id });
}
async function rpModelSave(req, env, u, id) {            // id 0 = new (b.draft = id of the "new" draft being edited again)
  const b = await body(req);
  const kind = String(b.kind || "");
  const old = id ? await rpDraftFor(env, kind, id) : b.draft ? await env.DB.prepare("SELECT id, family_id, op FROM rp_model_drafts WHERE id = ? AND model_id IS NULL").bind(Number(b.draft)).first() : null;
  if (b.draft && !id && !old) return fail(req, 404, "not_found");
  if (b.master === undefined && old) { const om = JSON.parse(old.op).master; if (om) b.master = om.stage ? { stage: om.stage } : om; }
  const op = await rpModelOp(env, kind, b, id);
  if (op === "no_change") {                                // back to the live model: the draft goes
    if (old) {
      if (await rpFamLocked(env, old.family_id)) return fail(req, 409, "locked");
      await rpDraftDrop(env, old);
    }
    return json(req, { ok: true, draft: 0 });
  }
  if (typeof op === "string") return fail(req, op === "not_found" ? 404 : op === "key_taken" || op === "master_gone" ? 409 : 400, op);
  // the key may not be taken by another waiting draft either
  if (await env.DB.prepare("SELECT id FROM rp_model_drafts WHERE kind = ? AND key = ? AND id <> ? AND json_extract(op, '$.op') <> 'delete'").bind(kind, op.key, old ? old.id : 0).first())
    return fail(req, 409, "key_taken");
  const fid = id ? op.old.family_id : op.family_id;
  return rpDraftPut(req, env, u, op, fid, old, old ? old.id : 0);
}
async function rpModelDelete(req, env, u, id) {
  const m = await env.DB.prepare("SELECT kind, key, name, family_id, overrides FROM rp_models WHERE id = ?").bind(id).first();
  if (!m) return fail(req, 404, "not_found");
  const old = await rpDraftFor(env, m.kind, id);
  return rpDraftPut(req, env, u, { op: "delete", id, kind: m.kind, key: m.key, old: m }, m.family_id, old, old ? old.id : 0);
}
async function rpDraftDrop(env, d) {
  const om = JSON.parse(d.op).master;
  const st = [env.DB.prepare("DELETE FROM rp_model_drafts WHERE id = ?").bind(d.id)];
  if (om && om.stage) st.push(env.DB.prepare("DELETE FROM rp_stage WHERE stage = ?").bind(om.stage));
  await env.DB.batch(st);
}
async function rpDraftUndo(req, env, u, id) {             // DELETE /api/rp/drafts/:id
  const d = await env.DB.prepare("SELECT id, family_id, op FROM rp_model_drafts WHERE id = ?").bind(id).first();
  if (!d) return fail(req, 404, "not_found");
  if (await rpFamLocked(env, d.family_id)) return fail(req, 409, "locked");
  await rpDraftDrop(env, d);
  return json(req, { ok: true });
}
/* apply approved model ops (checked again: something may have changed while it waited) */
async function rpApplyModels(env, q, ops0) {
  /* checks run on lists read once, writes go in batches: a big import (hundreds of models + masters) stays far below
     the D1 limit of queries per Worker call. Ops are checked in order against the lists as they will be after the earlier ops */
  const ops = ops0 || JSON.parse(q.data), t = now(), bump = [], st = [], by = q.user_id;
  const famKind = new Map((await env.DB.prepare("SELECT id, kind FROM rp_families").all()).results.map((f) => [f.id, f.kind]));
  const mods = (await env.DB.prepare("SELECT id, key, family_id FROM rp_models WHERE kind = ?").bind(q.kind).all()).results;
  const byKey = new Map(mods.map((m) => [m.key, m])), byId = new Map(mods.map((m) => [m.id, m]));
  const staged = new Set((await env.DB.prepare("SELECT stage, key FROM rp_stage WHERE kind = ?").bind(q.kind).all()).results.map((x) => x.stage + "/" + x.key));
  for (const o of ops) {
    if (o.op === "delete") {
      const m = byId.get(o.id);
      if (m) {
        st.push(env.DB.prepare("DELETE FROM rp_models WHERE id = ?").bind(o.id), env.DB.prepare("DELETE FROM rp_masters WHERE model_id = ?").bind(o.id));
        bump.push(m.family_id); byId.delete(m.id); byKey.delete(m.key);
      }
      continue;
    }
    if (o.master && o.master !== "delete" && !staged.has(o.master.stage + "/" + o.key)) return "master_gone";
    if (famKind.get(o.family_id) !== o.kind) return "bad_family";
    const dup = byKey.get(o.key);
    if (dup && dup.id !== (o.id || 0)) return "key_taken";
    if (o.op === "edit") {
      const old = byId.get(o.id);
      if (!old) return "not_found";
      st.push(env.DB.prepare("UPDATE rp_models SET key = ?, name = ?, family_id = ?, overrides = ?, user_id = ?, updated_at = ? WHERE id = ?")
        .bind(o.key, o.name, o.family_id, o.overrides, by, t, o.id),
        env.DB.prepare("UPDATE rp_masters SET sum = NULL, sum_ok = NULL WHERE model_id = ?").bind(o.id));   // software may move: checksum again
      bump.push(o.family_id, old.family_id);
      byKey.delete(old.key); old.key = o.key; old.family_id = o.family_id; byKey.set(o.key, old);
      const ms = rpMasterStmt(env, o, by, t);
      if (ms) st.push(ms);
    } else {
      st.push(env.DB.prepare("INSERT INTO rp_models (kind, key, name, family_id, overrides, user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(o.kind, o.key, o.name, o.family_id, o.overrides, by, t));
      bump.push(o.family_id);
      byKey.set(o.key, { id: -1, key: o.key, family_id: o.family_id });
      const ms = rpMasterStmt(env, o, by, t);
      if (ms) st.push(ms);
    }
  }
  st.push(...rpStageDropOps(env, ops));
  const dids = ops.map((o) => o.draft_id).filter(Boolean);  // drafts sent with a family Publish are done now
  for (let i = 0; i < dids.length; i += 50) st.push(env.DB.prepare(`DELETE FROM rp_model_drafts WHERE id IN (${dids.slice(i, i + 50).map(() => "?").join(",")})`).bind(...dids.slice(i, i + 50)));
  const t2 = now();
  for (const id of new Set(bump.filter(Boolean)))          // minor + 1 per family touched (rpBump, in the same batches)
    st.push(env.DB.prepare("UPDATE rp_families SET minor = minor + 1, ver_by = ?, ver_at = ? WHERE id = ? AND version > 0").bind(by, t2, id));
  for (let i = 0; i < st.length; i += 200) await env.DB.batch(st.slice(i, i + 200));
  return "";
}

/* staged file -> the model's master (model found by kind + key, so it also works for a model added earlier in the same batch) */
function rpMasterStmt(env, o, by, t) {
  if (!o.master) return null;
  if (o.master === "delete") return env.DB.prepare("DELETE FROM rp_masters WHERE model_id = (SELECT id FROM rp_models WHERE kind = ? AND key = ?)").bind(o.kind, o.key);
  return env.DB.prepare(`INSERT INTO rp_masters (model_id, data, size, user_id, updated_at)
     SELECT (SELECT id FROM rp_models WHERE kind = ? AND key = ?), data, size, ?, ? FROM rp_stage WHERE stage = ? AND key = ?
     ON CONFLICT(model_id) DO UPDATE SET data = excluded.data, size = excluded.size, user_id = excluded.user_id, updated_at = excluded.updated_at, sum = NULL, sum_ok = NULL`)
    .bind(o.kind, o.key, by, t, o.master.stage, o.key);
}
function rpStageDropStmts(env, q) {                      // import request done (applied / rejected / cancelled): its staged files go
  if (!q || q.type !== "models") return [];                // (family Publish rejected / cancelled: the drafts still use them)
  return rpStageDropOps(env, JSON.parse(q.data));
}
function rpStageDropOps(env, ops) {
  const stages = [...new Set(ops.filter((o) => o.master && o.master.stage).map((o) => o.master.stage))];
  return stages.map((sg) => env.DB.prepare("DELETE FROM rp_stage WHERE stage = ?").bind(sg));
}
async function rpStageDrop(env, q) {
  const st = rpStageDropStmts(env, q);
  if (st.length) await env.DB.batch(st);
}
/* POST /api/rp/stage?kind= {stage?, items: [{key, data}]}: upload master files before the request that uses them (big imports in parts) */
async function rpStage(req, env, u, url) {
  const kind = url.searchParams.get("kind"), b = await body(req);
  if (!RP_KINDS.includes(kind)) return fail(req, 400, "bad_request");
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length || items.length > 100) return fail(req, 400, "bad_request");
  const stage = /^[\w-]{8,40}$/.test(String(b.stage || "")) ? String(b.stage) : b64url(crypto.getRandomValues(new Uint8Array(12)));
  const t = now(), st = [];
  for (const it of items) {
    const key = rpKey(kind, it.key);
    let data;
    try { data = unb64(String(it.data || "")); } catch { return fail(req, 400, "bad_size"); }
    if (!rpKeyOk(kind, key) || !data.length || data.length > FILE_MAX) return fail(req, 400, "bad_size");
    st.push(env.DB.prepare(`INSERT INTO rp_stage (stage, key, kind, data, size, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(stage, key) DO UPDATE SET data = excluded.data, size = excluded.size`).bind(stage, key, kind, data, data.length, u.id, t));
  }
  await env.DB.batch(st);
  return json(req, { ok: true, stage, n: st.length });
}
async function rpBytes(req, row, name) {
  if (!row) return fail(req, 404, "not_found");
  return new Response(bytesOf(row.data), { headers: { ...cors(req), "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${name}"`, "X-File-Name": name, "Access-Control-Expose-Headers": "X-File-Name" } });
}
async function rpMasterGet(req, env, id) {
  const r = await env.DB.prepare("SELECT x.data, m.key FROM rp_masters x JOIN rp_models m ON m.id = x.model_id WHERE x.model_id = ?").bind(id).first();
  return rpBytes(req, r, r ? r.key + ".bin" : "");
}
async function rpStageGet(req, env, stage, key) {
  const r = await env.DB.prepare("SELECT data FROM rp_stage WHERE stage = ? AND key = ?").bind(stage, key).first();
  return rpBytes(req, r, key + "_new.bin");
}
/* Extra ADMIN: start the settings of one kind again (before importing a new layout). Report files stay; their model is worked out again */
async function rpWipe(req, env, u, url) {
  const kind = url.searchParams.get("kind"), b = await body(req);
  if (u.role !== "super") return fail(req, 403, "super_only");
  if (!RP_KINDS.includes(kind) || String(b.confirm || "") !== kind.toUpperCase()) return fail(req, 400, "bad_request");
  if (await env.DB.prepare("SELECT id FROM rp_requests WHERE kind = ? AND status = 'pending' LIMIT 1").bind(kind).first()) return fail(req, 409, "requests_waiting");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rp_masters WHERE model_id IN (SELECT id FROM rp_models WHERE kind = ?)").bind(kind),
    env.DB.prepare("DELETE FROM rp_models WHERE kind = ?").bind(kind),
    env.DB.prepare("DELETE FROM rp_family_versions WHERE family_id IN (SELECT id FROM rp_families WHERE kind = ?)").bind(kind),
    env.DB.prepare("DELETE FROM rp_families WHERE kind = ?").bind(kind),
    env.DB.prepare("DELETE FROM rp_reviews WHERE request_id IN (SELECT id FROM rp_requests WHERE kind = ?)").bind(kind),
    env.DB.prepare("DELETE FROM rp_requests WHERE kind = ?").bind(kind),
    env.DB.prepare("DELETE FROM rp_stage WHERE kind = ?").bind(kind),
    env.DB.prepare("DELETE FROM rp_model_drafts WHERE kind = ?").bind(kind),
    env.DB.prepare("UPDATE files SET rp_gen = NULL WHERE rp_kind = ?").bind(kind),
  ]);
  return json(req, { ok: true });
}

/* ---------- R3 requests ---------- */
const RQ_MAX = 5;
const rpFamLocked = async (env, id) => !!(await env.DB.prepare("SELECT id FROM rp_requests WHERE type = 'family' AND family_id = ? AND status = 'pending'").bind(id).first());
async function rpModelsLocked(env, kind, ops) {          // a model already in a waiting request cannot be in another one
  const r = await env.DB.prepare(`SELECT CASE WHEN type = 'models' THEN data ELSE models END AS ops FROM rp_requests
     WHERE kind = ? AND status = 'pending' AND (type = 'models' OR models IS NOT NULL)`).bind(kind).all();
  const busy = new Set();
  for (const q of r.results) for (const o of JSON.parse(q.ops)) { if (o.id) busy.add("i" + o.id); busy.add("k" + o.key); }
  return ops.some((o) => (o.id && busy.has("i" + o.id)) || busy.has("k" + o.key));
}
async function rpApprovers(req, env, u) {                // who can be picked: other approved ADMIN / Extra ADMIN
  const r = await env.DB.prepare("SELECT id, name, role FROM users WHERE role IN ('admin', 'super') AND status = 'approved' AND id <> ? ORDER BY name").bind(u.id).all();
  return json(req, { users: r.results });
}
/* b = {approvers: [user id], note, override: reason}: override (Extra ADMIN only) applies at once, else 1-5 approvers wait */
async function rpRequestNew(req, env, u, b, q) {
  const note = String(b.note || "").trim().slice(0, 500), t = now();
  const over = b.override !== undefined && b.override !== null && b.override !== false;
  let ids = [];
  if (over) {
    if (u.role !== "super") return fail(req, 403, "super_only");
    if (!String(b.override).trim()) return fail(req, 400, "need_reason");
  } else {
    ids = [...new Set((Array.isArray(b.approvers) ? b.approvers : []).map(Number))].filter((x) => x && x !== u.id);
    if (!ids.length || ids.length > RQ_MAX) return fail(req, 400, "bad_approvers");
    const ok = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE role IN ('admin', 'super') AND status = 'approved' AND id IN (${ids.map(() => "?").join(",")})`).bind(...ids).first();
    if (ok.n !== ids.length) return fail(req, 400, "bad_approvers");
  }
  const r = await env.DB.prepare(`INSERT INTO rp_requests (kind, type, family_id, data, models, note, status, override, reason, user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).bind(q.kind, q.type, q.family_id, q.data, q.models || null, note, over ? 1 : 0, over ? String(b.override).trim().slice(0, 500) : "", u.id, t).run();
  const id = r.meta.last_row_id;
  if (over) {
    const e = await rpApply(env, id, u.id);
    if (e) { await env.DB.prepare("DELETE FROM rp_requests WHERE id = ?").bind(id).run(); return fail(req, 409, e); }
    return json(req, { ok: true, id, applied: true });
  }
  await env.DB.batch(ids.map((x) => env.DB.prepare("INSERT INTO rp_reviews (request_id, user_id) VALUES (?, ?)").bind(id, x)));
  return json(req, { ok: true, id, applied: false });
}
async function rpApply(env, id, by) {                    // "" = done, else error code (request stays pending)
  const q = await env.DB.prepare("SELECT * FROM rp_requests WHERE id = ?").bind(id).first();
  const e = q.type === "family" ? await rpApplyFamily(env, q, by) : await rpApplyModels(env, q);
  if (e) return e;
  await env.DB.prepare("UPDATE rp_requests SET status = 'approved', done_by = ?, done_at = ? WHERE id = ?").bind(by, now(), id).run();
  return "";
}
async function rpRequests(req, env, u, url) {            // waiting ones + the last 30 done of this kind
  const k = url.searchParams.get("kind");
  if (!RP_KINDS.includes(k)) return fail(req, 400, "bad_request");
  const r = await env.DB.prepare(`SELECT q.id, q.kind, q.type, q.family_id, f.name AS family_name, q.note, q.status, q.override, q.reason,
       q.user_id, ru.name AS user_name, q.created_at, q.done_at, du.name AS done_by_name,
       CASE WHEN q.type = 'models' THEN q.data ELSE q.models END AS ops, (q.type = 'family' AND q.data <> '') AS graph
     FROM rp_requests q LEFT JOIN rp_families f ON f.id = q.family_id LEFT JOIN users ru ON ru.id = q.user_id LEFT JOIN users du ON du.id = q.done_by
     WHERE q.kind = ? AND (q.status = 'pending' OR q.id IN (SELECT id FROM rp_requests WHERE kind = ? AND status <> 'pending' ORDER BY done_at DESC LIMIT 30))
     ORDER BY q.status = 'pending' DESC, COALESCE(q.done_at, q.created_at) DESC`).bind(k, k).all();
  const ids = r.results.map((q) => q.id);
  const rv = ids.length ? (await env.DB.prepare(`SELECT w.request_id, w.user_id, u.name, w.decision, w.comment, w.at FROM rp_reviews w
     LEFT JOIN users u ON u.id = w.user_id WHERE w.request_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results : [];
  return json(req, { me: u.id, requests: r.results.map((q) => {
    const ops = q.ops ? JSON.parse(q.ops) : null;
    return { ...q, ops: ops && ops.map((o) => ({ op: o.op, key: o.key, name: o.name || (o.old && o.old.name), family_id: o.family_id ?? (o.old && o.old.family_id),
        master: o.master ? (o.master === "delete" ? "delete" : "new") : undefined })),
      reviews: rv.filter((w) => w.request_id === q.id) };
  }) });
}
async function rpMine(req, env, u) {                    // badge on the ADC / PWRs tabs: requests waiting for my answer
  const r = await env.DB.prepare(`SELECT q.kind, COUNT(*) AS n FROM rp_reviews w JOIN rp_requests q ON q.id = w.request_id
     WHERE w.user_id = ? AND w.decision = 'pending' AND q.status = 'pending' GROUP BY q.kind`).bind(u.id).all();
  return json(req, { counts: Object.fromEntries(r.results.map((x) => [x.kind, x.n])) });
}
async function rpRequest(req, env, id) {                 // full data for the review page
  const q = await env.DB.prepare(`SELECT q.*, f.name AS family_name, f.profile AS live, f.version, ru.name AS user_name
     FROM rp_requests q LEFT JOIN rp_families f ON f.id = q.family_id LEFT JOIN users ru ON ru.id = q.user_id WHERE q.id = ?`).bind(id).first();
  if (!q) return fail(req, 404, "not_found");
  const rv = (await env.DB.prepare("SELECT w.user_id, u.name, w.decision, w.comment, w.at FROM rp_reviews w LEFT JOIN users u ON u.id = w.user_id WHERE w.request_id = ?").bind(id).all()).results;
  return json(req, { request: { ...q, data: q.data ? JSON.parse(q.data) : null, models: q.models ? JSON.parse(q.models) : null,
    live: q.live ? JSON.parse(q.live) : null, reviews: rv } });
}
async function rpReview(req, env, u, id) {               // {decision: approve | reject, comment}
  const b = await body(req), d = b.decision === "approve" ? "approved" : b.decision === "reject" ? "rejected" : "";
  const comment = String(b.comment || "").trim().slice(0, 500);
  if (!d) return fail(req, 400, "bad_request");
  if (d === "rejected" && !comment) return fail(req, 400, "need_reason");
  const q = await env.DB.prepare("SELECT status FROM rp_requests WHERE id = ?").bind(id).first();
  if (!q) return fail(req, 404, "not_found");
  if (q.status !== "pending") return fail(req, 409, "not_pending");
  const w = await env.DB.prepare("SELECT decision FROM rp_reviews WHERE request_id = ? AND user_id = ?").bind(id, u.id).first();
  if (!w) return fail(req, 403, "not_reviewer");
  await env.DB.prepare("UPDATE rp_reviews SET decision = ?, comment = ?, at = ? WHERE request_id = ? AND user_id = ?").bind(d, comment, now(), id, u.id).run();
  if (d === "rejected") {
    await env.DB.prepare("UPDATE rp_requests SET status = 'rejected', done_by = ?, done_at = ? WHERE id = ?").bind(u.id, now(), id).run();
    await rpStageDrop(env, await env.DB.prepare("SELECT type, data FROM rp_requests WHERE id = ?").bind(id).first());
    return json(req, { ok: true, status: "rejected" });
  }
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM rp_reviews WHERE request_id = ? AND decision <> 'approved'").bind(id).first();
  if (left.n) return json(req, { ok: true, status: "pending", left: left.n });
  const e = await rpApply(env, id, u.id);
  if (e) {                                               // cannot apply any more (e.g. key taken meanwhile): undo this vote, tell the reviewer
    await env.DB.prepare("UPDATE rp_reviews SET decision = 'pending', at = NULL WHERE request_id = ? AND user_id = ?").bind(id, u.id).run();
    return fail(req, 409, e);
  }
  return json(req, { ok: true, status: "approved" });
}
async function rpRequestCancel(req, env, u, id) {        // the person who sent it, or Extra ADMIN
  const q = await env.DB.prepare("SELECT status, user_id, type, data FROM rp_requests WHERE id = ?").bind(id).first();
  if (!q) return fail(req, 404, "not_found");
  if (q.status !== "pending") return fail(req, 409, "not_pending");
  if (q.user_id !== u.id && u.role !== "super") return fail(req, 403, "not_allowed");
  await env.DB.prepare("UPDATE rp_requests SET status = 'cancelled', done_by = ?, done_at = ? WHERE id = ?").bind(u.id, now(), id).run();
  await rpStageDrop(env, q);
  return json(req, { ok: true });
}
async function rpRequestOverride(req, env, u, id) {      // Extra ADMIN: apply a waiting request now, with a reason
  if (u.role !== "super") return fail(req, 403, "super_only");
  const reason = String((await body(req)).reason || "").trim().slice(0, 500);
  if (!reason) return fail(req, 400, "need_reason");
  const q = await env.DB.prepare("SELECT status FROM rp_requests WHERE id = ?").bind(id).first();
  if (!q) return fail(req, 404, "not_found");
  if (q.status !== "pending") return fail(req, 409, "not_pending");
  await env.DB.prepare("UPDATE rp_requests SET override = 1, reason = ? WHERE id = ?").bind(reason, id).run();
  const e = await rpApply(env, id, u.id);
  if (e) { await env.DB.prepare("UPDATE rp_requests SET override = 0, reason = '' WHERE id = ?").bind(id).run(); return fail(req, 409, e); }
  return json(req, { ok: true });
}
/* a model of these families changed -> minor + 1 (once per family; families never published stay draft) */
async function rpBump(env, u, ids) {
  const t = now();
  for (const id of new Set(ids.filter(Boolean)))
    await env.DB.prepare("UPDATE rp_families SET minor = minor + 1, ver_by = ?, ver_at = ? WHERE id = ? AND version > 0").bind(u.id, t, id).run();
}
/* bundle {families: [{kind, name, profile}], models: [{kind, key, name, family}]} (family = family name)
   import: a family with the same kind + name gets the profile as its draft (Publish to use), a new one is created as draft; models are upserted by kind + key */
/* R1 report files of one kind, each with its zone:
   device file -> role of the user who paired the device (design / rqa / service / admin), uploaded in the tab -> "upload"
   only files that carry the kind: uploaded in the tab, or sent from the device's ADC page (&kind=adc)
   files from the device's Write/Read page stay on the device page only (user 2026-12-02) */
const ZONE_OF = { super: "admin", admin: "admin", design: "design", rqa: "rqa", service: "service" };
const rpGen = async (env) => ((await env.DB.prepare("SELECT v FROM rp_meta WHERE k = 'gen'").first()) || { v: 0 }).v;
const metaBump = (env, k) => env.DB.prepare("INSERT INTO rp_meta (k, v) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET v = v + 1").bind(k).run();
const rpGenBump = (env) => metaBump(env, "gen");
async function rpFiles(req, env, u, url) {
  const kind = url.searchParams.get("kind");
  if (!RP_KINDS.includes(kind)) return fail(req, 400, "bad_request");
  const r = await env.DB.prepare(
    `SELECT f.id, f.name, f.size, f.source, f.device_id, f.created_at, f.rp_kind, f.rp_key, f.rp_gen, d.name AS device_name, pu.role AS pair_role, f.user_id, u.name AS user_name,
            m.name AS model_name
       FROM files f LEFT JOIN devices d ON d.id = f.device_id LEFT JOIN users pu ON pu.id = d.paired_by LEFT JOIN users u ON u.id = f.user_id
       LEFT JOIN rp_models m ON m.kind = ? AND m.key = f.rp_key
      WHERE f.rp_kind = ?
      ORDER BY f.created_at DESC LIMIT 500`).bind(kind, kind).all();
  const gen = await rpGen(env);
  let rows = r.results.map((f) => ({ ...f, zone: f.rp_kind && !f.device_id ? "upload" : ZONE_OF[f.pair_role] || "other" }));
  if (kind === "pwrs") {                                   // PWRs: the key depends on the families / models -> work it out again while unknown,
    const miss = rows.filter((f) => !f.model_name && (f.rp_gen ?? -1) < gen).slice(0, 50);   // once per change of the lists
    const L = miss.length ? await pwrsLayouts(env) : [];
    for (const f of miss) {
      const d = await env.DB.prepare("SELECT data FROM files WHERE id = ?").bind(f.id).first();
      const k = d ? await pwrsKey(env, bytesOf(d.data), L) : "";
      await env.DB.prepare("UPDATE files SET rp_key = ?, rp_gen = ? WHERE id = ?").bind(k, gen, f.id).run(); f.rp_key = k;
      const m = k ? await env.DB.prepare("SELECT name FROM rp_models WHERE kind = 'pwrs' AND key = ?").bind(k).first() : null;
      f.model_name = m ? m.name : null;
    }
  }
  if (u.role === "service") rows = rows.filter((f) => f.zone === "service");
  return json(req, { files: rows.map(({ rp_gen, ...f }) => f), gen });
}
async function rpExport(req, env, url) {
  const k = url.searchParams.get("kind"), only = RP_KINDS.includes(k) ? k : null;
  let fs = (await env.DB.prepare("SELECT id, kind, name, grp, profile, draft FROM rp_families ORDER BY kind, grp, name").all()).results;
  let ms = (await env.DB.prepare("SELECT m.kind, m.key, m.name, f.name AS family, m.overrides FROM rp_models m JOIN rp_families f ON f.id = m.family_id ORDER BY m.kind, m.key").all()).results;
  if (only) { fs = fs.filter((f) => f.kind === only); ms = ms.filter((m) => m.kind === only); }
  return json(req, { format: "epd-report-profiles", version: 1,
    families: fs.map((f) => ({ kind: f.kind, name: f.name, ...(f.grp ? { group: f.grp } : {}), profile: JSON.parse(f.draft || f.profile) })),
    models: ms.map((m) => ({ kind: m.kind, key: m.key, name: m.name, family: m.family, overrides: JSON.parse(m.overrides || "{}") })) });
}
async function rpImport(req, env, u, url) {
  const b = await body(req);
  const k = url.searchParams.get("kind"), only = RP_KINDS.includes(k) ? k : null;     // import in the ADC tab takes ADC entries only
  let fams = Array.isArray(b.families) ? b.families : [], mods = Array.isArray(b.models) ? b.models : [];
  const other = only ? fams.filter((f) => f.kind !== only).length + mods.filter((m) => m.kind !== only).length : 0;
  if (only) { fams = fams.filter((f) => f.kind === only); mods = mods.filter((m) => m.kind === only); }
  if (fams.length > 200 || mods.length > 2000) return fail(req, 400, "too_big");
  const out = { families_new: 0, families_draft: 0, models: 0, same: 0, skipped: [] };
  // R3: model changes go into ONE request (b.approvers / b.note / b.override): check them all before anything is written
  const ops = [];
  // read once (D1 queries per Worker call are limited): models of the kinds in the file with family name + master size, staged files
  const kinds = [...new Set(mods.map((m) => String(m.kind || "")).filter((k) => RP_KINDS.includes(k)))];
  const have = new Map(), stg = new Map();
  for (const kd of kinds) {
    for (const x of (await env.DB.prepare(`SELECT m.id, m.kind, m.key, m.name, m.family_id, m.overrides, f.name AS family,
        (SELECT size FROM rp_masters WHERE model_id = m.id) AS master_size FROM rp_models m JOIN rp_families f ON f.id = m.family_id WHERE m.kind = ?`).bind(kd).all()).results)
      have.set(kd + "/" + x.key, x);
    for (const x of (await env.DB.prepare("SELECT stage, key, size FROM rp_stage WHERE kind = ?").bind(kd).all()).results) stg.set(kd + "/" + x.stage + "/" + x.key, x.size);
  }
  for (const m of mods) {
    const kind = String(m.kind || ""), key = rpKey(kind, m.key), name = String(m.name || "").trim().slice(0, 60), ov = rpJson(m.overrides || {});
    if (!RP_KINDS.includes(kind) || !rpKeyOk(kind, key) || !name || !ov) { out.skipped.push("model " + key); continue; }
    const old = have.get(kind + "/" + key) || null;
    let master = m.master === "delete" ? "delete" : m.master && m.master.stage ? (stg.has(kind + "/" + m.master.stage + "/" + key)
      ? { stage: String(m.master.stage), size: stg.get(kind + "/" + m.master.stage + "/" + key) } : "master_gone") : undefined;
    if (master === "master_gone") { out.skipped.push("model " + key + " (master file missing)"); continue; }
    if (master === "delete" && !(old && old.master_size)) master = undefined;
    if (old && old.name === name && old.family === String(m.family || "") && old.overrides === ov && !master) { out.same++; continue; }
    ops.push({ op: old ? "edit" : "add", id: old ? old.id : undefined, kind, key, name, family: String(m.family || ""), overrides: ov,
      old: old ? { key: old.key, name: old.name, family_id: old.family_id, overrides: old.overrides, master_size: old.master_size } : undefined,
      ...(master ? { master } : {}) });
  }
  if (ops.length) {
    const over = b.override !== undefined && b.override !== null && b.override !== false;
    if (!over && !(Array.isArray(b.approvers) && b.approvers.length)) return fail(req, 400, "bad_approvers");
    if (await rpModelsLocked(env, only || ops[0].kind, ops)) return fail(req, 409, "model_locked");
  }
  // families: existing / locked read once, writes in batches (D1 queries per Worker call are limited)
  const exF = new Map((await env.DB.prepare("SELECT id, kind, name FROM rp_families").all()).results.map((f) => [f.kind + "/" + f.name, f.id]));
  const lockF = new Set((await env.DB.prepare("SELECT family_id FROM rp_requests WHERE type = 'family' AND status = 'pending'").all()).results.map((x) => x.family_id));
  const fst = [], t0 = now();
  for (const f of fams) {
    const kind = String(f.kind || ""), name = String(f.name || "").trim().slice(0, 40), prof = rpJson(f.profile || {});
    if (!RP_KINDS.includes(kind) || !name || !prof) { out.skipped.push("family " + name); continue; }
    const ex = exF.get(kind + "/" + name);
    if (ex && lockF.has(ex)) { out.skipped.push("family " + name + " (waiting for approval)"); continue; }
    if (ex) { fst.push(env.DB.prepare("UPDATE rp_families SET draft = ?, updated_by = ?, updated_at = ?" + (f.group !== undefined ? ", grp = ?" : "") + " WHERE id = ?")
      .bind(...[prof, u.id, t0], ...(f.group !== undefined ? [rpGrp(f.group)] : []), ex)); out.families_draft++; }
    else { fst.push(env.DB.prepare("INSERT INTO rp_families (kind, name, grp, profile, draft, version, updated_by, updated_at) VALUES (?, ?, ?, '{}', ?, 0, ?, ?)").bind(kind, name, rpGrp(f.group), prof, u.id, t0)); out.families_new++; }
  }
  for (let i = 0; i < fst.length; i += 100) await env.DB.batch(fst.slice(i, i + 100));
  const famId = new Map((await env.DB.prepare("SELECT id, kind, name FROM rp_families").all()).results.map((f) => [f.kind + "/" + f.name, f.id]));
  for (const o of ops) {                                    // family name -> id (families above exist now)
    const fid = famId.get(o.kind + "/" + o.family);
    if (!fid) { out.skipped.push("model " + o.key + " (no family " + o.family + ")"); o.skip = true; continue; }
    o.family_id = fid; delete o.family;
  }
  const keep = ops.filter((o) => !o.skip);
  if (keep.length) {
    const kinds = [...new Set(keep.map((o) => o.kind))];
    for (const kd of kinds) {                               // one request per kind (an import without ?kind= may hold both)
      const part = keep.filter((o) => o.kind === kd);
      const res = await rpRequestNew(req, env, u, b, { kind: kd, type: "models", family_id: null, data: JSON.stringify(part) });
      if (!res.ok) return res;
      const j = await res.clone().json();
      out.models += part.length; out.request = j.id; out.applied = j.applied;
    }
  }
  return json(req, { ok: true, ...out, other_kind: other });
}

// ---------- routes: devices (web) ----------
async function listDevices(req, env, u) {
  const r = await env.DB.prepare(
    `SELECT d.id, d.name, d.fw, d.hw, d.paired_at, d.last_seen, u.name AS paired_by_name, u.email AS paired_by_email,
            (SELECT COUNT(*) FROM jobs j WHERE j.device_id = d.id AND j.status = 'pending') AS pending
       FROM devices d LEFT JOIN users u ON u.id = d.paired_by ${u.role === "service" ? `WHERE d.id IN (${SVC_DEVS})` : ""}
      ORDER BY d.name, d.id`).all();
  const t = now();
  return json(req, { now: t, devices: r.results.map((d) => ({ ...d, online: t - d.last_seen <= ONLINE_S })) });
}
async function pairClaim(req, env, u) {
  const code = String((await body(req)).code || "").replace(/\D/g, "");
  if (code.length !== 6) return fail(req, 400, "bad_code");
  const p = await env.DB.prepare("SELECT * FROM pair_codes WHERE code = ? AND expires >= ?").bind(code, now()).first();
  if (!p) return fail(req, 404, "code_not_found");
  const old = await env.DB.prepare("SELECT name FROM devices WHERE id = ?").bind(p.device_id).first();
  const name = old ? old.name : p.device_id.replace("EEPROM-PROGRAMMER-", "Programmer ").slice(0, 40);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO devices (id, name, token_hash, fw, paired_by, paired_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, fw = excluded.fw,
         paired_by = excluded.paired_by, paired_at = excluded.paired_at, last_seen = excluded.last_seen`)
      .bind(p.device_id, name, p.secret_hash, p.fw, u.id, now(), now()),
    env.DB.prepare("DELETE FROM pair_codes WHERE device_id = ? OR expires < ?").bind(p.device_id, now()),
  ]);
  return json(req, { ok: true, id: p.device_id, name });
}
async function renameDevice(req, env, id) {
  const name = String((await body(req)).name || "").trim().slice(0, 40);
  if (!name) return fail(req, 400, "empty_name");
  await env.DB.prepare("UPDATE devices SET name = ? WHERE id = ?").bind(name, id).run();
  return json(req, { ok: true });
}
async function unpairDevice(req, env, id) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(id),
    env.DB.prepare("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE device_id = ? AND status = 'pending'").bind(now(), id),
  ]);
  return json(req, { ok: true });
}

// ---------- routes: files + jobs (web) ----------
async function listFiles(req, env, u) {
  const r = await env.DB.prepare(
    `SELECT f.id, f.name, f.size, f.preset, f.sum, f.sum_ok, f.source, f.device_id, f.created_at, f.rp_kind, f.user_id, u.name AS user_name, d.name AS device_name
       FROM files f LEFT JOIN users u ON u.id = f.user_id LEFT JOIN devices d ON d.id = f.device_id
      ${u.role === "service" ? `WHERE f.device_id IN (${SVC_DEVS})` : ""}
      ORDER BY f.created_at DESC LIMIT 300`).all();
  return json(req, { files: r.results });
}
async function readBytes(req) {
  const buf = new Uint8Array(await req.arrayBuffer());
  return buf.length && buf.length <= FILE_MAX ? buf : null;
}
async function uploadFile(req, env, u, url) {
  const data = await readBytes(req);
  if (!data) return fail(req, 400, "bad_size");
  const name = cleanName(url.searchParams.get("name"));
  const preset = presetFor(url.searchParams.get("preset"), name, data.length);
  // W4: saved from the editor = stays with the device of the file it was edited from (none = computer file)
  const from = Number(url.searchParams.get("from") || 0);
  const src = from ? await env.DB.prepare("SELECT device_id FROM files WHERE id = ?").bind(from).first() : null;
  const dev = src && src.device_id ? src.device_id : null;
  const c = sumOf(data, preset);
  const kind = RP_KINDS.includes(url.searchParams.get("kind")) && !dev ? url.searchParams.get("kind") : "";   // R1: uploaded in the ADC / PWRs tab
  const r = await env.DB.prepare("INSERT INTO files (name, size, data, preset, sum, sum_ok, source, device_id, user_id, created_at, rp_kind, rp_key) VALUES (?, ?, ?, ?, ?, ?, 'web', ?, ?, ?, ?, ?)")
    .bind(name, data.length, data, preset, c.sum, c.ok, dev, u.id, now(), kind, await rpKeyOf(env, kind, data)).run();
  return json(req, { ok: true, id: r.meta.last_row_id, name, preset, device_id: dev, rp_kind: kind });
}
async function fileBytes(req, env, id, u) {
  const f = await env.DB.prepare("SELECT name, data FROM files WHERE id = ?" +
    (u && u.role === "service" ? ` AND device_id IN (${SVC_DEVS})` : "")).bind(id).first();
  if (!f) return fail(req, 404, "not_found");
  return new Response(bytesOf(f.data), { headers: {
    ...cors(req), "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${f.name}"`, "X-File-Name": f.name,
    "Access-Control-Expose-Headers": "X-File-Name",
  } });
}
async function deleteFile(req, env, id) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM files WHERE id = ?").bind(id),
    env.DB.prepare("UPDATE jobs SET status = 'cancelled', note = 'file deleted', updated_at = ? WHERE file_id = ? AND status = 'pending'").bind(now(), id),
  ]);
  return json(req, { ok: true });
}
async function listJobs(req, env, u) {
  const r = await env.DB.prepare(
    `SELECT j.id, j.device_id, j.kind, j.file_id, j.status, j.note, j.created_at, j.updated_at,
            COALESCE(f.name, NULLIF(j.file_name, '')) AS file_name, (f.id IS NULL) AS file_gone, f.size AS file_size, f.preset AS file_preset, f.sum AS file_sum, f.sum_ok AS file_sum_ok, d.name AS device_name, u.name AS user_name
       FROM jobs j LEFT JOIN files f ON f.id = j.file_id LEFT JOIN devices d ON d.id = j.device_id
       LEFT JOIN users u ON u.id = j.user_id ${u.role === "service" ? `WHERE j.device_id IN (${SVC_DEVS})` : ""}
      ORDER BY j.id DESC LIMIT 100`).all();
  return json(req, { jobs: r.results });
}
async function createJob(req, env, u) {
  const b = await body(req);
  const dev = await env.DB.prepare("SELECT id FROM devices WHERE id = ?").bind(String(b.device_id || "")).first();
  const f = await env.DB.prepare("SELECT id, name, preset FROM files WHERE id = ?").bind(Number(b.file_id)).first();
  if (!dev || !f) return fail(req, 404, "not_found");
  const kind = b.kind === "master" ? "master" : "file";
  if (kind === "master" && !f.preset) return fail(req, 400, "no_preset");     // device must know size + SUM address
  const r = await env.DB.prepare(
    "INSERT INTO jobs (device_id, kind, file_id, file_name, status, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)")
    .bind(dev.id, kind, f.id, f.name, u.id, now(), now()).run();
  return json(req, { ok: true, id: r.meta.last_row_id });
}
async function resendJob(req, env, id) {        // rejected / cancelled -> pending again (device asks again)
  const r = await env.DB.prepare(
    `UPDATE jobs SET status = 'pending', note = '', updated_at = ? WHERE id = ? AND status IN ('rejected', 'cancelled')
       AND EXISTS (SELECT 1 FROM files f WHERE f.id = jobs.file_id) AND EXISTS (SELECT 1 FROM devices d WHERE d.id = jobs.device_id)`)
    .bind(now(), id).run();
  return r.meta.changes ? json(req, { ok: true }) : fail(req, 409, "cannot_resend");
}
async function cancelJob(req, env, id) {
  await env.DB.prepare("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'").bind(now(), id).run();
  return json(req, { ok: true });
}

// ---------- routes: device ----------
async function devPairStart(req, env) {
  const b = await body(req);
  const id = String(b.id || "");
  const secret = String(b.secret || "");
  if (!/^EEPROM-PROGRAMMER-[0-9A-F]{12}$/.test(id) || !/^[0-9a-f]{32,64}$/.test(secret)) return fail(req, 400, "bad_request");
  const t = now();
  await env.DB.prepare("DELETE FROM pair_codes WHERE device_id = ? OR expires < ?").bind(id, t).run();
  for (let i = 0; i < 5; i++) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
    const code = String(n).padStart(6, "0");
    try {
      await env.DB.prepare("INSERT INTO pair_codes (code, device_id, secret_hash, fw, expires) VALUES (?, ?, ?, ?, ?)")
        .bind(code, id, await sha256hex(secret), String(b.fw || "").slice(0, 20), t + PAIR_TTL_S).run();
      return json(req, { code, expires: PAIR_TTL_S });
    } catch { /* code taken, try another */ }
  }
  return fail(req, 503, "busy");
}
async function devPairCheck(req, env) {
  const d = await devAuth(req, env);
  if (d) return json(req, { paired: true, name: d.name });
  const c = devCred(req);
  const p = c && await env.DB.prepare("SELECT code FROM pair_codes WHERE device_id = ? AND expires >= ?").bind(c.id, now()).first();
  return json(req, { paired: false, waiting: !!p });
}
async function devPoll(req, env, d, url) {
  const t = now();
  if (t - d.last_seen >= SEEN_EVERY)
    await env.DB.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").bind(t, d.id).run();
  const fw = String(url.searchParams.get("fw") || "").slice(0, 20);     // device flashed with new firmware: write only when it differs
  if (fw && fw !== d.fw) await env.DB.prepare("UPDATE devices SET fw = ? WHERE id = ?").bind(fw, d.id).run();
  const hw = String(url.searchParams.get("hw") || "").slice(0, 32);     // hardware (V1 / V2 boards can't share firmware)
  if (hw && hw !== (d.hw || "")) await env.DB.prepare("UPDATE devices SET hw = ? WHERE id = ?").bind(hw, d.id).run();
  if ((fw && fw !== d.fw) || (hw && hw !== (d.hw || "")) || t - d.last_seen > ONLINE_S) await metaBump(env, "data");   // came online / new firmware: open pages reload
  // (going offline is no event: the web works it out from last_seen itself)
  const j = await env.DB.prepare(
    `SELECT j.id, j.kind, j.file_id, f.name, f.size, f.preset FROM jobs j JOIN files f ON f.id = j.file_id
      WHERE j.device_id = ? AND j.status = 'pending' ORDER BY j.id LIMIT 1`).bind(d.id).first();
  return json(req, { name: d.name, job: j ? { id: j.id, kind: j.kind, file: j.file_id, fname: j.name, size: j.size, preset: j.preset } : null });
}
async function devFile(req, env, d, id) {
  const ok = await env.DB.prepare("SELECT 1 FROM jobs WHERE device_id = ? AND file_id = ? AND status = 'pending'").bind(d.id, id).first();
  return ok ? fileBytes(req, env, id) : fail(req, 404, "not_found");
}
async function devJob(req, env, d, id) {
  const b = await body(req);
  const st = b.result === "accepted" ? "accepted" : "rejected";
  await env.DB.prepare("UPDATE jobs SET status = ?, note = ?, updated_at = ? WHERE id = ? AND device_id = ? AND status = 'pending'")
    .bind(st, String(b.note || "").slice(0, 80), now(), id, d.id).run();
  return json(req, { ok: true });
}
async function devUpload(req, env, d, url) {
  const data = await readBytes(req);
  if (!data) return fail(req, 400, "bad_size");
  const name = cleanName(url.searchParams.get("name"));
  const preset = presetFor(url.searchParams.get("preset"), name, data.length);
  const c = sumOf(data, preset);
  const k = url.searchParams.get("kind");
  const kind = k === "adc" || k === "pwrs" ? k : "";                 // ADC page on the device = always in the ADC tab
  const r = await env.DB.prepare("INSERT INTO files (name, size, data, preset, sum, sum_ok, source, device_id, created_at, rp_key, rp_kind) VALUES (?, ?, ?, ?, ?, ?, 'device', ?, ?, ?, ?)")
    .bind(name, data.length, data, preset, c.sum, c.ok, d.id, now(), await rpKeyOf(env, kind, data), kind).run();
  return json(req, { ok: true, id: r.meta.last_row_id });
}

// report profiles (R1): every role reads (needed to draw a report), super / admin change
/* (2026-12-09) PWRs WRITE from the device: it sends what it read from the chip, the Worker finds the model the same way
   the PWRs tab does (checksum + drawing no. of every PWRs layout), the device then downloads the master of that model
   and writes only 0..SUM+1 (settings + checksum), keeping the board's traceability and log. Unknown model = no write */
const RP_LIVE_F = "CASE WHEN f.version > 0 THEN f.profile ELSE COALESCE(f.draft, f.profile) END";
async function devPwrsIdentify(req, env, d) {
  const data = await readBytes(req);
  if (!data) return fail(req, 400, "bad_size");
  const c = pwrsRead(data, await pwrsLayouts(env));
  for (const x of c) {
    const m = await env.DB.prepare(
      `SELECT m.id, m.key, m.name, f.name AS software, f.grp, json_extract(${RP_LIVE_F}, '$.size') AS size,
              json_extract(${RP_LIVE_F}, '$.ident.sum') AS sum, x.size AS msize
         FROM rp_models m JOIN rp_families f ON f.id = m.family_id LEFT JOIN rp_masters x ON x.model_id = m.id
        WHERE m.kind = 'pwrs' AND m.key >= ? AND m.key < ? LIMIT 1`).bind(x.num, x.num + "~").first();
    if (!m) continue;
    const out = { key: m.key, chip_key: x.key, name: m.name, software: m.software, series: m.grp || "", size: Number(m.size) || 0, sum: hexN(m.sum) };
    if (!m.msize) return json(req, { ...out, error: "no_master" }, 404);
    if (!out.size || !Number.isInteger(out.sum)) return json(req, { ...out, error: "no_layout" }, 404);
    return json(req, { ...out, master: true });
  }
  return json(req, { error: "unknown_model", chip_key: c.length && c.fits === 1 ? c[0].key : "" }, 404);
}
async function devPwrsMaster(req, env, key) {
  const x = await env.DB.prepare(`SELECT x.data FROM rp_models m JOIN rp_masters x ON x.model_id = m.id
     WHERE m.kind = 'pwrs' AND m.key = ?`).bind(key).first();
  if (!x) return fail(req, 404, "no_master");
  return new Response(bytesOf(x.data), { headers: { ...cors(req), "Content-Type": "application/octet-stream" } });
}
async function devPwrsResult(req, env, d) {
  const b = await body(req);
  const key = String(b.key || "").trim().toUpperCase().slice(0, 20);
  if (!key) return fail(req, 400, "bad_request");
  const m = await env.DB.prepare("SELECT name FROM rp_models WHERE kind = 'pwrs' AND key = ?").bind(key).first();
  await env.DB.prepare("INSERT INTO pwrs_writes (device_id, key, model_name, ok, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(d.id, key, m ? m.name : "", b.ok ? 1 : 0, String(b.note || "").slice(0, 120), now()).run();
  return json(req, { ok: true });
}
async function listPwrsWrites(req, env, u, id) {
  if (u.role === "service" && !(await env.DB.prepare(`SELECT 1 FROM devices WHERE id = ? AND id IN (${SVC_DEVS})`).bind(id).first()))
    return fail(req, 404, "not_found");
  const r = await env.DB.prepare("SELECT key, model_name, ok, note, created_at FROM pwrs_writes WHERE device_id = ? ORDER BY created_at DESC LIMIT 100").bind(id).all();
  return json(req, { writes: r.results });
}

async function rpRoute(req, env, u, url, p, M) {
  let m;
  if (p === "/api/rp/families" && M === "GET") return rpFamilies(req, env);
  if (p === "/api/rp/models" && M === "GET") return rpModels(req, env, u);
  if (p === "/api/rp/files" && M === "GET") return rpFiles(req, env, u, url);
  if ((m = p.match(/^\/api\/rp\/families\/(\d+)$/)) && M === "GET") return rpFamily(req, env, Number(m[1]));
  if (!canManage(u)) return fail(req, 403, "admin_only");
  if (p === "/api/rp/export" && M === "GET") return rpExport(req, env, url);
  if (p === "/api/rp/stage" && M === "POST") return rpStage(req, env, u, url);
  if (p === "/api/rp/wipe" && M === "POST") return rpWipe(req, env, u, url);
  if ((m = p.match(/^\/api\/rp\/masters\/(\d+)$/)) && M === "GET") return rpMasterGet(req, env, Number(m[1]));
  if ((m = p.match(/^\/api\/rp\/stage\/([\w-]+)\/([A-Za-z0-9]+)$/)) && M === "GET") return rpStageGet(req, env, m[1], m[2]);
  if (p === "/api/rp/import" && M === "POST") return rpImport(req, env, u, url);
  if (p === "/api/rp/families" && M === "POST") return rpFamilyCreate(req, env, u);
  if ((m = p.match(/^\/api\/rp\/families\/(\d+)$/))) {
    if (M === "PUT") return rpFamilySave(req, env, u, Number(m[1]));
    if (M === "DELETE") return rpFamilyDelete(req, env, Number(m[1]));
  }
  if ((m = p.match(/^\/api\/rp\/families\/(\d+)\/publish$/)) && M === "POST") return rpPublish(req, env, u, Number(m[1]));
  if ((m = p.match(/^\/api\/rp\/families\/(\d+)\/versions$/)) && M === "GET") return rpVersions(req, env, Number(m[1]));
  if ((m = p.match(/^\/api\/rp\/families\/(\d+)\/revert$/)) && M === "POST") return rpRevert(req, env, u, Number(m[1]));
  if (p === "/api/rp/models" && M === "POST") return rpModelSave(req, env, u, 0);
  if ((m = p.match(/^\/api\/rp\/drafts\/(\d+)$/)) && M === "DELETE") return rpDraftUndo(req, env, u, Number(m[1]));
  if (p === "/api/rp/approvers" && M === "GET") return rpApprovers(req, env, u);
  if (p === "/api/rp/requests/mine" && M === "GET") return rpMine(req, env, u);
  if (p === "/api/rp/requests" && M === "GET") return rpRequests(req, env, u, url);
  if ((m = p.match(/^\/api\/rp\/requests\/(\d+)$/)) && M === "GET") return rpRequest(req, env, Number(m[1]));
  if ((m = p.match(/^\/api\/rp\/requests\/(\d+)\/(review|cancel|override)$/)) && M === "POST")
    return (m[2] === "review" ? rpReview : m[2] === "cancel" ? rpRequestCancel : rpRequestOverride)(req, env, u, Number(m[1]));
  if ((m = p.match(/^\/api\/rp\/models\/(\d+)$/))) {
    if (M === "PUT") return rpModelSave(req, env, u, Number(m[1]));
    if (M === "DELETE") return rpModelDelete(req, env, u, Number(m[1]));
  }
  return fail(req, 404, "no_route");
}

// ---------- router ----------
/* "data" counter (2026-12-08, D1 free tier): +1 after every change (web or device; not login, pairing codes or polls).
   Open pages ask GET /api/sync every 10 s (reads only the counters) and reload their lists only when it moved */
const NO_BUMP = new Set(["/api/login", "/api/register", "/api/password", "/dev/pair/start", "/dev/pair/check", "/dev/poll", "/dev/pwrs/identify",
  "/api/rp/stage"]);                                     // staged master files change nothing others see until the request is sent
async function route(req, env) {
  const res = await route0(req, env);
  if (req.method !== "GET" && res.status < 300 && !NO_BUMP.has(new URL(req.url).pathname.replace(/\/+$/, ""))) await metaBump(env, "data");
  return res;
}
async function syncState(req, env) {                // token signature only (no users row): counters are not secret
  const m = (req.headers.get("Authorization") || "").match(/^Bearer (\d+)\.(\d+)\.([\w-]+)$/);
  if (!m || Number(m[2]) < now() || !same(await hmac(env, `${m[1]}.${m[2]}`), m[3])) return fail(req, 401, "login");
  const r = (await env.DB.prepare("SELECT k, v FROM rp_meta WHERE k IN ('data', 'gen')").all()).results;
  const o = { data: 0, gen: 0, now: now() };
  for (const x of r) o[x.k] = x.v;
  return json(req, o);
}
/* usage bar on the web (2026-12-08): today's (UTC day, resets 07:00 Thai time) account-wide free-plan use from the
   Cloudflare GraphQL Analytics API - no D1 rows. Needs secrets CF_API_TOKEN (Account Analytics: Read) + CF_ACCOUNT_ID.
   Kept 5 min per Worker instance (Cloudflare itself lags a few minutes) */
const USAGE_MAX = { read: 5000000, write: 100000, req: 100000,    // free plan per day
  store: 500 * 1000 * 1000, storeAll: 5 * 1000 * 1000 * 1000 };    // D1 free plan: 500 MB per database, 5 GB per account (not daily)
const USAGE_TTL = 300;
let usageCache = null;
/* D1 storage (2026-12-09): newest size of each database of the account in the last 2 days. Own query: if it fails,
   the 3 daily bars still show and the Storage bar is left out (no store field) */
async function d1Storage(env) {
  try {
    const p = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST",
      headers: { Authorization: "Bearer " + env.CF_API_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ variables: { a: env.CF_ACCOUNT_ID, p }, query: `query ($a: string!, $p: Date!) { viewer { accounts(filter: { accountTag: $a }) {
        d1StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $p }, orderBy: [date_DESC]) { max { databaseSizeBytes } dimensions { date databaseId } } } } }` }) });
    const g = await r.json();
    const rows = g && g.data && g.data.viewer && g.data.viewer.accounts && g.data.viewer.accounts[0] && g.data.viewer.accounts[0].d1StorageAdaptiveGroups;
    if (!rows) return {};
    const size = {};                                     // databaseId -> newest size
    for (const x of rows) {
      const id = (x.dimensions || {}).databaseId, d = (x.dimensions || {}).date, v = Number((x.max || {}).databaseSizeBytes || 0);
      if (id && (!size[id] || d > size[id].d || (d === size[id].d && v > size[id].v))) size[id] = { d, v };
    }
    const sizes = Object.values(size).map((x) => x.v);
    if (!sizes.length) return {};
    return { store: Math.max(...sizes), storeAll: sizes.reduce((n, v) => n + v, 0), dbs: sizes.length };
  } catch { return {}; }
}
async function usageState(req, env) {
  const m = (req.headers.get("Authorization") || "").match(/^Bearer (\d+)\.(\d+)\.([\w-]+)$/);
  if (!m || Number(m[2]) < now() || !same(await hmac(env, `${m[1]}.${m[2]}`), m[3])) return fail(req, 401, "login");
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return json(req, { ok: false, reason: "not_set" });
  const t = now();
  if (!usageCache || t - usageCache.at >= (usageCache.ok ? USAGE_TTL : 60)) {
    const d = new Date(), day = d.toISOString().slice(0, 10);
    const reset = Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) / 1000);
    const query = `query ($a: string!, $d: Date!, $s: Time!, $e: Time!) { viewer { accounts(filter: { accountTag: $a }) {
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date: $d }) { sum { rowsRead rowsWritten } }
      workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $s, datetime_lt: $e }) { sum { requests } } } } }`;
    try {
      const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST",
        headers: { Authorization: "Bearer " + env.CF_API_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables: { a: env.CF_ACCOUNT_ID, d: day, s: day + "T00:00:00Z", e: new Date(reset * 1000).toISOString() } }) });
      const g = await r.json();
      const acc = g && g.data && g.data.viewer && g.data.viewer.accounts && g.data.viewer.accounts[0];
      if (!acc) throw new Error((g && g.errors && g.errors[0] && g.errors[0].message) || "HTTP " + r.status);
      const add = (rows, k) => (rows || []).reduce((n, x) => n + Number((x.sum || {})[k] || 0), 0);
      usageCache = { ok: true, at: t, reset, max: USAGE_MAX, ...(await d1Storage(env)),
        read: add(acc.d1AnalyticsAdaptiveGroups, "rowsRead"), write: add(acc.d1AnalyticsAdaptiveGroups, "rowsWritten"),
        req: add(acc.workersInvocationsAdaptive, "requests") };
    } catch (e) { usageCache = { ok: false, at: t, reason: "api", error: String(e && e.message || e).slice(0, 200) }; }
  }
  return json(req, usageCache);
}
async function route0(req, env) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "");
    const M = req.method;
    let m;
    {
      if (p === "" || p === "/") return json(req, { service: "eeprom-programmer-device", ok: true });
      if (p === "/api/usage" && M === "GET") return usageState(req, env);   // before ensureSchema: must work when D1 is over its daily limit
      await ensureSchema(env);

      // device side
      if (p.startsWith("/dev/")) {
        if (p === "/dev/pair/start" && M === "POST") return devPairStart(req, env);
        if (p === "/dev/pair/check" && M === "GET") return devPairCheck(req, env);
        const d = await devAuth(req, env);
        if (!d) return fail(req, 401, "unpaired");
        if (p === "/dev/poll" && M === "GET") return devPoll(req, env, d, url);
        if (p === "/dev/unpair" && M === "POST") return unpairDevice(req, env, d.id);
        if (p === "/dev/files" && M === "POST") return devUpload(req, env, d, url);
        if ((m = p.match(/^\/dev\/files\/(\d+)$/)) && M === "GET") return devFile(req, env, d, Number(m[1]));
        if ((m = p.match(/^\/dev\/jobs\/(\d+)$/)) && M === "POST") return devJob(req, env, d, Number(m[1]));
        if (p === "/dev/pwrs/identify" && M === "POST") return devPwrsIdentify(req, env, d);
        if ((m = p.match(/^\/dev\/pwrs\/master\/([A-Z0-9]+)$/)) && M === "GET") return devPwrsMaster(req, env, m[1]);
        if (p === "/dev/pwrs/result" && M === "POST") return devPwrsResult(req, env, d);
        return fail(req, 404, "no_route");
      }

      // web side
      if (p === "/api/sync" && M === "GET") return syncState(req, env);
      if (p === "/api/register" && M === "POST") return register(req, env);
      if (p === "/api/login" && M === "POST") return login(req, env);
      if (p === "/api/forgot" && M === "POST") return forgot(req, env);
      const u = await webUser(req, env);
      if (!u) return fail(req, 401, "login");
      if (p === "/api/me" && M === "GET") return json(req, { user: u });
      if (p === "/api/me" && M === "POST") return changeName(req, env, u);
      if (p === "/api/password" && M === "POST") return changePass(req, env, u);

      // reads: every role (service sees only its own area, filtered inside)
      if (p === "/api/devices" && M === "GET") return listDevices(req, env, u);
      if (p === "/api/devices/pair" && M === "POST") return pairClaim(req, env, u);
      if (p === "/api/files" && M === "GET") return listFiles(req, env, u);
      if ((m = p.match(/^\/api\/files\/(\d+)$/)) && M === "GET") return fileBytes(req, env, Number(m[1]), u);
      if (p === "/api/jobs" && M === "GET") return listJobs(req, env, u);
      if ((m = p.match(/^\/api\/devices\/([A-Z0-9-]+)\/pwrs$/)) && M === "GET") return listPwrsWrites(req, env, u, m[1]);

      // report profiles (R1): every role reads (needed to draw a report), super / admin change
      if (p.startsWith("/api/rp/")) {
        const res = await rpRoute(req, env, u, url, p, M);
        if (M !== "GET" && res.status < 300) await rpGenBump(env);      // something in the lists may have changed
        return res;
      }

      // changes: not for service (read only)
      if (u.role === "service" && /^\/api\/(devices|files|jobs)(\/|$)/.test(p)) return fail(req, 403, "read_only");
      if ((m = p.match(/^\/api\/devices\/([A-Z0-9-]+)$/))) {
        if (M === "POST") return renameDevice(req, env, m[1]);
        if (M === "DELETE") return unpairDevice(req, env, m[1]);
      }

      if (p === "/api/files" && M === "POST") return uploadFile(req, env, u, url);
      if ((m = p.match(/^\/api\/files\/(\d+)$/)) && M === "DELETE") return deleteFile(req, env, Number(m[1]));

      if (p === "/api/jobs" && M === "POST") return createJob(req, env, u);
      if ((m = p.match(/^\/api\/jobs\/(\d+)\/resend$/)) && M === "POST") return resendJob(req, env, Number(m[1]));
      if ((m = p.match(/^\/api\/jobs\/(\d+)$/)) && M === "DELETE") return cancelJob(req, env, Number(m[1]));

      if (p.startsWith("/api/admin/")) {
        if (!canManage(u)) return fail(req, 403, "admin_only");
        if (p === "/api/admin/users" && M === "GET") return adminUsers(req, env, u);
        if ((m = p.match(/^\/api\/admin\/users\/(\d+)$/))) {
          if (M === "POST") return adminSet(req, env, u, Number(m[1]));
          if (M === "DELETE") return adminDelete(req, env, u, Number(m[1]));
        }
        if ((m = p.match(/^\/api\/admin\/users\/(\d+)\/reset$/)) && M === "POST") return adminReset(req, env, u, Number(m[1]));
      }
      return fail(req, 404, "no_route");
    }
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    try {
      return await route(req, env);
    } catch (e) {
      return fail(req, 500, "server_error: " + (e && e.message ? e.message : e));
    }
  },
};

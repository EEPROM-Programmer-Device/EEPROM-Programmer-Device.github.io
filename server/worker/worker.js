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
//   GET  /api/me                                  GET  /dev/poll        -> {name, job|null}
//   POST /api/password {old,new}                  GET  /dev/files/:id   -> bytes (only for its pending job)
//   GET  /api/devices                             POST /dev/jobs/:id {result: accepted|rejected, note}
//   POST /api/devices/pair {code}                 POST /dev/files?name=x.bin  (body = bytes)
//   POST /api/devices/:id {name}                  POST /dev/unpair
//                                                 (POST /dev/files also takes &preset=)
//   DELETE /api/devices/:id
//   GET  /api/files   POST /api/files?name=x.bin&preset=16k%2016A (bytes)   GET/DELETE /api/files/:id
//   GET  /api/jobs    POST /api/jobs {device_id,file_id,kind: file|master}  POST /api/jobs/:id/resend   DELETE /api/jobs/:id
//   (W3) files.preset = EEPROM preset name ("16k 16A"); job kind "master" = device loads it as Master (M) on its EEPROM page
//   (W4) POST /api/files?...&from=<file id>: a file edited on the web keeps the device_id of the file it came from
//        (files.device_id NULL = computer file); jobs.file_name keeps the name after the file is deleted
//   GET  /api/admin/users (super / admin only)
//   POST /api/admin/users/:id {status?, role?}   DELETE /api/admin/users/:id   (super / admin, lower roles only)

const ALLOWED_ORIGINS = [
  "https://eeprom-programmer-device.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];
const SESSION_S  = 7 * 24 * 3600;   // login lasts 7 days
const PAIR_TTL_S = 600;             // pairing code valid 10 min
const ONLINE_S   = 40;              // device polls every 10 s; seen within 40 s = online
const SEEN_EVERY = 30;              // write last_seen at most every 30 s (saves D1 writes)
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
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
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
  const old = await env.DB.prepare("SELECT id, data, preset FROM files WHERE sum IS NULL LIMIT 200").all();
  for (const f of old.results) {                                                                 // files from before W5
    const c = sumOf(bytesOf(f.data), f.preset);
    await env.DB.prepare("UPDATE files SET sum = ?, sum_ok = ? WHERE id = ?").bind(c.sum, c.ok, f.id).run();
  }
  // roles (2026-12-02): old "user" -> design, ADMIN_EMAIL -> super, any other super -> admin (only one Extra ADMIN)
  await env.DB.prepare("UPDATE users SET role = 'design' WHERE role = 'user'").run();
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE role = 'super' AND email <> ?").bind(superEmail(env)).run();
  if (superEmail(env)) await env.DB.prepare("UPDATE users SET role = 'super' WHERE email = ?").bind(superEmail(env)).run();
  schemaOk = true;
}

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

// ---------- sessions (signed token, no D1 write) ----------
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
  const r = await env.DB.prepare("SELECT id, email, name, role, status, created_at FROM users " +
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
  if (b.role) await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(b.role, id).run();
  if (b.status) await env.DB.prepare("UPDATE users SET status = ? WHERE id = ?").bind(b.status, id).run();
  return json(req, { ok: true });
}
async function adminDelete(req, env, u, id) {
  const { err } = await targetFor(req, env, u, id);
  if (err) return err;
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
  return json(req, { ok: true });
}

// ---------- routes: devices (web) ----------
async function listDevices(req, env, u) {
  const r = await env.DB.prepare(
    `SELECT d.id, d.name, d.fw, d.paired_at, d.last_seen, u.name AS paired_by_name, u.email AS paired_by_email,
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
    `SELECT f.id, f.name, f.size, f.preset, f.sum, f.sum_ok, f.source, f.device_id, f.created_at, u.name AS user_name, d.name AS device_name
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
  const r = await env.DB.prepare("INSERT INTO files (name, size, data, preset, sum, sum_ok, source, device_id, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 'web', ?, ?, ?)")
    .bind(name, data.length, data, preset, c.sum, c.ok, dev, u.id, now()).run();
  return json(req, { ok: true, id: r.meta.last_row_id, name, preset, device_id: dev });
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
async function devPoll(req, env, d) {
  const t = now();
  if (t - d.last_seen >= SEEN_EVERY)
    await env.DB.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").bind(t, d.id).run();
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
  const r = await env.DB.prepare("INSERT INTO files (name, size, data, preset, sum, sum_ok, source, device_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 'device', ?, ?)")
    .bind(name, data.length, data, preset, c.sum, c.ok, d.id, now()).run();
  return json(req, { ok: true, id: r.meta.last_row_id });
}

// ---------- router ----------
async function route(req, env) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "");
    const M = req.method;
    let m;
    {
      if (p === "" || p === "/") return json(req, { service: "eeprom-programmer-device", ok: true });
      await ensureSchema(env);

      // device side
      if (p.startsWith("/dev/")) {
        if (p === "/dev/pair/start" && M === "POST") return devPairStart(req, env);
        if (p === "/dev/pair/check" && M === "GET") return devPairCheck(req, env);
        const d = await devAuth(req, env);
        if (!d) return fail(req, 401, "unpaired");
        if (p === "/dev/poll" && M === "GET") return devPoll(req, env, d);
        if (p === "/dev/unpair" && M === "POST") return unpairDevice(req, env, d.id);
        if (p === "/dev/files" && M === "POST") return devUpload(req, env, d, url);
        if ((m = p.match(/^\/dev\/files\/(\d+)$/)) && M === "GET") return devFile(req, env, d, Number(m[1]));
        if ((m = p.match(/^\/dev\/jobs\/(\d+)$/)) && M === "POST") return devJob(req, env, d, Number(m[1]));
        return fail(req, 404, "no_route");
      }

      // web side
      if (p === "/api/register" && M === "POST") return register(req, env);
      if (p === "/api/login" && M === "POST") return login(req, env);
      const u = await webUser(req, env);
      if (!u) return fail(req, 401, "login");
      if (p === "/api/me" && M === "GET") return json(req, { user: u });
      if (p === "/api/password" && M === "POST") return changePass(req, env, u);

      // reads: every role (service sees only its own area, filtered inside)
      if (p === "/api/devices" && M === "GET") return listDevices(req, env, u);
      if (p === "/api/devices/pair" && M === "POST") return pairClaim(req, env, u);
      if (p === "/api/files" && M === "GET") return listFiles(req, env, u);
      if ((m = p.match(/^\/api\/files\/(\d+)$/)) && M === "GET") return fileBytes(req, env, Number(m[1]), u);
      if (p === "/api/jobs" && M === "GET") return listJobs(req, env, u);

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

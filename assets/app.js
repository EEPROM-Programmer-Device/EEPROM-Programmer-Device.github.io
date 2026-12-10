// EEPROM Programmer Device — web app (talks to server/worker/worker.js)
"use strict";

const API = String((window.EPD_CONFIG && window.EPD_CONFIG.API_URL) || "").replace(/\/+$/, "");
const APP_VER = "Release Version " + String((window.EPD_CONFIG && window.EPD_CONFIG.APP_VERSION) || "");   // one place: config.js
document.querySelectorAll("[data-appver]").forEach((el) => { el.textContent = APP_VER; });
const K_TOKEN = "epd_token", K_USER = "epd_user";     // own keys: never shared with other sites' storage
const REFRESH_MS = 10000;
const IDLE_MS = 300000, IDLE_REFRESH_MS = 60000;   // no mouse / key / touch for 5 min = sync every 60 s (saves Worker requests)
const ONLINE_S = 150;                              // same as ONLINE_S in worker.js
let lastInput = Date.now(), lastSync = 0;
["pointerdown", "pointermove", "keydown", "wheel", "touchstart"].forEach((e) => document.addEventListener(e, () => {
  const was = Date.now() - lastInput >= IDLE_MS;
  lastInput = Date.now();
  if (was && timer && !document.hidden && !$("#dlg").open) refresh();   // back from idle: catch up now
}, { passive: true, capture: true }));
const syncDue = () => Date.now() - lastInput < IDLE_MS || Date.now() - lastSync >= IDLE_REFRESH_MS - 500;
const FILE_MAX = 32768;
// same list and order as kPresets[] in the firmware (eeprom.c) and PRESETS in worker.js: [name, kbit, SUM address (0 = none)]
const PRESETS = [
  ["16k 16A", 16, 0x16A], ["32k 16A", 32, 0x16A], ["16k 2E2", 16, 0x2E2], ["32k 2E2", 32, 0x2E2],
  ["32k 362", 32, 0x362], ["32k 3FE", 32, 0x3FE], ["64k 4FE", 64, 0x4FE],
  ["8k", 8, 0], ["16k", 16, 0], ["32k", 32, 0], ["64k", 64, 0], ["128k", 128, 0], ["256k", 256, 0],
];
const presetOf = (name) => PRESETS.find((p) => p[0] === name);
// roles (the Worker checks every action again; this only hides what a role cannot use)
const ROLE = { super: ["Extra ADMIN", "green"], admin: ["ADMIN", "cyan"], design: ["Design", "violet"], rqa: ["RQA", "violet"], service: ["Service", "grey"] };
const RANK = { super: 5, admin: 4, design: 2, rqa: 2, service: 1 };
const roleName = (r) => (ROLE[r] || [r])[0];
const rolePill = (r) => `<span class="pill ${(ROLE[r] || [0, "grey"])[1]}">${esc(roleName(r))}</span>`;
const canEdit = () => !!me && me.role !== "service";              // service = read only
const canManage = () => !!me && (me.role === "super" || me.role === "admin");
/* Preset split into 2 table cells: address (chip) size "16 kbit" and checksum address "16A"
   size: from the file length / checksum address: "none" = preset without SUM, "-" = preset not known */
function presetCells(f) {
  const p = presetOf(f.preset);
  const n = f.size || 0, kbit = n % 128 ? 0 : n / 128;   // always from the file length (bytes x 8 / 1024), like the checksum comes from the file
  const sz = kbit ? `${kbit} kbit` : "-";
  const ck = !p ? `<span class="muted">-</span>` : p[2] ? `<span class="mono">${hex(p[2], 3)}</span>` : `<span class="muted">none</span>`;
  return `<td class="c" data-l="Address size"><span class="small">${sz}</span></td><td class="c" data-l="Address checksum"><span class="small">${ck}</span></td>`;
}
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, "0");
/* checksum cell (W5): "AB10h" = SUM bytes stored in the file, red when they do not match the calculated SUM,
   "-" = preset has no SUM (or unknown), "" from the Worker = not worked out yet */
function sumCell(sum, ok) {
  if (!sum) return `<span class="small muted">-</span>`;
  return ok ? `<span class="sumv">${esc(sum)}h</span>`
    : `<span class="sumv bad" title="Stored SUM does not match the data">${esc(sum)}h ✗</span>`;
}

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function store(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } }
function load(k) { try { return localStorage.getItem(k); } catch { return null; } }

let token = load(K_TOKEN);
let me = null;
try { me = JSON.parse(load(K_USER) || "null"); } catch { me = null; }
let view = "";
let timer = 0;
let devices = [];

// ---------- folding sections: <h3 class="fold-h" data-fold="key"><button class="fold-btn"> + <div class="fold-body" data-fold-body="key">
// state kept per browser (localStorage "epd_fold"), all open by default
const FOLD = (() => { try { return JSON.parse(localStorage.getItem("epd_fold") || "{}"); } catch { return {}; } })();
function foldApply(key) {
  const shut = !!FOLD[key];
  document.querySelectorAll(`[data-fold-body="${key}"]`).forEach((el) => { el.hidden = shut; });
  document.querySelectorAll(`[data-fold="${key}"] .fold-btn`).forEach((b) => { b.setAttribute("aria-expanded", String(!shut)); b.querySelector(".fold-ic").textContent = shut ? "▸" : "▾"; });
}
document.querySelectorAll("[data-fold]").forEach((h) => foldApply(h.dataset.fold));
document.addEventListener("click", (e) => {
  const b = e.target.closest(".fold-btn"); if (!b) return;
  const key = b.closest("[data-fold]").dataset.fold;
  FOLD[key] = !FOLD[key]; if (!FOLD[key]) delete FOLD[key];
  try { localStorage.setItem("epd_fold", JSON.stringify(FOLD)); } catch { /* private mode: still works for this visit */ }
  foldApply(key);
});

// ---------- API ----------
class ApiError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }

async function api(path, { method = "GET", json, raw, blob } = {}) {
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  let body;
  if (json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
  else if (raw !== undefined) { headers["Content-Type"] = "application/octet-stream"; body = raw; }
  let res;
  try { res = await fetch(API + path, { method, headers, body }); }
  catch { throw new ApiError(0, "network"); }
  if (res.status === 401 && token && path !== "/api/password") { signOut(); throw new ApiError(401, "login"); }
  if (blob && res.ok) return { blob: await res.blob(), name: res.headers.get("X-File-Name") };
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new ApiError(res.status, data.error || "http_" + res.status);
  return data;
}

const ERR = {
  network: "Cannot reach the server. Check the internet connection (or API_URL in config.js).",
  wrong_login: "Email or password is not correct.",
  pending: "Your account is waiting for admin approval.",
  rejected: "Your account was not approved. Contact the admin.",
  email_taken: "This email already has an account.",
  bad_email: "Please type a valid email.",
  short_password: "Password needs at least 8 characters.",
  wrong_password: "Current password is not correct.",
  bad_code: "The code has 6 digits.",
  code_not_found: "Code not found or expired. Press Pair on the device again.",
  bad_size: "File must be 1 byte to 32 KB.",
  cannot_resend: "Cannot send again (file or device is gone).",
  not_yourself: "You cannot change your own account here.",
  admin_only: "Admins only.",
  not_allowed: "Your role cannot change this account.",
  read_only: "Your role (Service) can only look, not change.",
  key_taken: "This model key already exists.",
  bad_family: "Pick a family of the same kind.",
  family_in_use: "Models still use this family. Move or delete them first.",
  name_taken: "This name is already used.",
  changed: "Someone else saved this in the meantime. Open it again.",
  no_preset: "This file has no preset yet. Open it in Edit, pick the preset and save it first.",
  not_found: "File not found (deleted?).",
  locked: "A Publish request of this family is waiting for approval: the draft is locked. Cancel the request to change it.",
  model_locked: "A change of this model is already waiting for approval.",
  bad_approvers: "Pick 1–5 other ADMIN / Extra ADMIN to approve.",
  need_reason: "Write a reason first.",
  super_only: "Only the Extra ADMIN can do this.",
  not_reviewer: "You are not one of the approvers of this request.",
  not_pending: "This request is already finished.",
  empty_name: "Type a name.",
  master_gone: "The new master file is no longer on the server (over 30 days or removed). Upload it again.",
  requests_waiting: "Requests of this kind are still waiting. Finish or cancel them first.",
  no_change: "Nothing changed.",
};
const errText = (e) => ERR[e.code] || (e.code ? "Error: " + e.code : String(e));

// ---------- small UI helpers ----------
function msg(el, text, kind = "") { el.textContent = text; el.className = "msg" + (kind ? " " + kind : ""); }

/* upload box (Upload Cloud + ADC / PWRs tabs): pick or drop one or more .bin files.
   Drop = uploads at once / Choose = press Upload. Files go one by one; empty or > 32 KB files are skipped.
   path(file) = API path for that file, done(results) after the last one (results = [{file, r}] of uploaded files). */
function uploadBox(form, input, label, text, m, path, done) {
  input.multiple = true;
  const bad = (f) => f.size === 0 || f.size > FILE_MAX;
  let busy = false;
  const show = () => {
    const fs = [...input.files], n = fs.reduce((a, f) => a + f.size, 0);
    label.textContent = !fs.length ? text : fs.length === 1 ? `${fs[0].name} · ${size(fs[0].size)}` : `${fs.length} files · ${size(n)}`;
    const skip = fs.filter(bad);
    msg(m, skip.length ? (fs.length === 1 ? ERR.bad_size : `${skip.length} file(s) will be skipped (empty or over 32 KB).`) : "", "err");
  };
  async function run(list) {
    const fs = [...list];
    if (busy) return;
    if (!fs.length) return msg(m, "Choose a file first.", "err");
    const go = fs.filter((f) => !bad(f)), skip = fs.filter(bad), failed = [], ok = [];
    if (!go.length) return msg(m, fs.length === 1 ? ERR.bad_size : "No file to upload (empty or over 32 KB).", "err");
    busy = true; form.classList.add("busy");
    for (let i = 0; i < go.length; i++) {
      msg(m, go.length > 1 ? `Uploading ${i + 1} / ${go.length}…` : "Uploading…");
      try { ok.push({ file: go[i], r: await api(path(go[i]), { method: "POST", raw: await go[i].arrayBuffer() }) }); }
      catch (e) { failed.push(`${go[i].name} (${errText(e)})`); }
    }
    busy = false; form.classList.remove("busy");
    form.reset(); label.textContent = text;
    const parts = [];
    if (skip.length) parts.push(`skipped ${skip.length}: ${skip.map((f) => f.name).join(", ")} (empty or over 32 KB)`);
    if (failed.length) parts.push(`failed ${failed.length}: ${failed.join(", ")}`);
    msg(m, (ok.length === 1 && !parts.length ? "Uploaded as " + ok[0].r.name : `Uploaded ${ok.length}`) + (parts.length ? " · " + parts.join(" · ") : ""),
      parts.length ? "err" : "ok");
    if (ok.length) done(ok, parts.length > 0);
  }
  input.addEventListener("change", show);
  form.addEventListener("submit", (ev) => { ev.preventDefault(); run(input.files); });
  // drag and drop anywhere on the box
  let depth = 0;
  form.addEventListener("dragenter", (ev) => { ev.preventDefault(); depth++; form.classList.add("over"); });
  form.addEventListener("dragover", (ev) => { ev.preventDefault(); ev.dataTransfer.dropEffect = "copy"; });
  form.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; form.classList.remove("over"); } });
  form.addEventListener("drop", (ev) => { ev.preventDefault(); depth = 0; form.classList.remove("over"); run(ev.dataTransfer.files); });
}
// a file dropped next to a box must not make the browser open it (leaving the app)
window.addEventListener("dragover", (ev) => ev.preventDefault());
window.addEventListener("drop", (ev) => ev.preventDefault());
let toastT = 0;
function toast(text, err = false) {
  const t = $("#toast");
  t.textContent = text; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3200);
}
function ago(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return s + " s ago";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  return new Date(ts * 1000).toLocaleDateString("en-GB");
}
const when = (ts) => new Date(ts * 1000).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const size = (n) => (n >= 1024 ? (n / 1024).toFixed(n % 1024 ? 1 : 0) + " KB" : n + " B");

/* dialog: resolves true (OK) / false. bodyHtml may hold inputs; onOk(form) can return an error text to keep it open */
function ask(title, bodyHtml, { ok = "OK", danger = false, onOk, cancel = true } = {}) {
  const dlg = $("#dlg");
  $("#dlg-title").textContent = title;
  $("#dlg-body").innerHTML = bodyHtml;
  const okBtn = $("#dlg-ok");
  okBtn.textContent = ok;
  okBtn.className = "btn " + (danger ? "danger fill" : "primary");
  $("#dlg-cancel").hidden = !cancel;
  return new Promise((resolve) => {
    const form = $("#dlg-form");
    const submit = async (ev) => {
      if (ev.submitter && ev.submitter.value !== "ok") return;
      if (onOk) {
        ev.preventDefault();
        okBtn.disabled = true;
        const err = await onOk(form);
        okBtn.disabled = false;
        if (err) { const m = $("#dlg-msg"); if (m) msg(m, err, "err"); return; }
        dlg.close("ok");
      }
    };
    form.addEventListener("submit", submit);
    dlg.addEventListener("close", () => { form.removeEventListener("submit", submit); resolve(dlg.returnValue === "ok"); }, { once: true });
    dlg.returnValue = "";
    dlg.showModal();
    const first = $("#dlg-body input");
    if (first) first.focus();
  });
}

// ---------- auth ----------
function showAuth(tab = "login") {
  stopTimer();
  $("#app").hidden = true;
  $("#auth").hidden = false;
  document.querySelectorAll("[data-auth]").forEach((b) => b.classList.toggle("on", b.dataset.auth === tab));
  $("#f-login").hidden = tab !== "login";
  $("#f-register").hidden = tab !== "register";
  $("#f-forgot").hidden = tab !== "forgot";
  if (tab === "forgot" && $("#f-login").email.value) $("#f-forgot").email.value = $("#f-login").email.value;
}
document.querySelectorAll("[data-auth]").forEach((b) => b.addEventListener("click", () => { showAuth(b.dataset.auth); msg($("#auth-msg"), ""); }));

$("#f-login").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target, m = $("#auth-msg");
  msg(m, "Signing in…");
  try {
    const r = await api("/api/login", { method: "POST", json: { email: f.email.value, password: f.password.value } });
    token = r.token; me = r.user;
    store(K_TOKEN, token); store(K_USER, JSON.stringify(me));
    f.password.value = ""; msg(m, "");
    showApp();
  } catch (e) { msg(m, errText(e), e.code === "pending" ? "warn" : "err"); }
});

/* forgotten password (2026-12-09): the new password waits until an ADMIN approves it in the Admin tab (no email on this site) */
$("#f-forgot").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target, m = $("#auth-msg");
  if (f.password.value !== f.password2.value) { msg(m, "The two new passwords are not the same.", "err"); return; }
  msg(m, "Sending…");
  try {
    await api("/api/forgot", { method: "POST", json: { email: f.email.value, password: f.password.value } });
    const email = f.email.value;
    f.reset();
    showAuth("login");
    $("#f-login").email.value = email;
    msg(m, "Request sent. Ask an ADMIN to approve it in the Admin tab, then sign in with the new password. Until then the old password still works.", "warn");
  } catch (e) { msg(m, errText(e), "err"); }
});

$("#f-register").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target, m = $("#auth-msg");
  msg(m, "Creating account…");
  try {
    const r = await api("/api/register", { method: "POST", json: { name: f.name.value, email: f.email.value, password: f.password.value } });
    const email = f.email.value;
    f.reset();
    showAuth("login");
    $("#f-login").email.value = email;
    msg(m, r.status === "approved" ? "Admin account created. Sign in now." : "Account created. You can sign in after an admin approves it.",
      r.status === "approved" ? "ok" : "warn");
  } catch (e) { msg(m, errText(e), "err"); }
});

function signOut() {
  token = null; me = null;
  clearInterval(usageTimer); $("#usage").hidden = true;
  store(K_TOKEN, null); store(K_USER, null);
  showAuth("login");
}
$("#btn-out").addEventListener("click", signOut);

/* (2026-12-09) change my name: shown everywhere the web says who did something (paired by, added by, approvals) */
$("#btn-name").addEventListener("click", () => ask("Change name",
  `<label class="form">Name<input name="nm" maxlength="60" required value="${esc(me.name || "")}" autocomplete="name"></label>
   <p class="hint">Email stays the same: ${esc(me.email)}</p><p id="dlg-msg" class="msg"></p>`,
  { ok: "Save", onOk: async (f) => {
    try {
      const r = await api("/api/me", { method: "POST", json: { name: f.nm.value } });
      me.name = r.name; store(K_USER, JSON.stringify(me)); roleUi(); toast("Name changed"); return "";
    } catch (e) { return errText(e); }
  } }));

$("#btn-pass").addEventListener("click", () => ask("Change password",
  `<label class="form">Current password<input name="old" type="password" autocomplete="current-password" required></label>
   <label class="form">New password <span class="hint">at least 8 characters</span><input name="nw" type="password" autocomplete="new-password" minlength="8" required></label>
   <p id="dlg-msg" class="msg"></p>`,
  { ok: "Change", onOk: async (f) => {
    try { await api("/api/password", { method: "POST", json: { old: f.old.value, new: f.nw.value } }); toast("Password changed"); return ""; }
    catch (e) { return errText(e); }
  } }));

// ---------- app frame + routing ----------
function showApp() {
  $("#auth").hidden = true;
  $("#app").hidden = false;
  roleUi();
  route();
  startUsage();
  api("/api/me").then((r) => {                         // role may have changed since last sign-in
    const was = me.role;
    me = r.user; store(K_USER, JSON.stringify(me));
    roleUi();
    if (was !== me.role) route();
  }).catch(() => {});
}
function roleUi() {
  $("#me-name").innerHTML = `<span class="me-n">${esc(me.name || me.email)}</span><span class="me-role">${esc(roleName(me.role))}</span>`;   // role under the name
  $("#nav-admin").hidden = !canManage();                // Admin tab: Extra ADMIN / ADMIN only
  $("#nav-settings").hidden = !canManage();             // ADC / PWRs settings tab (2026-12-09)
  $("#nav-files").hidden = !canEdit();                  // service: no Upload Cloud
  document.body.classList.toggle("ro", !canEdit());
}

function route() {
  if (!token) return showAuth();
  if (!feLeave()) return;                                // family editor: unsaved changes (famedit.js)
  let v = (location.hash || "#devices").slice(1);
  const em = v.match(/^edit-(\d+)$/);
  const dm = v.match(/^device-([A-Z0-9-]+)$/);
  const rm = v.match(/^report-(\d+)$/);
  const fm = v.match(/^family-(\d+)$/);
  if (fm && canManage()) v = "fam";
  else if (em) v = "edit";
  else if (rm) v = "report";
  else if (dm) { v = "device"; devId = dm[1]; }
  else if (v === "adc" || v === "pwrs") { RP.kind = v; v = "rpt"; }
  else if (/^settings(-adc|-pwrs)?$/.test(v) && canManage()) { RP.kind = v !== "settings" ? v.slice(9) : RP.kind || "adc"; v = "rset"; }   // (2026-12-09) own tab
  else if (!["devices", "files", "admin"].includes(v) || (v === "admin" && !canManage())) v = "devices";
  if ((v === "files" || v === "edit") && !canEdit()) v = "devices";   // service: read only
  view = v;
  document.querySelectorAll(".view").forEach((s) => (s.hidden = s.id !== "v-" + v));
  setTab(v === "device" ? "devices" : v === "rset" || v === "fam" ? "settings" : v === "report" || v === "rpt" ? RP.kind || "adc" : v === "edit" ? (ed && ed.dev ? "devices" : "files") : v);
  stopTimer();
  SYNC.key = "";                                          // (re)opened view: load it now
  if (v === "edit") { openEditor(Number(em[1])); return; }
  if (v === "report") { openReport(Number(rm[1])); return; }   // report: no auto refresh        // editor: no auto refresh (it would reset typing)
  if (v === "fam") { openFamily(Number(fm[1])); return; }   // family editor: no auto refresh (it would reset typing)
  refresh();
  if (v !== "admin") timer = setInterval(() => { if (!document.hidden && !$("#dlg").open && syncDue()) refresh(); }, REFRESH_MS);
}
function setTab(t) { document.querySelectorAll(".tabs a").forEach((a) => a.classList.toggle("on", a.dataset.view === t)); }
function stopTimer() { clearInterval(timer); timer = 0; }
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => { if (!document.hidden && token && !$("#app").hidden) refresh(); });

/* usage bar (every role): today's free-plan use of the Cloudflare account, every 5 min while the page is shown.
   /api/usage reads Cloudflare Analytics, not D1. Not set up on the Worker = no bar */
const USAGE_MS = 300000;
let usageTimer = 0, usageAt = 0;
async function loadUsage() {
  const el = $("#usage");
  if (!token || document.hidden) return;
  usageAt = Date.now();
  let u;
  try { u = await api("/api/usage"); }
  catch (e) { el.hidden = false; el.innerHTML = '<span class="rs">usage: not available</span>'; el.title = String(e.message || e.code || e); return; }
  if (!u.ok) { el.hidden = false; el.innerHTML = `<span class="rs">usage: ${u.reason === "not_set" ? "not set up" : "not available"}</span>`;
    el.title = u.reason === "not_set" ? "Worker secrets CF_API_TOKEN / CF_ACCOUNT_ID are missing (server/worker/SETUP.md)" : u.error || ""; return; }
  const n = (v) => Number(v).toLocaleString("en-US");
  const bar = (k, name, what) => {
    const pc = Math.min(100, (u[k] / u.max[k]) * 100), cls = pc >= 90 ? " bad" : pc >= 70 ? " warn" : "";
    return `<div class="u${cls}" title="${what}: ${n(u[k])} / ${n(u.max[k])} today (${pc.toFixed(1)}%)"><b>${name}<em>${pc < 1 && u[k] ? "<1" : Math.round(pc)}%</em></b><div class="bar"><i style="width:${pc.toFixed(1)}%"></i></div></div>`;
  };
  const rs = new Date(u.reset * 1000), hh = (v) => String(v).padStart(2, "0");
  el.innerHTML = bar("read", "Database read", "Database rows read") + bar("write", "Database write", "Database rows written") + bar("req", "Requests", "Worker requests") + storeBar(u) +
    `<span class="rs" title="Free plan, whole Cloudflare account. Updated ${hh(new Date(u.at * 1000).getHours())}:${hh(new Date(u.at * 1000).getMinutes())} (Cloudflare counts a few minutes late)">resets ${hh(rs.getHours())}:${hh(rs.getMinutes())}</span>`;
  el.hidden = false;
  usageWarn(u);
}
/* storage (2026-12-09): size of the biggest D1 database (all .bin files live there) against the free 500 MB per database.
   Not daily: it only grows when files are added. Tooltip = all D1 databases of the account against 5 GB */
const mb = (v) => (v >= 1e9 ? (v / 1e9).toFixed(2) + " GB" : (v / 1e6).toFixed(v >= 1e8 ? 0 : 1) + " MB");
function storeBar(u) {
  if (u.store === undefined) return "";
  const pc = Math.min(100, (u.store / u.max.store) * 100), cls = pc >= 90 ? " bad" : pc >= 70 ? " warn" : "";
  return `<div class="u${cls}" title="Database storage (not daily): biggest database ${mb(u.store)} / ${mb(u.max.store)} (${pc.toFixed(1)}%). All ${u.dbs} database${u.dbs === 1 ? "" : "s"} of the account: ${mb(u.storeAll)} / ${mb(u.max.storeAll)}"><b>Storage<em>${mb(u.store)}</em></b><div class="bar"><i style="width:${pc.toFixed(1)}%"></i></div></div>`;
}
/* popup once per level (80 %, 95 %) per limit per Cloudflare day, per browser (localStorage epd_uwarn) */
function usageWarn(u) {
  const day = String(u.reset), names = { read: "Database rows read", write: "Database rows written", req: "Worker requests" };
  let seen; try { seen = JSON.parse(localStorage.getItem("epd_uwarn") || "{}"); } catch { seen = {}; }
  if (seen.day !== day) seen = { day };
  const hit = [];
  for (const k of ["read", "write", "req"]) {
    const pc = (u[k] / u.max[k]) * 100, lv = pc >= 95 ? 95 : pc >= 80 ? 80 : 0;
    if (lv && (seen[k] || 0) < lv) hit.push([k, lv, pc]);
  }
  if (!hit.length || $("#dlg").open) return;             // a dialog is open: warn on the next check
  for (const [k, lv] of hit) seen[k] = lv;
  try { localStorage.setItem("epd_uwarn", JSON.stringify(seen)); } catch { /* private mode: may warn again */ }
  const rs = new Date(u.reset * 1000), hh = (v) => String(v).padStart(2, "0");
  ask("Free plan almost used today", `<p>${hit.map(([k, , pc]) => `<b>${names[k]}</b>: ${Math.round(pc)}% (${Number(u[k]).toLocaleString("en-US")} / ${Number(u.max[k]).toLocaleString("en-US")})`).join("<br>")}</p>
    <p class="small">At 100% the web and the devices stop working until the reset at <b>${hh(rs.getHours())}:${hh(rs.getMinutes())}</b>.
    Close pages you are not using (an open page asks the server every 10 s).</p>`, { ok: "OK", cancel: false });
}
function startUsage() {
  clearInterval(usageTimer);
  loadUsage();
  usageTimer = setInterval(loadUsage, USAGE_MS);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && token && Date.now() - usageAt >= USAGE_MS) loadUsage(); });

/* D1 free tier (rows read / day): every 10 s ask only GET /api/sync (2 rows: change counters), reload the page's lists
   only when something changed (Worker "data" +1 on every change, "gen" = report models / requests), the view changed,
   or a device shown online has gone quiet (going offline is no event on the server: worked out here from last_seen) */
const SYNC = { data: -1, gen: -1, key: "", off: 0 };
const srvNow = () => Date.now() / 1000 + SYNC.off;
const devQuiet = () => (view === "devices" || view === "device") &&
  (devices || []).some((d) => d.online && srvNow() - d.last_seen > ONLINE_S);
async function refresh() {
  if (view === "edit") return;
  lastSync = Date.now();
  try {
    const s = await api("/api/sync");
    SYNC.off = s.now - Date.now() / 1000;
    const key = view + "|" + (view === "device" ? devId : view === "rpt" || view === "rset" ? RP.kind : "");
    const genCh = s.gen !== SYNC.gen;
    if (s.data !== SYNC.data || key !== SYNC.key || devQuiet()) {
      SYNC.data = s.data; SYNC.gen = s.gen; SYNC.key = key;
      try {
        if (view === "devices") await loadDevices();
        else if (view === "device") await loadDevice();
        else if (view === "files") await loadFiles();
        else if (view === "admin") await loadUsers();
        else if (view === "rpt" || view === "rset") await loadRpt();
      } catch (e) { SYNC.data = -1; throw e; }                          // load again next time
    }
    SYNC.gen = s.gen;
    if (genCh && view !== "rset" && typeof rqBadges === "function") rqBadges();   // R3: approvals waiting for me (loadRpt does it itself)
  } catch (e) { if (e.code !== "login") toast(errText(e), true); }
}

// ---------- devices ----------
// W4: Devices = cards; each opens its own page (#device-<ID>) with only that device's files and sends.
// Upload Cloud page (#files) = files uploaded from a computer (files.device_id empty).
let files = [], jobs = [];
let devId = "";                                  // device shown on the device page
const JOB = {
  pending:   ["amber", "waiting for device"],
  accepted:  ["green", "accepted"],
  rejected:  ["red", "rejected on device"],
  cancelled: ["grey", "cancelled"],
};
const devLabel = (id) => String(id || "").replace("EEPROM-PROGRAMMER-", "Programmer ");
const devName = (id) => { const d = devices.find((x) => x.id === id); return d ? d.name : devLabel(id); };

async function loadDevices() {
  const [dr, fr] = await Promise.all([api("/api/devices"), api("/api/files")]);
  devices = dr.devices; files = fr.files;
  const count = (id) => files.filter((f) => f.device_id === id && !f.rp_kind).length;   // ADC / PWRs logs live in their tab
  // unpaired devices whose files are still here: shown so their files can still be opened
  const gone = [...new Set(files.filter((f) => f.device_id && !devices.some((d) => d.id === f.device_id)).map((f) => f.device_id))];
  const el = $("#dev-list");
  if (!devices.length && !gone.length) { el.innerHTML = `<div class="panel empty">No device paired yet.</div>`; return; }
  const nf = (n) => n ? `${n} file${n > 1 ? "s" : ""}` : "none";
  el.innerHTML = devices.map((d) => `
    <article class="panel dev">
      <div class="dev-top">
        <h3 title="${esc(d.name)}"><a href="#device-${esc(d.id)}">${esc(d.name)}</a></h3>
        <span class="state${d.online ? " on" : ""}">${d.online ? "online" : "offline"}</span>
      </div>
      <div class="dev-id">${esc(d.id)}</div>
      <dl class="kv">
        <dt>Last seen</dt><dd>${esc(ago(d.last_seen))}</dd>
        <dt>Device</dt><dd>${esc(d.hw || "-")}</dd>
        <dt>Firmware</dt><dd>${esc(d.fw || "-")}</dd>
        <dt>Files</dt><dd>${nf(count(d.id))}</dd>
        <dt>Waiting</dt><dd>${d.pending ? `<span class="pill amber">${d.pending} file${d.pending > 1 ? "s" : ""} to accept</span>` : "nothing"}</dd>
      </dl>
      <div class="dev-btns">
        <a class="btn sm primary" href="#device-${esc(d.id)}">Open</a>${canEdit() ? `
        <button class="btn sm" data-rename="${esc(d.id)}" type="button">Rename</button>
        <button class="btn sm danger" data-unpair="${esc(d.id)}" type="button">Unpair</button>` : ""}
      </div>
    </article>`).join("") + gone.map((id) => `
    <article class="panel dev gone">
      <div class="dev-top">
        <h3><a href="#device-${esc(id)}">${esc(devLabel(id))}</a></h3>
        <span class="state">not paired</span>
      </div>
      <div class="dev-id">${esc(id)}</div>
      <dl class="kv"><dt>Files</dt><dd>${nf(count(id))}</dd></dl>
      <div class="dev-btns"><a class="btn sm" href="#device-${esc(id)}">Open</a></div>
    </article>`).join("");
}

function devRename(d) {
  ask("Rename device", `<label class="form">Name<input name="nm" maxlength="40" value="${esc(d.name)}" required></label><p id="dlg-msg" class="msg"></p>`,
    { ok: "Save", onOk: async (f) => {
      try { await api("/api/devices/" + d.id, { method: "POST", json: { name: f.nm.value } }); refresh(); return ""; }
      catch (e) { return errText(e); }
    } });
}
async function devUnpair(d) {
  const yes = await ask("Unpair device?", `<p><b>${esc(d.name)}</b><br><span class="mono">${esc(d.id)}</span></p>
    <p class="muted">The device stops getting work. Files waiting for it are cancelled. Its files stay on this site. Pair it again with a new code.</p>`,
    { ok: "Unpair", danger: true });
  if (!yes) return;
  try { await api("/api/devices/" + d.id, { method: "DELETE" }); toast("Unpaired " + d.name); refresh(); }
  catch (e) { toast(errText(e), true); }
}

$("#dev-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const d = devices.find((x) => x.id === (b.dataset.rename || b.dataset.unpair));
  if (!d) return;
  if (b.dataset.rename) devRename(d); else devUnpair(d);
});

$("#f-pair").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target, m = $("#pair-msg");
  msg(m, "Pairing…");
  try {
    const r = await api("/api/devices/pair", { method: "POST", json: { code: f.code.value } });
    f.reset();
    msg(m, `Paired ${r.name}. The device shows "Paired" within a few seconds.`, "ok");
    refresh();
  } catch (e) { msg(m, errText(e), "err"); }
});
$("#f-pair").code.addEventListener("input", (ev) => { ev.target.value = ev.target.value.replace(/\D/g, "").slice(0, 6); });

// ---------- one device (W4) ----------
async function loadDevice() {
  const [dr, fr, jr, pw] = await Promise.all([api("/api/devices"), api("/api/files"), api("/api/jobs"),
    api("/api/devices/" + encodeURIComponent(devId) + "/pwrs").catch(() => ({ writes: [] }))]);
  devices = dr.devices; files = fr.files; jobs = jr.jobs;
  $("#dv-pwrs").innerHTML = pw.writes.length ? pw.writes.map((w) => `<tr>
      <td class="mono">${esc(w.key)}</td><td>${esc(w.model_name || "-")}</td>
      <td class="c"><span class="pill ${w.ok ? "green" : "red"}">${w.ok ? "written" : "failed"}</span></td>
      <td class="small">${esc(w.note || "")}</td><td class="c small">${esc(when(w.created_at))}</td></tr>`).join("")
    : `<tr><td colspan="5" class="empty">No PWRs written by this device yet.</td></tr>`;
  const d = devices.find((x) => x.id === devId);
  $("#dv-name").textContent = d ? d.name : devLabel(devId);
  const st = $("#dv-state");
  st.textContent = d ? (d.online ? "online" : "offline") : "not paired";
  st.className = "state" + (d && d.online ? " on" : "");
  $("#dv-id").textContent = devId;
  $("#dv-kv").innerHTML = d ? `
      <dt>Last seen</dt><dd>${esc(ago(d.last_seen))}</dd>
      <dt>Device</dt><dd>${esc(d.hw || "-")}${d.hw ? "" : ' <span class="small muted">(old firmware)</span>'}</dd>
      <dt>Firmware</dt><dd>${esc(d.fw || "-")}</dd>
      <dt>Paired by</dt><dd>${esc(d.paired_by_name || d.paired_by_email || "-")} · ${esc(when(d.paired_at))}</dd>
      <dt>Waiting</dt><dd>${d.pending ? `<span class="pill amber">${d.pending} file${d.pending > 1 ? "s" : ""} to accept</span>` : "nothing"}</dd>`
    : `<dt>Status</dt><dd>Not paired. Its files are kept here. Pair it again (Devices → Pair) to send files to it.</dd>`;
  $("#dv-btns").innerHTML = d && canEdit() ? `
      <button class="btn primary" data-dv="send" type="button">Send an uploaded file</button>
      <button class="btn" data-dv="rename" type="button">Rename</button>
      <button class="btn danger" data-dv="unpair" type="button">Unpair</button>` : "";
  $("#dv-files").innerHTML = fileRows(files.filter((f) => f.device_id === devId && !f.rp_kind), "device");   // ADC page logs -> ADC tab only
  const dj = jobs.filter((j) => j.device_id === devId);
  $("#dv-jobs").innerHTML = dj.length ? dj.map((j) => {
    const [c, t] = JOB[j.status] || ["grey", j.status];
    const again = (j.status === "rejected" || j.status === "cancelled") && !j.file_gone;
    return `<tr>
      <td class="name">${esc(j.file_name || "(file)")}${j.kind === "master" ? ' <span class="pill violet">as Master</span>' : ""}${j.file_gone ? ' <span class="pill grey">deleted</span>' : ""}</td>
      ${presetCells(j.file_gone ? {} : { preset: j.file_preset, size: j.file_size || 0 })}
      <td class="c">${j.file_gone ? `<span class="small muted">-</span>` : sumCell(j.file_sum, j.file_sum_ok)}</td>
      <td><span class="pill ${c}">${esc(t)}</span>${j.note ? ` <span class="small">${esc(j.note)}</span>` : ""}</td>
      <td class="c small">${esc(j.user_name || "-")}</td>
      <td class="c small">${esc(ago(j.updated_at))}</td>
      <td class="act">${!canEdit() ? "" : j.status === "pending" ? `<button class="btn sm" data-cancel="${j.id}" type="button">Cancel</button>` : ""}${again && canEdit() ? `<button class="btn sm" data-again="${j.id}" type="button">Send again</button>` : ""}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="8" class="empty">Nothing sent to this device yet.</td></tr>`;
}

$("#dv-btns").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  const d = b && devices.find((x) => x.id === devId);
  if (!d) return;
  if (b.dataset.dv === "send") sendComputerFile(d);
  else if (b.dataset.dv === "rename") devRename(d);
  else if (b.dataset.dv === "unpair") devUnpair(d);
});

/* device page: pick an uploaded file and send it here */
function sendComputerFile(d) {
  const pc = files.filter((f) => !f.device_id);
  if (!pc.length) { toast("No uploaded files yet. Upload one on the Upload Cloud page.", true); return; }
  const opts = pc.map((f) => `<option value="${f.id}">${esc(f.name)} · ${esc(size(f.size))} · ${esc(f.preset || "no preset")}</option>`).join("");
  ask("Send to " + d.name, `
    <label class="form">Uploaded file<select name="file">${opts}</select></label>
    <label class="form">Send as<select name="kind">
      <option value="master">As Master (M) on the EEPROM page</option>
      <option value="file">Only save the file on the device</option></select></label>
    <p class="muted">The device asks before taking it. If it is rejected, use “Send again”.</p><p id="dlg-msg" class="msg"></p>`,
    { ok: "Send", onOk: async (fm) => {
      const f = pc.find((x) => String(x.id) === fm.file.value);
      if (!f) return ERR.not_found;
      if (fm.kind.value === "master" && !f.preset) return ERR.no_preset;
      try {
        await api("/api/jobs", { method: "POST", json: { device_id: d.id, file_id: f.id, kind: fm.kind.value } });
        toast("Sent. Waiting for the device to accept."); refresh(); return "";
      } catch (e) { return errText(e); }
    } });
}

// ---------- file tables (Upload Cloud page + device page) ----------
/* mode "computer": 4th column = who uploaded / mode "device": 4th column = sent by the device or edited here */
function fileRows(list, mode) {
  if (!list.length) return `<tr><td colspan="8" class="empty">${mode === "computer"
    ? "No uploaded files yet. Upload a .bin above."
    : "No files from this device yet. On the device: EEPROM page → M → Send Read to web, or File page → Upload."}</td></tr>`;
  return list.map((f) => `
    <tr>
      <td class="name">${esc(f.name)}</td>
      <td class="c mono" data-l="Size">${esc(size(f.size))}</td>
      ${presetCells(f)}
      <td class="c" data-l="Checksum">${sumCell(f.sum, f.sum_ok)}</td>
      <td class="c" data-l="${mode === "computer" ? "Added by" : "Kind"}">${mode === "computer" ? `<span class="small">${esc(f.user_name || "-")}</span>`
        : f.source === "device" ? `<span class="pill cyan">from device</span>`
        : `<span class="pill violet">edited</span> <span class="small">${esc(f.user_name || "")}</span>`}</td>
      <td class="c small" data-l="Added">${esc(when(f.created_at))}</td>
      <td class="act">
        ${!canEdit() ? `<button class="btn sm" data-dl="${f.id}" type="button">Download</button>`
          : `<a class="btn sm" href="#edit-${f.id}">Edit</a><button class="btn sm" data-dl="${f.id}" type="button">Download</button><button class="btn sm" data-send="${f.id}" type="button">Send to device</button>${mode === "computer" ? ""
          : `<button class="btn sm" data-cp="${f.id}" type="button" title="Copy to Upload Cloud so it can be sent to any device">To Upload Cloud</button>`}<button class="btn sm danger" data-del="${f.id}" type="button">Delete</button>`}
      </td>
    </tr>`).join("");
}

async function loadFiles() {
  const [fr, dr] = await Promise.all([api("/api/files"), api("/api/devices")]);
  files = fr.files; devices = dr.devices;
  const list = files.filter((f) => !f.device_id && !f.rp_kind);   // R1: ADC / PWRs uploads live in their tab
  $("#file-rows").innerHTML = list.length ? groupRows(list, "files", 8, (l) => fileRows(l, "computer")) : fileRows([], "computer");
}

/* (2026-12-09) long lists grouped by who sent the file: a device (by its ID) or a person (uploaded from a computer).
   Groups start closed; the ones opened are remembered in this browser (localStorage epd_gopen). Same rights as before */
let GOPEN = {};
try { GOPEN = JSON.parse(localStorage.getItem("epd_gopen") || "{}") || {}; } catch { GOPEN = {}; }
function groupRows(list, scope, ncol, rowsOf) {
  const g = new Map();
  for (const f of list) {
    const k = f.device_id ? "d:" + f.device_id : "u:" + (f.user_id ?? f.user_name ?? "");
    if (!g.has(k)) g.set(k, { k, files: [], dev: f.device_id, name: f.device_id ? f.device_name || devLabel(f.device_id) : f.user_name || "(unknown user)", at: 0 });
    const x = g.get(k);
    x.files.push(f); x.at = Math.max(x.at, f.created_at || 0);
  }
  return [...g.values()].sort((a, b) => b.at - a.at).map((x) => {
    const id = scope + "|" + x.k, open = !!GOPEN[id], n = x.files.length;
    return `<tr class="grp-h${open ? " open" : ""}" data-gk="${esc(id)}"><td colspan="${ncol}"><span class="grp-c">▸</span>
        <span class="pill ${x.dev ? "cyan" : "violet"}">${x.dev ? "device" : "user"}</span> <b>${esc(x.name)}</b>${x.dev && x.name !== x.dev ? ` <span class="small muted mono">${esc(x.dev)}</span>` : ""}
        <span class="small muted">· ${n} file${n === 1 ? "" : "s"} · last ${esc(when(x.at))}</span></td></tr>`
      + rowsOf(x.files).replace(/<tr(?=[\s>])/g, `<tr data-gm="${esc(id)}"${open ? "" : " hidden"}`);
  }).join("");
}
document.addEventListener("click", (ev) => {
  const h = ev.target.closest("tr.grp-h");
  if (!h) return;
  const id = h.dataset.gk, open = !GOPEN[id];
  if (open) GOPEN[id] = 1; else delete GOPEN[id];
  try { localStorage.setItem("epd_gopen", JSON.stringify(GOPEN)); } catch { /* still works for this visit */ }
  h.classList.toggle("open", open);
  h.parentNode.querySelectorAll(`tr[data-gm="${CSS.escape(id)}"]`).forEach((r) => { r.hidden = !open; });
});

uploadBox($("#f-upload"), $("#up-file"), $("#up-label"), "Choose or drop .bin files", $("#up-msg"),
  (f) => "/api/files?name=" + encodeURIComponent(f.name), () => refresh());

/* device page: copy a device file to Upload Cloud (device_id empty) so any device can get it.
   The copy is a new file: the device's own file stays on its page. Done in the browser:
   download the bytes, then upload them again without "from" (no Worker change). */
async function copyToCloud(f, btn) {
  if (files.some((x) => !x.device_id && x.name === f.name)) {
    const yes = await ask("Copy again?", `<p><span class="mono">${esc(f.name)}</span> is already in Upload Cloud.</p><p class="muted">Copy it anyway as a second file with the same name?</p>`, { ok: "Copy" });
    if (!yes) return;
  }
  btn.disabled = true;
  try {
    const bin = await api("/api/files/" + f.id, { blob: true });
    const q = "/api/files?name=" + encodeURIComponent(f.name) + (f.preset ? "&preset=" + encodeURIComponent(f.preset) : "");
    const r = await api(q, { method: "POST", raw: await bin.blob.arrayBuffer() });
    toast("Copied to Upload Cloud: " + r.name);
    refresh();
  } catch (e) { toast(errText(e), true); btn.disabled = false; }
}

async function fileClick(ev) {
  const b = ev.target.closest("button");
  if (!b) return;
  const f = files.find((x) => String(x.id) === (b.dataset.dl || b.dataset.send || b.dataset.cp || b.dataset.del));
  if (!f) return;
  if (b.dataset.dl) {
    try {
      const r = await api("/api/files/" + f.id, { blob: true });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.blob); a.download = r.name || f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } catch (e) { toast(errText(e), true); }
  } else if (b.dataset.send) {
    sendDialog(f, "Send to device", f.device_id || "");
  } else if (b.dataset.cp) {
    copyToCloud(f, b);
  } else {
    const yes = await ask("Delete file?", `<p><span class="mono">${esc(f.name)}</span></p><p class="muted">This cannot be undone. Sends still waiting for this file are cancelled.</p>`, { ok: "Delete", danger: true });
    if (!yes) return;
    try { await api("/api/files/" + f.id, { method: "DELETE" }); toast("Deleted " + f.name); refresh(); }
    catch (e) { toast(errText(e), true); }
  }
}
document.querySelectorAll(".file-rows").forEach((tb) => tb.addEventListener("click", fileClick));

/* send a file to a device: as Master (W3: device switches to the file's preset, loads it as M and also saves it) or just as a file.
   pre = device chosen first (its own device for a device file) */
function sendDialog(f, title = "Send to device", pre = "") {
  if (!devices.length) { toast("Pair a device first (Devices page).", true); return Promise.resolve(false); }
  const opts = devices.map((d) => `<option value="${esc(d.id)}"${d.id === pre ? " selected" : ""}>${esc(d.name)}${d.online ? "" : " (offline)"}</option>`).join("");
  const kinds = (f.preset ? `<option value="master">As Master (M) on the EEPROM page · ${esc(f.preset)}</option>` : "") +
    `<option value="file">Only save the file on the device</option>`;
  return ask(title, `<p><span class="mono">${esc(f.name)}</span> · ${esc(size(f.size))}</p>
    <label class="form">Device<select name="dev">${opts}</select></label>
    <label class="form">Send as<select name="kind">${kinds}</select></label>
    ${f.preset ? "" : `<p class="hint">No preset on this file, so it cannot go as Master. Edit → pick the preset → save.</p>`}
    <p class="muted">The device asks before taking it. If it is rejected, use “Send again” on that device's page.</p><p id="dlg-msg" class="msg"></p>`,
    { ok: "Send", onOk: async (fm) => {
      try {
        await api("/api/jobs", { method: "POST", json: { device_id: fm.dev.value, file_id: f.id, kind: fm.kind.value } });
        toast("Sent to " + devName(fm.dev.value) + ". Waiting for the device to accept.");
        if (view !== "edit") refresh();
        return "";
      } catch (e) { return errText(e); }
    } });
}

document.querySelectorAll(".job-rows").forEach((tb) => tb.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  try {
    if (b.dataset.cancel) await api("/api/jobs/" + b.dataset.cancel, { method: "DELETE" });
    if (b.dataset.again) { await api(`/api/jobs/${b.dataset.again}/resend`, { method: "POST" }); toast("Sent again. Waiting for the device."); }
    refresh();
  } catch (e) { toast(errText(e), true); }
}));

// ---------- EEPROM editor (W3) ----------
// Rows: Address | Hex | Dec | New. Only the New column is typed by the user; SUM is never fixed automatically,
// the SUM panel only shows stored vs calculated and jumps to the SUM bytes.
const RH = 34;                                   // row height (px), same as .er in CSS
let ed = null;                                   // { id, name, size, preset, filePreset, orig, cur, chg:Set, list, hit }

function edSumInfo() {
  const p = presetOf(ed.preset);
  const sa = p ? p[2] : 0;
  if (!sa || sa + 1 >= ed.cur.length) return null;
  let t = 0;
  for (let i = 0; i < sa; i++) t += ed.cur[i];
  const calc = (0xFFFF - t) & 0xFFFF;
  const stored = (ed.cur[sa] << 8) | ed.cur[sa + 1];
  return { sa, calc, stored, ok: calc === stored };
}

function edRenderSum() {
  const el = $("#ed-sum"), s = edSumInfo();
  if (!s) { el.className = "panel ed-sum"; el.innerHTML = `<span class="grow muted">Preset ${esc(ed.preset || "-")} has no checksum.</span>`; return; }
  el.className = "panel ed-sum " + (s.ok ? "ok" : "bad");
  el.innerHTML = s.ok
    ? `<span class="grow">SUM @${hex(s.sa, 3)}: stored <span class="sv good">${hex(s.stored, 4)}h</span> · calc <span class="sv good">${hex(s.calc, 4)}h</span> <span class="pill green">match</span></span>
       <button class="btn sm" data-jump="sum" type="button">Go to SUM</button>`
    : `<span class="grow"><b>Checksum does not match.</b> Stored <span class="sv wrong">${hex(s.stored, 4)}h</span> · calculated <span class="sv good">${hex(s.calc, 4)}h</span>.
       It is not fixed for you: set <span class="sv">0x${hex(s.sa, 3)}</span> (high byte) and <span class="sv">0x${hex(s.sa + 1, 3)}</span> (low byte) yourself.
       Save is blocked until the SUM is right.</span>
       <button class="btn sm primary" data-jump="sum" type="button">Go to SUM</button>`;
}

function edRenderCount() {
  const n = ed.chg.size;
  $("#ed-count").textContent = (n ? `${n} byte${n > 1 ? "s" : ""} changed` : "No changes") +
    (ed.preset !== ed.filePreset ? ` · preset set to ${ed.preset}` : "");
  $("#ed-undo").disabled = !n;
  const s = edSumInfo();
  $("#ed-save").disabled = (!n && ed.preset === ed.filePreset)   // a new preset alone is also worth saving
    || (s && !s.ok);                                              // W5: wrong SUM = cannot save (nor send)
  $("#ed-save").title = s && !s.ok ? "Fix the checksum first" : "";
}

function edList() {                                 // addresses shown: all, or only changed ones
  ed.list = $("#ed-only").checked ? [...ed.chg].sort((a, b) => a - b) : null;
  $("#ed-space").style.height = edCount() * RH + "px";
}
const edCount = () => (ed.list ? ed.list.length : ed.cur.length);
const edAddr = (i) => (ed.list ? ed.list[i] : i);

function edRowHtml(a) {
  const p = presetOf(ed.preset), sa = p ? p[2] : 0;
  const o = ed.orig[a], c = ed.cur[a], chg = o !== c;
  const cls = "er" + (chg ? " chg" : "") + (sa && (a === sa || a === sa + 1) ? " sum" : "") + (a === ed.hit ? " hit" : "");
  return `<div class="${cls}" data-a="${a}"><span class="a">0x${hex(a, 4)}</span><span class="h">${hex(o, 2)}</span><span>${o}</span>` +
    `<span><input value="${chg ? hex(c, 2) : ""}" placeholder="--" maxlength="2" spellcheck="false" autocomplete="off" aria-label="New value at 0x${hex(a, 4)}">` +
    `<span class="nd">${chg ? "= " + c : ""}</span></span></div>`;
}

function edRender() {
  const sc = $("#ed-scroll");
  const first = Math.max(0, Math.floor(sc.scrollTop / RH) - 5);
  const last = Math.min(edCount(), first + Math.ceil(sc.clientHeight / RH) + 12);
  let h = "";
  for (let i = first; i < last; i++) h += edRowHtml(edAddr(i));
  const rows = $("#ed-rows");
  rows.style.top = first * RH + "px";
  rows.innerHTML = h || `<div class="empty">${ed.list ? "No changed bytes." : ""}</div>`;
}

function edGoto(a, focus = false) {                 // scroll so address a is in view (switches off "changed only" if needed)
  if (a < 0 || a >= ed.cur.length) return;
  if (ed.list && !ed.list.includes(a)) { $("#ed-only").checked = false; edList(); }
  const i = ed.list ? ed.list.indexOf(a) : a;
  ed.hit = a;
  const sc = $("#ed-scroll");
  sc.scrollTop = Math.max(0, i * RH - sc.clientHeight / 3);
  edRender();
  if (focus) { const inp = $(`#ed-rows [data-a="${a}"] input`); if (inp) inp.focus({ preventScroll: true }); }
}

function edPresetOptions() {
  $("#ed-preset").innerHTML = PRESETS.map((p) => {
    const fit = p[1] * 128 === ed.size;
    return `<option value="${esc(p[0])}"${fit ? "" : " disabled"}${p[0] === ed.preset ? " selected" : ""}>` +
      `${esc(p[0])} · ${p[1] * 128} B${p[2] ? " · SUM @" + hex(p[2], 3) : " · no SUM"}${fit ? "" : " (size differs)"}</option>`;
  }).join("");
}

/* editor back link: to the file's device page, or to Upload Cloud (W4) */
function edBack(f) {
  const a = $("#ed-back");
  if (f && f.device_id) { a.href = "#device-" + f.device_id; a.textContent = "← " + (f.device_name || devLabel(f.device_id)); }
  else { a.href = "#files"; a.textContent = "← Upload Cloud"; }
  setTab(f && f.device_id ? "devices" : "files");
}

async function openEditor(id) {
  if (ed && ed.id === id) { edRender(); return; }    // back to the same file: keep the edits
  if (ed && ed.chg.size && !(await ask("Discard changes?", `<p>${ed.chg.size} changed byte(s) in <span class="mono">${esc(ed.name)}</span> are not saved.</p>`, { ok: "Discard", danger: true }))) {
    location.hash = "#edit-" + ed.id; return;
  }
  ed = null;
  $("#ed-name").textContent = "Loading…"; $("#ed-meta").textContent = ""; $("#ed-rows").innerHTML = "";
  $("#ed-sum").innerHTML = ""; $("#ed-sum").className = "panel ed-sum"; $("#ed-space").style.height = "0";
  $("#ed-save").disabled = true; $("#ed-undo").disabled = true; $("#ed-count").textContent = "";
  try {
    const [fr, bin] = await Promise.all([api("/api/files"), api("/api/files/" + id, { blob: true })]);
    if (!bin.blob) throw new ApiError(404, "not_found");
    files = fr.files;
    const f = files.find((x) => x.id === id);
    if (!f) throw new ApiError(404, "not_found");
    const data = new Uint8Array(await bin.blob.arrayBuffer());
    const fit = PRESETS.filter((p) => p[1] * 128 === data.length);
    const preset = f.preset || (fit.find((p) => !p[2]) || fit[0] || [""])[0];   // unknown: the no-SUM size first
    ed = { id, name: f.name, size: data.length, preset, filePreset: f.preset, orig: data, cur: data.slice(), chg: new Set(), list: null, hit: -1,
           dev: f.device_id || "" };
    edBack(f);
    $("#ed-name").textContent = f.name;
    $("#ed-meta").innerHTML = `${esc(size(f.size))} · ${f.source === "device" ? "from device " + esc(f.device_name || devLabel(f.device_id))
      : f.device_id ? "edited by " + esc(f.user_name || "-") + " (device " + esc(f.device_name || devLabel(f.device_id)) + ")"
      : "uploaded file, " + esc(f.user_name || "")}` +
      ` · ${esc(when(f.created_at))}` +
      (f.preset ? "" : fit.length ? ' · <span style="color:var(--amber)">preset not known: check the Preset box</span>'
                                  : ' · <span style="color:var(--red)">size does not match any preset</span>');
    edPresetOptions();
    $("#ed-only").checked = false;
    $("#ed-scroll").scrollTop = 0;
    edList(); edRender(); edRenderSum(); edRenderCount();
  } catch (e) {
    $("#ed-name").textContent = "Cannot open this file";
    $("#ed-meta").textContent = errText(e);
  }
}

$("#ed-scroll").addEventListener("scroll", () => { if (ed) edRender(); });
$("#ed-only").addEventListener("change", () => { if (!ed) return; edList(); $("#ed-scroll").scrollTop = 0; edRender(); });
$("#ed-preset").addEventListener("change", (ev) => { if (!ed) return; ed.preset = ev.target.value; edRender(); edRenderSum(); edRenderCount(); });

$("#ed-rows").addEventListener("input", (ev) => {
  const inp = ev.target;
  if (!ed || inp.tagName !== "INPUT") return;
  const row = inp.closest(".er"), a = Number(row.dataset.a);
  const v = inp.value.trim();
  if (v === "") ed.cur[a] = ed.orig[a];
  else if (/^[0-9a-f]{1,2}$/i.test(v)) ed.cur[a] = parseInt(v, 16);
  else { inp.classList.add("bad"); return; }
  inp.classList.remove("bad");
  const chg = ed.cur[a] !== ed.orig[a];
  if (chg) ed.chg.add(a); else ed.chg.delete(a);
  row.classList.toggle("chg", chg);
  row.querySelector(".nd").textContent = chg ? "= " + ed.cur[a] : "";
  edRenderSum(); edRenderCount();
});
$("#ed-rows").addEventListener("keydown", (ev) => {      // Enter / arrows: next / previous address
  if (!ed || ev.target.tagName !== "INPUT") return;
  const k = ev.key;
  if (k !== "Enter" && k !== "ArrowDown" && k !== "ArrowUp") return;
  ev.preventDefault();
  const a = Number(ev.target.closest(".er").dataset.a);
  const i = (ed.list ? ed.list.indexOf(a) : a) + (k === "ArrowUp" || (k === "Enter" && ev.shiftKey) ? -1 : 1);
  if (i >= 0 && i < edCount()) edGoto(edAddr(i), true);
});

function edJump(what) {
  if (!ed) return;
  if (what === "first") edGoto(0);
  else if (what === "end") edGoto(ed.cur.length - 1);
  else if (what === "sum") { const s = edSumInfo(); if (s) edGoto(s.sa, true); else toast("This preset has no checksum."); }
  else if (what === "next") {
    const c = [...ed.chg].sort((x, y) => x - y);
    if (!c.length) { toast("No changes yet."); return; }
    edGoto(c.find((x) => x > ed.hit) ?? c[0], true);
  }
}
document.querySelectorAll(".ed-jump [data-jump]").forEach((b) => b.addEventListener("click", () => edJump(b.dataset.jump)));
$("#ed-sum").addEventListener("click", (ev) => { const b = ev.target.closest("[data-jump]"); if (b) edJump(b.dataset.jump); });
$("#ed-go").addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" || !ed) return;
  ev.preventDefault();
  const a = parseInt(ev.target.value.trim().replace(/^0x/i, ""), 16);
  if (Number.isNaN(a) || a < 0 || a >= ed.cur.length) { toast(`Address 0 – ${hex(ed.cur.length - 1, 4)}`, true); return; }
  edGoto(a, true);
});

$("#ed-undo").addEventListener("click", async () => {
  if (!ed || !(await ask("Undo all changes?", `<p>${ed.chg.size} changed byte(s) go back to the original values.</p>`, { ok: "Undo all", danger: true }))) return;
  ed.cur = ed.orig.slice(); ed.chg.clear();
  edList(); edRender(); edRenderSum(); edRenderCount();
});

/* new name: keeps the original, adds _edN before the "_<preset>.bin" ending (the device hides that ending on screen) */
function edNewName() {
  const pre = ed.preset ? "_" + ed.preset.replace(" ", "_") : "";
  let base = ed.name.replace(/\.bin$/i, "");
  if (pre && base.toLowerCase().endsWith(pre.toLowerCase())) base = base.slice(0, -pre.length);
  base = base.replace(/_ed\d+$/i, "");
  const taken = new Set(files.map((f) => f.name.toLowerCase()));
  for (let n = 1; n < 1000; n++) {
    const nm = `${base}_ed${n}${pre}.bin`;
    if (!taken.has(nm.toLowerCase())) return nm;
  }
  return `${base}_ed${Date.now() % 100000}${pre}.bin`;
}

$("#ed-save").addEventListener("click", async () => {
  if (!ed) return;
  const s = edSumInfo();
  if (s && !s.ok) { toast("Checksum does not match. Fix the SUM before saving.", true); return; }
  let saved = null;
  const ok = await ask("Save as new file", `
    <label class="form">File name<input name="nm" class="mono" value="${esc(edNewName())}" maxlength="47" required></label>
    <p class="muted">${ed.chg.size} changed byte(s) · preset <b>${esc(ed.preset || "-")}</b>. The original file stays as it is.</p>
    <p id="dlg-msg" class="msg"></p>`,
    { ok: "Save", onOk: async (fm) => {
      try {
        saved = await api(`/api/files?name=${encodeURIComponent(fm.nm.value)}&preset=${encodeURIComponent(ed.preset)}&from=${ed.id}`, { method: "POST", raw: ed.cur });
        return "";
      } catch (e) { return errText(e); }
    } });
  if (!ok || !saved) return;
  // the editor now works on the new file (changes count from here on)
  const old = ed.name;
  ed.id = saved.id; ed.name = saved.name; ed.filePreset = saved.preset; ed.orig = ed.cur.slice(); ed.chg.clear();
  history.replaceState(null, "", "#edit-" + saved.id);
  $("#ed-name").textContent = saved.name;
  $("#ed-meta").textContent = `${size(ed.size)} · saved from ${old}`;
  edList(); edRender(); edRenderSum(); edRenderCount();
  try { [devices, files] = await Promise.all([api("/api/devices").then((r) => r.devices), api("/api/files").then((r) => r.files)]); } catch { /* keep old lists */ }
  const f = files.find((x) => x.id === saved.id) || { id: saved.id, name: saved.name, size: ed.size, preset: saved.preset, device_id: saved.device_id };
  if (devices.length) sendDialog(f, "Saved. Send it to a device?", ed.dev);
  else toast("Saved as " + saved.name);
});

window.addEventListener("beforeunload", (ev) => { if (ed && ed.chg.size) { ev.preventDefault(); ev.returnValue = ""; } });

// ---------- admin ----------
let users = [];
const USTATE = { approved: "green", pending: "amber", rejected: "red" };
let assignable = [];                             // roles I may give (from the Worker): super = admin..service, admin = design..service
const roleOpts = (cur) => assignable.map((r) => `<option value="${r}"${r === cur ? " selected" : ""}>${esc(roleName(r))}</option>`).join("");
async function loadUsers() {
  const r = await api("/api/admin/users");
  users = r.users; assignable = r.assignable || [];
  $("#admin-note").textContent = canManage()
    ? (me.role === "super" ? "You can change everyone's role and approve, block or delete any account."
                           : "You can approve new accounts and change, block or delete Design, RQA and Service users.")
    : "View only. Ask an ADMIN to change roles.";
  $("#user-rows").innerHTML = users.map((u) => {
    const self = u.id === me.id;
    const mine = canManage() && !self && u.role !== "super" && (RANK[u.role] || 0) < (RANK[me.role] || 0);   // lower role = I may change it
    const btn = (attr, txt, cls = "") => `<button class="btn sm ${cls}" ${attr}="${u.id}" type="button">${txt}</button>`;
    let act = "";
    if (mine && u.reset_at) act += btn("data-rsok", "Allow new password", "primary") + btn("data-rsno", "Refuse");
    if (mine) {
      act += btn("data-uname", "Rename");
      if (u.status !== "approved") act += btn("data-approve", "Approve");
      if (u.status !== "rejected") act += btn("data-reject", u.status === "pending" ? "Reject" : "Block");
      act += btn("data-udel", "Delete", "danger");
    }
    const role = mine && u.status === "approved"
      ? `<select class="role-sel" data-urole="${u.id}" aria-label="Role of ${esc(u.email)}">${roleOpts(u.role)}</select>`
      : rolePill(u.role);
    return `<tr>
      <td>${esc(u.name || "-")}${self ? ' <span class="small">(you)</span>' : ""}</td>
      <td class="name">${esc(u.email)}</td>
      <td><span class="pill ${USTATE[u.status] || "grey"}">${esc(u.status)}</span>${u.reset_at ? ` <span class="pill amber" title="Asked ${esc(when(u.reset_at))}">new password asked</span>` : ""}</td>
      <td>${role}</td>
      <td class="small">${esc(when(u.created_at))}</td>
      <td class="act">${act}</td>
    </tr>`;
  }).join("");
}
$("#user-rows").addEventListener("change", async (ev) => {
  const s = ev.target.closest("select[data-urole]");
  if (!s) return;
  const u = users.find((x) => x.id === Number(s.dataset.urole));
  try { await api("/api/admin/users/" + u.id, { method: "POST", json: { role: s.value } }); toast(`${u.name || u.email}: ${roleName(s.value)}`); }
  catch (e) { toast(errText(e), true); }
  refresh();
});

$("#user-rows").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const id = Number(b.dataset.approve || b.dataset.reject || b.dataset.udel || b.dataset.rsok || b.dataset.rsno || b.dataset.uname);
  const u = users.find((x) => x.id === id);
  if (!u) return;
  try {
    if (b.dataset.approve) {                         // approve = pick the role at the same time (default Service)
      const ok = await ask("Approve " + (u.name || u.email), `<p class="mono">${esc(u.email)}</p>
        <label class="form">Role<select name="role">${roleOpts("service")}</select></label><p id="dlg-msg" class="msg"></p>`,
        { ok: "Approve", onOk: async (f) => {
          try { await api("/api/admin/users/" + id, { method: "POST", json: { status: "approved", role: f.role.value } }); return ""; }
          catch (e) { return errText(e); }
        } });
      if (!ok) return;
    }
    if (b.dataset.uname) {
      const ok = await ask("Rename user", `<p class="mono">${esc(u.email)}</p>
        <label class="form">Name<input name="nm" maxlength="60" required value="${esc(u.name || "")}"></label><p id="dlg-msg" class="msg"></p>`,
        { ok: "Save", onOk: async (f) => {
          try { await api("/api/admin/users/" + id, { method: "POST", json: { name: f.nm.value } }); return ""; }
          catch (e) { return errText(e); }
        } });
      if (!ok) return;
    }
    if (b.dataset.rsok || b.dataset.rsno) {           // forgotten password: check with the person first (anyone can type an email)
      const okk = !!b.dataset.rsok;
      const yes = await ask(okk ? "Allow the new password?" : "Refuse the new password?",
        `<p>${esc(u.name || "")} <span class="mono">${esc(u.email)}</span></p><p class="muted">Asked ${esc(when(u.reset_at))}. ` +
        (okk ? "Anyone can type an email on the sign-in page: check with this person that they asked. After this the old password stops working.</p>"
             : "The old password keeps working.</p>"),
        { ok: okk ? "Allow" : "Refuse", danger: !okk });
      if (!yes) return;
      await api("/api/admin/users/" + id + "/reset", { method: "POST", json: { decision: okk ? "approve" : "reject" } });
      toast(okk ? `${u.name || u.email}: new password works now` : `${u.name || u.email}: request refused`);
    }
    if (b.dataset.reject) await api("/api/admin/users/" + id, { method: "POST", json: { status: "rejected" } });
    if (b.dataset.udel) {
      const yes = await ask("Delete user?", `<p>${esc(u.name || "")} <span class="mono">${esc(u.email)}</span></p><p class="muted">The account is removed. They can register again later.</p>`, { ok: "Delete", danger: true });
      if (!yes) return;
      await api("/api/admin/users/" + id, { method: "DELETE" });
    }
    refresh();
  } catch (e) { toast(errText(e), true); }
});

// ---------- start ----------
// start: at the end of report.js (loaded after this file, the report tabs need it)

// EEPROM Programmer Device — web app (talks to server/worker/worker.js)
"use strict";

const API = String((window.EPD_CONFIG && window.EPD_CONFIG.API_URL) || "").replace(/\/+$/, "");
const K_TOKEN = "epd_token", K_USER = "epd_user";     // own keys: never shared with other sites' storage
const REFRESH_MS = 10000;
const FILE_MAX = 32768;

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
};
const errText = (e) => ERR[e.code] || (e.code ? "Error: " + e.code : String(e));

// ---------- small UI helpers ----------
function msg(el, text, kind = "") { el.textContent = text; el.className = "msg" + (kind ? " " + kind : ""); }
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
function ask(title, bodyHtml, { ok = "OK", danger = false, onOk } = {}) {
  const dlg = $("#dlg");
  $("#dlg-title").textContent = title;
  $("#dlg-body").innerHTML = bodyHtml;
  const okBtn = $("#dlg-ok");
  okBtn.textContent = ok;
  okBtn.className = "btn " + (danger ? "danger fill" : "primary");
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
  store(K_TOKEN, null); store(K_USER, null);
  showAuth("login");
}
$("#btn-out").addEventListener("click", signOut);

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
  $("#me-name").textContent = (me.name || me.email) + (me.role === "admin" ? " · admin" : "");
  $("#nav-admin").hidden = me.role !== "admin";
  route();
  api("/api/me").then((r) => {                         // role may have changed since last sign-in
    me = r.user; store(K_USER, JSON.stringify(me));
    $("#nav-admin").hidden = me.role !== "admin";
    $("#me-name").textContent = (me.name || me.email) + (me.role === "admin" ? " · admin" : "");
  }).catch(() => {});
}

function route() {
  if (!token) return showAuth();
  let v = (location.hash || "#devices").slice(1);
  if (!["devices", "files", "admin"].includes(v) || (v === "admin" && me.role !== "admin")) v = "devices";
  view = v;
  document.querySelectorAll(".view").forEach((s) => (s.hidden = s.id !== "v-" + v));
  document.querySelectorAll(".tabs a").forEach((a) => a.classList.toggle("on", a.dataset.view === v));
  refresh();
  stopTimer();
  if (v !== "admin") timer = setInterval(() => { if (!document.hidden && !$("#dlg").open) refresh(); }, REFRESH_MS);
}
function stopTimer() { clearInterval(timer); timer = 0; }
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => { if (!document.hidden && token && !$("#app").hidden) refresh(); });

async function refresh() {
  try {
    if (view === "devices") await loadDevices();
    else if (view === "files") await loadFiles();
    else if (view === "admin") await loadUsers();
  } catch (e) { if (e.code !== "login") toast(errText(e), true); }
}

// ---------- devices ----------
async function loadDevices() {
  const r = await api("/api/devices");
  devices = r.devices;
  const el = $("#dev-list");
  if (!devices.length) { el.innerHTML = `<div class="panel empty">No device paired yet.</div>`; return; }
  el.innerHTML = devices.map((d) => `
    <article class="panel dev">
      <div class="dev-top">
        <h3 title="${esc(d.name)}">${esc(d.name)}</h3>
        <span class="state${d.online ? " on" : ""}">${d.online ? "online" : "offline"}</span>
      </div>
      <div class="dev-id">${esc(d.id)}</div>
      <dl class="kv">
        <dt>Last seen</dt><dd>${esc(ago(d.last_seen))}</dd>
        <dt>Firmware</dt><dd>${esc(d.fw || "-")}</dd>
        <dt>Paired by</dt><dd>${esc(d.paired_by_name || d.paired_by_email || "-")} · ${esc(when(d.paired_at))}</dd>
        <dt>Waiting</dt><dd>${d.pending ? `<span class="pill amber">${d.pending} file${d.pending > 1 ? "s" : ""} to accept</span>` : "nothing"}</dd>
      </dl>
      <div class="dev-btns">
        <button class="btn sm" data-rename="${esc(d.id)}" type="button">Rename</button>
        <button class="btn sm danger" data-unpair="${esc(d.id)}" type="button">Unpair</button>
      </div>
    </article>`).join("");
}

$("#dev-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const d = devices.find((x) => x.id === (b.dataset.rename || b.dataset.unpair));
  if (!d) return;
  if (b.dataset.rename) {
    ask("Rename device", `<label class="form">Name<input name="nm" maxlength="40" value="${esc(d.name)}" required></label><p id="dlg-msg" class="msg"></p>`,
      { ok: "Save", onOk: async (f) => {
        try { await api("/api/devices/" + d.id, { method: "POST", json: { name: f.nm.value } }); refresh(); return ""; }
        catch (e) { return errText(e); }
      } });
  } else {
    ask("Unpair device?", `<p><b>${esc(d.name)}</b><br><span class="mono">${esc(d.id)}</span></p>
      <p class="muted">The device stops getting work. Files waiting for it are cancelled. Pair it again with a new code.</p>`,
      { ok: "Unpair", danger: true }).then(async (yes) => {
      if (!yes) return;
      try { await api("/api/devices/" + d.id, { method: "DELETE" }); toast("Unpaired " + d.name); refresh(); }
      catch (e) { toast(errText(e), true); }
    });
  }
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

// ---------- files + jobs ----------
let files = [], jobs = [];
const JOB = {
  pending:   ["amber", "waiting for device"],
  accepted:  ["green", "accepted"],
  rejected:  ["red", "rejected on device"],
  cancelled: ["grey", "cancelled"],
};

async function loadFiles() {
  const [fr, jr, dr] = await Promise.all([api("/api/files"), api("/api/jobs"), api("/api/devices")]);
  files = fr.files; jobs = jr.jobs; devices = dr.devices;
  $("#file-rows").innerHTML = files.length ? files.map((f) => `
    <tr>
      <td class="name">${esc(f.name)}</td>
      <td class="num">${esc(size(f.size))}</td>
      <td>${f.source === "device"
        ? `<span class="pill cyan">device</span> <span class="small">${esc(f.device_name || f.device_id)}</span>`
        : `<span class="pill violet">web</span> <span class="small">${esc(f.user_name || "")}</span>`}</td>
      <td class="small">${esc(when(f.created_at))}</td>
      <td class="act">
        <button class="btn sm" data-dl="${f.id}" type="button">Download</button><button class="btn sm" data-send="${f.id}" type="button">Send to device</button><button class="btn sm danger" data-del="${f.id}" type="button">Delete</button>
      </td>
    </tr>`).join("") : `<tr><td colspan="5" class="empty">No files yet. Upload a .bin, or save one from a device (File page → Upload).</td></tr>`;

  $("#job-rows").innerHTML = jobs.length ? jobs.map((j) => {
    const [c, t] = JOB[j.status] || ["grey", j.status];
    const again = j.status === "rejected" || j.status === "cancelled";
    return `<tr>
      <td class="name">${esc(j.file_name || "(deleted file)")}</td>
      <td>${esc(j.device_name || j.device_id)}</td>
      <td><span class="pill ${c}">${esc(t)}</span>${j.note ? ` <span class="small">${esc(j.note)}</span>` : ""}</td>
      <td class="small">${esc(ago(j.updated_at))}</td>
      <td class="act">${j.status === "pending" ? `<button class="btn sm" data-cancel="${j.id}" type="button">Cancel</button>` : ""}${again && j.file_name ? `<button class="btn sm" data-again="${j.id}" type="button">Send again</button>` : ""}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="5" class="empty">Nothing sent yet.</td></tr>`;
}

$("#up-file").addEventListener("change", (ev) => {
  const f = ev.target.files[0];
  $("#up-label").textContent = f ? `${f.name} · ${size(f.size)}` : "Choose a .bin file";
  msg($("#up-msg"), f && (f.size === 0 || f.size > FILE_MAX) ? ERR.bad_size : "", "err");
});
$("#f-upload").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = $("#up-file").files[0], m = $("#up-msg");
  if (!f) return msg(m, "Choose a file first.", "err");
  if (f.size === 0 || f.size > FILE_MAX) return msg(m, ERR.bad_size, "err");
  msg(m, "Uploading…");
  try {
    const r = await api("/api/files?name=" + encodeURIComponent(f.name), { method: "POST", raw: await f.arrayBuffer() });
    ev.target.reset(); $("#up-label").textContent = "Choose a .bin file";
    msg(m, "Uploaded as " + r.name, "ok");
    refresh();
  } catch (e) { msg(m, errText(e), "err"); }
});

$("#file-rows").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const f = files.find((x) => String(x.id) === (b.dataset.dl || b.dataset.send || b.dataset.del));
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
    if (!devices.length) return toast("Pair a device first (Devices page).", true);
    const opts = devices.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}${d.online ? "" : " (offline)"}</option>`).join("");
    ask("Send to device", `<p><span class="mono">${esc(f.name)}</span> · ${esc(size(f.size))}</p>
      <label class="form">Device<select name="dev">${opts}</select></label>
      <p class="muted">The device asks before saving. If it is rejected, use “Send again”.</p><p id="dlg-msg" class="msg"></p>`,
      { ok: "Send", onOk: async (fm) => {
        try { await api("/api/jobs", { method: "POST", json: { device_id: fm.dev.value, file_id: f.id } }); toast("Sent. Waiting for the device to accept."); refresh(); return ""; }
        catch (e) { return errText(e); }
      } });
  } else {
    const yes = await ask("Delete file?", `<p><span class="mono">${esc(f.name)}</span></p><p class="muted">This cannot be undone. Sends still waiting for this file are cancelled.</p>`, { ok: "Delete", danger: true });
    if (!yes) return;
    try { await api("/api/files/" + f.id, { method: "DELETE" }); toast("Deleted " + f.name); refresh(); }
    catch (e) { toast(errText(e), true); }
  }
});

$("#job-rows").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  try {
    if (b.dataset.cancel) await api("/api/jobs/" + b.dataset.cancel, { method: "DELETE" });
    if (b.dataset.again) { await api(`/api/jobs/${b.dataset.again}/resend`, { method: "POST" }); toast("Sent again. Waiting for the device."); }
    refresh();
  } catch (e) { toast(errText(e), true); }
});

// ---------- admin ----------
let users = [];
const USTATE = { approved: "green", pending: "amber", rejected: "red" };
async function loadUsers() {
  users = (await api("/api/admin/users")).users;
  $("#user-rows").innerHTML = users.map((u) => {
    const self = u.id === me.id;
    const btn = (attr, txt, cls = "") => `<button class="btn sm ${cls}" ${attr}="${u.id}" type="button">${txt}</button>`;
    let act = "";
    if (!self) {
      if (u.status !== "approved") act += btn("data-approve", "Approve");
      if (u.status !== "rejected") act += btn("data-reject", u.status === "pending" ? "Reject" : "Block");
      if (u.status === "approved") act += btn("data-role", u.role === "admin" ? "Make user" : "Make admin");
      act += btn("data-udel", "Delete", "danger");
    }
    return `<tr>
      <td>${esc(u.name || "-")}${self ? ' <span class="small">(you)</span>' : ""}</td>
      <td class="name">${esc(u.email)}</td>
      <td><span class="pill ${USTATE[u.status] || "grey"}">${esc(u.status)}</span></td>
      <td>${u.role === "admin" ? '<span class="pill cyan">admin</span>' : '<span class="small">user</span>'}</td>
      <td class="small">${esc(when(u.created_at))}</td>
      <td class="act">${act}</td>
    </tr>`;
  }).join("");
}

$("#user-rows").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const id = Number(b.dataset.approve || b.dataset.reject || b.dataset.role || b.dataset.udel);
  const u = users.find((x) => x.id === id);
  if (!u) return;
  try {
    if (b.dataset.approve) await api("/api/admin/users/" + id, { method: "POST", json: { status: "approved" } });
    if (b.dataset.reject) await api("/api/admin/users/" + id, { method: "POST", json: { status: "rejected" } });
    if (b.dataset.role) await api("/api/admin/users/" + id, { method: "POST", json: { role: u.role === "admin" ? "user" : "admin" } });
    if (b.dataset.udel) {
      const yes = await ask("Delete user?", `<p>${esc(u.name || "")} <span class="mono">${esc(u.email)}</span></p><p class="muted">The account is removed. They can register again later.</p>`, { ok: "Delete", danger: true });
      if (!yes) return;
      await api("/api/admin/users/" + id, { method: "DELETE" });
    }
    refresh();
  } catch (e) { toast(errText(e), true); }
});

// ---------- start ----------
if (token && me) showApp(); else showAuth();

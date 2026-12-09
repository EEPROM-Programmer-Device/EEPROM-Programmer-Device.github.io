/* R3 approvals (ADMIN / Extra ADMIN): Publish a family and every model change (add / edit / delete / import) is a request
   that 1-5 other ADMIN / Extra ADMIN must ALL approve. One Reject ends it. Extra ADMIN may apply it at once (override, with a reason).
   While a family's Publish request waits, its draft is locked. A model in a waiting request cannot be changed again.
   Loads after famedit.js, before report.js (report.js starts the app); uses report.js at run time only. */

const RQ = { list: [], me: 0, approvers: null, mine: {} };
const RQ_MAX = 5;
const RQ_ST = { pending: ["amber", "waiting"], approved: ["green", "approved"], rejected: ["red", "rejected"], cancelled: ["grey", "cancelled"] };
const isSuper = () => me && me.role === "super";

/* ---------- "send for approval" part of a dialog ---------- */
async function rqApprovers() {
  if (!RQ.approvers) RQ.approvers = (await api("/api/rp/approvers")).users;
  return RQ.approvers;
}
function rqFields(users, what = "this change") {
  const list = users.length
    ? users.map((x) => `<label class="rq-who"><input type="checkbox" name="rq_who" value="${x.id}"><span>${esc(x.name)}</span>
        <span class="pill ${x.role === "super" ? "violet" : "cyan"}">${x.role === "super" ? "Extra ADMIN" : "ADMIN"}</span></label>`).join("")
    : '<p class="muted small">No other ADMIN / Extra ADMIN yet: nobody can approve.' + (isSuper() ? " Use Publish now below." : " Ask the Extra ADMIN.") + "</p>";
  return `<fieldset class="rq-box"><legend>Send for approval <span class="hint">pick 1–${RQ_MAX} people, all of them must approve ${esc(what)}</span></legend>
      <div class="rq-list">${list}</div>
      <label class="form">Note <span class="hint">what changed and why (shown to the approvers)</span>
        <textarea name="rq_note" rows="2" maxlength="500"></textarea></label>
      ${isSuper() ? `<label class="rq-over"><input type="checkbox" name="rq_over"> <b>Publish now without approval</b> <span class="hint">Extra ADMIN only, special case</span></label>
      <label class="form" data-rq-reason hidden>Reason <span class="hint">required, kept in the history</span><input name="rq_reason" maxlength="500"></label>` : ""}
    </fieldset>`;
}
function rqWire() {                                       // after the dialog is open: override box shows the reason, limit 5 people
  const f = $("#dlg-form"), over = f.rq_over, rs = f.querySelector("[data-rq-reason]");
  if (over) over.addEventListener("change", () => { rs.hidden = !over.checked; f.querySelector(".rq-list").classList.toggle("off", over.checked); });
  f.querySelectorAll('input[name="rq_who"]').forEach((c) => c.addEventListener("change", () => {
    const n = f.querySelectorAll('input[name="rq_who"]:checked').length;
    f.querySelectorAll('input[name="rq_who"]').forEach((x) => { x.disabled = !x.checked && n >= RQ_MAX; });
  }));
}
function rqRead(f) {                                      // {approvers, note} / {override, note} / error text
  const note = f.rq_note.value.trim();
  if (f.rq_over && f.rq_over.checked) {
    const reason = f.rq_reason.value.trim();
    return reason ? { override: reason, note } : "Write the reason for publishing without approval.";
  }
  const ids = [...f.querySelectorAll('input[name="rq_who"]:checked')].map((c) => Number(c.value));
  if (!ids.length) return "Pick at least one person to approve.";
  if (ids.length > RQ_MAX) return `At most ${RQ_MAX} people.`;
  return { approvers: ids, note };
}
const rqDone = (r, what) => toast(r.applied ? `${what}: done (no approval, override)` : `${what}: sent for approval`);

/* ---------- Publish a family (settings list + family editor) ---------- */
async function rqPublish(fam, nModels, warn = 0) {        // true = request sent / published
  const users = await rqApprovers();
  let res = null;
  /* (2026-12-09) one request = graph draft (if any) + every model change waiting in this family */
  const graph = fam.has_draft !== undefined ? !!fam.has_draft : !!fam.draft;
  const ops = (RP.drafts || []).filter((d) => d.family_id === fam.id).map((d) => d.op);
  const ver = graph ? `v${(fam.version || 0) + 1}.0` : fam.version ? `v${fam.version}.${(fam.minor || 0) + 1}` : "still a draft (never published)";
  const cnt = (k) => ops.filter((o) => o.op === k).length, nm = ops.filter((o) => o.master).length;
  const sum = [graph ? "graphs / EEPROM map (draft)" : "", cnt("edit") ? cnt("edit") + " model(s) edited" : "", cnt("add") ? cnt("add") + " added" : "",
    cnt("delete") ? cnt("delete") + " deleted" : "", nm ? nm + " master .bin change(s)" : ""].filter(Boolean).join(" · ");
  const p = ask("Publish " + fam.name, `<p><b>${esc(fam.name)}</b> → <b>${ver}</b> once every approver says yes.</p>
    <p>${esc(sum || "nothing to send")}</p>
    ${ops.length ? `<div class="table-wrap rq-diff"><table class="tbl"><thead><tr><th>Change</th><th>Model key</th><th>Name</th><th>By</th></tr></thead><tbody>
      ${(RP.drafts || []).filter((d) => d.family_id === fam.id).map((d) => `<tr><td>${rqOpName(d.op)}</td><td class="mono">${esc(d.key)}</td>
        <td>${esc(d.op.name || (d.op.old || {}).name || "")}</td><td class="small">${esc(d.user_name || "-")}</td></tr>`).join("")}</tbody></table></div>` : ""}
    <p class="muted">Reports use the changes only after approval. Until then ${esc(fam.name)} and its waiting changes are locked.${warn ? ` ${warn} warning(s) remain.` : ""}</p>
    ${rqFields(users, "these changes")}<p id="dlg-msg" class="msg"></p>`,
    { ok: "Send", onOk: async (f) => {
      const s = rqRead(f);
      if (typeof s === "string") return s;
      try { res = await api(`/api/rp/families/${fam.id}/publish`, { method: "POST", json: s }); return ""; }
      catch (e) { return errText(e); }
    } });
  $("#dlg").classList.add("dlg-wide"); rqWire();
  const ok = await p; $("#dlg").classList.remove("dlg-wide");
  if (!ok || !res) return false;
  rqDone(res, "Publish " + fam.name);
  RP.prof = {};
  return true;
}

/* ---------- list in the ADC / PWRs settings ---------- */
const rqOpName = (o) => ({ add: "New", edit: "Edit", delete: "Delete" }[o.op] || o.op) + (o.master ? (o.master === "delete" ? " · master removed" : " · new master") : "");
const rqSum = (q) => {                                     // "graphs · 3 edited · 1 new · 2 masters"
  const ops = q.ops || [], c = (k) => ops.filter((o) => o.op === k).length, nm = ops.filter((o) => o.master).length;
  return [q.graph ? "graphs" : "", c("edit") ? c("edit") + " edited" : "", c("add") ? c("add") + " new" : "", c("delete") ? c("delete") + " deleted" : "",
    nm ? nm + " master" + (nm > 1 ? "s" : "") : ""].filter(Boolean).join(" · ");
};
const rqTitle = (q) => q.type === "family" ? `Publish <b>${esc(q.family_name || "?")}</b>${rqSum(q) ? ` <span class="small muted">${esc(rqSum(q))}</span>` : ""}`
  : q.ops && q.ops.length === 1 ? `${{ add: "Add", edit: "Edit", delete: "Delete" }[q.ops[0].op]} model <span class="mono">${esc(q.ops[0].key)}</span>${q.ops[0].name ? " · " + esc(q.ops[0].name) : ""}`
  : `Models: ${q.ops ? q.ops.length : "?"} changes`;
const rqWho = (q) => q.override ? `<span class="pill violet" title="${esc(q.reason)}">override · ${esc(q.done_by_name || "")}</span>`
  : q.reviews.map((w) => `<span class="rq-rv ${w.decision}" title="${esc(w.comment || "")}">${w.decision === "approved" ? "✓" : w.decision === "rejected" ? "✗" : "…"} ${esc(w.name || "?")}</span>`).join(" ");
async function rqLoad() {
  if (!canManage()) return;
  const r = await api("/api/rp/requests?kind=" + RP.kind);
  RQ.list = r.requests; RQ.me = r.me;
  const wait = RQ.list.filter((q) => q.status === "pending"), done = RQ.list.filter((q) => q.status !== "pending");
  const forMe = wait.filter((q) => q.reviews.some((w) => w.user_id === RQ.me && w.decision === "pending")).length;
  $("#rq-count").textContent = wait.length ? `${wait.length} waiting${forMe ? `, ${forMe} for you` : ""}` : "nothing waiting";
  $("#rq-count-wait").textContent = wait.length ? `${wait.length}${forMe ? `, ${forMe} for you` : ""}` : "";
  const row = (q) => {
    const mine = q.reviews.some((w) => w.user_id === RQ.me && w.decision === "pending") && q.status === "pending";
    const st = RQ_ST[q.status] || ["grey", q.status];
    return `<tr${mine ? ' class="rq-mine"' : ""}><td>${rqTitle(q)}${q.note ? `<div class="small muted">${esc(q.note)}</div>` : ""}</td>
      <td class="c small">${esc(q.user_name || "-")}<br><span class="muted">${esc(when(q.created_at))}</span></td>
      <td class="small">${rqWho(q)}</td>
      <td class="c"><span class="pill ${st[0]}">${st[1]}</span>${q.done_at ? `<div class="small muted">${esc(when(q.done_at))}</div>` : ""}</td>
      <td class="act"><button class="btn sm${mine ? " primary" : ""}" data-rqopen="${q.id}" type="button">${mine ? "Review" : "Open"}</button></td></tr>`;
  };
  $("#rq-rows").innerHTML = wait.length ? wait.map(row).join("") : '<tr><td colspan="5" class="empty">Nothing waiting for approval.</td></tr>';
  $("#rq-rows-done").innerHTML = done.length ? done.map(row).join("") : '<tr><td colspan="5" class="empty">Nothing finished yet.</td></tr>';
}
/* what is locked: family drafts with a waiting Publish, model keys in a waiting request */
const rqFamWaiting = (fid) => RQ.list.find((q) => q.status === "pending" && q.type === "family" && q.family_id === fid);
const rqModelWaiting = (m) => RQ.list.find((q) => q.status === "pending" && (q.ops || []).some((o) => o.key === m.key || (o.id && o.id === m.id)));

async function rqBadges() {                               // number on the ADC / PWRs tabs = waiting for my answer
  if (!canManage()) return;
  try { RQ.mine = (await api("/api/rp/requests/mine")).counts; } catch { return; }
  const put = (a, n) => {                                   // (2026-12-09) on the Settings tab + its ADC / PWRs switch
    if (!a) return;
    let s = a.querySelector(".rq-badge");
    if (!s) { s = document.createElement("span"); s.className = "rq-badge"; a.appendChild(s); }
    s.textContent = n || ""; s.hidden = !n;
    s.title = n ? `${n} request(s) waiting for your approval` : "";
  };
  put(document.querySelector('.tabs a[data-view="settings"]'), (RQ.mine.adc || 0) + (RQ.mine.pwrs || 0));
  for (const k of ["adc", "pwrs"]) put(document.querySelector(`#rset-kinds a[data-kind="${k}"]`), RQ.mine[k] || 0);
}

document.addEventListener("click", async (ev) => {           // new master file waiting in a request (ADMIN only)
  const b = ev.target.closest("button[data-rqmst]");
  if (!b) return;
  try { const r = await api("/api/rp/stage/" + b.dataset.rqmst, { blob: true }); rpSaveBlob(r.blob, r.name || b.dataset.rqmst.split("/")[1] + "_new.bin"); }
  catch (e) { toast(errText(e), true); }
});
/* ---------- open one request: what changes + preview + Approve / Reject / Cancel / Override ---------- */
function rqDiff(a, b, path = "", out = []) {             // [path, old, new] of every leaf that differs
  if (out.length > 400) return out;
  const isObj = (v) => v && typeof v === "object";
  if (isObj(a) && isObj(b) && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) rqDiff(a[k], b[k], path + (Array.isArray(a) ? `[${k}]` : (path ? "." : "") + k), out);
  } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push([path || "(all)", a, b]);
  return out;
}
const rqVal = (v) => v === undefined ? '<span class="muted">-</span>' : `<span class="mono">${esc((s => s.length > 80 ? s.slice(0, 80) + "…" : s)(JSON.stringify(v)))}</span>`;
function rqDiffTable(d) {
  if (!d.length) return '<p class="muted">No difference.</p>';
  return `<div class="table-wrap rq-diff"><table class="tbl"><thead><tr><th>Where</th><th>Before</th><th>After</th></tr></thead>
    <tbody>${d.slice(0, 400).map(([p, a, b]) => `<tr><td class="mono small">${esc(p)}</td><td class="small">${rqVal(a)}</td><td class="small">${rqVal(b)}</td></tr>`).join("")}</tbody></table></div>
    ${d.length > 400 ? `<p class="muted small">Only the first 400 differences are shown.</p>` : ""}`;
}
function rqOpsTable(ops) {
  const famName = (id) => (RP.families.find((f) => f.id === id) || {}).name || "?";
  return ops.map((o) => {
    const ov = (t) => { try { return JSON.parse(t || "{}"); } catch { return {}; } };
    const before = o.old ? { key: o.old.key, name: o.old.name, family: famName(o.old.family_id), overrides: ov(o.old.overrides) } : {};
    const after = o.op === "delete" ? {} : { key: o.key, name: o.name, family: famName(o.family_id), overrides: ov(o.overrides) };
    if (o.old && o.old.master_size) before.master = o.old.master_size + " B";      // PWRs master .bin (2026-12-09)
    if (o.op !== "delete") {
      if (o.master && o.master.stage) after.master = "new file " + o.master.size + " B";
      else if (o.master !== "delete" && before.master) after.master = before.master;
    }
    return `<h4 class="fe-h">${{ add: "Add", edit: "Edit", delete: "Delete" }[o.op]} <span class="mono">${esc(o.key)}</span> · ${esc(o.name || (o.old || {}).name || "")}
        ${o.master && o.master.stage ? `<button type="button" class="btn sm" data-rqmst="${esc(o.master.stage)}/${esc(o.key)}">Download new master</button>` : ""}</h4>
      ${rqDiffTable(rqDiff(before, after))}`;
  }).join("");
}
async function rqOpen(id) {
  let q;
  try { await rpLoadLists(true); q = (await api("/api/rp/requests/" + id)).request; } catch (e) { return toast(errText(e), true); }
  const mineRv = q.reviews.find((w) => w.user_id === RQ.me);
  const pending = q.status === "pending", canVote = pending && mineRv && mineRv.decision === "pending";
  const st = RQ_ST[q.status] || ["grey", q.status];
  const fam = q.type === "family" ? RP.families.find((f) => f.id === q.family_id) : null;
  const ops = q.type === "models" ? q.data : q.models || [];
  const body = `<p>${rqTitle({ ...q, ops, graph: q.type === "family" && !!q.data })} · sent by <b>${esc(q.user_name || "?")}</b>, ${esc(when(q.created_at))}
      · <span class="pill ${st[0]}">${st[1]}</span></p>
    ${q.note ? `<p class="rq-note">${esc(q.note)}</p>` : ""}
    <p class="small">${q.override ? `Override: ${esc(q.reason)}` : "Approvers: " + q.reviews.map((w) => `<span class="rq-rv ${w.decision}">${w.decision === "approved" ? "✓" : w.decision === "rejected" ? "✗" : "…"} ${esc(w.name || "?")}</span>${w.comment ? ` <span class="muted">“${esc(w.comment)}”</span>` : ""}`).join(" · ")}</p>
    ${q.type === "family" && q.data ? `<h4 class="fe-h">Graphs / EEPROM map <span class="hint">published v${q.version || 0} → this version</span></h4>${rqDiffTable(rqDiff(q.live || {}, q.data))}
      <h4 class="fe-h">Preview</h4><div class="rq-prow"><select id="rq-pfile"><option value="">Loading files…</option></select><select id="rq-pmodel"></select></div>
      <p id="rq-pmsg" class="msg"></p><div id="rq-prev" class="rq-prev"></div>` : ""}
    ${ops.length ? (q.type === "family" ? `<h4 class="fe-h">Models of ${esc(q.family_name || "")} <span class="hint">${ops.length} change(s)</span></h4>` : "") + rqOpsTable(ops) : ""}
    ${pending ? `<div class="rq-act">
      ${canVote ? `<label class="form">Comment <span class="hint">needed to Reject</span><input id="rq-comment" maxlength="500"></label>
        <button type="button" class="btn primary" data-rqdo="approve">Approve</button><button type="button" class="btn danger" data-rqdo="reject">Reject</button>` : ""}
      ${q.user_id === RQ.me || isSuper() ? '<button type="button" class="btn" data-rqdo="cancel">Cancel request</button>' : ""}
      ${isSuper() ? '<button type="button" class="btn" data-rqdo="override">Publish now (override)…</button>' : ""}
    </div><p id="rq-msg" class="msg"></p>` : ""}`;
  const p = ask(`Request #${q.id}`, body, { ok: "Close", cancel: false });
  $("#dlg").classList.add("dlg-wide", "dlg-xwide");
  if (q.type === "family" && q.data) rqPrevInit(q, fam).catch((e) => msg($("#rq-pmsg"), errText(e), "err"));
  const onDo = async (ev) => {
    const b = ev.target.closest("button[data-rqdo]"); if (!b) return;
    const m = $("#rq-msg"), act = b.dataset.rqdo;
    try {
      if (act === "approve" || act === "reject") {
        const comment = $("#rq-comment").value.trim();
        if (act === "reject" && !comment) return msg(m, "Write why you reject it (the sender sees it).", "err");
        const r = await api(`/api/rp/requests/${q.id}/review`, { method: "POST", json: { decision: act, comment } });
        toast(r.status === "approved" ? "Approved: everyone said yes, it is applied now" : r.status === "rejected" ? "Rejected" : `Approved (waiting for ${r.left} more)`);
      } else if (act === "cancel") {
        await api(`/api/rp/requests/${q.id}/cancel`, { method: "POST" }); toast("Request cancelled");
      } else {
        const reason = prompt0(m); if (!reason) return;
        await api(`/api/rp/requests/${q.id}/override`, { method: "POST", json: { reason } }); toast("Applied now (override)");
      }
      $("#dlg").close(); RP.prof = {};
      rqAfter();
    } catch (e) { msg(m, errText(e), "err"); }
  };
  $("#dlg-body").addEventListener("click", onDo);
  await p;
  $("#dlg-body").removeEventListener("click", onDo);
  $("#dlg").classList.remove("dlg-wide", "dlg-xwide");
}
function prompt0(m) {                                     // override reason: a field shown under the buttons (no window.prompt)
  let el = $("#rq-oreason");
  if (!el) {
    m.insertAdjacentHTML("beforebegin", `<label class="form" id="rq-orow">Reason for publishing without approval <span class="hint">required, kept in the history</span>
      <input id="rq-oreason" maxlength="500"></label>`);
    msg(m, "Write the reason, then press Publish now again.", "warn"); $("#rq-oreason").focus(); return "";
  }
  const v = el.value.trim();
  if (!v) { msg(m, "Write the reason first.", "err"); return ""; }
  return v;
}
async function rqPrevInit(q, fam) {
  const r = await api("/api/rp/files?kind=" + q.kind);
  const fs = r.files, ms = RP.models.filter((m) => m.family_id === q.family_id);
  const mine = (f) => ms.some((m) => m.key === f.rp_key);
  const list = [...fs.filter(mine), ...fs.filter((f) => !mine(f))];
  $("#rq-pfile").innerHTML = list.length ? list.map((f) => `<option value="${f.id}">${esc(f.name)}${f.model_name ? " · " + esc(f.model_name) : ""}</option>`).join("")
    : '<option value="">No files in this tab to preview with</option>';
  const setModels = () => {
    const f = list.find((x) => String(x.id) === $("#rq-pfile").value), cur = f && ms.find((m) => m.key === f.rp_key);
    $("#rq-pmodel").innerHTML = '<option value="">Family only</option>' + ms.map((m) => `<option value="${m.id}"${cur && cur.id === m.id ? " selected" : ""}>${esc(m.key)} · ${esc(m.name)}</option>`).join("");
  };
  const bytes = {};
  const draw = async () => {
    const id = $("#rq-pfile").value, box = $("#rq-prev"), pm = $("#rq-pmsg");
    if (!id) { box.innerHTML = ""; return; }
    try {
      if (!bytes[id]) bytes[id] = new Uint8Array(await (await api("/api/files/" + id, { blob: true })).blob.arrayBuffer());
      const b = bytes[id], f = list.find((x) => String(x.id) === id), m = ms.find((x) => String(x.id) === $("#rq-pmodel").value);
      if (b.length !== q.data.size) { box.innerHTML = ""; return msg(pm, `File is ${b.length} bytes, this family reads ${q.data.size} bytes.`, "warn"); }
      const P = rpProfileFor(q.data, m ? m.overrides || {} : {});
      if (!Object.keys(P.series || {}).length) { box.innerHTML = ""; return msg(pm, "This version has nothing to draw.", "warn"); }
      box.innerHTML = rpRender(P, b, { file: f, model: m || { name: fam ? fam.name : "" }, sku: f.name.replace(/\.bin$/i, "") });
      rpFit(); msg(pm, "");
    } catch (e) { box.innerHTML = ""; msg(pm, "Preview failed: " + (e.code ? errText(e) : e.message), "err"); }
  };
  $("#rq-pfile").addEventListener("change", () => { setModels(); draw(); });
  $("#rq-pmodel").addEventListener("change", draw);
  setModels(); draw();
}
function rqAfter() {                                      // something changed: lists, badges, the open family editor
  RQ.approvers = null;
  if (view === "rpt" || view === "rset") loadRpt().catch(() => {});
  if (view === "fam" && FE.id) openFamily(FE.id);
  rqBadges();
}
$("#rq-rows").addEventListener("click", (ev) => { const b = ev.target.closest("button[data-rqopen]"); if (b) rqOpen(Number(b.dataset.rqopen)); });
$("#fe-lock").addEventListener("click", () => { if (FE.lock) rqOpen(FE.lock); });

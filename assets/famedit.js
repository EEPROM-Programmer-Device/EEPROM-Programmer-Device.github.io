/* Family editor: #family-<id> (ADMIN / Extra ADMIN only).
   Edit the draft profile of a report family with forms (General, Sensors, Series, Graphs, Tables) or raw JSON,
   check it, preview it on a real .bin with one model's changes, Save draft / Publish / Discard draft / History (load an old
   version as the draft) / Duplicate (new family from this one).
   Uses report.js at run time (RP, rpN, rpMerge, rpRender, rpFit, rpItemKey ...): this file loads before report.js
   (report.js starts the app), so nothing here touches report.js while loading. */

let FE = { id: 0 };
const FE_CONV = ["therm", "bit", "nibble", "field", "lin", "table", "volt"];
const FE_TYPES = ["line", "step", "mark", "markv", "point", "levelmap", "vacline"];
const FE_SYMS = ["", "x", "plus", "circle", "square", "triangle", "diamond", "star", "dash"];
const FE_TABS = [["general", "General"], ["sensors", "Sensors"], ["series", "Series"], ["graphs", "Graphs"], ["tables", "Tables"], ["json", "JSON"]];
const feClone = (o) => JSON.parse(JSON.stringify(o ?? {}));
const feHex = (n) => "0x" + hex(n, 3);
const fePath = (p) => esc(JSON.stringify(p));
const feGet = (p) => p.reduce((o, k) => (o == null ? undefined : o[k]), FE.P);
function feSet(p, v) {                                   // v undefined = remove the key
  let o = FE.P;
  for (let i = 0; i < p.length - 1; i++) {
    if (o[p[i]] == null || typeof o[p[i]] !== "object") o[p[i]] = typeof p[i + 1] === "number" ? [] : {};
    o = o[p[i]];
  }
  const k = p[p.length - 1];
  if (v === undefined) { if (Array.isArray(o)) o[k] = null; else delete o[k]; } else o[k] = v;
}

/* ---------- inputs: data-p = JSON path in the profile, data-t = how to read the value ---------- */
function feIn(p, t = "text", { ph = "", w = "", opts = null, dis = false, title = "" } = {}) {
  const v = feGet(p), at = `data-p="${fePath(p)}" data-t="${t}"${dis ? " disabled" : ""}${title ? ` title="${esc(title)}"` : ""}`;
  const st = w ? ` style="width:${w}"` : "";
  if (t === "bool") return `<input type="checkbox" ${at}${v ? " checked" : ""}>`;
  if (t === "on") return `<input type="checkbox" ${at}${v !== false ? " checked" : ""}>`;   // default on: unticked = false
  if (t === "sel") return `<select ${at}${st}>${opts.map((o) => { const [val, lab] = Array.isArray(o) ? o : [o, o];
    return `<option value="${esc(val)}"${String(v ?? "") === String(val) ? " selected" : ""}>${esc(lab)}</option>`; }).join("")}</select>`;
  if (t === "color") return `<span class="fe-color"><input type="color" ${at} value="${/^#[0-9a-f]{6}$/i.test(v || "") ? v.toLowerCase() : "#000000"}">
    <input class="fe-ctext" ${at.replace('data-t="color"', 'data-t="ctext"')} value="${esc(v ?? "")}" maxlength="7" spellcheck="false"></span>`;
  if (t === "lines") return `<textarea ${at} rows="4" spellcheck="false">${esc((v || []).join("\n"))}</textarea>`;
  if (t === "pad") return `<input ${at}${st} value="${esc((v || []).join(", "))}" placeholder="4, 4, 2">`;
  const val = t === "hex" && typeof v === "number" ? feHex(v) : v ?? "";
  return `<input ${at}${st} value="${esc(val)}" placeholder="${esc(ph)}" spellcheck="false"${t === "num" ? ' inputmode="decimal"' : ""}${t === "hex" ? ' class="mono"' : ""}>`;
}
function feRead(el) {
  const t = el.dataset.t, v = el.value.trim();
  switch (t) {
    case "bool": return el.checked ? true : undefined;
    case "on": return el.checked ? undefined : false;
    case "num": return v === "" ? undefined : Number.isFinite(Number(v)) ? Number(v) : v;   // a bad number stays text: the check shows it
    case "hex": return v === "" ? undefined : /^0x[0-9a-f]+$/i.test(v) ? "0x" + v.slice(2).toUpperCase() : /^[0-9a-f]+$/i.test(v) ? "0x" + v.toUpperCase() : v;
    case "sel": return v === "" ? undefined : el.dataset.num ? Number(v) : v;
    case "color": return el.value.toUpperCase();
    case "ctext": return v === "" ? undefined : v.toUpperCase();
    case "lines": { const a = el.value.split("\n").map((s) => s.trim()).filter(Boolean); return a.length ? a : undefined; }
    case "pad": { const a = v.split(/[ ,]+/).filter(Boolean).map(Number); return a.length ? a : undefined; }
    default: return v === "" ? undefined : v;
  }
}
const feTd = (html, cls = "") => `<td${cls ? ` class="${cls}"` : ""}>${html}</td>`;
const feAct = (act, arg, label, cls = "", title = "") => `<button type="button" class="btn sm ${cls}" data-act="${act}" data-arg="${fePath(arg)}"${title ? ` title="${esc(title)}"` : ""}>${label}</button>`;
const feMove = (path, i, n) => `${i ? feAct("up", [path, i], "↑", "fe-mv", "Move up") : '<span class="fe-mv0"></span>'}${i < n - 1 ? feAct("down", [path, i], "↓", "fe-mv", "Move down") : '<span class="fe-mv0"></span>'}`;
const feDel = (path, key) => feAct("del", [path, key], "✕", "danger fe-x", "Remove");
const feField = (label, html, hint = "") => `<label class="fe-f"><span>${esc(label)}${hint ? ` <span class="hint">${esc(hint)}</span>` : ""}</span>${html}</label>`;

/* ---------- open / load ---------- */
async function openFamily(id) {
  if (FE.keep && FE.id === id) { FE.keep = false; return; }   // came back from "stay on this page"
  const m = $("#fe-msg");
  $("#fe-body").innerHTML = ""; $("#fe-prev").innerHTML = ""; msg(m, "Loading…");
  try {
    await rpLoadLists(true);
    const fam = (await api("/api/rp/families/" + id)).family;
    const pub = fam.profile && Object.keys(fam.profile).length ? fam.profile : null;
    const lf = (RP.families || []).find((x) => x.id === id);
    FE = { id, fam, P: feClone(fam.draft || pub || {}), name: fam.name, grp: fam.grp || "", base: fam.updated_at, dirty: false, lock: lf ? lf.pending_req || 0 : 0,
      tab: FE.id === id ? FE.tab : "general", gi: FE.id === id ? FE.gi || 0 : 0, files: null, bytes: {}, check: { E: [], W: [] } };
    RP.kind = fam.kind; setTab(fam.kind);
    $("#fe-back").href = "#settings-" + fam.kind; $("#fe-back").textContent = "← " + RP_KIND_NAME[fam.kind] + " settings";
    msg(m, "");
    feTabs(); feDraw(); feState(); feCheckShow();
    fePrevInit().catch((e) => msg($("#fe-pmsg"), errText(e), "err"));
  } catch (e) { msg(m, errText(e), "err"); }
}
function feState() {
  const f = FE.fam, s = [];
  s.push(f.version ? `Published v${f.version}.${f.minor || 0}` : "Never published (reports use the draft)");
  if (FE.lock) s.push(`🔒 Publish request #${FE.lock} is waiting for approval: the draft is locked (Cancel the request to edit)`);
  if (FE.dirty) s.push("unsaved changes");
  else if (f.draft) s.push(`draft saved${f.updated_by_name ? " by " + f.updated_by_name : ""}, ${ago(FE.base)}`);
  else s.push("no draft (editing a copy of the published version)");
  $("#fe-title").textContent = FE.name + " · family";
  $("#fe-state").textContent = s.join(" · ");
  $("#fe-state").className = "muted small-note" + (FE.dirty ? " fe-dirty" : "");
  $("#fe-save").disabled = !FE.dirty || !!FE.lock;
  $("#fe-discard").disabled = (!FE.dirty && !f.draft) || !!FE.lock;
  $("#fe-publish").disabled = (!FE.dirty && !f.draft) || FE.check.E.length > 0 || !!FE.lock;
  $("#fe-publish").title = FE.lock ? "Waiting for approval" : FE.check.E.length ? "Fix the errors first" : !FE.dirty && !f.draft ? "Nothing to publish: no draft" : "";
  $("#fe-lock").hidden = !FE.lock;
}
function feTabs() {
  $("#fe-tabs").innerHTML = FE_TABS.map(([k, t]) => `<button type="button" role="tab" data-ft="${k}" class="${k === FE.tab ? "on" : ""}">${t}
    ${FE.check.E.some((e) => e[0] === k) ? '<span class="cnt fe-bad">!</span>' : FE.check.W.some((e) => e[0] === k) ? '<span class="cnt fe-warn">!</span>' : ""}</button>`).join("");
}

/* ---------- tabs ---------- */
function feDraw() {
  const P = FE.P, b = $("#fe-body");
  const sens = Object.keys(P.sensors || {}), ser = Object.keys(P.series || {});
  if (FE.tab === "general") {
    b.innerHTML = `<div class="fe-grid">
      ${FE.fam.kind === "pwrs" ? feField("Software name", `<input id="fe-name" value="${esc(FE.name)}" maxlength="40">`, "e.g. RX-20HNB1")
          + feField("Series (tree)", `<input id="fe-grp" value="${esc(FE.grp)}" maxlength="40">`, "e.g. HNB: groups the software in the list")
        : feField("Family name", `<input id="fe-name" value="${esc(FE.name)}" maxlength="40">`)}
      ${feField("EEPROM size", feIn(["size"], "num", { ph: "4096" }), "bytes")}
      ${feField("Thermistor supply", feIn(["vsupply"], "num", { ph: "5" }), "V")}
    </div>
    ${FE.fam.kind === "pwrs" ? `<h4 class="fe-h">Identify the model <a class="fe-help" href="help.html#f-ident" target="_blank" rel="noopener">guide ↗</a> <span class="hint">drawing no. beside the checksum; a file of this size whose checksum is right here is read as this family's</span></h4><div class="fe-grid">
      ${feField("Checksum at", feIn(["ident", "sum"], "hex", { ph: "0x3FE" }), "2 bytes")}
      ${feField("Drawing no. at", feIn(["ident", "dwg"], "hex", { ph: "0x3FA" }), "3 bytes")}
      ${feField("Group at", feIn(["ident", "grp"], "hex", { ph: "0x3FD" }), "1 byte")}
    </div>
    <h4 class="fe-h">Software version <a class="fe-help" href="help.html#f-ver" target="_blank" rel="noopener">guide ↗</a> <span class="hint">traceability byte: upper 4 bits = main, lower 4 bits = compressor (1-9, 10 = A ...); empty address = no Software table.
      The compressor name differs per model: set it in Edit model</span></h4><div class="fe-grid">
      ${feField("Version at", feIn(["ident", "ver"], "hex", { ph: "0x405" }), "1 byte")}
      ${feField("Main name", feIn(["ident", "main"], "text", { ph: "HNB" }), "e.g. HNB -> HNB1")}
    </div>` : ""}
    <h4 class="fe-h">Log (graphs) <a class="fe-help" href="help.html#f-log" target="_blank" rel="noopener">guide ↗</a></h4><div class="fe-grid">
      ${feField("Points", feIn(["log", "points"], "num", { ph: "252" }), "per series")}
      ${feField("Number of data at", feIn(["log", "count"], "hex", { ph: "0xF54" }), "1 byte")}
      ${feField("Days", feIn(["log", "days"], "num", { ph: "21" }))}
      ${feField("Points per day", feIn(["log", "perDay"], "num", { ph: "12" }))}
      ${feField("Index 0 = newest", feIn(["log", "newestFirst"], "bool"), "drawn at the right")}
      ${feField("X axis label", feIn(["log", "label"], "text", { ph: "Recording data per 2 hour for 21 days" }))}
    </div>
    <h4 class="fe-h">Voltage (series convert = volt) <a class="fe-help" href="help.html#f-volt" target="_blank" rel="noopener">guide ↗</a></h4><div class="fe-grid">
      ${feField("Supply vs", feIn(["volt", "vs"], "num", { ph: "5" }), "V")}
      ${feField("Divider ratio", feIn(["volt", "ratio"], "num", { ph: "0.005656" }))}
      ${feField("Peak factor", feIn(["volt", "peak"], "num", { ph: "1.414" }))}
    </div>`;
  } else if (FE.tab === "sensors") {
    const used = (k) => ser.filter((s) => P.series[s].sensor === k).length;
    b.innerHTML = `<p class="muted small-note">Thermistor: T = 1 / (ln(R / R0) / B + 1 / (273.15 + T0)) − 273.15, R from the divider with R pair. Renaming a sensor also renames it in Series. <a class="fe-help" href="help.html#f-sensors" target="_blank" rel="noopener">guide ↗</a></p>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th>Name</th><th class="c">T0 °C</th><th class="c">B</th><th class="c">R0 kΩ</th><th class="c">R pair kΩ</th><th class="c">Used by</th><th></th></tr></thead>
    <tbody>${sens.map((k) => `<tr>${feTd(`<input class="mono" value="${esc(k)}" data-ren="${fePath(["sensors"])}" data-old="${esc(k)}" style="width:8ch">`)}
      ${[0, 1, 2, 3].map((i) => feTd(feIn(["sensors", k, i], "num", { w: "9ch" }), "c")).join("")}
      ${feTd(used(k) ? used(k) + " series" : '<span class="muted">-</span>', "c small")}${feTd(feDel(["sensors"], k), "act")}</tr>`).join("")
      || '<tr><td colspan="7" class="empty">No sensors.</td></tr>'}</tbody></table></div>
    ${feAct("add", ["sensors"], "+ Sensor")}`;
  } else if (FE.tab === "series") {
    const inG = (k) => (P.graphs || []).reduce((n, g) => n + g.items.filter((it) => it.s === k || it.on === k).length, 0);
    b.innerHTML = `<p class="muted small-note">One series = one block of log bytes (${P.log?.points || "?"} bytes from the address). Renaming an ID also renames it in Graphs
      (models that hide it by the old ID need to be ticked again).</p>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th>ID</th><th>Name</th><th class="c">Address</th><th class="c">Convert</th><th class="c">Sensor</th>
      <th class="c">Bit</th><th class="c">Len</th><th class="c">High<br>nibble</th><th class="c">×</th><th class="c">+</th><th class="c">Table</th><th class="c">In<br>graphs</th><th></th></tr></thead>
    <tbody>${ser.map((k) => { const s = P.series[k], c = s.conv;
      return `<tr>${feTd(`<input class="mono" value="${esc(k)}" data-ren="${fePath(["series"])}" data-old="${esc(k)}" style="width:12ch">`)}
        ${feTd(feIn(["series", k, "name"], "text"), "fe-grow")}${feTd(feIn(["series", k, "addr"], "hex", { w: "8ch" }), "c")}
        ${feTd(feIn(["series", k, "conv"], "sel", { opts: FE_CONV }).replace("<select", '<select data-redraw="1"'), "c")}
        ${feTd(feIn(["series", k, "sensor"], "sel", { opts: [["", "-"], ...sens], dis: c !== "therm" }), "c")}
        ${feTd(feIn(["series", k, "bit"], "num", { w: "4ch", dis: c !== "bit" && c !== "field", title: "bit position (0 = lowest)" }), "c")}
        ${feTd(feIn(["series", k, "len"], "num", { w: "4ch", dis: c !== "field", ph: "1", title: "number of bits" }), "c")}
        ${feTd(feIn(["series", k, "hi"], "bool", { dis: c !== "nibble" }), "c")}
        ${feTd(feIn(["series", k, "mul"], "num", { w: "6ch", dis: !["nibble", "field", "lin"].includes(c) }), "c")}
        ${feTd(feIn(["series", k, "add"], "num", { w: "6ch", dis: c !== "field" && c !== "lin", ph: "0" }), "c")}
        ${feTd(feIn(["series", k, "table"], "sel", { opts: [["", "-"], ...Object.keys(P.tables || {})], dis: c !== "table" }), "c")}
        ${feTd(inG(k) || '<span class="muted">-</span>', "c small")}${feTd(feDel(["series"], k), "act")}</tr>`; }).join("")
      || '<tr><td colspan="13" class="empty">No series.</td></tr>'}</tbody></table></div>
    ${feAct("add", ["series"], "+ Series")}`;
  } else if (FE.tab === "graphs") feDrawGraphs(b, ser);
  else if (FE.tab === "tables") feDrawTables(b);
  else {
    b.innerHTML = `<p class="muted small-note">The whole draft as JSON (also the lookup tables, e.g. humidity). Apply = replace the draft with this text.</p>
      <textarea id="fe-json" class="fe-json" spellcheck="false">${esc(JSON.stringify(P, null, 1))}</textarea>
      <div class="fe-row">${feAct("json", [], "Apply JSON", "primary")}<p id="fe-jmsg" class="msg"></p></div>`;
  }
}
function feDrawGraphs(b, ser) {
  const G = FE.P.graphs || [];
  if (FE.gi >= G.length) FE.gi = Math.max(0, G.length - 1);
  const gi = FE.gi, g = G[gi];
  const sel = `<div class="rpt-zones fe-gsel">${G.map((x, i) => `<button type="button" data-gi="${i}" class="${i === gi ? "on" : ""}">Graph ${i + 1}: ${esc(x.title || "")}</button>`).join("")}
    ${feAct("addg", [], "+ Graph")}</div>`;
  if (!g) { b.innerHTML = sel + '<p class="empty">No graphs.</p>'; return; }
  const gp = ["graphs", gi], sopts = [["", "-"], ...ser.map((k) => [k, `${FE.P.series[k].name || k} (${k})`])];
  const lv = g.levels || [], its = g.items || [];
  const need = { mark: ["y"], markv: ["base"], step: ["y0", "y1"], vacline: ["y0", "y1"] };
  b.innerHTML = sel + `<div class="fe-grid">
      ${feField("Title", feIn([...gp, "title"], "text"))}
      ${feField("Y min", feIn([...gp, "y", 0], "num"))}${feField("Y max", feIn([...gp, "y", 1], "num"))}
      ${feField("Y step", feIn([...gp, "yStep"], "num"))}${feField("Unit", feIn([...gp, "unit"], "text", { ph: "°C" }))}
      ${feField("Y axis label", feIn([...gp, "yLabel"], "text", { ph: "Temperature (°C)" }))}
      <div class="fe-f fe-gbtn">${gi ? feAct("gleft", [gi], "← Move") : ""}${gi < G.length - 1 ? feAct("gright", [gi], "Move →") : ""}${feAct("delg", [gi], "Delete graph", "danger")}</div>
    </div>
    <h4 class="fe-h">Level lines <span class="hint">fixed horizontal lines with a label at the right</span></h4>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th></th><th>Label</th><th class="c">y</th><th class="c">Color</th><th class="c">Dashed</th><th class="c" title="untick = label only, no line">Line</th><th></th></tr></thead>
    <tbody>${lv.map((l, i) => `<tr>${feTd(feMove([...gp, "levels"], i, lv.length), "fe-mvc")}${feTd(feIn([...gp, "levels", i, "label"], "text"), "fe-grow")}
      ${feTd(feIn([...gp, "levels", i, "y"], "num", { w: "7ch" }), "c")}${feTd(feIn([...gp, "levels", i, "color"], "color"), "c")}
      ${feTd(feIn([...gp, "levels", i, "dash"], "bool"), "c")}${feTd(feIn([...gp, "levels", i, "line"], "on"), "c")}${feTd(feDel([...gp, "levels"], i), "act")}</tr>`).join("")
      || '<tr><td colspan="7" class="empty">No level lines.</td></tr>'}</tbody></table></div>
    ${feAct("addl", [gi], "+ Level line")}
    <h4 class="fe-h">Items <span class="hint">drawn in this order · line = value, step = 0/1 band (y0 → y1), mark = symbol at y when set,
      markv = base + value, point = symbol at the value, levelmap = value → level, vacline = line only while "on" series is set</span></h4>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th></th><th>Series</th><th class="c">Type</th><th class="c">Color</th><th class="c">Symbol</th>
      <th class="c">y</th><th class="c">y0</th><th class="c">y1</th><th class="c">base</th><th class="c">beyond</th><th></th><th></th></tr></thead>
    <tbody>${its.map((it, i) => { const ip = [...gp, "items", i], t = it.type, nd = need[t] || [];
      const num = (k) => feTd(feIn([...ip, k], "num", { w: "6ch", dis: !nd.includes(k) && !(k === "beyond" && ["line", "point", "mark", "markv"].includes(t)) }), "c");
      const more = FE_MORE.filter(([k, ty]) => it[k] != null && (!ty || ty.includes(t))).length;
      return `<tr>${feTd(feMove([...gp, "items"], i, its.length), "fe-mvc")}${feTd(feIn([...ip, "s"], "sel", { opts: sopts }), "fe-grow")}
        ${feTd(feIn([...ip, "type"], "sel", { opts: FE_TYPES }).replace("<select", '<select data-redraw="1"'), "c")}${feTd(feIn([...ip, "color"], "color"), "c")}
        ${feTd(feIn([...ip, "sym"], "sel", { opts: FE_SYMS.map((s) => [s, s || "dot"]), dis: !["mark", "markv", "point"].includes(t) }), "c")}
        ${num("y")}${num("y0")}${num("y1")}${num("base")}${num("beyond")}
        ${feTd(feAct("more", [gi, i], "More" + (more ? ` (${more})` : "") + "…", "", "label at right, line width, scale, offset, on, level map"), "c")}${feTd(feDel([...gp, "items"], i), "act")}</tr>`; }).join("")
      || '<tr><td colspan="12" class="empty">No items.</td></tr>'}</tbody></table></div>
    ${feAct("addi", [gi], "+ Item")}`;
}
function feDrawTables(b) {
  const P = FE.P, sw = P.software || [], cn = P.counters || [], hs = P.history, er = P.errors, co = P.cooling;
  const hn = Object.keys(hs?.names || {}).sort();
  b.innerHTML = `<h4 class="fe-h">Software <span class="hint">stock no. = 3 words W0 W1 W2 (6 bytes) shown W2 W1 W0, pad = digits of W0, W1, W2</span></h4>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th></th><th>Name</th><th class="c">Stock no. at</th><th class="c">Pad</th><th class="c">Parameter ver. at</th><th class="c">Core ver. at</th><th></th></tr></thead>
    <tbody>${sw.map((s, i) => `<tr>${feTd(feMove(["software"], i, sw.length), "fe-mvc")}${feTd(feIn(["software", i, "name"], "text"), "fe-grow")}
      ${feTd(feIn(["software", i, "stock", "addr"], "hex", { w: "8ch" }), "c")}${feTd(feIn(["software", i, "stock", "pad"], "pad", { w: "9ch" }), "c")}
      ${feTd(feIn(["software", i, "para"], "hex", { w: "8ch" }), "c")}${feTd(feIn(["software", i, "core"], "hex", { w: "8ch" }), "c")}${feTd(feDel(["software"], i), "act")}</tr>`).join("")
      || '<tr><td colspan="7" class="empty">No software rows.</td></tr>'}</tbody></table></div>${feAct("adds", [], "+ Software")}

    <h4 class="fe-h">Counters <span class="hint">2 bytes big-endian × mul · renaming one: models that hide it need to be ticked again</span></h4>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th></th><th>Name</th><th class="c">Address</th><th class="c">×</th><th class="c">Unit</th><th></th></tr></thead>
    <tbody>${cn.map((c, i) => `<tr>${feTd(feMove(["counters"], i, cn.length), "fe-mvc")}${feTd(feIn(["counters", i, "name"], "text"), "fe-grow")}
      ${feTd(feIn(["counters", i, "addr"], "hex", { w: "8ch" }), "c")}${feTd(feIn(["counters", i, "mul"], "num", { w: "5ch", ph: "1" }), "c")}
      ${feTd(feIn(["counters", i, "unit"], "text", { w: "8ch" }), "c")}${feTd(feDel(["counters"], i), "act")}</tr>`).join("")
      || '<tr><td colspan="6" class="empty">No counters.</td></tr>'}</tbody></table></div>${feAct("addc", [], "+ Counter")}

    <h4 class="fe-h">History (failure codes) ${hs ? feAct("drop", ["history"], "Remove section", "danger") : feAct("mk", ["history"], "+ Add section")}</h4>
    ${hs ? `<div class="fe-grid">${feField("Codes at", feIn(["history", "code"], "hex"), "1 byte each")}${feField("Elapse days at", feIn(["history", "days"], "hex"))}
      ${feField("Rows", feIn(["history", "n"], "num", { ph: "4" }), "last … oldest")}</div>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th class="c">Code (hex)</th><th>Failure name</th><th></th></tr></thead>
    <tbody>${hn.map((k) => `<tr>${feTd(`<input class="mono" value="${esc(k)}" maxlength="2" data-ren="${fePath(["history", "names"])}" data-old="${esc(k)}" style="width:5ch">`, "c")}
      ${feTd(feIn(["history", "names", k], "text"), "fe-grow")}${feTd(feDel(["history", "names"], k), "act")}</tr>`).join("")}</tbody></table></div>
    ${feAct("addh", [], "+ Code")}` : ""}

    <h4 class="fe-h">Error table ${er ? feAct("drop", ["errors"], "Remove section", "danger") : feAct("mk", ["errors"], "+ Add section")}</h4>
    ${er ? `<div class="fe-grid">${feField("Day from 1st at", feIn(["errors", "first"], "hex"), "2 bytes per row")}${feField("Day from last at", feIn(["errors", "last"], "hex"))}
      ${feField("Total frequency at", feIn(["errors", "count"], "hex"))}</div>
    <div class="table-wrap"><table class="tbl fe-tbl"><thead><tr><th></th><th class="c">Row</th><th>Error name</th><th class="c">Addresses (1st / last / total)</th><th></th></tr></thead>
    <tbody>${(er.names || []).map((nm, i) => `<tr>${feTd(feMove(["errors", "names"], i, er.names.length), "fe-mvc")}${feTd(i + 1, "c small")}
      ${feTd(feIn(["errors", "names", i], "text"), "fe-grow")}
      ${feTd(["first", "last", "count"].map((k) => { const a = rpN(er[k] ?? "x"); return Number.isFinite(a) ? feHex(a + 2 * i) : "?"; }).join(" / "), "c small mono")}
      ${feTd(feDel(["errors", "names"], i), "act")}</tr>`).join("")}</tbody></table></div>${feAct("adde", [], "+ Error row")}
    <p class="muted small-note">Each row reads its own address (row number × 2), so moving a row changes which bytes it shows.</p>` : ""}

    <h4 class="fe-h">Cooling (compressor time) ${co ? feAct("drop", ["cooling"], "Remove section", "danger") : feAct("mk", ["cooling"], "+ Add section")}</h4>
    ${co ? `<div class="fe-grid">${feField("Title", feIn(["cooling", "title"], "text", { ph: "Cooling" }))}
      ${feField("F valve at", feIn(["cooling", "f"], "hex"), "4 bytes per day")}${feField("R valve at", feIn(["cooling", "r"], "hex"), "empty = none")}
      ${feField("Days", feIn(["cooling", "days"], "num"))}${feField("×", feIn(["cooling", "mul"], "num"))}${feField("Unit", feIn(["cooling", "unit"], "text"))}
      ${feField("Speed ranges", feIn(["cooling", "ranges"], "lines"), "one per line, 4 = 1 byte each")}</div>` : ""}

    <h4 class="fe-h">Lookup tables</h4>
    <p class="muted small-note">${Object.keys(P.tables || {}).map((k) => `<span class="mono">${esc(k)}</span> (${(P.tables[k] || []).length} values)`).join(", ") || "none"} · edit them in the JSON tab.</p>`;
}

/* ---------- checks (errors block Publish, warnings do not) ---------- */
function feCheck(P) {
  const E = [], W = [], size = Number(P.size) || 0;
  const err = (t, s) => E.push([t, s]), warn = (t, s) => W.push([t, s]);
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const addr = (t, where, v, len = 1, need = true) => {
    if (v == null || v === "") { if (need) err(t, `${where}: address missing`); return; }
    const n = typeof v === "number" ? v : /^0x[0-9a-f]+$/i.test(String(v)) ? parseInt(String(v).slice(2), 16) : NaN;
    if (!Number.isInteger(n)) err(t, `${where}: "${v}" is not a hex address`);
    else if (size && (n < 0 || n + len > size)) err(t, `${where}: ${feHex(n)}${len > 1 ? "–" + feHex(n + len - 1) : ""} is outside the EEPROM (0x000–${feHex(size - 1)})`);
  };
  const color = (t, where, c) => { if (c != null && !/^#[0-9a-f]{6}$/i.test(c)) err(t, `${where}: color "${c}" (use #RRGGBB)`); };
  if (!Number.isInteger(P.size) || P.size <= 0) err("general", "EEPROM size must be a whole number of bytes");
  const L = P.log || {}, pts = L.points;
  const idOnly = !P.log && !Object.keys(P.series || {}).length && !(P.graphs || []).length;   // PWRs before decoding: identify only
  if (!idOnly) {
    if (!Number.isInteger(pts) || pts <= 0) err("general", "Log points must be a whole number > 0");
    addr("general", "Number of data", L.count, 1, false);            // empty = every point has data (PWRs without a count byte)
    if (!isNum(L.perDay) || L.perDay <= 0) err("general", "Points per day must be > 0");
  }
  if (FE.fam.kind === "pwrs") {
    const id = P.ident || {};
    addr("general", "Checksum", id.sum, 2); addr("general", "Drawing no.", id.dwg, 3); addr("general", "Group", id.grp); addr("general", "Software version", id.ver, 1, false);
    if (id.comp) warn("general", `Compressor name "${id.comp}" in the family is not used any more: it is set per model (Edit model). Remove it in the JSON tab.`);
  }
  if (!/\S/.test(FE.name || "")) err("general", "Family name is empty");
  const sens = P.sensors || {};
  for (const [k, a] of Object.entries(sens)) {
    if (!Array.isArray(a) || a.length !== 4 || !a.every(isNum)) err("sensors", `Sensor ${k}: needs 4 numbers (T0, B, R0, R pair)`);
    else if (a[1] <= 0 || a[2] <= 0 || a[3] <= 0) err("sensors", `Sensor ${k}: B, R0 and R pair must be > 0`);
  }
  const ser = P.series || {};
  for (const [k, s] of Object.entries(ser)) {
    const w = `Series ${k}`;
    if (!FE_CONV.includes(s.conv)) err("series", `${w}: convert "${s.conv ?? ""}" unknown`);
    addr("series", w, s.addr, Number.isInteger(pts) ? Math.ceil(pts / (s.div > 1 ? s.div : 1)) : 1);   // div: JSON only (one byte for div points)
    if (s.conv === "therm" && !sens[s.sensor]) err("series", `${w}: sensor "${s.sensor ?? ""}" does not exist`);
    if (s.conv === "bit" && !(Number.isInteger(s.bit) && s.bit >= 0 && s.bit <= 7)) err("series", `${w}: bit must be 0–7`);
    if (["nibble", "field", "lin"].includes(s.conv) && s.mul != null && !isNum(s.mul)) err("series", `${w}: × must be a number`);
    if ((s.conv === "field" || s.conv === "lin") && s.add != null && !isNum(s.add)) err("series", `${w}: + must be a number`);
    if (s.conv === "field" && !(Number.isInteger(s.bit ?? 0) && (s.bit ?? 0) >= 0 && Number.isInteger(s.len ?? 1) && (s.len ?? 1) >= 1 && (s.bit ?? 0) + (s.len ?? 1) <= 8))
      err("series", `${w}: bit + len must fit in one byte (bit 0–7, len ≥ 1)`);
    if (s.conv === "table" && !Array.isArray((P.tables || {})[s.table])) err("series", `${w}: lookup table "${s.table ?? ""}" does not exist`);
    if (s.conv === "volt" && !(isNum(P.volt?.ratio) && P.volt.ratio > 0)) err("general", `${w} uses volt: set the divider ratio`);
    if (!s.name) warn("series", `${w}: no name (the ID is shown)`);
  }
  (P.graphs || []).forEach((g, gi) => {
    const t = "graphs", w = `Graph ${gi + 1}`;
    if (!Array.isArray(g.y) || !isNum(g.y[0]) || !isNum(g.y[1]) || g.y[0] >= g.y[1]) err(t, `${w}: Y min must be below Y max`);
    else if (!isNum(g.yStep) || g.yStep <= 0 || (g.y[1] - g.y[0]) / g.yStep > 200) err(t, `${w}: Y step must be > 0 (and not more than 200 grid lines)`);
    (g.levels || []).forEach((l, i) => { if (!l.label) err(t, `${w} level ${i + 1}: no label`); if (!isNum(l.y)) err(t, `${w} level ${l.label || i + 1}: y missing`); color(t, `${w} level ${l.label || i + 1}`, l.color); });
    (g.items || []).forEach((it, i) => {
      const iw = `${w} item ${i + 1} (${it.s || "?"})`;
      if (!ser[it.s]) err(t, `${iw}: series does not exist`);
      if (!FE_TYPES.includes(it.type)) err(t, `${iw}: type "${it.type ?? ""}" unknown`);
      color(t, iw, it.color);
      if (it.type === "mark" && !isNum(it.y)) err(t, `${iw}: mark needs y`);
      if (it.type === "markv" && !isNum(it.base)) err(t, `${iw}: markv needs base`);
      if ((it.type === "step" || it.type === "vacline") && !(isNum(it.y0) && isNum(it.y1))) err(t, `${iw}: needs y0 and y1`);
      if (it.type === "vacline" && !ser[it.on]) err(t, `${iw}: vacline needs "on" series (More…)`);
      if (it.type === "levelmap" && !(it.map && Object.keys(it.map).length && Object.values(it.map).every(isNum))) err(t, `${iw}: levelmap needs value → y rows (More…)`);
      if (it.labelY != null && !isNum(it.labelY)) err(t, `${iw}: label y must be a number`);
      if (it.label && it.labelY == null && ["line", "point", "levelmap"].includes(it.type)) err(t, `${iw}: label at right needs its y (More…)`);
      for (const [k, ty, nm] of FE_MORE) if (ty && it[k] != null && !ty.includes(it.type)) warn(t, `${iw}: ${nm} is set but type ${it.type} does not use it (More… to clear)`);
    });
  });
  (P.software || []).forEach((s, i) => { const w = `Software ${s.name || i + 1}`; addr("tables", w + " stock no.", s.stock?.addr, 6); addr("tables", w + " parameter", s.para, 2); addr("tables", w + " core", s.core, 2); });
  const cn = P.counters || [], seen = new Set();
  cn.forEach((c, i) => { const w = `Counter ${c.name || i + 1}`; if (!c.name) err("tables", `Counter ${i + 1}: no name`); else if (seen.has(c.name)) warn("tables", `${w}: name used twice (models hide both)`); seen.add(c.name); addr("tables", w, c.addr, 2); });
  if (P.history) {
    const h = P.history, n = Number.isInteger(h.n) && h.n > 0 ? h.n : (err("tables", "History rows must be a whole number > 0"), 1);
    addr("tables", "History codes", h.code, n); addr("tables", "History days", h.days, n);
    for (const k of Object.keys(h.names || {})) if (!/^[0-9A-F]{2}$/.test(k)) err("tables", `History code "${k}" must be 2 hex digits (00–FF, capitals)`);
  }
  if (P.errors) { const n = (P.errors.names || []).length * 2 || 2; for (const k of ["first", "last", "count"]) addr("tables", `Error table ${k}`, P.errors[k], n); }
  if (P.cooling) {
    const c = P.cooling, len = (Number(c.days) || 1) * 4;
    addr("tables", "Cooling F", c.f, len); addr("tables", "Cooling R", c.r, len, false);
    if (!Number.isInteger(c.days) || c.days <= 0) err("tables", "Cooling days must be a whole number > 0");
    if (!Array.isArray(c.ranges) || !c.ranges.length || c.ranges.length > 4) err("tables", "Cooling needs 1–4 speed ranges");
    if (!isNum(c.mul)) err("tables", "Cooling × must be a number");
  }
  // models of this family: what they hide / change must still exist
  const keys = new Set();
  (P.graphs || []).forEach((g, gi) => { (g.levels || []).forEach((l) => keys.add(rpLevelKey(gi, l))); (g.items || []).forEach((it) => keys.add(rpItemKey(gi, it))); });
  cn.forEach((c) => keys.add(rpCntKey(c)));
  (P.errors?.names || []).forEach((nm) => keys.add(rpErrKey(nm)));
  keys.add("cool:F"); keys.add("cool:R");
  for (const m of (RP.models || []).filter((x) => x.family_id === FE.id)) {
    const o = m.overrides || {}, gone = (o.hide || []).filter((k) => !keys.has(k));
    if (gone.length) warn("graphs", `Model ${m.key} ${m.name} hides ${gone.length} item(s) that no longer exist: ${gone.slice(0, 3).join(", ")}${gone.length > 3 ? " …" : ""}`);
    for (const [sid, so] of Object.entries(o.series || {})) {
      if (!ser[sid]) warn("series", `Model ${m.key} ${m.name} changes series "${sid}" that no longer exists`);
      else if (so && so.sensor && !sens[so.sensor]) err("sensors", `Model ${m.key} ${m.name} uses sensor "${so.sensor}" that no longer exists`);
    }
  }
  return { E, W };
}
function feCheckShow() {
  FE.check = feCheck(FE.P);
  const { E, W } = FE.check, box = $("#fe-check");
  const row = (cls, [t, s]) => `<li class="${cls}"><button type="button" class="linkbtn" data-ft="${t}">${esc(FE_TABS.find((x) => x[0] === t)[1])}</button> ${esc(s)}</li>`;
  box.innerHTML = E.length || W.length ? `<p class="${E.length ? "msg err" : "msg warn"}">${E.length ? `${E.length} error(s): fix them before Publish.` : ""}${W.length ? ` ${W.length} warning(s).` : ""}</p>
    <ul class="fe-list">${E.slice(0, 30).map((e) => row("err", e)).join("")}${W.slice(0, 20).map((e) => row("warn", e)).join("")}</ul>`
    : '<p class="msg ok">Check: no problems.</p>';
  feTabs(); feState();
}

/* ---------- editing ---------- */
let feT = 0;
function feChanged(redraw = false) {
  FE.dirty = true;
  if (redraw) feDraw();
  clearTimeout(feT);
  feT = setTimeout(() => { feCheckShow(); fePrev(); }, 350);
  feState();
}
$("#fe-body").addEventListener("input", (ev) => {
  const el = ev.target;
  if (el.id === "fe-name") { FE.name = el.value.trim(); return feChanged(); }
  if (el.id === "fe-grp") { FE.grp = el.value.trim(); return feChanged(); }
  if (!el.dataset.p || el.dataset.ren != null) return;
  if (el.type === "checkbox" || el.tagName === "SELECT") return;   // these use "change"
  const p = JSON.parse(el.dataset.p);
  feSet(p, feRead(el));
  if (el.dataset.t === "color") { const tx = el.parentNode.querySelector(".fe-ctext"); if (tx) tx.value = el.value.toUpperCase(); }
  if (el.dataset.t === "ctext" && /^#[0-9a-f]{6}$/i.test(el.value)) el.parentNode.querySelector('input[type="color"]').value = el.value.toLowerCase();
  feChanged();
});
$("#fe-body").addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.dataset.ren != null) return feRename(el);
  if (!el.dataset.p || !(el.type === "checkbox" || el.tagName === "SELECT")) return;
  feSet(JSON.parse(el.dataset.p), feRead(el));
  feChanged(!!el.dataset.redraw);
});
function feRename(el) {                                   // rename a key (sensor, series ID, history code), keep the order and the references
  const path = JSON.parse(el.dataset.ren), old = el.dataset.old, nw = el.value.trim().replace(/\s+/g, "_");
  const obj = feGet(path);
  if (!nw || nw === old) { el.value = old; return; }
  if (obj[nw] !== undefined) { toast(`"${nw}" already exists`, true); el.value = old; return; }
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k === old ? nw : k] = v;
  feSet(path, out);
  const P = FE.P;
  if (path[0] === "sensors") for (const s of Object.values(P.series || {})) if (s.sensor === old) s.sensor = nw;
  if (path[0] === "series") for (const g of P.graphs || []) for (const it of g.items || []) { if (it.s === old) it.s = nw; if (it.on === old) it.on = nw; }
  feChanged(true);
}
const feArr = (p) => { let a = feGet(p); if (!Array.isArray(a)) { feSet(p, []); a = feGet(p); } return a; };
const feNewKey = (obj, base) => { let i = 1; while (obj[base + i] !== undefined) i++; return base + i; };
$("#fe-body").addEventListener("click", async (ev) => {
  const gb = ev.target.closest("button[data-gi]");
  if (gb) { FE.gi = Number(gb.dataset.gi); return feDraw(); }
  const b = ev.target.closest("button[data-act]");
  if (!b) return;
  const a = JSON.parse(b.dataset.arg || "[]"), P = FE.P;
  switch (b.dataset.act) {
    case "up": case "down": { const arr = feGet(a[0]), i = a[1], j = b.dataset.act === "up" ? i - 1 : i + 1; [arr[i], arr[j]] = [arr[j], arr[i]]; break; }
    case "del": {
      const obj = feGet(a[0]);
      if (Array.isArray(obj)) obj.splice(a[1], 1); else delete obj[a[1]];
      break;
    }
    case "add":
      if (a[0] === "sensors") { P.sensors = P.sensors || {}; P.sensors[feNewKey(P.sensors, "S")] = [25, 3900, 10, 10]; }
      else { P.series = P.series || {}; P.series[feNewKey(P.series, "new")] = { addr: "0x000", conv: "bit", bit: 0, name: "" }; }
      break;
    case "addg": P.graphs = P.graphs || []; P.graphs.push({ title: "New graph", y: [0, 100], yStep: 10, unit: "", levels: [], items: [] }); FE.gi = P.graphs.length - 1; break;
    case "delg": {
      if (!(await ask("Delete graph?", `<p>Graph ${a[0] + 1}: ${esc(P.graphs[a[0]].title || "")} and all its items.</p>
        <p class="muted">Models hide graph items by graph number (g0, g1 …): graphs after this one move up a number.</p>`, { ok: "Delete", danger: true }))) return;
      P.graphs.splice(a[0], 1); break;
    }
    case "gleft": case "gright": { const i = a[0], j = b.dataset.act === "gleft" ? i - 1 : i + 1; [P.graphs[i], P.graphs[j]] = [P.graphs[j], P.graphs[i]]; FE.gi = j; break; }
    case "addl": feArr(["graphs", a[0], "levels"]).push({ label: "New level", y: 0, color: "#000000", dash: true }); break;
    case "addi": feArr(["graphs", a[0], "items"]).push({ s: Object.keys(P.series || {})[0] || "", type: "line", color: "#000000" }); break;
    case "more": return feMore(a[0], a[1]);
    case "adds": feArr(["software"]).push({ name: "New", stock: { addr: "0x000", pad: [4, 4, 2] }, para: "0x000", core: "0x000" }); break;
    case "addc": feArr(["counters"]).push({ name: "New counter", addr: "0x000", unit: "times" }); break;
    case "addh": { P.history.names = P.history.names || {}; let c = 0; while (P.history.names[hex(c, 2)] !== undefined && c < 255) c++; P.history.names[hex(c, 2)] = ""; break; }
    case "adde": feArr(["errors", "names"]).push("New error"); break;
    case "mk":
      if (a[0] === "history") P.history = { code: "0x000", days: "0x000", n: 4, names: { "00": "Normal" } };
      if (a[0] === "errors") P.errors = { first: "0x000", last: "0x000", count: "0x000", names: [] };
      if (a[0] === "cooling") P.cooling = { title: "Cooling", f: "0x000", days: 21, ranges: ["≤ 1999", "2000 - 2999", "3000 - 3999", "≥ 4000"], mul: 5, unit: "min" };
      break;
    case "drop":
      if (!(await ask("Remove section?", `<p>The ${esc(a[0])} section of this family (draft only until you Publish).</p>`, { ok: "Remove", danger: true }))) return;
      delete P[a[0]]; break;
    case "json": {
      try {
        const o = JSON.parse($("#fe-json").value);
        if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("must be one JSON object { … }");
        FE.P = o; msg($("#fe-jmsg"), "Applied.", "ok"); feChanged(); return;
      } catch (e) { msg($("#fe-jmsg"), "Not applied: " + e.message, "err"); return; }
    }
    default: return;
  }
  feChanged(true);
});
/* item details shown in More… by type: [key, types that use it (null = all), name] */
const FE_MORE = [["label", null, "Label at right"], ["labelY", null, "Label y"], ["width", ["line", "levelmap", "vacline"], "Line width"],
  ["scale", ["line"], "Scale"], ["offset", ["line"], "Offset"], ["on", ["vacline"], '"On" series'], ["map", ["levelmap"], "Level map"]];
const FE_LABDEF = { step: "y0 (name at the band)", vacline: "y0", mark: "y", markv: "base", line: "needed", point: "needed", levelmap: "needed" };
async function feMore(gi, ii) {
  const it = FE.P.graphs[gi].items[ii], ser = Object.keys(FE.P.series || {}), t = it.type;
  const use = (k) => { const m = FE_MORE.find((x) => x[0] === k); return !m[1] || m[1].includes(t); };
  const stale = FE_MORE.filter(([k, ty]) => ty && !ty.includes(t) && it[k] != null);
  const rows = Object.keys(it.map || {}).map((k) => `${k} | ${it.map[k]} | ${(it.labels || {})[k] ?? ""}`).join("\n");
  const defT = ["step", "vacline", "mark", "markv"].includes(t) ? "series name" : "none";
  const ok = await ask(`Graph ${gi + 1} · item ${ii + 1} (${it.s}) · ${t}`, `<div class="form">
    <div class="fe-grid">
      <label>Label at right <span class="hint">empty = ${defT}</span><input name="label" value="${esc(it.label ?? "")}" maxlength="40"></label>
      <label>Label y <span class="hint">empty = ${FE_LABDEF[t] || "needed"}</span><input name="labelY" value="${it.labelY ?? ""}" inputmode="decimal"></label>
      ${use("width") ? `<label>Line width <span class="hint">default 1.8</span><input name="width" value="${it.width ?? ""}" inputmode="decimal"></label>` : ""}
      ${use("scale") ? `<label>Scale <span class="hint">value × scale</span><input name="scale" value="${it.scale ?? ""}" inputmode="decimal"></label>
      <label>Offset <span class="hint">+ offset</span><input name="offset" value="${it.offset ?? ""}" inputmode="decimal"></label>` : ""}
      ${use("on") ? `<label>On series <span class="hint">drawn while this is set</span><select name="on"><option value="">-</option>${ser.map((k) => `<option${it.on === k ? " selected" : ""}>${esc(k)}</option>`).join("")}</select></label>` : ""}
    </div>
    ${use("map") ? `<label>Level map <span class="hint">one row per value: value | y | label (e.g. <span class="mono">3 | -34 | 3°C R set</span>)</span>
      <textarea name="map" rows="9" class="fe-json" spellcheck="false">${esc(rows)}</textarea></label>` : ""}
    ${stale.length ? `<label class="fe-stale"><input type="checkbox" name="clear" checked> Clear what type ${esc(t)} does not use:
      ${stale.map(([k, , nm]) => esc(nm)).join(", ")}</label>` : ""}
    <p class="muted small-note">Fields shown depend on the type (${esc(t)}). Change the type in the table first if you need another one.</p>
    <p id="dlg-msg" class="msg"></p></div>`, { ok: "Apply", onOk: (f) => {
      const num = (v) => (v.trim() === "" ? undefined : Number(v));
      const nums = ["labelY", "width", "scale", "offset"].filter((k) => f[k]);
      for (const k of nums) { const v = num(f[k].value); if (v !== undefined && !Number.isFinite(v)) return `${k} must be a number`; }
      const map = {}, labels = {};
      if (f.map) for (const line of f.map.value.split("\n").map((x) => x.trim()).filter(Boolean)) {
        const [k, y, ...lab] = line.split("|").map((x) => x.trim());
        if (!k || !Number.isFinite(Number(y))) return `Level map row "${line}": needs value | y`;
        map[k] = Number(y); if (lab.join("|")) labels[k] = lab.join("|");
      }
      if (f.label.value.trim()) it.label = f.label.value.trim(); else delete it.label;
      for (const k of nums) { const v = num(f[k].value); if (v === undefined) delete it[k]; else it[k] = v; }
      if (f.on) { if (f.on.value) it.on = f.on.value; else delete it.on; }
      if (f.map) { if (Object.keys(map).length) { it.map = map; if (Object.keys(labels).length) it.labels = labels; else delete it.labels; } else { delete it.map; delete it.labels; } }
      if (f.clear && f.clear.checked) for (const [k] of stale) { delete it[k]; if (k === "map") delete it.labels; }
      return "";
    } });
  if (ok) feChanged(true);
}

/* ---------- Save draft / Publish / Discard / History / Duplicate ---------- */
async function feSave(force = false) {
  const body = { draft: FE.P };
  if (!force) body.base = FE.base;
  if (FE.name !== FE.fam.name) body.name = FE.name;
  if (FE.grp !== (FE.fam.grp || "")) body.group = FE.grp;
  try {
    const r = await api("/api/rp/families/" + FE.id, { method: "PUT", json: body });
    FE.base = r.updated_at; FE.fam.name = FE.name; FE.fam.grp = FE.grp; FE.fam.draft = feClone(FE.P); FE.fam.updated_by_name = me.name;
    FE.dirty = false; feState();
    RP.prof = {};                                          // reports load the family again
    return true;
  } catch (e) {
    if (e.code === "changed") {
      const again = await ask("Someone else saved this family", `<p>This family was saved by someone else after you opened it.</p>
        <p class="muted">Save anyway = your version replaces theirs. Cancel, then open the family again to see their changes (yours are lost).</p>`, { ok: "Save anyway", danger: true });
      return again ? feSave(true) : false;
    }
    toast(errText(e), true); return false;
  }
}
$("#fe-save").addEventListener("click", async () => { if (await feSave()) toast("Draft saved"); });
$("#fe-publish").addEventListener("click", async () => {
  feCheckShow();
  if (FE.check.E.length) return toast("Fix the errors first", true);
  const n = (RP.models || []).filter((m) => m.family_id === FE.id).length;
  if (FE.dirty && !(await feSave())) return;              // the request takes the saved draft
  try { if (await rqPublish({ ...FE.fam, id: FE.id, name: FE.name }, n, FE.check.W.length)) { await rpLoadLists(true); openFamily(FE.id); } }
  catch (e) { toast(errText(e), true); }
});
$("#fe-discard").addEventListener("click", async () => {
  if (!(await ask("Discard draft?", `<p>${FE.fam.draft ? "The saved draft and your unsaved changes are" : "Your unsaved changes are"} thrown away.</p>
    <p class="muted">${FE.fam.version ? `The family goes back to the published v${FE.fam.version}.${FE.fam.minor || 0}.` : "This family was never published: it will have no settings."}</p>`, { ok: "Discard", danger: true }))) return;
  try {
    if (FE.fam.draft) await api("/api/rp/families/" + FE.id, { method: "PUT", json: { draft: null, base: FE.base } });
    FE.dirty = false; RP.prof = {}; toast("Draft discarded");
    openFamily(FE.id);
  } catch (e) { toast(e.code === "changed" ? "Someone else saved this family: open it again first." : errText(e), true); }
});
$("#fe-history").addEventListener("click", async () => {
  let vs;
  try { vs = (await api(`/api/rp/families/${FE.id}/versions`)).versions; } catch (e) { return toast(errText(e), true); }
  const p = ask("Published versions", vs.length ? `<p class="muted">Load an old version as the draft, check it, then Publish it again (it gets a new number).
      ${FE.dirty || FE.fam.draft ? "<b>It replaces the current draft" + (FE.dirty ? " and your unsaved changes" : "") + ".</b>" : ""}</p>
    <div class="table-wrap"><table class="tbl"><thead><tr><th>Version</th><th>Published</th><th>By</th><th>Approved by</th><th class="c">Size</th><th></th></tr></thead>
    <tbody>${vs.map((v) => `<tr><td class="mono">v${v.version}.0${v.version === FE.fam.version ? ' <span class="pill green">live</span>' : ""}</td>
      <td class="small">${esc(when(v.created_at))}</td><td class="small">${esc(v.user_name || "-")}${v.note ? `<div class="muted">${esc(v.note)}</div>` : ""}</td>
      <td class="small">${v.override ? `<span class="pill violet">override</span> ${esc(v.override_by || "")}<div class="muted">${esc(v.reason || "")}</div>` : v.request_id ? esc(v.approved_by || "-") : '<span class="muted">before approvals</span>'}</td>
      <td class="c small">${size(v.size)}</td>
      <td class="act">${FE.lock ? "" : `<button type="button" class="btn sm" data-rev="${v.version}">Load as draft</button>`}</td></tr>`).join("")}</tbody></table></div>`
    : '<p class="muted">Never published yet.</p>', { ok: "Close" });
  const onRev = async (ev) => {
    const b = ev.target.closest("button[data-rev]");
    if (!b) return;
    try {
      await api(`/api/rp/families/${FE.id}/revert`, { method: "POST", json: { version: Number(b.dataset.rev) } });
      $("#dlg").close(); FE.dirty = false; RP.prof = {};
      toast(`v${b.dataset.rev}.0 loaded as the draft`); openFamily(FE.id);
    } catch (e) { toast(errText(e), true); }
  };
  $("#dlg-body").addEventListener("click", onRev);          // #dlg-body is shared by every dialog: remove the handler after
  await p;
  $("#dlg-body").removeEventListener("click", onRev);
});
$("#fe-dup").addEventListener("click", async () => {
  let id = 0;
  const ok = await ask("Duplicate family", `<p class="muted">A new ${esc(RP_KIND_NAME[FE.fam.kind])} family with this draft${FE.dirty ? " (including your unsaved changes)" : ""} as its draft.
      This family stays as it is. Then move models to the new family with Edit model.</p>
    <label class="form">New family name<input name="nm" required maxlength="40" value="${esc(FE.name + " copy")}"></label><p id="dlg-msg" class="msg"></p>`,
    { ok: "Duplicate", onOk: async (f) => {
      try { id = (await api("/api/rp/families", { method: "POST", json: { kind: FE.fam.kind, name: f.nm.value.trim(), group: FE.grp, profile: FE.P } })).id; return ""; }
      catch (e) { return errText(e); }
    } });
  if (!ok || !id) return;
  if (FE.dirty && !(await ask("Keep unsaved changes here?", "<p>This family still has unsaved changes. Save them here too?</p>", { ok: "Save here" }) && (await feSave()))) FE.dirty = false;
  toast("New family created");
  location.hash = "#family-" + id;
});
$("#fe-tabs").addEventListener("click", (ev) => { const b = ev.target.closest("button[data-ft]"); if (b) { FE.tab = b.dataset.ft; feTabs(); feDraw(); } });
$("#fe-check").addEventListener("click", (ev) => { const b = ev.target.closest("button[data-ft]"); if (b) { FE.tab = b.dataset.ft; feTabs(); feDraw(); $("#fe-tabs").scrollIntoView({ block: "nearest" }); } });

/* leaving with unsaved changes: route() asks first (app.js), closing the tab asks too */
function feLeave() {
  if (view !== "fam" || !FE.dirty || location.hash === "#family-" + FE.id) return true;
  if (confirm("This family has unsaved changes. Leave without saving?")) { FE.dirty = false; return true; }
  FE.keep = true; location.hash = "#family-" + FE.id;
  return false;
}
window.addEventListener("beforeunload", (ev) => { if (view === "fam" && FE.dirty) { ev.preventDefault(); ev.returnValue = ""; } });

/* ---------- preview: a real file + one model of this family, drawn with the draft being edited ---------- */
async function fePrevInit() {
  const r = await api("/api/rp/files?kind=" + FE.fam.kind);
  const mine = (f) => { const m = RP.models.find((x) => x.kind === FE.fam.kind && x.key === f.rp_key); return m && m.family_id === FE.id; };
  FE.files = [...r.files.filter(mine), ...r.files.filter((f) => !mine(f))];
  const fs = $("#fe-pfile");
  fs.innerHTML = FE.files.length ? FE.files.map((f) => `<option value="${f.id}">${esc(f.name)}${f.model_name ? " · " + esc(f.model_name) : ""}${mine(f) ? "" : " (other family)"}</option>`).join("")
    : '<option value="">No files in this tab yet: upload one to preview</option>';
  feModels();
  fePrev();
}
function feModels() {                                     // models of this family; default = the model of the chosen file
  const f = FE.files && FE.files.find((x) => String(x.id) === $("#fe-pfile").value);
  const ms = (RP.models || []).filter((m) => m.family_id === FE.id);
  const cur = f && ms.find((m) => m.key === f.rp_key);
  $("#fe-pmodel").innerHTML = `<option value="">Family only (no model changes)</option>` +
    ms.map((m) => `<option value="${m.id}"${cur && cur.id === m.id ? " selected" : ""}>${esc(m.key)} · ${esc(m.name)}</option>`).join("");
}
async function fePrev() {
  if (view !== "fam" || !FE.files) return;
  const box = $("#fe-prev"), pm = $("#fe-pmsg"), id = $("#fe-pfile").value;
  if (!id) { box.innerHTML = ""; return; }
  try {
    if (!FE.bytes[id]) FE.bytes[id] = new Uint8Array(await (await api("/api/files/" + id, { blob: true })).blob.arrayBuffer());
    const b = FE.bytes[id], f = FE.files.find((x) => String(x.id) === id);
    const m = (RP.models || []).find((x) => String(x.id) === $("#fe-pmodel").value);
    if (b.length !== FE.P.size) { box.innerHTML = ""; return msg(pm, `File is ${b.length} bytes, this family reads ${FE.P.size ?? "?"} bytes.`, "warn"); }
    const P = rpProfileFor(FE.P, m ? m.overrides || {} : {});
    if (!Object.keys(P.series || {}).length) { box.innerHTML = ""; msg(pm, "Nothing to draw yet: add series and graphs first.", "warn"); return; }
    box.innerHTML = rpRender(P, b, { file: f, model: m || { name: FE.name }, sku: f.name.replace(/\.bin$/i, "") });
    rpFit();
    msg(pm, FE.check.E.length ? "Preview drawn with errors in the settings: some parts may be wrong." : "", FE.check.E.length ? "warn" : "");
  } catch (e) { box.innerHTML = ""; msg(pm, "Preview failed: " + (e.code ? errText(e) : e.message), "err"); }
}
$("#fe-pfile").addEventListener("change", () => { feModels(); fePrev(); });
$("#fe-pmodel").addEventListener("change", fePrev);

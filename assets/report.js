/* R1 report (ADC first): decode a log EEPROM read from a fridge board with a "profile" kept on the Worker (D1),
   then draw it like the ADC Excel report: header tables, 3 graphs (SVG), error table, cooling tables.
   profile = family (EEPROM map + how to decode + how to draw), model = id read from the chip -> family (+ overrides).
   Nothing company-specific is written in this file: every address / name comes from the profile. */

const RP = { kind: "adc", zone: "", models: null, families: null, prof: {}, file: null, bytes: null, model: null, list: [] };
const RP_KIND_NAME = { adc: "ADC", pwrs: "PWRs" };

async function rpLoadLists(force) {
  if (RP.models && !force) return;
  const [m, f] = await Promise.all([api("/api/rp/models"), api("/api/rp/families")]);
  RP.models = m.models; RP.drafts = m.drafts || []; RP.families = f.families; RP.prof = {};
}
/* (2026-12-09) model changes wait as drafts of their family until Publish: the model as it will be, for the list and the dialogs */
const rpOv = (t) => { try { return typeof t === "string" ? JSON.parse(t || "{}") : t || {}; } catch { return {}; } };
function rpDraftView(d) {                                // draft -> model-like object (dialog values)
  const o = d.op, live = o.id ? RP.models.find((x) => x.id === o.id) || {} : {};
  if (o.op === "delete") return { ...live, draft: d };
  return { ...live, id: o.id, kind: o.kind, key: o.key, name: o.name, family_id: o.family_id, overrides: rpOv(o.overrides), draft: d,
    master_size: o.master === "delete" ? 0 : o.master && o.master.size ? o.master.size : live.master_size,
    master_new: o.master && o.master.stage ? o.master : null, master_del: o.master === "delete" };
}
const rpSavedNote = (r, fid) => {
  const f = RP.families.find((x) => x.id === fid);
  toast(r.draft ? `Saved. Press Publish on ${f ? f.name : "the family"} to send it for approval` : "No change left: the waiting change is removed");
};
async function rpFamilyProfile(id) {
  if (!RP.prof[id]) RP.prof[id] = (await api("/api/rp/families/" + id)).family;
  return RP.prof[id];
}

const rpN = (v) => (typeof v === "number" ? v : parseInt(String(v), 16));        // "0x018" -> 24
const rpWord = (b, a) => (b[a] << 8) | b[a + 1];                                  // big-endian 16 bit
function rpMerge(a, b) {                                                          // overrides win, objects merge deep
  if (!b || typeof b !== "object" || Array.isArray(b)) return b === undefined ? a : b;
  const o = Array.isArray(a) || typeof a !== "object" || !a ? {} : { ...a };
  for (const k of Object.keys(b)) o[k] = rpMerge(o[k], b[k]);
  return o;
}
/* software stock no.: 3 words W0 W1 W2 written as W2 W1 W0 in decimal, each padded (pad = [W0, W1, W2]) */
function rpStock(b, st) {
  const a = rpN(st.addr), p = st.pad || [4, 4, 2];
  const w = [rpWord(b, a), rpWord(b, a + 2), rpWord(b, a + 4)];
  return String(w[2]).padStart(p[2], "0") + String(w[1]).padStart(p[1], "0") + String(w[0]).padStart(p[0], "0");
}
const RP_ADC_STOCK = { addr: 0xF55, pad: [4, 4, 2] };                              // main stock no. in every ADC log map
/* family profile + its variant (model overrides.variant -> profile.variants[name]) + the model's own overrides */
const rpProfileFor = (base, ov = {}) => rpMerge(rpMerge(base, (base.variants || {})[ov.variant] || {}), ov);
/* PWRs: drawing no. beside the checksum; the place comes from each PWRs family (size + ident) - same rule as the Worker */
const RP_PW_LET = "ABCDEFGHJKLMNPQRSTUVWXYZ";
function rpSaveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function rpB64(u8) {                                     // bytes -> base64 (master files to /api/rp/stage)
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
const rpMasterTag = (m) => (m.master_sum ? m.master_sum + "h" + (m.master_sum_ok ? "" : " ✗") + " / " : "")
  + (m.master_size % 128 ? m.master_size + " B" : m.master_size / 128 + " kbit");   // 3510h / 32 kbit
const rpComp = (m) => ((m && m.overrides && m.overrides.ident) || {}).comp || "";   // PWRs compressor software name: per model (2026-12-09)
function rpPwrsDetect(b) {
  const seen = new Set();
  let first = null, fits = 0;
  for (const f of RP.families || []) {
    if (f.kind !== "pwrs" || Number(f.size) !== b.length) continue;
    let id; try { id = JSON.parse(f.ident || "null"); } catch { id = null; }
    if (!id) continue;
    const s = rpN(id.sum), d = rpN(id.dwg), g = rpN(id.grp), lk = [s, d, g].join();
    if (seen.has(lk) || ![s, d, g].every(Number.isInteger) || s + 1 >= b.length || d + 2 >= b.length || g >= b.length) continue;
    seen.add(lk);
    let t = 0;
    for (let i = 0; i < s; i++) t += b[i];
    if (((0xFFFF - t) & 0xFFFF) !== rpWord(b, s)) continue;
    fits++;
    const n = (b[d] << 16) | (b[d + 1] << 8) | b[d + 2];
    if (!n || n > 9999999) continue;
    const num = "HH" + String(n).padStart(7, "0"), key = num + (RP_PW_LET[b[g] - 1] || "");
    const m = (RP.models || []).find((x) => x.kind === "pwrs" && x.key.slice(0, 9) === num);
    const r = { kind: "pwrs", key: m ? m.key : key, chip: key, num, sum: s };
    if (m) return r;                                      // a known model wins over a layout that only fits by chance
    first = first || r;
  }
  return fits === 1 ? first : null;                      // no model + more than one layout fits = can't tell which number is real
}
function rpDetect(b, kind) {
  if (kind === "pwrs") return rpPwrsDetect(b);
  if (b.length === 4096) {
    const stock = rpStock(b, RP_ADC_STOCK);
    if (/^0+$/.test(stock)) return null;                 // all zero = empty chip / not an ADC log
    return { kind: "adc", key: stock.slice(0, 5), stock };
  }
  return null;
}

/* ---------- decode one series at log index i ---------- */
const rpAt = (s, i) => rpN(s.addr) + (s.div > 1 ? Math.floor(i / s.div) : i);     // div 2 = one byte for 2 points (PWRs, every 4 h)
function rpValue(P, s, b, i) {
  const byte = b[rpAt(s, i)];
  const vs = P.vsupply || 5;
  switch (s.conv) {
    case "therm": {
      if (!byte) return null;
      const [t0, B, r0, rp] = P.sensors[s.sensor] || [];
      const v = vs * byte / 255, r = v * rp / (vs - v);
      const t = 1 / (Math.log(r / r0) / B + 1 / (273.15 + t0)) - 273.15;
      return Number.isFinite(t) ? t : null;
    }
    case "bit": return (byte >> s.bit) & 1;
    case "nibble": return ((s.hi ? byte >> 4 : byte) & 15) * (s.mul || 1);
    case "field": return ((byte >> (s.bit || 0)) & ((1 << (s.len || 1)) - 1)) * (s.mul ?? 1) + (s.add || 0);   // bits bit..bit+len-1 (PWRs)
    case "lin": return byte * (s.mul ?? 1) + (s.add || 0);                                                    // byte × mul + add (PWRs)
    case "table": { if (!byte) return null; const t = (P.tables || {})[s.table]; return t ? t[byte] ?? null : null; }
    case "volt": return byte ? ((P.volt.vs ?? vs) * byte / 255) / P.volt.ratio / P.volt.peak : null;   // vs: 3.3 V boards (FUJI, HOSHI H10)
    default: return byte;
  }
}

/* ---------- SVG graph ---------- */
const RPG = { W: 1180, H: 430, L: 46, R: 200, T: 16, B: 46 };
const RP_AX = 'font-size="10" font-family="Tahoma, Arial, sans-serif" fill="#222"';
let RP_CLIP = 0;                                         // unique clipPath id per graph
function rpSym(sym, x, y, c) {
  const k = 3.6;
  switch (sym) {
    case "x": return `<path d="M${x - k} ${y - k}L${x + k} ${y + k}M${x - k} ${y + k}L${x + k} ${y - k}" stroke="${c}" stroke-width="1.3"/>`;
    case "plus": return `<path d="M${x - k} ${y}H${x + k}M${x} ${y - k}V${y + k}" stroke="${c}" stroke-width="1.3"/>`;
    case "circle": return `<circle cx="${x}" cy="${y}" r="${k}" fill="none" stroke="${c}" stroke-width="1.2"/>`;
    case "square": return `<rect x="${x - k}" y="${y - k}" width="${2 * k}" height="${2 * k}" fill="none" stroke="${c}" stroke-width="1.2"/>`;
    case "triangle": return `<path d="M${x} ${y - k}L${x + k} ${y + k}H${x - k}Z" fill="none" stroke="${c}" stroke-width="1.2"/>`;
    case "diamond": return `<path d="M${x} ${y - k}L${x + k} ${y}L${x} ${y + k}L${x - k} ${y}Z" fill="none" stroke="${c}" stroke-width="1.2"/>`;
    case "star": return `<path d="M${x - k} ${y}H${x + k}M${x} ${y - k}V${y + k}M${x - k * .7} ${y - k * .7}L${x + k * .7} ${y + k * .7}M${x - k * .7} ${y + k * .7}L${x + k * .7} ${y - k * .7}" stroke="${c}" stroke-width="1"/>`;
    case "dash": return `<path d="M${x - k} ${y}H${x + k}" stroke="${c}" stroke-width="2"/>`;
    default: return `<circle cx="${x}" cy="${y}" r="1.8" fill="${c}"/>`;
  }
}
/* model can hide graph items: overrides.hide = ["g0:human", "g1:vac_mode", "g0:lv:100% Humidity", ...] (g<graph index>) */
const rpItemKey = (gi, it) => `g${gi}:${it.s}`, rpLevelKey = (gi, lv) => `g${gi}:lv:${lv.label}`;
const rpCntKey = (c) => "cnt:" + c.name, rpErrKey = (nm) => "err:" + nm;
function rpGraph(P, g, b, n, gi = 0) {
  const hide = new Set(P.hide || []);
  const { W, H, L, R, T, B } = RPG, pts = P.log.points, pw = W - L - R, ph = H - T - B;
  const [y0, y1] = g.y, dx = pw / pts;
  const X = (i) => (P.log.newestFirst ? L + pw - (i + 0.5) * dx : L + (i + 0.5) * dx);
  const Y = (v) => T + ph - (v - y0) / (y1 - y0) * ph;
  const inside = (v) => v != null && v >= y0 - 1e-9 && v <= y1 + 1e-9;
  const out = [], lab = [], leg = [];
  const clipId = "rpclip" + (++RP_CLIP);
  out.push(`<defs><clipPath id="${clipId}"><rect x="${L}" y="${T}" width="${pw}" height="${ph}"/></clipPath></defs>`);
  // grid + axes
  for (let v = y0; v <= y1 + 1e-9; v += g.yStep) {
    out.push(`<line x1="${L}" x2="${L + pw}" y1="${Y(v)}" y2="${Y(v)}" stroke="#d9d9d9" stroke-width="0.6"/>`,
      `<text x="${L - 6}" y="${Y(v) + 3.5}" text-anchor="end" ${RP_AX}>${v}</text>`);
  }
  const per = P.log.perDay || 12, days = P.log.days || Math.round(pts / per);
  for (let d = 1; d <= days; d++) {                       // day d = indices (d-1)*per .. d*per-1
    const xa = X((d - 1) * per - 0.5), xc = X((d - 1) * per + per / 2 - 0.5);
    out.push(`<line x1="${xa}" x2="${xa}" y1="${T + ph}" y2="${T + ph + 5}" stroke="#555" stroke-width="0.6"/>`,
      `<text x="${xc}" y="${T + ph + 16}" text-anchor="middle" ${RP_AX}>${d}</text>`);
  }
  out.push(`<rect x="${L}" y="${T}" width="${pw}" height="${ph}" fill="none" stroke="#000" stroke-width="0.8"/>`,
    `<text x="${L + pw / 2}" y="${H - 8}" text-anchor="middle" ${RP_AX}>${esc(P.log.label || "")}</text>`);
  if (g.yLabel) out.push(`<text x="11" y="${T + ph / 2}" text-anchor="middle" transform="rotate(-90 11 ${T + ph / 2})" ${RP_AX}>${esc(g.yLabel)}</text>`);
  for (const lv of g.levels || []) {
    if (hide.has(rpLevelKey(gi, lv))) continue;
    if (lv.line !== false)                                // line: false = label only (PWRs reference text)
      out.push(`<line x1="${L}" x2="${L + pw}" y1="${Y(lv.y)}" y2="${Y(lv.y)}" stroke="${lv.color}" stroke-width="1" ${lv.dash ? 'stroke-dasharray="5 4"' : ""}/>`);
    lab.push([lv.y, lv.label, lv.color]);
  }
  for (const it of g.items) {
    const s = P.series[it.s];
    if (!s || hide.has(rpItemKey(gi, it))) continue;
    const name = s.name || it.s, c = it.color || "#000";
    const val = (i) => (i < n ? rpValue(P, s, b, i) : null);
    /* label at the right edge: it.label / it.labelY replace the default (step, vacline: name at y0 / mark: name at y / markv: at base,
       line / point / levelmap: none unless it.label is set) */
    const itemLab = (defY, defT) => { const t = it.label || defT, y = it.labelY ?? defY; if (t && Number.isFinite(y)) lab.push([y, t, c]); };
    if (it.type === "line" || it.type === "levelmap" || it.type === "vacline") {
      /* like the Excel chart: a value that cannot be converted (byte 00, sensor open / short) or a slot with no data yet
         is drawn far outside the axis, so the line shoots off the chart there (clipped at the frame) instead of leaving a gap.
         it.beyond = value for slots after the data count (default: off the chart) */
      const OFF = y1 + (y1 - y0), offv = (v) => (v == null || !Number.isFinite(v) ? OFF : v);
      let d = "", pen = false;
      for (let i = 0; i < pts; i++) {
        let v;
        if (it.type === "line") {
          if (i >= n) v = it.beyond ?? OFF;
          else {
            const raw = b[rpAt(s, i)];
            v = rpValue(P, s, b, i);
            if (v == null && s.conv === "table" && raw) { pen = false; continue; }     // value missing from the table = gap (Excel #VALUE!)
            v = offv(v == null ? null : v * (it.scale ?? 1) + (it.offset ?? 0));
          }
        } else if (it.type === "levelmap") { v = val(i); v = v == null ? null : it.map[String(v)] ?? null; if (v == null) { pen = false; continue; } }
        else { v = i < n && rpValue(P, P.series[it.on], b, i) ? (val(i) ? it.y1 : it.y0) : null; if (v == null) { pen = false; continue; } }
        d += (pen ? "L" : "M") + X(i).toFixed(1) + " " + Y(v).toFixed(1); pen = true;
      }
      if (d) out.push(`<path d="${d}" fill="none" stroke="${c}" stroke-width="${it.width || 1.8}" stroke-linejoin="round" clip-path="url(#${clipId})"/>`);
      if (it.type === "levelmap") {
        for (const [k, y] of Object.entries(it.map)) {
          out.push(`<line x1="${L}" x2="${L + pw}" y1="${Y(y)}" y2="${Y(y)}" stroke="${c}" stroke-width="0.6" stroke-dasharray="3 3" opacity=".7"/>`);
          lab.push([y, it.labels?.[k] || k, c]);
        }
      }
      itemLab(it.type === "vacline" ? it.y0 : null, it.type === "vacline" ? name : "");
      leg.push(`<span class="rp-lg"><svg class="rp-ic" viewBox="0 0 26 12"><line x1="1" x2="25" y1="6" y2="6" stroke="${c}" stroke-width="2.4"/></svg>${esc(name)}</span>`);
    } else if (it.type === "step") {
      let d = "";
      for (let i = 0; i < pts; i++) d += (i ? "L" : "M") + X(i).toFixed(1) + " " + Y(val(i) ? it.y1 : it.y0).toFixed(1);
      out.push(`<path d="${d}" fill="none" stroke="${c}" stroke-width="1.6"/>`);
      itemLab(it.y0, name);
      leg.push(`<span class="rp-lg"><svg class="rp-ic" viewBox="0 0 26 12"><line x1="1" x2="25" y1="6" y2="6" stroke="${c}" stroke-width="2.4"/></svg>${esc(name)}</span>`);
    } else {                                              // symbols: mark (fixed row), markv (base + value), point (at value)
      for (let i = 0; i < pts; i++) {
        if (i >= n && it.beyond == null) break;
        const v = i >= n ? it.beyond : val(i);            // point items may show "beyond" for slots without data (Excel: 0)
        let y = null;
        if (it.type === "mark") y = v ? it.y : null;
        else if (it.type === "markv") y = v == null ? null : it.base + v;
        else y = v;
        if (inside(y)) out.push(rpSym(it.sym, X(i), Y(y), c));
      }
      if (it.type === "point") itemLab(null, "");
      else itemLab(it.type === "mark" ? it.y : it.base, name);
      leg.push(`<span class="rp-lg"><svg class="rp-ic sym" viewBox="-7 -1 26 14">${rpSym(it.sym, 6, 6, c)}</svg>${esc(name)}</span>`);
    }
  }
  // labels at the right edge, nudged so they do not overlap
  lab.sort((a, b2) => b2[0] - a[0]);
  let last = -1e9;
  for (const [y, t, c] of lab) {
    let py = Y(Math.min(y1, Math.max(y0, y))) + 3.5;
    if (py < last + 12) py = last + 12;
    last = py;
    out.push(`<text x="${L + pw + 6}" y="${py}" font-size="11" font-family="Tahoma, Arial, sans-serif" fill="${c}">${esc(t)}</text>`);
  }
  return `<div class="rp-graph"><div class="rp-legend">${leg.join("")}</div>
    <svg viewBox="0 0 ${W} ${H}" class="rp-svg" role="img" aria-label="${esc(g.title)}">${out.join("")}</svg></div>`;
}

/* ---------- tables ---------- */
function rpTable(head, rows, cls = "") {
  return `<table class="rp-tbl ${cls}"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join("")}</tr>`).join("")}</tbody></table>`;
}
const rpVer = (b, a) => `V${String(b[rpN(a)]).padStart(2, "0")}R${String(b[rpN(a) + 1]).padStart(2, "0")}`;   // V55R08

/* layout = the ADC Excel report (KitchenRoom PDF): page 1 header + tables + graph 1, page 2 graphs 2-3, page 3 error + cooling tables.
   each .rp-page is one A4 landscape page in the PDF */
const rpDate = (ts) => { const d = new Date(ts * 1000), p = (v) => String(v).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
function rpRender(P, b, info) {
  const n = P.log.count != null && P.log.count !== "" ? Math.min(b[rpN(P.log.count)], P.log.points) : P.log.points;   // no count byte = every point is data
  const pg1 = [], pg2 = [], pg3 = [];
  const sw = (P.software || []).map((s) => [esc(s.name), rpStock(b, s.stock), rpVer(b, s.para), rpVer(b, s.core)]);
  pg1.push(`<div class="rp-hdr"><div class="rp-prog">EEPROM Programmer Device · ${esc(APP_VER)}</div><div class="rp-date">${rpDate(info.file.created_at)}</div></div>
    <div class="rp-cardrow"><div class="rp-card"><span>Card Type</span><b>${esc(info.model ? info.model.name.replace(/\s+/g, "_") : "Unknown")}</b></div></div>`);
  pg1.push(`<table class="rp-tbl rp-sku"><tbody><tr><th>SKU</th><td id="rp-sku-cell">${esc(info.sku)}</td></tr></tbody></table>`);
  if (P.ident && P.ident.ver != null && P.ident.ver !== "") pg1.push(rpPwSoft(P, b, info));
  if (sw.length) pg1.push(`<table class="rp-tbl rp-sw"><thead><tr><th>Software</th><th>Stock number</th><th>Parameter version</th><th>Core version</th></tr></thead>
    <tbody>${sw.map((r) => `<tr><th>${r[0]}</th><td>${r[1]}</td><td>${r[2]}</td><td>${r[3]}</td></tr>`).join("")}</tbody></table>`);
  if (P.history) {
    const hs = P.history, rows = [];
    for (let i = 0; i < hs.n; i++) {
      const code = hex(b[rpN(hs.code) + i], 2);
      rows.push(`<tr class="${code === "00" ? "rp-ok" : "rp-ng"}"><th>${["Last", "2", "3", "Oldest"][i] || i + 1}</th><td>${code}</td><td>${esc(hs.names?.[code] || "Unknown code")}</td><td>${b[rpN(hs.days) + i]} Days</td></tr>`);
    }
    pg1.push(`<table class="rp-tbl rp-hist"><thead><tr><th>History</th><th>Code</th><th>Failure history</th><th>Elapse</th></tr></thead><tbody>${rows.join("")}</tbody></table>`);
  }
  // the model can hide table rows too: "cnt:<name>", "err:<name>", "cool:F" / "cool:R" (overrides.hide)
  const hide = new Set(P.hide || []);
  // (2026-12-10) PWRs tables in the same order as ADC: failure history before the counters (= ADC History),
  // page 3: other tables first (= ADC error table), "x Days ago" tables last (= ADC Cooling)
  const grids = P.grids || [], gErr = (gd) => [...(gd.rows || []), ...(gd.colSpec || [])].some((r) => r && r.code === "err");
  const gDays = (gd) => (gd.cols || []).some((c) => /days ago/i.test(c));
  for (const gd of grids.filter((x) => x.page !== 3 && gErr(x))) pg1.push(rpGrid(P, gd, b, hide));
  const cnts = (P.counters || []).filter((c) => !hide.has(rpCntKey(c)));
  if (cnts.length) pg1.push(`<table class="rp-tbl rp-cnt"><tbody>${cnts.map((c) =>
    `<tr><th>${esc(c.name)}</th><td>${rpWord(b, rpN(c.addr)) * (c.mul || 1)} ${esc(c.unit || "")}</td></tr>`).join("")}</tbody></table>`);
  for (const gd of grids.filter((x) => x.page !== 3 && !gErr(x))) pg1.push(rpGrid(P, gd, b, hide));
  (P.graphs || []).forEach((g, i) => (i === 0 ? pg1 : pg2).push(rpGraph(P, g, b, n, i)));
  for (const gd of grids.filter((x) => x.page === 3 && !gDays(x))) pg3.push(rpGrid(P, gd, b, hide, true));   // error tables: row colour by value
  if (P.errors) {
    const e = P.errors;                                   // row i keeps its own address even when rows above it are hidden
    const rows = e.names.map((nm, i) => [nm, i]).filter(([nm]) => !hide.has(rpErrKey(nm)));
    if (rows.length) pg3.push(`<table class="rp-tbl rp-err"><thead><tr><th>Passed days &amp; total frequency</th><th>Day from 1st</th><th>Day from last</th><th>Total frequency</th></tr></thead>
      <tbody>${rows.map(([nm, i]) => {
        // (2026-12-10) like the History table: all 0 = white (never happened), any value = light red (this error happened)
        const v = [e.first, e.last, e.count].map((a) => rpWord(b, rpN(a) + 2 * i));
        return `<tr class="${v.some((x) => x) ? "rp-ng" : "rp-ok"}"><th>${esc(nm)}</th>${v.map((x) => `<td>${x}</td>`).join("")}</tr>`;
      }).join("")}</tbody></table>`);
  }
  const h = pg3;
  if (P.cooling) {
    const c = P.cooling, per = 7;
    const sides = [["F", c.f], ["R", c.r]].filter(([s, a]) => a && !hide.has("cool:" + s));   // BONA = F + R valve, others = F only
    for (let blk = 0; sides.length && blk * per < c.days; blk++) {
      const ds = []; for (let d = Math.min(c.days, (blk + 1) * per); d > blk * per; d--) ds.push(d);
      const head = `<tr><th rowspan="2">${esc(c.title || "Cooling")}</th>${ds.map((d) => `<th colspan="${sides.length}">${d} Days ago</th>`).join("")}</tr>
        <tr>${ds.map(() => sides.map(([s]) => `<th>${s}</th>`).join("")).join("")}</tr>`;
      const body = c.ranges.map((rg, r) => `<tr><th>${esc(rg)}</th>${ds.map((d) =>
        sides.map(([, a]) => `<td>${b[rpN(a) + 4 * (d - 1) + r] * c.mul} ${esc(c.unit)}</td>`).join("")).join("")}</tr>`).join("");
      h.push(`<table class="rp-tbl rp-cool"><thead>${head}</thead><tbody>${body}</tbody></table>`);
    }
  }
  for (const gd of grids.filter((x) => x.page === 3 && gDays(x))) pg3.push(rpGrid(P, gd, b, hide));
  return [pg1, pg2, pg3].filter((p) => p.length).map((p) => `<div class="rp-page">${p.join("")}</div>`).join("");
}

/* generic table (PWRs): every cell has its own address
   grid = {title, page: 1 | 3, cols: ["Days from 1st", ...], rows: [{name, cells: ["0xE77", ...], size: 1 | 2, mul, unit, code: "<P.codes name>"}]}
   a value found in P.codes[code] is shown as its text; a model hides a row with "row:<grid title>:<row name>" */
const rpRowKey = (gd, r) => `row:${gd.title}:${r.name}`;
function rpGrid(P, gd, b, hide, errRows) {
  const rows = (gd.rows || []).filter((r) => !hide.has(rpRowKey(gd, r)));
  if (!rows.length) return "";
  let nz = false;                                         // errRows (PWRs error tables): a row with any value other than 0 = light red
  /* one cell: the row's settings, replaced per column by gd.colSpec[i] (e.g. failure history: code column + days column).
     size 2 = word big-endian, bit / len = bit field of a byte, value × mul + add, code = text from P.codes[code] */
  const cell = (row, a, ci) => {
    if (a == null || a === "") return "";
    const r = { ...row, ...((gd.colSpec || [])[ci] || {}) }, at = rpN(a);
    if (!(at >= 0 && at + (r.size === 2 ? 1 : 0) < b.length)) return "-";
    let raw = r.size === 2 ? rpWord(b, at) : b[at];
    if (r.bit != null || r.len != null) raw = (raw >> (r.bit || 0)) & ((1 << (r.len || 1)) - 1);
    if (r.code === "err") { const t = (P.codes || {}).err?.[String(raw)]; return t != null ? esc(t) : "Unknown code"; }   // number is in the Code column
    if (r.code) { const t = (P.codes || {})[r.code]?.[String(raw)]; return t != null ? `${esc(t)} <span class="rp-code">(${raw})</span>` : String(raw); }
    const v = raw * (r.mul ?? 1) + (r.add || 0);
    if (v) nz = true;
    return `${Number.isInteger(v) ? v : +v.toFixed(2)}${r.unit ? " " + esc(r.unit) : ""}`;
  };
  /* (2026-12-10) a failure code column (code "err") gets its own "Code" column before it, like the ADC History table:
     00 = white (no failure), any other code = light red; the text column shows only the name. Status codes stay "text (n)" */
  const isCode = (row, ci) => ({ ...row, ...((gd.colSpec || [])[ci] || {}) }).code === "err";
  const codeCell = (row, a, ci) => {
    const r = { ...row, ...((gd.colSpec || [])[ci] || {}) }, at = rpN(a);
    if (a == null || a === "" || !(at >= 0 && at + (r.size === 2 ? 1 : 0) < b.length)) return "<td>-</td>";
    let raw = r.size === 2 ? rpWord(b, at) : b[at];
    if (r.bit != null || r.len != null) raw = (raw >> (r.bit || 0)) & ((1 << (r.len || 1)) - 1);
    return `<td class="${raw ? "rp-ng" : "rp-ok"}">${String(raw).padStart(2, "0")}</td>`;
  };
  const r0 = rows[0];
  const head = gd.cols && gd.cols.length ? `<thead><tr><th>${esc(gd.title || "")}</th>${gd.cols.map((c, ci) =>
    (isCode(r0, ci) ? "<th>Code</th>" : "") + `<th>${esc(c)}</th>`).join("")}</tr></thead>` : "";
  return `<table class="rp-tbl rp-grid">${head}<tbody>${rows.map((r) => {
    nz = false;
    const tds = (r.cells || []).map((a, ci) => (isCode(r, ci) ? codeCell(r, a, ci) : "") + `<td>${cell(r, a, ci)}</td>`).join("");
    const cls = tds.includes('class="rp-ng"') ? "rp-ng" : tds.includes('class="rp-ok"') ? "rp-ok"    // whole row = the code's colour
      : errRows ? (nz ? "rp-ng" : "rp-ok") : "";
    return `<tr${cls ? ` class="${cls}"` : ""}><th>${esc(r.name)}</th>${tds.replace(/ class="rp-(ok|ng)"/g, "")}</tr>`;
  }).join("")}</tbody></table>`;
}

/* ---------- view #report-<file id> ---------- */
async function openReport(id) {
  const box = $("#rp-zoombox"), msgEl = $("#rp-msg");
  box.innerHTML = ""; msg(msgEl, "Loading…");
  try {
    const [fr, bin] = await Promise.all([api("/api/files"), api("/api/files/" + id, { blob: true }), rpLoadLists(true)]);
    const f = fr.files.find((x) => x.id === id);
    if (!f) throw new ApiError(404, "not_found");
    RP.file = f; RP.bytes = new Uint8Array(await bin.blob.arrayBuffer());
    RP.kind = f.rp_kind || (rpDetect(RP.bytes) ? "adc" : RP.kind);
    const det = rpDetect(RP.bytes, RP.kind);
    setTab(RP.kind);
    $("#rp-back").href = "#" + RP.kind;
    $("#rp-back").textContent = "← " + RP_KIND_NAME[RP.kind];
    $("#rp-title").textContent = f.name;
    rpTopH();
    $("#rp-sku").value = f.name.replace(/\.bin$/i, "");          // SKU in the report header (editable, also the PDF file name)
    rpFillModels();
    RP.det = det;
    await reportDraw();
  } catch (e) { msg(msgEl, errText(e), "err"); }
}
async function reportDraw() {
  const box = $("#rp-zoombox"), msgEl = $("#rp-msg"), det = RP.det, b = RP.bytes;
  const pick = $("#rp-model").value;
  const m = pick ? RP.models.find((x) => String(x.id) === pick) : det && RP.models.find((x) => x.kind === det.kind && x.key === det.key);
  $("#rp-detect").textContent = !det ? (RP.kind === "pwrs" ? "No drawing no. found: size and checksum fit no PWRs family. Pick the model above."
      : "This file is not a known log format (needs 4096 bytes).")
    : det.kind === "pwrs" ? `Read from the chip: drawing no. ${det.chip} (checksum at 0x${det.sum.toString(16).toUpperCase()} OK)` + (det.key !== det.chip ? ` → model ${det.key}` : "")
    : `Read from the chip: stock no. ${det.stock} → model key ${det.key}`;
  $("#rp-addmodel").hidden = true;
  if (!m) {
    box.innerHTML = "";
    $("#rp-addmodel").hidden = !(det && canManage());   // ADMIN: add the key read from this chip right here
    msg(msgEl, det ? `Unknown model ${det.key}. ` + (canManage() ? "Add it with the button, or pick a model above." : "Ask an ADMIN to add this model, or pick one above.")
      : `No ${RP_KIND_NAME[RP.kind]} report for this file yet.`, "warn");
    return;
  }
  const fam = await rpFamilyProfile(m.family_id);
  const base = fam.profile && Object.keys(fam.profile).length ? fam.profile : fam.draft;
  if (!base || !base.series) {
    box.innerHTML = RP.kind === "pwrs" && base ? rpIdentCard(rpProfileFor(base, m.overrides || {}), fam, m, det) : "";
    msg(msgEl, RP.kind === "pwrs" ? `Model found. Family ${fam.name} has no decoding yet, so there is no report to draw.` : `Family ${fam.name} has no published profile yet.`, "warn");
    return;
  }
  const P = rpProfileFor(base, m.overrides || {});
  msg(msgEl, fam.profile && Object.keys(fam.profile).length ? "" : `Family ${fam.name} is not published: showing its draft.`, fam.profile && Object.keys(fam.profile).length ? "" : "warn");
  RP.model = m;
  let master = null;                                     // PWRs: the model's master .bin = "Master" column of the Software table (ADMIN only)
  if (RP.kind === "pwrs" && canManage() && m.master_size) {
    const k = m.id + "/" + m.master_at;
    try {
      if (!RP.mst || RP.mst.k !== k) RP.mst = { k, b: new Uint8Array(await (await api("/api/rp/masters/" + m.id, { blob: true })).blob.arrayBuffer()) };
      master = RP.mst.b;
    } catch { master = null; }
  }
  box.innerHTML = rpRender(P, b, { file: RP.file, model: m, sku: $("#rp-sku").value, master });
  rpFit();
}
/* PWRs software: Main / Compressor version from the traceability byte (upper 4 bits main, lower 4 bits comp),
   EEPROM = drawing no. + group. Main name = the family (software), compressor name = the model.
   Master = the same bytes of the model's master .bin (ADMIN only; none = "-", EEPROM = model key) */
const rpPwVer = (name, v) => (!v ? "-" : (name || "") + (v < 10 ? String(v) : String.fromCharCode(55 + v)));   // 10 = A ...
function rpPwSoft(P, b, info) {
  const id = P.ident, comp = rpComp(info.model);
  const soft = (x) => {
    const v = x[rpN(id.ver)] ?? 0, d = rpN(id.dwg), g = rpN(id.grp), n = (x[d] << 16) | (x[d + 1] << 8) | x[d + 2];
    return [rpPwVer(id.main, v >> 4), rpPwVer(comp, v & 15), n && n <= 9999999 ? "HH" + String(n).padStart(7, "0") + (RP_PW_LET[x[g] - 1] || "") : "-"];
  };
  const r = soft(b), mk = info.model && info.model.key ? info.model.key : "-";
  const ms = info.master ? soft(info.master) : ["-", "-", mk];
  if (ms[2] === "-") ms[2] = mk;
  const rows = [["Main", ms[0], r[0]], ["Compressor", ms[1], r[1]], ["EEPROM", ms[2], r[2]]];
  const td = (x, m) => `<td class="mono${m !== "-" && x !== "-" && x !== m ? " rp-old" : ""}">${esc(x)}</td>`;
  return `<table class="rp-tbl rp-sw rp-pwsw"><thead><tr><th>Software</th><th>Master</th><th>Read</th></tr></thead>
    <tbody>${rows.map(([k, m, r]) => `<tr><th>${k}</th><td class="mono">${esc(m)}</td>${td(r, m)}</tr>`).join("")}</tbody></table>`;
}
/* PWRs before its family can decode: what was found on the chip */
function rpIdentCard(P, fam, m, det) {
  const id = P.ident || {}, row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  return `<div class="rp-page"><table class="rp-tbl rp-ident"><tbody>
    ${row("Model", esc(m.name))}${row("Model key", `<span class="mono">${esc(m.key)}</span>`)}
    ${row("Read from the chip", det ? `<span class="mono">${esc(det.chip)}</span>` : "- (model picked by hand)")}
    ${row(RP.kind === "pwrs" ? "Software" : "Family", esc(fam.name) + (fam.version ? ` v${fam.version}.${fam.minor || 0}` : " (draft)"))}
    ${fam.grp ? row("Series", esc(fam.grp)) : ""}${rpComp(m) ? row("Compressor software", esc(rpComp(m))) : ""}
    ${row("EEPROM size", (P.size || RP.bytes.length) + " B")}
    ${row("Checksum / drawing no. / group at", [id.sum, id.dwg, id.grp].map((x) => esc(x || "-")).join(" / "))}
  </tbody></table></div>`;
}
/* the graph SVG shrinks with the page (viewBox RPG.W wide): scale the HTML legend by the same factor,
   so legend text and the labels beside the graph stay the same size (--rp-k = drawn width / RPG.W) */
function rpFit() {
  for (const g of document.querySelectorAll(".rp-graph")) {
    const svg = g.querySelector(".rp-svg");
    if (svg && svg.clientWidth) g.style.setProperty("--rp-k", (svg.clientWidth / RPG.W).toFixed(4));
  }
}
window.addEventListener("resize", rpFit);
$("#rp-model").addEventListener("change", () => reportDraw().catch((e) => toast(errText(e), true)));
function rpFillModels() {
  $("#rp-model").innerHTML = `<option value="">Model: auto</option>` + RP.models.filter((m) => m.kind === RP.kind)
    .map((m) => `<option value="${m.id}">${esc(m.key)} · ${esc(m.name)} (${esc(m.family_name)})</option>`).join("");
}
$("#rp-addmodel").addEventListener("click", async () => {
  if (!RP.det) return;
  if (!(await rpModelDialog({ kind: RP.kind, key: RP.det.key }))) return;
  await rpLoadLists(true);
  rpFillModels();
  reportDraw().catch((e) => toast(errText(e), true));
});
$("#rp-sku").addEventListener("input", (ev) => { const c = $("#rp-sku-cell"); if (c) c.textContent = ev.target.value; });

/* ---------- Download PDF: each .rp-page -> image -> one A4 landscape page (html2canvas + jsPDF from cdnjs, loaded on first use) ---------- */
const RP_LIBS = ["https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"];
function rpScript(src) {
  return new Promise((ok, bad) => {
    if (document.querySelector(`script[src="${src}"]`)) return ok();
    const s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = () => bad(new Error("Cannot load " + src.split("/")[5]));
    document.head.appendChild(s);
  });
}
/* ---------- zoom the report only (not the whole web page): buttons, Ctrl + wheel, touch-pad pinch ---------- */
const RP_ZSTEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
RP.zoom = 1;
function rpZoom(z, ax, ay) {                             // ax / ay = point (from the paper's top-left on screen) kept under the mouse
  const paper = $("#rp-paper"), box = $("#rp-zoombox"), old = RP.zoom;
  z = Math.min(3, Math.max(0.5, Math.round(z * 100) / 100));
  if (z === old) return;
  const r = paper.getBoundingClientRect();
  if (ax == null) { ax = r.width / 2; ay = Math.min(r.height, innerHeight - Math.max(0, r.top)) / 2 + Math.max(0, -r.top); }
  const cx = (paper.scrollLeft + ax) / old, cy = ay / old;     // content point under the mouse, before
  RP.zoom = z;
  box.style.zoom = z;
  $("#rp-zfit").textContent = Math.round(z * 100) + "%";
  paper.scrollLeft = cx * z - ax;
  window.scrollBy(0, cy * z - ay);                       // keep that point at the same height on screen
}
function rpStep(dir) {
  const up = RP_ZSTEPS.find((s) => s > RP.zoom + 1e-6), down = [...RP_ZSTEPS].reverse().find((s) => s < RP.zoom - 1e-6);
  rpZoom(dir > 0 ? up ?? 3 : down ?? 0.5);
}
const rpTopH = () => document.documentElement.style.setProperty("--top-h", ($(".top")?.offsetHeight || 60) + "px");   // for the sticky report bar
window.addEventListener("resize", rpTopH);
rpTopH();
$("#rp-zin").addEventListener("click", () => rpStep(1));
$("#rp-zout").addEventListener("click", () => rpStep(-1));
$("#rp-zfit").addEventListener("click", () => rpZoom(1));
/* right mouse button held + drag = move the report around (left / right inside the paper, up / down = the page) */
let rpDrag = null;
$("#rp-paper").addEventListener("mousedown", (ev) => {
  if (ev.button !== 2) return;
  rpDrag = { x: ev.clientX, y: ev.clientY, moved: false };
  $("#rp-paper").classList.add("rp-dragging");
  ev.preventDefault();
});
window.addEventListener("mousemove", (ev) => {
  if (!rpDrag) return;
  const dx = ev.clientX - rpDrag.x, dy = ev.clientY - rpDrag.y;
  if (Math.abs(dx) + Math.abs(dy) > 2) rpDrag.moved = true;
  $("#rp-paper").scrollLeft -= dx;
  window.scrollBy(0, -dy);
  rpDrag.x = ev.clientX; rpDrag.y = ev.clientY;
});
window.addEventListener("mouseup", (ev) => {
  if (!rpDrag || ev.button !== 2) return;
  rpDrag.done = Date.now();
  $("#rp-paper").classList.remove("rp-dragging");
  RP.lastDrag = rpDrag; rpDrag = null;
});
$("#rp-paper").addEventListener("contextmenu", (ev) => ev.preventDefault());   // right button = drag on the report, no menu
$("#rp-paper").addEventListener("wheel", (ev) => {
  if (!ev.ctrlKey) return;                               // plain wheel = scroll as usual
  ev.preventDefault();                                   // Ctrl + wheel (and touch-pad pinch) zooms the report, not the page
  const r = $("#rp-paper").getBoundingClientRect();
  rpZoom(RP.zoom * Math.exp(-ev.deltaY * 0.0025), ev.clientX - r.left, ev.clientY - r.top);
}, { passive: false });

/* (2026-12-10) vector PDF (like Excel "Save as PDF"): small file, sharp at any zoom, text can be selected.
   Boxes / borders / text of the HTML are read from the screen and drawn with jsPDF, the graphs (SVG) with svg2pdf.js.
   Font = Helvetica (built into every PDF reader): characters outside its set are swapped (≤ -> <=). Falls back to the image PDF on error. */
const RP_VLIBS = [RP_LIBS[1], "https://cdn.jsdelivr.net/npm/svg2pdf.js@2.2.3/dist/svg2pdf.umd.min.js"];
const RP_SWAP = { "≤": "<=", "≥": ">=", "✓": "OK", "✗": "x", "→": "->", "←": "<-", "⚡": "", "\u00a0": " ", "−": "-" };
const rpPdfTxt = (t) => [...t].map((c) => RP_SWAP[c] ?? (c.charCodeAt(0) <= 255 || "–—‘’“”•…€".includes(c) ? c : "?")).join("");
function rpCol(c) {                                       // "rgb(1, 2, 3)" / "rgba(...)" -> [r, g, b], transparent -> null
  const m = /rgba?\(([^)]+)\)/.exec(c || "");
  if (!m) return null;
  const v = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return v.length > 3 && v[3] === 0 ? null : v.slice(0, 3);
}
function rpVecText(pdf, node, cs, X, Y, k) {
  const txt = node.textContent;
  if (!txt.trim()) return;
  const rg = document.createRange(), words = [], re = /\S+/g;
  let m;
  while ((m = re.exec(txt))) {
    rg.setStart(node, m.index); rg.setEnd(node, m.index + m[0].length);
    const r = rg.getClientRects()[0];
    if (r && r.width) words.push({ t: m[0], r });
  }
  const lines = [];                                       // wrapped text: one PDF text per screen line
  for (const w of words) {
    const L = lines.find((l) => Math.abs(l.top - w.r.top) < 3);
    if (L) { L.t.push(w.t); L.left = Math.min(L.left, w.r.left); L.right = Math.max(L.right, w.r.right); L.bottom = Math.max(L.bottom, w.r.bottom); }
    else lines.push({ t: [w.t], left: w.r.left, right: w.r.right, top: w.r.top, bottom: w.r.bottom });
  }
  const col = rpCol(cs.color) || [0, 0, 0], fw = parseInt(cs.fontWeight, 10) || 400;
  const pt = parseFloat(cs.fontSize) * k * 72 / 25.4, ta = cs.textAlign;
  pdf.setFont("helvetica", fw >= 600 ? "bold" : "normal");
  pdf.setTextColor(...col);
  for (const l of lines) {
    const t = rpPdfTxt(l.t.join(" ")), wd = (l.right - l.left) * k;
    pdf.setFontSize(pt);
    const tw = pdf.getTextWidth(t);
    if (tw > wd * 1.06 && wd > 0) pdf.setFontSize(pt * wd * 1.06 / tw);   // Helvetica a bit wider than Tahoma: never spill out of the cell
    const align = ta === "center" ? "center" : ta === "right" || ta === "end" ? "right" : "left";
    const x = align === "center" ? X((l.left + l.right) / 2) : align === "right" ? X(l.right) : X(l.left);
    pdf.text(t, x, Y((l.top + l.bottom) / 2), { align, baseline: "middle" });
  }
}
async function rpVecPage(pdf, page) {
  const PW = 297, PH = 210, M = 7, pr = page.getBoundingClientRect();
  const k = Math.min((PW - 2 * M) / pr.width, (PH - 2 * M) / pr.height);
  const ox = (PW - pr.width * k) / 2, oy = M;
  const X = (x) => ox + (x - pr.left) * k, Y = (y) => oy + (y - pr.top) * k;
  // (2026-12-10) 3 passes: all backgrounds, then all borders (shared cell borders = one line, drawn once), then text.
  // Drawing cell by cell made the next cell's background cover half of the last border and doubled shared lines (thick / double at some zooms)
  const svgs = [], bgs = [], lines = new Map(), texts = [];
  const walk = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return;
    if (el.tagName.toLowerCase() === "svg") { svgs.push(el); return; }
    const r = el.getBoundingClientRect();
    if (el !== page && r.width && r.height) {
      const bg = rpCol(cs.backgroundColor);
      if (bg) bgs.push([bg, r]);
      const cell = cs.display === "table-cell" && getComputedStyle(el.closest("table") || el).borderCollapse === "collapse";
      for (const [sd, x1, y1, x2, y2, dx, dy] of [["Top", r.left, r.top, r.right, r.top, 0, 1], ["Bottom", r.left, r.bottom, r.right, r.bottom, 0, -1],
        ["Left", r.left, r.top, r.left, r.bottom, 1, 0], ["Right", r.right, r.top, r.right, r.bottom, -1, 0]]) {
        const w = parseFloat(cs["border" + sd + "Width"]), st = cs["border" + sd + "Style"], c = rpCol(cs["border" + sd + "Color"]);
        if (!w || !c || st === "none" || st === "hidden") continue;
        const h = cell ? 0 : w / 2;                       // collapsed table: the border sits on the cell edge (shared), else inside the box
        const q = (v) => Math.round(v * 2) / 2;          // snap to 0.5 px so both cells give the same line
        const a = [q(x1 + dx * h), q(y1 + dy * h), q(x2 + dx * h), q(y2 + dy * h)];
        const key = a.join(",");
        if (!lines.has(key) || lines.get(key).w < w) lines.set(key, { a, w, c, st });
      }
    }
    for (const n of el.childNodes) {
      if (n.nodeType === 3) texts.push([n, cs]);
      else if (n.nodeType === 1) walk(n);
    }
  };
  walk(page);
  for (const [bg, r] of bgs) { pdf.setFillColor(...bg); pdf.rect(X(r.left), Y(r.top), r.width * k, r.height * k, "F"); }
  for (const { a, w, c, st } of lines.values()) {
    pdf.setDrawColor(...c); pdf.setLineWidth(w * k);
    pdf.setLineDashPattern(st === "dashed" ? [3 * w * k, 2 * w * k] : st === "dotted" ? [w * k, w * k] : [], 0);
    pdf.line(X(a[0]), Y(a[1]), X(a[2]), Y(a[3]));
  }
  pdf.setLineDashPattern([], 0);
  for (const [n, cs] of texts) rpVecText(pdf, n, cs, X, Y, k);
  for (const sv of svgs) {                                // graphs + legend icons: vector, Helvetica, same swaps as the text
    const r = sv.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const keep = [];
    const tw = document.createTreeWalker(sv, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) { const t = rpPdfTxt(n.nodeValue); if (t !== n.nodeValue) { keep.push([n, n.nodeValue]); n.nodeValue = t; } }
    const fonts = [...sv.querySelectorAll("[font-family]")].concat(sv.hasAttribute("font-family") ? [sv] : []).map((e) => [e, e.getAttribute("font-family")]);
    fonts.forEach(([e]) => e.setAttribute("font-family", "helvetica"));
    try {
      if (pdf.svg) await pdf.svg(sv, { x: X(r.left), y: Y(r.top), width: r.width * k, height: r.height * k });
      else await window.svg2pdf.svg2pdf(sv, pdf, { x: X(r.left), y: Y(r.top), width: r.width * k, height: r.height * k });
    } finally {
      keep.forEach(([n, v]) => { n.nodeValue = v; });
      fonts.forEach(([e, v]) => e.setAttribute("font-family", v));
    }
  }
}
async function rpPdfSave(pages, name) {
  try {
    for (const s of RP_VLIBS) await rpScript(s);
    const pdf = new window.jspdf.jsPDF({ orientation: "landscape", unit: "mm", format: "a4", compress: true });
    for (let i = 0; i < pages.length; i++) {
      if (i) pdf.addPage();
      await new Promise((ok) => setTimeout(ok, 0));       // let clicks / tab changes in between pages
      await rpVecPage(pdf, pages[i]);
    }
    pdf.save(name);
  } catch (e) {
    console.warn("vector PDF failed, making the image PDF", e);
    await rpPdfSaveRaster(pages, name);
  }
}
/* PDF: each .rp-page -> image (scale 3 + PNG: text and thin lines stay sharp when the PDF is zoomed) -> one A4 landscape page */
async function rpPdfSaveRaster(pages, name) {
  for (const s of RP_LIBS) await rpScript(s);
  const pdf = new window.jspdf.jsPDF({ orientation: "landscape", unit: "mm", format: "a4", compress: true });
  const PW = 297, PH = 210, M = 7;
  const breathe = () => new Promise((ok) => setTimeout(ok, 30));   // (2026-12-10) give clicks / tab changes a turn between the heavy steps
  for (let i = 0; i < pages.length; i++) {
    await breathe();
    // scale 3 (was 4: ~45 % less work, still sharp enough when zoomed) + PNG
    const cv = await window.html2canvas(pages[i], { scale: 3, backgroundColor: "#ffffff", useCORS: true, logging: false });
    await breathe();
    const r = Math.min((PW - 2 * M) / cv.width, (PH - 2 * M) / cv.height);
    if (i) pdf.addPage();
    pdf.addImage(cv, "PNG", (PW - cv.width * r) / 2, M, cv.width * r, cv.height * r, undefined, "FAST");
    cv.width = cv.height = 0;                            // free the big canvas now
  }
  await breathe();
  pdf.save(name);
}
/* <SKU>_<YYYYMMDD>_<HHMMSS>.pdf (time the file was read) */
function rpPdfName(sku, model, file) {
  sku = (sku || "").trim().replace(/[^\w.-]+/g, "_");
  const d = new Date(file.created_at * 1000), p = (v) => String(v).padStart(2, "0");
  return `${sku || (model ? model.name.replace(/\s+/g, "_") : "report")}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.pdf`;
}
$("#rp-print").addEventListener("click", async () => {
  const pages = document.querySelectorAll("#rp-zoombox .rp-page"), btn = $("#rp-print");
  if (!pages.length) return toast("No report to save", true);
  btn.disabled = true; btn.textContent = "Making PDF…";
  const keep = RP.zoom;
  $("#rp-zoombox").style.zoom = 1;                       // the PDF is always made at 100 %
  try { await rpPdfSave(pages, rpPdfName($("#rp-sku").value, RP.model, RP.file)); }
  catch (e) { toast(e.message || String(e), true); }
  finally { btn.disabled = false; btn.textContent = "Download PDF"; $("#rp-zoombox").style.zoom = keep; }
});
/* (2026-12-10) 🎨 Colors: try table colours on the report (CSS variables on :root, also used by the PDF).
   Kept in this browser only (localStorage epd_rpc); "Copy colors" = the values to send, to make them the default in app.css */
const RPC = [["card", "Card Type label"], ["card-fg", "Card Type text"], ["head", "Table header"], ["head-fg", "Table header text"],
  ["key", "SKU"], ["key-fg", "SKU text"], ["cnt", "Counter names"], ["cnt-fg", "Counter name text"], ["row", "Row names"], ["row-fg", "Row name text"],
  ["ok", "Row: code 00"], ["ng", "Row: failure code"], ["old", "Read differs from master"]];
const rpcDefault = (k) => getComputedStyle(document.documentElement).getPropertyValue("--rpc-" + k).trim();   // from app.css (inline value removed first)
let RPC_SAVED = {};
try { RPC_SAVED = JSON.parse(localStorage.getItem("epd_rpc") || "{}") || {}; } catch { RPC_SAVED = {}; }
function rpcApply() {
  for (const [k] of RPC) {
    if (RPC_SAVED[k]) document.documentElement.style.setProperty("--rpc-" + k, RPC_SAVED[k]);
    else document.documentElement.style.removeProperty("--rpc-" + k);
  }
  try { localStorage.setItem("epd_rpc", JSON.stringify(RPC_SAVED)); } catch { /* still works for this visit */ }
}
rpcApply();
const rpcNow = (k) => (RPC_SAVED[k] || rpcDefault(k) || "#000000").toLowerCase();
function rpcPanel() {
  let p = $("#rpc-panel");
  if (p) { p.remove(); return; }                         // the button toggles the panel
  p = document.createElement("div");
  p.id = "rpc-panel"; p.className = "rpc-panel";
  const draw = () => {
    p.innerHTML = `<h4>Table colors</h4>${RPC.map(([k, t]) => `<label class="rpc-row"><span>${t}</span>
        <input type="color" data-k="${k}" value="${rpcNow(k)}"><input class="rpc-hex" data-hk="${k}" value="${rpcNow(k).toUpperCase()}" maxlength="7" spellcheck="false"></label>`).join("")}
      <div class="rpc-btns"><button type="button" class="btn sm" data-rpc="copy">Copy colors</button><button type="button" class="btn sm" data-rpc="reset">Reset</button>
        <button type="button" class="btn sm" data-rpc="close">Close</button></div>
      <p class="rpc-note">Only in this browser. The PDF uses these colors too. Send the copied values to make them everyone's default.</p>`;
  };
  draw();
  const set = (k, v) => { RPC_SAVED[k] = v.toLowerCase(); rpcApply(); };
  p.addEventListener("input", (ev) => {
    const t = ev.target;
    if (t.dataset.k) { set(t.dataset.k, t.value); p.querySelector(`[data-hk="${t.dataset.k}"]`).value = t.value.toUpperCase(); }
    if (t.dataset.hk && /^#[0-9a-f]{6}$/i.test(t.value)) { set(t.dataset.hk, t.value); p.querySelector(`[data-k="${t.dataset.hk}"]`).value = t.value.toLowerCase(); }
  });
  p.addEventListener("click", async (ev) => {
    const b = ev.target.closest("[data-rpc]");
    if (!b) return;
    if (b.dataset.rpc === "close") return p.remove();
    if (b.dataset.rpc === "reset") { RPC_SAVED = {}; rpcApply(); return draw(); }
    const text = RPC.map(([k, t]) => `${t}: ${rpcNow(k).toUpperCase()}`).join("\n");
    try { await navigator.clipboard.writeText(text); toast("Colors copied"); }
    catch { ask("Table colors", `<pre class="mono" style="user-select:all;white-space:pre-wrap">${esc(text)}</pre>`, { cancel: false }).catch(() => {}); }
  });
  document.body.appendChild(p);
}
$("#rp-colors").addEventListener("click", rpcPanel);
window.addEventListener("hashchange", () => { if (!location.hash.startsWith("#report-")) $("#rpc-panel")?.remove(); });

/* (2026-12-10) PDF straight from the file list: draw the report off screen (same renderer, SKU = file name), then the same PDF maker */
async function rpQuickPdf(f) {
  const off = document.createElement("div");
  off.className = "rp-zoombox";
  off.style.cssText = "position:fixed;left:-20000px;top:0;width:1240px;pointer-events:none";
  try {
    const kind = f.rp_kind || RP.kind;
    const b = new Uint8Array(await (await api("/api/files/" + f.id, { blob: true })).blob.arrayBuffer());
    if (!RP.models) await rpLoadLists(true);
    const det = rpDetect(b, kind);
    const m = det && RP.models.find((x) => x.kind === det.kind && x.key === det.key);
    if (!m) throw new Error("Unknown model: open the report and pick the model");
    const fam = await rpFamilyProfile(m.family_id);
    const base = fam.profile && Object.keys(fam.profile).length ? fam.profile : fam.draft;
    if (!base || !base.series) throw new Error(`${fam.name} has no report settings yet`);
    let master = null;                                   // PWRs Software table, Master column (ADMIN only), same as the report page
    if (kind === "pwrs" && canManage() && m.master_size) {
      try { master = new Uint8Array(await (await api("/api/rp/masters/" + m.id, { blob: true })).blob.arrayBuffer()); } catch { master = null; }
    }
    const sku = f.name.replace(/\.bin$/i, "");
    off.innerHTML = rpRender(rpProfileFor(base, m.overrides || {}), b, { file: f, model: m, sku, master });
    off.querySelectorAll("[id]").forEach((e) => e.removeAttribute("id"));   // no duplicate ids next to the report page
    document.body.appendChild(off);
    for (const g of off.querySelectorAll(".rp-graph")) {                  // legend size = labels beside the graph (as rpFit)
      const svg = g.querySelector(".rp-svg");
      if (svg && svg.clientWidth) g.style.setProperty("--rp-k", (svg.clientWidth / RPG.W).toFixed(4));
    }
    await rpPdfSave(off.querySelectorAll(".rp-page"), rpPdfName(sku, m, f));
  } finally { off.remove(); }
}

/* (2026-12-10) PDF queue: ⬇ PDF on many files = one after another; works on every tab (the site never reloads between tabs).
   Lost on close / refresh / sign out (a warning asks before leaving). The browser asks once to allow several downloads. */
RP.pdfQ = [];                                            // waiting files {id, name, f}
RP.pdfCur = null;                                        // the file being made
RP.pdfDone = 0; RP.pdfFail = [];
const rpPdfTotal = () => RP.pdfDone + RP.pdfFail.length + (RP.pdfCur ? 1 : 0) + RP.pdfQ.length;
function rpPdfAdd(f) {
  if ((RP.pdfCur && RP.pdfCur.id === f.id) || RP.pdfQ.some((x) => x.id === f.id)) return toast(f.name + " is already in the PDF queue");
  RP.pdfQ.push({ id: f.id, name: f.name, f });
  rpPdfUi();
  if (!RP.pdfCur) rpPdfRun();
}
async function rpPdfRun() {
  while (RP.pdfQ.length && token) {
    RP.pdfCur = RP.pdfQ.shift();
    rpPdfUi();
    try { await rpQuickPdf(RP.pdfCur.f); RP.pdfDone++; }
    catch (e) { RP.pdfFail.push(`${RP.pdfCur.name}: ${e.message || errText(e)}`); }
    RP.pdfCur = null;
  }
  const fail = RP.pdfFail, done = RP.pdfDone;
  RP.pdfQ = []; RP.pdfDone = 0; RP.pdfFail = [];
  rpPdfUi();
  if (fail.length) ask("PDF queue", `<p>${done} PDF made, ${fail.length} not made:</p><ul>${fail.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`, { cancel: false }).catch(() => {});
  else if (done > 1) toast(done + " PDF downloaded");
}
function rpPdfCancelAll() { RP.pdfQ = []; rpPdfUi(); }
/* row buttons + the small box at the bottom right (every tab) */
function rpPdfUi() {
  document.querySelectorAll("[data-rpdf]").forEach((b) => {
    const id = Number(b.dataset.rpdf), cur = RP.pdfCur && RP.pdfCur.id === id, q = RP.pdfQ.some((x) => x.id === id);
    if (b.dataset.lbl == null) b.dataset.lbl = b.textContent;
    b.textContent = cur ? "Making…" : q ? "Queued" : b.dataset.lbl;
    b.classList.toggle("rp-pdfq", cur || q);
  });
  let box = $("#pdfq");
  if (!RP.pdfCur && !RP.pdfQ.length) { if (box) box.hidden = true; return; }
  if (!box) {
    box = document.createElement("div");
    box.id = "pdfq"; box.className = "pdfq";
    box.addEventListener("click", (ev) => {
      const x = ev.target.closest("[data-qx]");
      if (x) { RP.pdfQ = RP.pdfQ.filter((q) => String(q.id) !== x.dataset.qx); rpPdfUi(); }
      if (ev.target.closest("[data-qall]")) rpPdfCancelAll();
    });
    document.body.appendChild(box);
  }
  box.hidden = false;
  const n = rpPdfTotal(), at = RP.pdfDone + RP.pdfFail.length + 1;
  box.innerHTML = `<div class="pdfq-h"><span class="pdfq-spin"></span><b>PDF ${at} / ${n}</b>
      ${RP.pdfQ.length ? `<button type="button" class="linkbtn" data-qall title="Remove every waiting file">clear queue</button>` : ""}</div>
    <div class="pdfq-cur" title="${esc(RP.pdfCur ? RP.pdfCur.name : "")}">${esc(RP.pdfCur ? RP.pdfCur.name : "")}</div>
    ${RP.pdfQ.length ? `<ol class="pdfq-list">${RP.pdfQ.map((q) => `<li><span title="${esc(q.name)}">${esc(q.name)}</span>
      <button type="button" class="pdfq-x" data-qx="${q.id}" title="Remove from the queue">✕</button></li>`).join("")}</ol>` : ""}`;
}
window.addEventListener("beforeunload", (ev) => { if (RP.pdfCur || RP.pdfQ.length) { ev.preventDefault(); ev.returnValue = ""; } });

/* ---------- Admin: import / export report profiles (until the Models tab exists) ---------- */
$("#rp-import").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const nm = (Array.isArray(data.models) ? data.models : []).filter((m) => m.kind === RP.kind).length;
    if (nm) {                                              // model changes in the file = one request (families go in as drafts)
      const users = await rqApprovers();
      let send = null;
      const p = ask("Import JSON", `<p>Families in the file become drafts (Publish each one after).
        The file also has <b>${nm}</b> ${esc(RP_KIND_NAME[RP.kind])} model(s): the ones that differ from the web go in one request.</p>
        ${rqFields(users, "the model changes")}<p id="dlg-msg" class="msg"></p>`, { ok: "Import", onOk: (f) => { const s2 = rqRead(f); if (typeof s2 === "string") return s2; send = s2; return ""; } });
      $("#dlg").classList.add("dlg-wide"); rqWire();
      const go = await p; $("#dlg").classList.remove("dlg-wide");
      if (!go) return;
      Object.assign(data, send);
    }
    const r = await api("/api/rp/import?kind=" + RP.kind, { method: "POST", json: data });
    msg($("#rp-admin-msg"), `Imported: ${r.families_new} new family, ${r.families_draft} family draft(s) updated, ` +
      (r.models ? `${r.models} model change(s) ${r.applied ? "applied (override)" : "sent for approval"}` : "no model changes") + (r.same ? ` (${r.same} unchanged)` : "") +
      (r.skipped.length ? `, skipped: ${r.skipped.join(", ")}` : "") + (r.other_kind ? `, ${r.other_kind} entries of another kind ignored` : "") +
      ". Publish the families below.", r.skipped.length || r.other_kind ? "warn" : "ok");
    RQ.approvers = null; loadRpt();
  } catch (e) { msg($("#rp-admin-msg"), e instanceof SyntaxError ? "Not a JSON file." : errText(e), "err"); }
});
/* PWRs master files (2026-12-09): {format: "epd-pwrs-masters", masters: [{key, data: base64}]} -> staged in parts -> ONE request
   (edit of each model with its new master). Keys with no model on the web are skipped */
$("#rp-mimport").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  const am = $("#rp-admin-msg");
  try {
    const data = JSON.parse(await file.text());
    if (data.format !== "epd-pwrs-masters" || !Array.isArray(data.masters)) return msg(am, "Not a masters file (format epd-pwrs-masters).", "err");
    await rpLoadLists(true);
    const mods = new Map(RP.models.filter((x) => x.kind === "pwrs").map((x) => [x.key, x]));
    const ok = [], noModel = [], badSize = [];
    for (const it of data.masters) {
      const m = mods.get(String(it.key || "").toUpperCase());
      if (!m) { noModel.push(it.key); continue; }
      const fam = RP.families.find((x) => x.id === m.family_id), n = atob(String(it.data || "")).length;
      if (fam && fam.size && n !== Number(fam.size)) { badSize.push(it.key); continue; }
      ok.push([m, it.data]);
    }
    if (!ok.length) return msg(am, `No master to send: ${noModel.length} key(s) have no model on the web${badSize.length ? `, ${badSize.length} with the wrong size` : ""}.`, "warn");
    const users = await rqApprovers();
    let send = null;
    const p = ask("Import masters", `<p><b>${ok.length}</b> master file(s) match a model. They go in <b>one request</b>; each model gets its master when it is approved.</p>
      ${noModel.length ? `<p class="muted small">${noModel.length} key(s) have no model on the web and are skipped (import the models first).</p>` : ""}
      ${badSize.length ? `<p class="muted small">${badSize.length} file(s) have a size that does not match their software and are skipped: ${esc(badSize.slice(0, 10).join(", "))}${badSize.length > 10 ? " …" : ""}</p>` : ""}
      ${rqFields(users, "the masters")}<p id="dlg-msg" class="msg"></p>`, { ok: "Send", onOk: (f) => { const s2 = rqRead(f); if (typeof s2 === "string") return s2; send = s2; return ""; } });
    $("#dlg").classList.add("dlg-wide"); rqWire();
    const go = await p; $("#dlg").classList.remove("dlg-wide");
    if (!go) return;
    let stage = "";
    for (let i = 0; i < ok.length; i += 50) {
      msg(am, `Uploading masters ${i + 1}-${Math.min(i + 50, ok.length)} / ${ok.length}…`);
      stage = (await api("/api/rp/stage?kind=pwrs", { method: "POST", json: { stage, items: ok.slice(i, i + 50).map(([m, d]) => ({ key: m.key, data: d })) } })).stage;
    }
    msg(am, "Sending the request…");
    const r = await api("/api/rp/import?kind=pwrs", { method: "POST", json: { models: ok.map(([m]) => ({ kind: "pwrs", key: m.key, name: m.name, family: m.family_name,
      overrides: m.overrides || {}, master: { stage } })), ...send } });
    msg(am, `${r.models} master(s) ${r.applied ? "applied (override)" : "sent for approval"}` + (r.same ? `, ${r.same} unchanged` : "") +
      (r.skipped.length ? `, skipped: ${r.skipped.slice(0, 10).join(", ")}${r.skipped.length > 10 ? " …" : ""}` : ""), r.skipped.length ? "warn" : "ok");
    RQ.approvers = null; loadRpt();
  } catch (e) { msg(am, e instanceof SyntaxError ? "Not a JSON file." : errText(e), "err"); }
});
/* Extra ADMIN: delete every family / model / master / request of this kind (before importing a new layout). Report files stay */
$("#rp-wipe").addEventListener("click", async () => {
  const K = RP.kind.toUpperCase(), name = RP_KIND_NAME[RP.kind];
  const ok = await ask(`Delete all ${name} settings?`, `<p>Every ${esc(name)} family / software, model, master .bin and request (also the finished ones) is deleted. Report files stay;
      their model is found again after you import new settings. <b>This cannot be undone</b> — Export JSON first if you may need it.</p>
    <label class="form">Type <b class="mono">${K}</b> to confirm<input name="cf" autocomplete="off" required></label><p id="dlg-msg" class="msg"></p>`,
    { ok: "Delete all", danger: true, onOk: async (f) => {
      if (f.cf.value.trim() !== K) return `Type ${K} to confirm.`;
      try { await api("/api/rp/wipe?kind=" + RP.kind, { method: "POST", json: { confirm: K } }); return ""; } catch (e) { return errText(e); }
    } });
  if (!ok) return;
  toast(`${name} settings deleted`);
  RP.models = null; RQ.approvers = null; loadRpt();
});
/* Export JSON (2026-12-11 user): popup = everything, or tick families (graph settings) / models to take.
 * Filtering is done here on the full export, so the Worker is unchanged and the file format is the same as before. */
$("#rp-export").addEventListener("click", async () => {
  let data;
  try { data = await api("/api/rp/export?kind=" + RP.kind); } catch (e) { toast(errText(e), true); return; }
  const fams = data.families || [], mods = data.models || [];
  const byFam = new Map(fams.map((f) => [f.name, []]));
  const loose = [];                                       // a model whose family is not in the list (should not happen)
  mods.forEach((m, i) => (byFam.get(m.family) || loose).push(i));
  const rows = fams.map((f, fi) => {
    const ms = byFam.get(f.name);
    return `<div class="xp-fam" data-fi="${fi}">
      <div class="xp-frow"><button type="button" class="xp-tog" aria-label="Show models">▸</button>
        <label><input type="checkbox" class="xp-f" data-fi="${fi}"> <b>${esc(f.name)}</b>${f.group ? ` <span class="muted">${esc(f.group)}</span>` : ""}</label>
        <span class="muted xp-n">${ms.length} model${ms.length === 1 ? "" : "s"}</span></div>
      <div class="xp-mods" hidden>${ms.map((i) => `<label class="xp-m"><input type="checkbox" class="xp-mc" data-mi="${i}">
        <code>${esc(mods[i].key)}</code> ${esc(mods[i].name)}</label>`).join("") || '<span class="muted">No models</span>'}</div></div>`;
  }).join("");
  const body = `<div class="xp"><div class="xp-mode">
      <label><input type="radio" name="xpmode" value="all" checked> Everything (${fams.length} famil${fams.length === 1 ? "y" : "ies"}, ${mods.length} model${mods.length === 1 ? "" : "s"})</label>
      <label><input type="radio" name="xpmode" value="pick"> Choose what to export</label></div>
    <div class="xp-pick" hidden>
      <p class="muted xp-hint">Tick a family = its settings (graphs, tables) and all its models. Open ▸ to untick models, or tick only some models without the family
        (the place you import into must already have that family).</p>
      <div class="xp-tools"><input type="search" class="xp-q" placeholder="Search family / model key / name">
        <button type="button" class="btn sm xp-all">Tick all</button><button type="button" class="btn sm xp-none">Clear</button>
        <span class="muted xp-sum"></span></div>
      <div class="xp-list">${rows}</div></div></div>
    <p class="msg" id="dlg-msg"></p>`;
  let pick = null;
  const p = ask(`Export ${RP.kind === "pwrs" ? "PWRs" : "ADC"} settings`, body, { ok: "Export", onOk: (form) => {
    if (form.querySelector("input[name=xpmode]:checked").value === "all") { pick = null; return ""; }
    const f = [...form.querySelectorAll(".xp-f:checked")].map((x) => +x.dataset.fi);
    const m = [...form.querySelectorAll(".xp-mc:checked")].map((x) => +x.dataset.mi);
    if (!f.length && !m.length) return "Tick at least one family or model.";
    pick = { f, m };
    return "";
  } });
  const dlg = $("#dlg"), box = $("#dlg-body .xp");       // new element each time: listeners do not pile up on #dlg-body
  dlg.classList.add("dlg-wide");
  const sum = () => {
    const nf = box.querySelectorAll(".xp-f:checked").length, nm = box.querySelectorAll(".xp-mc:checked").length;
    box.querySelector(".xp-sum").textContent = `${nf} famil${nf === 1 ? "y" : "ies"}, ${nm} model${nm === 1 ? "" : "s"}`;
  };
  // a family's box: ticked = all its models ticked; some models only = half-ticked look (the family settings are not taken)
  const famState = (fam) => {
    const all = [...fam.querySelectorAll(".xp-mc")], on = all.filter((x) => x.checked).length, f = fam.querySelector(".xp-f");
    f.indeterminate = !f.checked && on > 0;
  };
  box.querySelectorAll("input[name=xpmode]").forEach((r) => r.addEventListener("change", () => {
    box.querySelector(".xp-pick").hidden = r.value !== "pick" || !r.checked;
  }));
  box.addEventListener("click", (ev) => {
    const t = ev.target.closest(".xp-tog");
    if (!t) return;
    const m = t.closest(".xp-fam").querySelector(".xp-mods");
    m.hidden = !m.hidden; t.textContent = m.hidden ? "▸" : "▾";
  });
  box.addEventListener("change", (ev) => {
    const t = ev.target, fam = t.closest(".xp-fam");
    if (t.classList.contains("xp-f")) fam.querySelectorAll(".xp-mc").forEach((x) => { x.checked = t.checked; });
    if (fam) famState(fam);
    sum();
  });
  const setAll = (on) => {
    box.querySelectorAll(".xp-fam").forEach((fam) => {
      if (fam.hidden) return;                             // only what the search shows
      const ms = [...fam.querySelectorAll(".xp-m")], shown = ms.filter((l) => !l.hidden);
      shown.forEach((l) => { l.querySelector(".xp-mc").checked = on; });
      // family settings only when the whole family is shown (search matched the family, not just some of its models)
      if (!on || shown.length === ms.length) fam.querySelector(".xp-f").checked = on;
      famState(fam);
    });
    sum();
  };
  box.querySelector(".xp-all").addEventListener("click", () => setAll(true));
  box.querySelector(".xp-none").addEventListener("click", () => setAll(false));
  box.querySelector(".xp-q").addEventListener("input", (ev) => {
    const q = ev.target.value.trim().toLowerCase();
    box.querySelectorAll(".xp-fam").forEach((fam) => {
      const f = fams[+fam.dataset.fi];
      const famHit = !q || f.name.toLowerCase().includes(q) || String(f.group || "").toLowerCase().includes(q);
      let any = false;
      fam.querySelectorAll(".xp-m").forEach((l) => {
        const m = mods[+l.querySelector(".xp-mc").dataset.mi];
        const hit = famHit || m.key.toLowerCase().includes(q) || String(m.name).toLowerCase().includes(q);
        l.hidden = !hit; any = any || hit;
      });
      fam.hidden = !famHit && !any;
      if (q && any && !famHit) { fam.querySelector(".xp-mods").hidden = false; fam.querySelector(".xp-tog").textContent = "▾"; }
    });
  });
  sum();
  const ok = await p;
  dlg.classList.remove("dlg-wide");
  if (!ok) return;
  let out = data, tag = "";
  if (pick) {
    out = { ...data, families: pick.f.map((i) => fams[i]), models: pick.m.map((i) => mods[i]) };
    tag = "_part";
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: "application/json" }));
  a.download = RP.kind + "_report_settings" + tag + "_" + new Date().toISOString().slice(0, 10) + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  if (pick) toast(`Exported ${out.families.length} famil${out.families.length === 1 ? "y" : "ies"}, ${out.models.length} model${out.models.length === 1 ? "" : "s"}`);
});
RP.open = new Set();                                      // families opened in the settings list
RP.openG = new Set();                                     // PWRs series opened (tree: series -> software -> models)
async function rpAdminList() {
  if (!canManage()) return;
  await rpLoadLists();                                  // loadRpt already reloaded them if they changed (D1 rows read)
  const pw = RP.kind === "pwrs";
  const fams = RP.families.filter((f) => f.kind === RP.kind);
  const modsOf = (fid) => RP.models.filter((m) => m.kind === RP.kind && m.family_id === fid);
  const hidN = (m) => ((m.overrides || {}).hide || []).length;
  $("#rp-famcol").textContent = pw ? "Series / software" : "Family";
  const draftOf = (m) => RP.drafts.find((d) => d.model_id === m.id);
  const famRows = (f, shown) => {
    const mods = modsOf(f.id), open = RP.open.has(f.id), adds = RP.drafts.filter((d) => !d.model_id && d.family_id === f.id);
    const nd = RP.drafts.filter((d) => d.family_id === f.id).length, waitF = rqFamWaiting(f.id);
    const mrow = pw
      ? (m) => `<tr><td class="mono">${esc(m.key)}</td><td>${esc(m.name)}</td><td class="mono">${esc(rpComp(m) || "-")}</td>
        <td class="small">${m.master_size ? `<button class="btn sm${m.master_sum && !m.master_sum_ok ? " rp-msum-ng" : ""}" data-rpmdl="${m.id}" type="button"
          title="${m.master_size} B, updated ${esc(when(m.master_at))}${m.master_sum && !m.master_sum_ok ? " - checksum does not match the data" : ""}">⬇ ${rpMasterTag(m)}</button>` : "-"}</td>
        <td class="small">${esc(m.user_name || "-")}</td>`
      : (m) => `<tr><td class="mono">${esc(m.key)}</td><td>${esc(m.name)}</td>
        <td class="small">${hidN(m) ? hidN(m) + " item" + (hidN(m) > 1 ? "s" : "") : "-"}${(m.overrides || {}).series || (m.overrides || {}).volt ? ' <span class="pill violet" title="' + esc(JSON.stringify({ series: m.overrides.series, volt: m.overrides.volt })) + '">+ sensor / volt</span>' : ""}</td>
        <td class="small">${esc(m.user_name || "-")}</td>`;
    const nc = pw ? 6 : 5;
    return `<tr class="rp-fam${open ? " open" : ""}${pw ? " rp-soft" : ""}" data-fam="${f.id}" ${shown ? "" : "hidden"}>
      <td class="name"><span class="rp-caret">▸</span> ${esc(f.name)}</td>
      <td class="c">${mods.length}</td>
      <td class="c">${f.version ? rpFamVer(f) : "-"}</td><td class="c">${[f.has_draft ? '<span class="pill amber">graphs</span>' : "", nd ? `<span class="pill amber">${nd} model${nd > 1 ? "s" : ""}</span>` : ""].join(" ") || "-"}</td>
      <td class="c small">${esc(f.updated_by_name || "-")}</td>
      <td class="act"><a class="btn sm" href="#family-${f.id}">Edit</a>${waitF ? `<button class="btn sm" data-rqopen="${waitF.id}" type="button" title="Publish is waiting for approval: the family and its waiting changes are locked">⏳ Waiting</button>`
        : f.has_draft || nd ? `<button class="btn sm primary" data-rppub="${f.id}" type="button" title="Send the graph draft and the waiting model changes for approval">Publish${nd + (f.has_draft ? 1 : 0) > 1 || nd ? ` (${nd + (f.has_draft ? 1 : 0)})` : ""}…</button>` : ""}</td></tr>
    <tr class="rp-sub" ${open && shown ? "" : "hidden"}><td colspan="6"><table class="rp-mtbl">
      <thead><tr><th>Model key</th><th>Name</th>${pw ? "<th>Compressor</th><th>Master .bin</th>" : "<th>Hidden on report</th>"}<th>Updated by</th><th></th></tr></thead>
      <tbody>${mods.map((m) => {
          const d = draftOf(m), v = d ? rpDraftView(d) : m, w = rqModelWaiting(m);
          const tag = d ? ` <span class="pill amber" title="Saved by ${esc(d.user_name || "?")}: waits for Publish">${d.op.op === "delete" ? "delete" : "edited"}</span>` : "";
          const moved = d && d.op.op === "edit" && d.op.family_id !== f.id ? ` <span class="small muted">→ ${esc((RP.families.find((x) => x.id === d.op.family_id) || {}).name || "?")}</span>` : "";
          return `${mrow(v).replace("<tr>", `<tr${d ? ` class="rp-dr${d.op.op === "delete" ? " rp-was" : ""}"` : ""}>`).replace("</td>", tag + moved + "</td>")}
        <td class="act">${w ? `<button class="btn sm" data-rqopen="${w.id}" type="button" title="A change of this model is waiting for approval">⏳ Waiting</button>`
          : `${d && d.op.op === "delete" ? "" : `<button class="btn sm" data-rpmed="${m.id}" type="button">Edit</button>`}${d ? `<button class="btn sm" data-rpundo="${d.id}" type="button" title="Throw away this waiting change">Undo</button>`
            : `<button class="btn sm danger" data-rpmdel="${m.id}" type="button">Delete…</button>`}`}</td></tr>`;
        }).join("") + adds.map((d) => {
          const v = rpDraftView(d);
          return `${mrow(v).replace("<tr>", '<tr class="rp-dr">').replace("</td>", ` <span class="pill amber" title="Saved by ${esc(d.user_name || "?")}: waits for Publish">new</span></td>`)}
        <td class="act">${waitF ? "⏳" : `<button class="btn sm" data-rpded="${d.id}" type="button">Edit</button><button class="btn sm" data-rpundo="${d.id}" type="button">Undo</button>`}</td></tr>`;
        }).join("")
        || `<tr><td colspan="${nc}" class="empty">No models in ${esc(f.name)} yet.</td></tr>`}
      <tr><td colspan="${nc}"><button class="btn sm" data-rpmadd="${f.id}" type="button">+ Add model to ${esc(f.name)}</button></td></tr></tbody></table></td></tr>`;
  };
  if (!fams.length) { $("#rp-fam-rows").innerHTML = `<tr><td colspan="6" class="empty">No ${RP_KIND_NAME[RP.kind]} settings yet. Import a JSON file.</td></tr>`; return; }
  if (!pw) { $("#rp-fam-rows").innerHTML = fams.map((f) => famRows(f, true)).join(""); return; }
  const groups = new Map();                              // PWRs: series (family.grp) -> software (families) -> models
  for (const f of fams) { const g = f.grp || "(no series)"; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(f); }
  $("#rp-fam-rows").innerHTML = [...groups].map(([g, list]) => {
    const open = RP.openG.has(g), nm = list.reduce((n, f) => n + modsOf(f.id).length, 0);
    return `<tr class="rp-grp${open ? " open" : ""}" data-grp="${esc(g)}"><td class="name" colspan="6"><span class="rp-caret">▸</span> <b>${esc(g)}</b>
        <span class="small muted">${list.length} software · ${nm} model${nm === 1 ? "" : "s"}</span></td></tr>` + list.map((f) => famRows(f, open)).join("");
  }).join("");
}

/* add / edit a model: key read from the chip (ADC = stock no. 5 digits, PWRs = EEPROM drawing no.) -> family.
   m = existing model, or {key} to start a new one (e.g. from "Unknown model" on a report). Returns true when saved */
async function rpModelDialog(m = {}) {
  await rpLoadLists(true);
  const kind = m.kind || RP.kind, name = RP_KIND_NAME[kind];
  const fams = RP.families.filter((f) => f.kind === kind);
  if (!fams.length) { toast(`No ${name} family yet. Import a JSON file in ${name} settings first.`, true); return false; }
  const adc = kind === "adc";
  if (!adc) return rpPwModelDialog(m, fams);
  const keyHelp = adc ? "5 digits = first 5 of the main stock no. read from the chip (e.g. 61531)" : "EEPROM drawing no. read from the chip (e.g. HH0009122B)";
  const saved = ask(m.id || m.draft ? `Edit ${name} model` : `Add ${name} model`, `
    <label class="form">Model key <span class="hint">${keyHelp}</span>
      <input name="key" required value="${esc(m.key || "")}" ${adc ? 'inputmode="numeric" pattern="\\d{5}" maxlength="5"' : 'maxlength="20" pattern="[A-Za-z0-9]{4,20}"'} autocomplete="off"></label>
    <label class="form">Name <span class="hint">shown as Card Type on the report</span>
      <input name="name" required maxlength="60" value="${esc(m.name || "")}" autocomplete="off"></label>
    <label class="form">Family <span class="hint">EEPROM map + how to decode and draw</span>
      <select name="fam">${fams.map((f) => `<option value="${f.id}"${f.id === m.family_id ? " selected" : ""}>${esc(f.name)}${f.version ? "" : " (not published)"}</option>`).join("")}</select></label>
    <div class="form"><span>Changes from the family <span class="hint">empty = same as the family</span></span><div id="rp-ovr" class="rp-ovr">Loading…</div></div>
    <div class="form"><span>Show on the report <span class="hint">untick what this model does not have ·
      <a href="help.html#model" target="_blank" rel="noopener">guide ↗</a></span></span><div id="rp-show" class="rp-show">Loading…</div></div>
    <p class="muted small">Saved as a waiting change of the family: press <b>Publish</b> on the family to send all its changes for approval at once.</p>
    <p id="dlg-msg" class="msg"></p>`,
    { ok: "Save", onOk: async (f) => {
      const hide = [...document.querySelectorAll("#rp-show input[data-k]")].filter((c) => !c.checked).map((c) => c.dataset.k);
      const overrides = rpOvrRead(m.overrides || {});
      if (typeof overrides === "string") return overrides;
      if (hide.length) overrides.hide = hide; else delete overrides.hide;
      const json = { kind, key: f.key.value.trim(), name: f.name.value.trim(), family_id: Number(f.fam.value), overrides, ...(m.draft && !m.id ? { draft: m.draft.id } : {}) };
      try {
        const r = await api("/api/rp/models" + (m.id ? "/" + m.id : ""), { method: m.id ? "PUT" : "POST", json });
        rpSavedNote(r, m.id ? m.family_id : json.family_id);
        return "";
      } catch (e) { return errText(e); }
    } });
  $("#dlg").classList.add("dlg-wide");
  const fill = async () => {                             // checkbox per graph item of the chosen family (ticked = shown)
    const box = $("#rp-show"), fid = Number($("#dlg-form").fam.value);
    try {
      const fam = await rpFamilyProfile(fid), P = fam.profile && fam.profile.graphs ? fam.profile : fam.draft || {};
      const hide = new Set(m.family_id === fid || !m.family_id ? (m.overrides || {}).hide || [] : []);
      const groups = (P.graphs || []).map((g, gi) => {     // [group id, title, [[key, label], ...]]
        const seen = new Set(), rows = [];
        for (const lv of g.levels || []) rows.push([rpLevelKey(gi, lv), lv.label]);
        for (const it of g.items) { const k = rpItemKey(gi, it); if (!seen.has(k)) { seen.add(k); rows.push([k, (P.series[it.s] || {}).name || it.s]); } }
        return [String(gi), `Graph ${gi + 1}: ${g.title}`, rows];
      });
      if (P.counters?.length) groups.push(["cnt", "Counter table", P.counters.map((c) => [rpCntKey(c), c.name])]);
      if (P.errors?.names?.length) groups.push(["err", "Error table (Passed days & total frequency)", P.errors.names.map((nm) => [rpErrKey(nm), nm])]);
      if (P.cooling) groups.push(["cool", "Cooling table (valve side)", [["F", P.cooling.f], ["R", P.cooling.r]].filter(([, a]) => a).map(([sd]) => ["cool:" + sd, sd + " valve"])]);
      rpOvrFill(P, m.family_id === fid || !m.family_id ? m.overrides || {} : {});
      box.innerHTML = groups.map(([gid, title, rows]) => `<fieldset><legend>${esc(title)}
          <button type="button" class="linkbtn" data-all="${gid}">all</button> · <button type="button" class="linkbtn" data-none="${gid}">none</button></legend>
          ${rows.map(([k, t]) => `<label><input type="checkbox" data-k="${esc(k)}" data-g="${gid}"${hide.has(k) ? "" : " checked"}> ${esc(t)}</label>`).join("")}</fieldset>`).join("")
        || '<span class="muted">This family has nothing to choose.</span>';
    } catch (e) { box.textContent = errText(e); }
  };
  $("#dlg-form").fam.addEventListener("change", fill);
  $("#rp-show").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-all], button[data-none]");
    if (!b) return;
    const g = b.dataset.all ?? b.dataset.none;
    document.querySelectorAll(`#rp-show input[data-g="${g}"]`).forEach((c) => { c.checked = b.dataset.all != null; });
  });
  fill();
  const done = await saved;
  $("#dlg").classList.remove("dlg-wide");
  return done;
}
/* PWRs model (2026-12-09): graphs belong to the software (family), the model only has its key, name, software,
   compressor software name and master .bin (for Write later). Master changes need approval like the rest; only ADMIN see masters */
async function rpPwModelDialog(m, fams) {
  const ov0 = m.overrides || {}, groups = new Map();
  for (const f of fams) { const g = f.grp || "(no series)"; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(f); }
  const opts = [...groups].map(([g, list]) => `<optgroup label="${esc(g)}">${list.map((f) =>
    `<option value="${f.id}"${f.id === m.family_id ? " selected" : ""}>${esc(f.name)}${f.version ? "" : " (not published)"}</option>`).join("")}</optgroup>`).join("");
  let file = null;
  const saved = ask(m.id || m.draft ? "Edit PWRs model" : "Add PWRs model", `
    <label class="form">Model key <span class="hint">EEPROM drawing no. read from the chip (e.g. HH0009122B)</span>
      <input name="key" required value="${esc(m.key || "")}" maxlength="20" pattern="[A-Za-z0-9]{4,20}" autocomplete="off"></label>
    <label class="form">Name <span class="hint">model name on the report</span>
      <input name="name" required maxlength="60" value="${esc(m.name || "")}" autocomplete="off"></label>
    <label class="form">Software <span class="hint">its graphs and EEPROM map are used for this model</span><select name="fam">${opts}</select></label>
    <label class="form">Compressor software <span class="hint">name before the version digit read from the chip, e.g. KQ → KQ1 (empty = the digit only)</span>
      <input name="comp" maxlength="20" value="${esc(rpComp(m))}" autocomplete="off"></label>
    <div class="form"><span>Master .bin <span class="hint">this model's master (for Write later). Only ADMIN / Extra ADMIN see it</span></span>
      <div class="rp-mst">${m.master_new ? `<span>Waiting for Publish: new file ${m.master_new.size} B</span>`
          : m.master_del ? "<span>Waiting for Publish: master removed</span>"
          : m.master_size ? `<span>Now: ${esc(rpMasterTag(m))}, ${esc(when(m.master_at))}</span> <button type="button" class="btn sm" id="rp-mst-dl">Download</button>` : "<span>Now: none</span>"}
        <label class="btn sm"><input type="file" name="mfile" accept=".bin,application/octet-stream" hidden>Choose new .bin</label>
        <span id="rp-mst-new" class="small"></span>
        ${m.master_size && !m.master_del ? '<label class="small"><input type="checkbox" name="mdel"> remove the master</label>' : ""}</div></div>
    <p class="muted small">Saved as a waiting change of the software: press <b>Publish</b> on it to send all its changes for approval at once.</p>
    <p id="dlg-msg" class="msg"></p>`,
    { ok: "Save", onOk: async (f) => {
      const fam = RP.families.find((x) => x.id === Number(f.fam.value)), key = f.key.value.trim().toUpperCase();
      const ov = JSON.parse(JSON.stringify(ov0)), c = f.comp.value.trim();
      ov.ident = { ...(ov.ident || {}) };
      if (c) ov.ident.comp = c; else delete ov.ident.comp;
      if (!Object.keys(ov.ident).length) delete ov.ident;
      let master;
      try {
        if (file) {
          if (fam && fam.size && file.length !== Number(fam.size)) return `The master is ${file.length} B but software ${fam.name} is ${fam.size} B.`;
          master = { stage: (await api("/api/rp/stage?kind=pwrs", { method: "POST", json: { items: [{ key, data: rpB64(file) }] } })).stage };
        } else if (f.mdel && f.mdel.checked) master = "delete";
        const json = { kind: "pwrs", key, name: f.name.value.trim(), family_id: Number(f.fam.value), overrides: ov, ...(master ? { master } : {}),
          ...(m.draft && !m.id ? { draft: m.draft.id } : {}) };
        const r = await api("/api/rp/models" + (m.id ? "/" + m.id : ""), { method: m.id ? "PUT" : "POST", json });
        rpSavedNote(r, m.id ? m.family_id : json.family_id);
        return "";
      } catch (e) { return errText(e); }
    } });
  $("#dlg").classList.add("dlg-wide");
  const fi = $("#dlg-form").mfile;
  fi.addEventListener("change", async () => {
    const x = fi.files[0];
    file = x ? new Uint8Array(await x.arrayBuffer()) : null;
    $("#rp-mst-new").textContent = x ? `New: ${x.name} (${file.length} B) — goes with the next Publish` : "";
    if (x && (!file.length || file.length > 32768)) { file = null; $("#rp-mst-new").textContent = "File must be 1 byte to 32 KB."; }
  });
  const dl = $("#rp-mst-dl");
  if (dl) dl.addEventListener("click", async () => {
    try { const r = await api("/api/rp/masters/" + m.id, { blob: true }); rpSaveBlob(r.blob, m.key + ".bin"); } catch (e) { toast(errText(e), true); }
  });
  const done = await saved;
  $("#dlg").classList.remove("dlg-wide");
  return done;
}
/* model overrides as a form: sensor per thermistor series, voltage, and the rest as JSON (hide = the checkboxes) */
const RP_VOLT = ["vs", "ratio", "peak"];
function rpOvrSplit(o, P) {                                // -> { sens: {series id: sensor}, volt: {...}, other: {...} }
  const other = JSON.parse(JSON.stringify(o || {})), sens = {}, volt = {}, variant = other.variant || "";
  delete other.hide; delete other.variant;
  for (const [id, so] of Object.entries(other.series || {})) {
    if (so && so.sensor != null && (P.series || {})[id]?.conv === "therm") { sens[id] = so.sensor; delete so.sensor; }
    if (so && !Object.keys(so).length) delete other.series[id];
  }
  if (other.series && !Object.keys(other.series).length) delete other.series;
  for (const k of RP_VOLT) if (other.volt && other.volt[k] != null) { volt[k] = other.volt[k]; delete other.volt[k]; }
  if (other.volt && !Object.keys(other.volt).length) delete other.volt;
  return { sens, volt, other, variant };
}
function rpOvrFill(P, o) {
  const box = $("#rp-ovr"), { sens, volt, other, variant } = rpOvrSplit(o, P);
  const th = Object.entries(P.series || {}).filter(([, s]) => s.conv === "therm"), names = Object.keys(P.sensors || {});
  const vars = Object.keys(P.variants || {});
  if (variant && !vars.includes(variant)) vars.push(variant);
  box.innerHTML = (vars.length ? `<fieldset><legend>Variant <span class="hint">software of this model: the family's differences for it are used</span></legend>
      <select id="rp-ovr-var"><option value="">none (family as it is)</option>${vars.map((v) => `<option${v === variant ? " selected" : ""}>${esc(v)}</option>`).join("")}</select></fieldset>` : "") + `<fieldset><legend>Thermistor sensor per series</legend><div class="rp-ovr-grid">${th.map(([id, s]) =>
      `<label>${esc(s.name || id)} <span class="hint">family: ${esc(s.sensor)}</span><select data-sens="${esc(id)}">
        <option value="">same as family</option>${names.filter((n) => n !== s.sensor).map((n) => `<option${sens[id] === n ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label>`).join("")
      || '<span class="muted">No thermistor series.</span>'}</div></fieldset>
    <fieldset><legend>Voltage (series convert = volt)</legend><div class="rp-ovr-grid">${RP_VOLT.map((k) =>
      `<label>${{ vs: "Supply vs (V)", ratio: "Divider ratio", peak: "Peak factor" }[k]} <span class="hint">family: ${esc(String(P.volt?.[k] ?? (k === "vs" ? P.vsupply ?? "-" : "-")))}</span>
        <input data-volt="${k}" inputmode="decimal" value="${esc(volt[k] ?? "")}" placeholder="same as family"></label>`).join("")}</div></fieldset>
    <fieldset><legend>Other changes (JSON) <span class="hint">advanced: anything else of the family, e.g. {"series": {"id": {"addr": "0x210"}}}</span></legend>
      <textarea id="rp-ovr-json" rows="3" spellcheck="false">${esc(Object.keys(other).length ? JSON.stringify(other) : "")}</textarea></fieldset>`;
  box.dataset.ready = "1";
}
function rpOvrRead(orig) {                                // overrides without hide, or an error text
  const box = $("#rp-ovr");
  if (!box || !box.dataset.ready) { const o = JSON.parse(JSON.stringify(orig)); delete o.hide; return o; }   // form not loaded: keep as it was
  let o = {};
  const t = $("#rp-ovr-json").value.trim();
  if (t) {
    try { o = JSON.parse(t); } catch { return "Other changes: not valid JSON."; }
    if (!o || typeof o !== "object" || Array.isArray(o)) return "Other changes: must be one JSON object { … }.";
    delete o.hide;
  }
  if ($("#rp-ovr-var") && $("#rp-ovr-var").value) o.variant = $("#rp-ovr-var").value;
  for (const el of box.querySelectorAll("select[data-sens]")) if (el.value) {
    o.series = o.series || {};
    o.series[el.dataset.sens] = { ...(o.series[el.dataset.sens] || {}), sensor: el.value };
  }
  for (const el of box.querySelectorAll("input[data-volt]")) {
    const v = el.value.trim();
    if (!v) continue;
    if (!Number.isFinite(Number(v)) || Number(v) <= 0) return `Voltage ${el.dataset.volt}: must be a number > 0.`;
    o.volt = { ...(o.volt || {}), [el.dataset.volt]: Number(v) };
  }
  return o;
}
/* + Add family (2026-12-11 user): top button makes a family, models are added under each family (+ Add model to <family>).
 * New family = draft v0 (empty, or a copy of another family's draft / published settings), then the family editor opens. */
$("#rp-fam-add").addEventListener("click", async () => {
  await rpLoadLists();
  const kind = RP.kind, pw = kind === "pwrs";
  const fams = RP.families.filter((f) => f.kind === kind);
  const groups = [...new Set(fams.map((f) => f.grp).filter(Boolean))].sort();
  let id = 0;
  const ok = await ask(`Add ${RP_KIND_NAME[kind]} family`, `<p class="muted">The new family starts as a draft (v0). The family editor opens next: set it up,
      then add models under it with "+ Add model to …" and press Publish.</p>
    <label class="form">Family name<input name="nm" required maxlength="40" placeholder="${pw ? "e.g. RX-20HNB1" : "e.g. BONA"}"></label>
    ${pw ? `<label class="form">Series (tree)<input name="grp" maxlength="20" list="rp-fam-grps" placeholder="e.g. HNB">
      <datalist id="rp-fam-grps">${groups.map((g) => `<option value="${esc(g)}">`).join("")}</datalist></label>` : ""}
    <label class="form">Start from<select name="src">
      <option value="">Empty - fill in every setting yourself</option>
      ${fams.map((f) => `<option value="${f.id}">Copy of ${esc(f.name)}${f.version ? "" : " (draft)"}</option>`).join("")}</select></label>
    <p id="dlg-msg" class="msg"></p>`,
    { ok: "Create", onOk: async (f) => {
      const name = f.nm.value.trim();
      if (!name) return "Type a family name.";
      let profile = {}, group = pw ? f.grp.value.trim() : "";
      try {
        if (f.src.value) {
          const src = (await api("/api/rp/families/" + f.src.value)).family;
          profile = src.draft || (src.profile && Object.keys(src.profile).length ? src.profile : {});
          if (pw && !group) group = src.grp || "";
        }
        id = (await api("/api/rp/families", { method: "POST", json: { kind, name, group, profile } })).id;
        return "";
      } catch (e) { return errText(e); }
    } });
  if (!ok || !id) return;
  toast("Family created (draft)");
  RP.models = null;
  location.hash = "#family-" + id;
});
$("#rp-fam-rows").addEventListener("click", async (ev) => {
  const w = ev.target.closest("button[data-rqopen]");
  if (w) return rqOpen(Number(w.dataset.rqopen));
  const dl = ev.target.closest("button[data-rpmdl]");
  if (dl) {
    const m = RP.models.find((x) => String(x.id) === dl.dataset.rpmdl);
    try { const r = await api("/api/rp/masters/" + dl.dataset.rpmdl, { blob: true }); rpSaveBlob(r.blob, (m ? m.key : "master") + ".bin"); }
    catch (e) { toast(errText(e), true); }
    return;
  }
  const b = ev.target.closest("button[data-rpmed], button[data-rpmdel], button[data-rpmadd], button[data-rpundo], button[data-rpded]");
  if (!b) return;
  if (b.dataset.rpmadd) { if (await rpModelDialog({ kind: RP.kind, family_id: Number(b.dataset.rpmadd) })) loadRpt(); return; }
  if (b.dataset.rpundo) {
    const d = RP.drafts.find((x) => String(x.id) === b.dataset.rpundo);
    if (!d || !(await ask("Undo this change?", `<p>${rqOpName(d.op)} <span class="mono">${esc(d.key)}</span> · ${esc(d.op.name || (d.op.old || {}).name || "")}</p>
        <p class="muted">The waiting change is thrown away; the model stays as it is now.</p>`, { ok: "Undo" }))) return;
    try { await api("/api/rp/drafts/" + d.id, { method: "DELETE" }); toast("Change removed"); loadRpt(); } catch (e) { toast(errText(e), true); }
    return;
  }
  if (b.dataset.rpded) {
    const d = RP.drafts.find((x) => String(x.id) === b.dataset.rpded);
    if (d && await rpModelDialog(rpDraftView(d))) loadRpt();
    return;
  }
  const m = RP.models.find((x) => String(x.id) === (b.dataset.rpmed || b.dataset.rpmdel));
  if (!m) return;
  const d = RP.drafts.find((x) => x.model_id === m.id);
  if (b.dataset.rpmed) { if (await rpModelDialog(d ? rpDraftView(d) : m)) loadRpt(); return; }
  const f = RP.families.find((x) => x.id === m.family_id);
  const yes = await ask("Delete model?", `<p><span class="mono">${esc(m.key)}</span> · ${esc(m.name)}</p>
    <p class="muted">Saved as a waiting change of ${esc(f ? f.name : "its family")}. After Publish and approval, reports of this key show "Unknown model" again. Files stay.</p>
    <p id="dlg-msg" class="msg"></p>`, { ok: "Delete", danger: true, onOk: async () => {
      try { rpSavedNote(await api("/api/rp/models/" + m.id, { method: "DELETE" }), m.family_id); return ""; } catch (e) { return errText(e); }
    } });
  if (yes) loadRpt();
});
$("#rp-fam-rows").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-rppub]");
  if (!b) {                                              // click on a family row = open / close its models
    const gr = ev.target.closest("tr.rp-grp");
    if (gr) { const g = gr.dataset.grp; RP.openG.has(g) ? RP.openG.delete(g) : RP.openG.add(g); return rpAdminList(); }
    const tr = ev.target.closest("tr.rp-fam");
    if (!tr || ev.target.closest("button, a")) return;
    const id = Number(tr.dataset.fam);
    RP.open.has(id) ? RP.open.delete(id) : RP.open.add(id);
    tr.classList.toggle("open", RP.open.has(id));
    tr.nextElementSibling.hidden = !RP.open.has(id);
    return;
  }
  const f = RP.families.find((x) => String(x.id) === b.dataset.rppub);
  try { if (f && await rqPublish(f, RP.models.filter((m) => m.family_id === f.id).length)) loadRpt(); }
  catch (e) { toast(errText(e), true); }
});

/* ---------- tabs #adc / #pwrs: report files by zone + upload + settings (ADMIN) ---------- */
const RP_ZONES = [["design", "Design"], ["rqa", "RQA"], ["admin", "ADMIN"], ["service", "Service"], ["upload", "Upload"], ["other", "Unpaired"]];
/* "Published settings" column: family + version the report of this file uses now, so everyone sees when the settings change
   (the report always uses the latest published version of the family) */
const rpFamVer = (fam) => `v${fam.version}.${fam.minor || 0}`;   // major = Publish, minor = model changes (3.9 -> 3.10)
function rpPubCell(f) {
  const m = RP.models && RP.models.find((x) => x.kind === RP.kind && x.key === f.rp_key);
  const fam = m && RP.families && RP.families.find((x) => x.id === m.family_id);
  if (!fam) return '<span class="small muted">-</span>';
  if (!fam.version) return `<span class="pill amber" title="Not published yet: the report shows the draft">${esc(fam.name)} draft</span>`;
  // last version change: Publish (major) or a model of the family added / changed / removed (minor)
  const at = fam.ver_at || fam.published_at || fam.updated_at, by = fam.ver_by_name || fam.published_by || fam.updated_by_name;
  return `<span class="pill cyan" title="Changed ${esc(when(at))}${by ? " by " + esc(by) : ""}">${esc(fam.name)} ${rpFamVer(fam)}</span>
    <div class="small muted">${esc(when(at))}</div>`;
}
const rpZoneName = (z) => (RP_ZONES.find((x) => x[0] === z) || [z, z])[1];
async function loadRpt() {
  if (view === "rset") return loadRset();                // settings tab (2026-12-09): same callers reload it
  const k = RP.kind, name = RP_KIND_NAME[k];
  $("#rpt-title").textContent = name;
  $("#rpt-note").textContent = me.role === "service"
    ? `${name} data read by Service devices. Open a report and download it as PDF.`
    : `${name} data read by devices (zone = role of the person who paired the device) and files uploaded here. Open a report and download it as PDF.`;
  $("#rpt-up").hidden = !canEdit();
  const r = await api("/api/rp/files?kind=" + k);                       // every 10 s: the model lists only when they changed (D1 rows read)
  if (!RP.models || r.gen !== RP.gen) await rpLoadLists(true);
  RP.gen = r.gen;
  RP.list = r.files;
  const zones = RP_ZONES.filter(([z]) => (me.role === "service" ? z === "service" : z !== "other" || RP.list.some((f) => f.zone === "other")));
  if (!zones.some(([z]) => z === RP.zone)) RP.zone = (zones.find(([z]) => RP.list.some((f) => f.zone === z)) || zones[0])[0];   // first zone that has files
  $("#rpt-zones").innerHTML = zones.map(([z, t]) => `<button type="button" role="tab" data-zone="${z}" class="${z === RP.zone ? "on" : ""}">${t}
      <span class="cnt">${RP.list.filter((f) => f.zone === z).length}</span></button>`).join("");
  const rows = RP.list.filter((f) => f.zone === RP.zone);
  // (2026-12-09) grouped: device files by device, uploads by the person who uploaded (groups start closed)
  const rowsOf = (l) => l.map((f) => `<tr>
      <td class="name">${esc(f.name)}</td>
      <td class="c">${f.model_name ? esc(f.model_name) : f.rp_key ? `<span class="small muted">unknown ${esc(f.rp_key)}</span>` : '<span class="small muted">-</span>'}</td>
      <td class="c">${rpPubCell(f)}</td>
      <td class="c small">${esc(when(f.created_at))}</td>
      <td class="act"><a class="btn sm primary" href="#report-${f.id}" title="Open the report">Report</a><button class="btn sm" data-rpdf="${f.id}" type="button"${f.model_name
          ? ' title="Download the report as PDF"' : ' disabled title="Unknown model"'}>⬇ PDF</button>${canEdit()
        ? `<button class="btn sm" data-rdl="${f.id}" type="button" title="Download the .bin file">⬇ .bin</button><button class="btn sm danger" data-rdel="${f.id}" type="button">Delete</button>` : ""}</td>
    </tr>`).join("");
  $("#rpt-rows").innerHTML = rows.length ? groupRows(rows, k + "|" + RP.zone, 5, rowsOf)
    : `<tr><td colspan="5" class="empty">No ${name} data in this zone yet.</td></tr>`;
  rpPdfUi();                                             // Queued / Making… stay after the list redraws
  rqBadges();
}
/* (2026-12-09) Settings tab (ADMIN / Extra ADMIN): ADC / PWRs switch, import / export, approvals, families and models */
async function loadRset() {
  const k = RP.kind, name = RP_KIND_NAME[k];
  $("#rpt-admin-title").textContent = name + " settings";
  document.querySelectorAll("#rset-kinds a").forEach((a) => a.classList.toggle("on", a.dataset.kind === k));
  $("#rp-mimport-l").hidden = k !== "pwrs";
  $("#rp-wipe").hidden = !isSuper();
  await rpLoadLists(true);
  await rqLoad();
  await rpAdminList();
  rqBadges();
}
$("#rpt-zones").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-zone]");
  if (!b) return;
  RP.zone = b.dataset.zone;
  loadRpt().catch((e) => toast(errText(e), true));
});
$("#rpt-rows").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const f = RP.list.find((x) => String(x.id) === (b.dataset.rdl || b.dataset.rdel || b.dataset.rpdf));
  if (!f) return;
  if (b.dataset.rpdf) return rpPdfAdd(f);
  try {
    if (b.dataset.rdl) {
      const r = await api("/api/files/" + f.id, { blob: true });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.blob); a.download = r.name || f.name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } else {
      const yes = await ask("Delete file?", `<p class="mono">${esc(f.name)}</p><p class="muted">The .bin and its report are removed. This cannot be undone.</p>`, { ok: "Delete", danger: true });
      if (!yes) return;
      await api("/api/files/" + f.id, { method: "DELETE" });
      toast("Deleted " + f.name);
      loadRpt();
    }
  } catch (e) { toast(errText(e), true); }
});
// one file = open its report at once (as before) / several = stay on the list, zone Upload
uploadBox($("#rpt-up"), $("#rpt-file"), $("#rpt-label"), "Choose or drop .bin files to make reports", $("#rpt-msg"),
  (f) => `/api/files?name=${encodeURIComponent(f.name)}&kind=${RP.kind}`,
  (ok, issues) => {
    RP.zone = "upload";
    if (ok.length === 1 && !issues) { msg($("#rpt-msg"), ""); location.hash = "#report-" + ok[0].r.id; }
    else loadRpt();
  });

// ---------- start (this file loads last: the tabs above must exist before the first route) ----------
if (token && me) showApp(); else showAuth();

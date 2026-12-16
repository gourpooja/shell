// ================================================================
// pages/udm_bot.js  —  UDM-BOT
// Daily Sequence: queue sub-items -> bot extension reads UDM by PO
// -> map PO lines -> review Shell vs UDM -> Propagate accepted rows.
// ================================================================
import { downloadXlsx } from '../core/udm_xlsx.js';
import { nxFetch, showToast, getActiveSession, renderAuthGate } from '../core/services.js';
import { QUEUE_STATUSES, PHASES, REJECTED_STAGE, buildQueue, descGroups, suggestDesc, allocate, compare, statusSupported, stagePatch, returnNote,
  one, slList, norm } from '../core/udm_logic.js';
import { CONSIGNEE_DEPOT } from '../core/udm_consignees.js';
import { isForwarded, flattenIndent, stageOf, STAGES, cut, dpNow } from '../core/udm_cases.js';

const SQL = "ALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_po_desc text;\nALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_consignee text;\nNOTIFY pgrst, 'reload schema';";
const SELECT = 'sanction_sub_item?select=sub_item_id,sub_item_name,consignee_depot,processing_depot,qty,status,state,total_value,remarks,udm_po_desc,udm_consignee,' +
  'sanction_line_item!inner(item_name,sanction_header!inner(plan_head)),' +
  'process_detail(process_id,process_stage,loa_po_number,loa_po_date,delivery_due_on,delivery_date,commissioning_date,ptc_date,crn_number,crn_date,' +
  'vendor_name,indent_date,tender_called_on,tender_opened_on),' +
  'bill_detail(bill_id,bill_number,bill_date,bill_amount,bill_description,co6_number,co6_date,co7_number,co7_date,payment_date,bill_status,remarks)';

let root, onMsg, S;
let indentData = null;                       // the last indent list pulled by the extension (survives a re-render)
const IF = { cons: '', status: '', q: '', show: 200 };  // Indents tab filters
const FF = { cons: '', stage: '', q: '', show: 100, con: 'active', match: '' };    // Forwarded tab filters
let previewData = null;                                  // allocation / estimate the extension read from View Demand, by indent no.
let caseData = null;                                     // what the extension read from the Case Tracker, by indent no.
let dbLines = new Map();                                 // saved lines (udm_indent_item), key "indent_no|item_sno"
let supplyData = null;                                   // supply details just read by the extension, by "po|sr"
const flagKnown = new Set();                              // indents that ever had a Non-Concern decision (marked or unmarked)
let flags = new Map();                                   // Non-Concern indents
let subItems = null, subState = 'idle';                  // Shell sub-items that carry an indent number
let dbState = 'idle';                                    // idle | loading | ok | missing | error
const savedAt = new Map();                               // indent_no -> fetched_at already written to the database

// consignees pulled from Non-Stock Demands; kept in this browser. First use starts from the consignee list.
const CKEY = 'udm_bot_consignees';
let consMem = null;
const defaultCons = () => Object.entries(CONSIGNEE_DEPOT).map(([code, n]) => ({ code, label: [].concat(n)[0] }));
function getCons() {
  if (consMem) return consMem;
  try { const v = JSON.parse(localStorage.getItem(CKEY)); if (Array.isArray(v)) return (consMem = v); } catch (e) { /* storage blocked */ }
  return (consMem = defaultCons());
}
function setCons(list) {
  consMem = list;
  try { localStorage.setItem(CKEY, JSON.stringify(list)); } catch (e) { /* kept for this visit only */ }
}

const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const today = () => new Date().toLocaleDateString('en-CA');
const $ = id => root?.querySelector('#' + id) || null;
const send = (type, data = {}) => window.postMessage({ udmBot: type, ...data }, location.origin);

async function fetchRows(filter) {
  let all = [], batch;
  do {
    batch = await nxFetch(`${SELECT}${filter}&order=sub_item_id.asc&offset=${all.length}&limit=1000`);
    all = all.concat(batch || []);
  } while (batch?.length === 1000);
  return all;
}

// same plan-head / processing-depot restriction as canEditRecord() in Updation
function mine(row) {
  const s = getActiveSession();
  if (s.role === 'admin' || s.role === 'master') return true;
  const list = v => Array.isArray(v) ? v.map(String)
    : String(v || '').replace(/[\[\]"]/g, '').split(',').map(x => x.trim()).filter(Boolean);
  const heads = list(s.profile?.planHeads), depots = list(s.profile?.depots);
  const head = row.sanction_line_item?.sanction_header?.plan_head;
  if (heads.length && head != null && !heads.includes(String(head))) return false;
  return !(depots.length && row.processing_depot && !depots.includes(row.processing_depot));
}

async function loadQueue() {
  const st = S;  // the page can be rendered again while this is loading; only the newest render may draw
  const statuses = encodeURIComponent(`(${QUEUE_STATUSES.map(s => `"${s}"`).join(',')})`);
  try {
    st.rows = (await fetchRows(`&status=in.${statuses}&state=neq.Inactive`)).filter(mine);
  } catch (e) {
    if (S !== st || !$('ub-msg')) return;
    if (/udm_po_desc|udm_consignee/.test(e.message)) {
      $('ub-msg').innerHTML = `One-time setup: run this in the Supabase SQL editor, then reopen this tab.<pre>${esc(SQL)}</pre>`;
    } else $('ub-msg').textContent = 'Could not load: ' + e.message;
    return;
  }
  // counts only: these stages are earlier than PO/LOA, so the bot does not check them
  let early = {};
  try {
    const list = encodeURIComponent('("Indent Submitted","Under TC")');
    let got = [], batch;
    do {
      batch = await nxFetch(`sanction_sub_item?select=sub_item_id,status,processing_depot,sanction_line_item!inner(sanction_header!inner(plan_head))&status=in.${list}&state=neq.Inactive&order=sub_item_id.asc&offset=${got.length}&limit=1000`);
      got = got.concat(batch || []);
    } while (batch?.length === 1000);
    got.filter(mine).forEach(r => { early[r.status] = (early[r.status] || 0) + 1; });
  } catch (e) { early = null; }
  if (S !== st || !$('ub-queue')) return;
  Object.assign(st, buildQueue(st.rows));
  const count = status => st.rows.filter(r => r.status === status).length;
  $('ub-queue').innerHTML = `<table class="ub-t"><tr><th>Status</th><th>Sub-items</th></tr>` +
    QUEUE_STATUSES.map(s => `<tr><td>${esc(s)}</td><td>${count(s)}</td></tr>`).join('') +
    ['Indent Submitted', 'Under TC'].map(s => `<tr><td>${esc(s)} <small>(count only, not checked)</small></td><td>${early ? early[s] || 0 : '?'}</td></tr>`).join('') + '</table>' +
    `<p>${S.queue.length} PO(s) to check.` + (S.noPo.length ? ` ${S.noPo.length} sub-item(s) have no PO number and are skipped: ` +
    esc(S.noPo.map(r => r.sub_item_name).join('; ')) : '') + '</p>';
  updateFire();
  render_matrix();
}

function updateFire() {
  const fire = $('ub-fire');
  if (!fire) return;
  const ind = $('ub-t-ind')?.checked && getCons().length > 0, bills = $('ub-t-bill')?.checked && S?.queue?.length > 0;
  fire.disabled = !(ind || bills || ($('ub-t-sup')?.checked && supplyTargets().length > 0));
}

function fire() {
  if (!S.bot) {
    $('ub-msg').textContent = 'Bot extension not detected. Install or reload it, then refresh this page.';
    return send('ping');
  }
  const tasks = { indent: !!$('ub-t-ind').checked, bills: !!$('ub-t-bill').checked };
  const sup = $('ub-t-sup')?.checked ? supplyTargets() : [];
  const dates = Object.fromEntries(fwdIndents().filter(r => r.demand_date).map(r => [r.demand_no, r.demand_date]));
  const po = q => ({ po: q.po, date: q.date || '' });
  send('start', { pos: tasks.bills ? S.queue.map(po) : [], tasks, consignees: tasks.indent ? getCons() : [], casesAuto: tasks.indent && !!$('ub-t-case')?.checked, supply: sup, dates, skip: [...flags.keys()] });
  $('ub-msg').textContent = 'Sequence fired. Complete login and the DSC PIN in the IREPS tab.';
}

function onRun(run) {
  if (!S || !$('ub-stop')) return;
  S.run = run;
  const done = run?.results || [];
  $('ub-stop').style.display = run?.active ? '' : 'none';
  if (run) {
    const failed = done.filter(r => r.error), ind = run.indent;
    const parts = [];
    if (ind) parts.push(ind.done ? `Indent list: ${ind.consignees.length - ind.errors.length} consignee(s) read.`
      : `Indent list: consignee ${Math.min(ind.i + 1, ind.consignees.length)} of ${ind.consignees.length}${run.active ? '…' : ' (stopped)'}.`);
    if (ind?.errors?.length) parts.push(ind.errors.join('; ') + '.');
    const cs = run.cases;
    if (cs?.supply?.length) parts.push(cs.done ? `Supply details: ${cs.supply.length - cs.errors.filter(x => /\|/.test(x)).length} of ${cs.supply.length} PO line(s) read.` : `Supply details: ${Math.min((cs.si || 0) + 1, cs.supply.length)} of ${cs.supply.length}${cs.i >= cs.list.length ? '…' : ' (after case history)'}.`);
    if (cs?.preview?.length) parts.push(cs.done ? `Indent details: ${cs.preview.filter(q => !cs.errors.some(x => x.startsWith(q.no + ':'))).length} of ${cs.preview.length} indent(s) read.` : `Indent details: ${Math.min((cs.pi || 0) + 1, cs.preview.length)} of ${cs.preview.length}${run.active ? '…' : ' (stopped)'}.`);
    if (cs && (cs.list.length || !cs.preview?.length)) { parts.push(cs.done ? `Case history: ${cs.list.length - cs.errors.length} of ${cs.list.length} indent(s) read.` : `Case history: ${Math.min(cs.i + 1, cs.list.length)} of ${cs.list.length}${run.active ? '…' : ' (stopped)'}.`);
    }
    if (cs?.errors?.length) parts.push(cs.errors.slice(0, 3).join('; ') + (cs.errors.length > 3 ? '…' : ''));
    if (run.pos.length) parts.push(run.active ? `Checking UDM: ${done.length} of ${run.pos.length} PO(s) done.`
      : `UDM check of ${new Date(run.at).toLocaleString('en-IN')}: ${done.length} of ${run.pos.length} PO(s) read.`);
    $('ub-msg').textContent = parts.join(' ') + failed.map(f => ` | ${f.po}: ${f.error}`).join('');
  }
  render_matrix();
}

const radio = (name, value, text, on) => `<label><input type="radio" name="${name}" value="${esc(value)}" ${on ? 'checked' : ''}> ${text}</label>`;

function render_matrix() {
  const box = $('ub-matrix');
  if (!box) return;
  if (!S?.rows) { box.innerHTML = ''; return; }
  let ask = '', quiet = 0, waiting = 0;
  const body = Object.fromEntries(PHASES.map(ph => [ph, '']));
  S.changes = [];
  // 1. lines matched to a sub-item (Forwarded tab): the supply details of their PO line are compared directly, no description matching needed
  const viaSupply = new Set();
  for (const l of fwdRows().filter(x => x.sub_item_id && !x.game_over && concern(x.indent_no))) {
    const row = S.rows.find(r => String(r.sub_item_id) === String(l.sub_item_id));
    if (!row || viaSupply.has(String(row.sub_item_id))) continue;
    const recs = l.supply || [];
    let changes = [], notes = [];
    if (recs.length) { ({ changes, notes } = compare(row, recs, today(), {})); viaSupply.add(String(row.sub_item_id)); }
    const dp = dpNow(l), pd = one(row.process_detail);
    if (dp && String(pd.delivery_due_on || '').slice(0, 10) !== dp)
      changes.unshift({ sub_item_id: row.sub_item_id, kind: 'proc', field: 'delivery_due_on', label: 'Delivery due on', from: pd.delivery_due_on || '', to: dp, tick: true, note: l.dp_ext ? 'extended by modification advice' : 'delivery period of the PO line' });
    if (!changes.length && !notes.length) { quiet++; continue; }
    const name = `${esc(row.sub_item_name)} <small>[${esc(row.consignee_depot)}] qty ${esc(row.qty)} · ${esc(l.po_no)} / ${esc(l.po_sr_no)} · indent ${esc(l.indent_no)} part ${l.item_sno}</small>`;
    let h = `<tr class="ub-head"><td colspan="5">${name}</td></tr>`;
    for (const c of changes) {
      const i = S.changes.push({ ...c, po: l.po_no, name: row.sub_item_name, phase: row.status }) - 1;
      h += `<tr><td>${esc(c.label)}</td><td>${esc(c.from) || '—'}</td><td>${esc(c.to)}</td><td class="ub-warn">${esc(c.note)}</td><td><input type="checkbox" data-i="${i}" ${c.tick ? 'checked' : ''}></td></tr>`;
    }
    h += notes.map(n => `<tr><td colspan="5" class="ub-warn">${esc(n)}</td></tr>`).join('');
    body[row.status] = (body[row.status] || '') + h;
  }
  // 2. the other way: the On-Line Bill Status check of a PO, for sub-items not already handled above
  for (const res of (S.run?.results || []).filter(r => !r.error)) {
    const q = S.queue.find(x => x.po === res.po);
    if (!q) continue;
    const groups = descGroups(res.records);
    const mapped = new Map(), loose = new Map();
    for (const row of q.rows) {
      if (viaSupply.has(String(row.sub_item_id))) continue;
      const k = norm(row.udm_po_desc), g = groups.find(x => x.key === k);
      const id = res.po + '|' + row.sub_item_name;
      if (g && !S.editing.has(id)) mapped.set(g.key, [...(mapped.get(g.key) || []), row]);
      else loose.set(id, [...(loose.get(id) || []), row]);
    }
    // 1. which UDM description is each Shell item (rows with the same name are mapped together)
    for (const [id, rows] of loose) {
      const sug = suggestDesc(rows[0], groups);
      ask += `<fieldset data-po="${esc(res.po)}" data-name="${esc(rows[0].sub_item_name)}"><legend>${esc(rows[0].sub_item_name)} <small>· ${rows.length} row(s) · ${esc(res.po)}</small></legend>` +
        (rows[0].udm_po_desc ? `<div class="ub-warn">Saved description was not found in this PO.</div>` : '') +
        groups.map(g => radio('d' + id, g.key, esc(g.desc.slice(0, 110)), g.key === sug)).join('') +
        `<button class="ub-b" data-act="mapdesc">Confirm description</button></fieldset>`;
    }
    for (const [k, rows] of mapped) {
      const g = groups.find(x => x.key === k);
      const { by, pending } = allocate(rows, g, CONSIGNEE_DEPOT);
      // 2. which Shell row does each UDM consignee belong to
      for (const c of pending) {
        ask += `<fieldset data-po="${esc(res.po)}" data-ck="${esc(c.ck)}" data-key="${esc(k)}"><legend>UDM consignee ${esc(c.code)} <small>· received ${c.received} · ${esc(g.desc.slice(0, 50))}</small></legend>` +
          rows.map(r => radio('c' + res.po + k + c.ck, r.sub_item_id, `${esc(r.consignee_depot)} · qty ${esc(r.qty)}`, r.sub_item_id === c.suggest)).join('') +
          `<button class="ub-b" data-act="assign">Confirm consignee</button></fieldset>`;
      }
      for (const row of rows) {
        const a = by.get(row.sub_item_id);
        if (!a.records.length) { waiting++; continue; }
        const name = `${esc(row.sub_item_name)} <small>[${esc(row.consignee_depot)}] qty ${esc(row.qty)} · ${esc(res.po)}</small>`;
        const { changes, notes } = compare(row, a.records, today(), { share: a.share });
        if (!changes.length && !notes.length) { quiet++; continue; }
        let h = `<tr class="ub-head"><td colspan="5">${name} <button data-act="remap" data-po="${esc(res.po)}" data-name="${esc(row.sub_item_name)}">change description</button></td></tr>`;
        for (const c of changes) {
          const i = S.changes.push({ ...c, po: res.po, name: row.sub_item_name, phase: row.status }) - 1;
          h += `<tr><td>${esc(c.label)}</td><td>${esc(c.from) || '—'}</td><td>${esc(c.to)}</td>` +
            `<td class="ub-warn">${esc(c.note)}</td><td><input type="checkbox" data-i="${i}" ${c.tick ? 'checked' : ''}></td></tr>`;
        }
        h += notes.map(n => `<tr><td colspan="5" class="ub-warn">${esc(n)}</td></tr>`).join('');
        body[row.status] = (body[row.status] || '') + h;
      }
    }
  }
  const th = '<tr><th>Field</th><th>Existing (Shell)</th><th>Updated (UDM)</th><th>Remark</th><th>Accept</th></tr>';
  const sections = PHASES.map((ph, n) => body[ph] ? `<div class="ub-phase" data-phase="${esc(ph)}"><h3>${n + 1} · ${esc(ph)} cases</h3>` +
    `<table class="ub-t">${th}${body[ph]}</table><button class="ub-b" data-act="go" data-phase="${esc(ph)}">Propagate ${esc(ph)} cases</button></div>` : '').join('');
  box.innerHTML = (ask ? `<h3>Confirm once, remembered after that</h3>${ask}` : '') +
    (sections ? `<h2>Existing (Shell) → Updated (UDM)</h2>${sections}` : '') +
    (quiet ? `<p>${quiet} sub-item(s) already match UDM.</p>` : '') +
    (waiting ? `<p>${waiting} sub-item(s) have no UDM line for their consignee yet.</p>` : '') +
    (S.changes.length ? `<button class="ub-b" id="ub-go" data-act="go">Propagate all, in order (PO Issued → Item Delivered → CRN Generated → Bill Submitted)</button>` : '');
}

// ---------- Indents tab ----------
const dmyFmt = iso => (iso || '').split('-').reverse().join('-');
const money = n => (n === null || n === undefined || n === '') ? '' : Number(n).toLocaleString('en-IN');

function render_cons() {
  const box = $('ub-cons');
  if (!box) return;
  box.innerHTML = '<b>Consignees pulled from Non-Stock Demands</b> ' +
    (getCons().map(c => `<span class="ub-chip">${esc(c.code)} ${esc(c.label)} <button data-act="delcons" data-code="${esc(c.code)}" title="Remove">×</button></span>`).join('') || '<i>none</i>') +
    `<div class="ub-add"><input id="ub-c-code" placeholder="6-digit code" maxlength="6" size="10"> <input id="ub-c-label" placeholder="name (optional)" size="14"> <button class="ub-b" data-act="addcons">Add consignee</button></div>`;
}

// ---- common helpers: keep the scroll position when a table is redrawn, the 5-second warning banner, Excel export ----
function keepScroll(fn) {
  const wrap = root?.querySelector('.ub-wrap');
  const top = wrap ? wrap.scrollTop : 0;
  const inner = new Map([...(root?.querySelectorAll('[data-sk]') || [])].map(e => [e.dataset.sk, [e.scrollTop, e.scrollLeft]]));
  fn();
  if (wrap) wrap.scrollTop = top;
  inner.forEach((v, k) => { const e = root.querySelector(`[data-sk="${k}"]`); if (e) { e.scrollTop = v[0]; e.scrollLeft = v[1]; } });
}
let warnTimer = null;
// every button that writes to the database in bulk waits 5 seconds behind this banner (Cancel stops it)
let warnOnCancel = null;
function warnThen(text, fn, onCancel) {
  if (warnTimer) return showToast('Another action is waiting. Cancel it first.', 'error');
  warnOnCancel = onCancel || null;
  const b = $('ub-banner');
  let n = 5;
  const paint = () => { b.innerHTML = `<div class="ub-banner danger"><b>Writing to the database in ${n} s</b> · ${esc(text)} <button class="ub-b" data-act="warncancel">Cancel</button></div>`; };
  paint();
  warnTimer = setInterval(() => {
    n--;
    if (n > 0) return paint();
    clearInterval(warnTimer); warnTimer = null; b.innerHTML = '';
    fn();
  }, 1000);
}
function warnCancel() {
  if (warnTimer) { clearInterval(warnTimer); warnTimer = null; }
  if (warnOnCancel) { warnOnCancel(); warnOnCancel = null; }
  $('ub-banner').innerHTML = '<div class="ub-banner warn">Cancelled. Nothing was written.</div>';
  setTimeout(() => { if (!warnTimer) $('ub-banner').innerHTML = ''; }, 3000);
}
const fileStamp = () => { const d = new Date(), z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`; };
const num = v => { const n = Number(String(v ?? '').replace(/,/g, '')); return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : (v ?? ''); };

function render_indent() {
  const box = $('ub-ind');
  if (!box) return;
  const d = indentData, all = d?.rows || [], rows = all.filter(r => !isForwarded(r));
  $('ub-ind-n').textContent = rows.length ? rows.length : '';
  if (!all.length && !d?.per?.length) {
    box.innerHTML = '<p class="ub-note">No indent list yet. Tick "Indent list" on the Daily Sequence tab and press Fire Sequence.</p>';
    return;
  }
  const status = new Map();
  rows.forEach(r => status.set(r.status, (status.get(r.status) || 0) + 1));
  const opt = (v, t, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
  const per = (d.per || []).map(x => `${esc(x.label || x.code)}: ${x.error ? `<span class="ub-warn">${esc(x.error)}</span>` : x.count}`).join(' · ');
  const cons = new Map();
  rows.forEach(r => cons.set(r.cons, r.cons_label || ''));
  keepScroll(() => { box.innerHTML = `<p class="ub-note">Pulled ${d.at ? new Date(d.at).toLocaleString('en-IN') : ''} · ${per}<br><small>${all.length - rows.length} indent(s) "Demand Approved &amp; Forwarded" are in the Forwarded tab.</small></p>` +
    `<div class="ub-filters"><label>Consignee <select id="ub-f-cons">${opt('', 'All', IF.cons)}${[...cons].map(([c, l]) => opt(c, `${c} ${l}`, IF.cons)).join('')}</select></label> ` +
    `<label>Status <select id="ub-f-status">${opt('', 'All', IF.status)}${[...status].sort().map(([s, n]) => opt(s, `${s} (${n})`, IF.status)).join('')}</select></label> ` +
    `<label>Search <input id="ub-f-q" value="${esc(IF.q)}" placeholder="indent no, item"></label></div><div class="ub-listbar" id="ub-ind-bar"></div><div id="ub-ind-table"></div>`;
  render_indent_rows(); });
}

const byDateDesc = (a, b) => String(b.demand_date).localeCompare(String(a.demand_date)) || String(b.demand_no).localeCompare(String(a.demand_no));

const indFiltered = () => {
  const q = IF.q.trim().toLowerCase();
  return (indentData?.rows || []).filter(r => !isForwarded(r) && (!IF.cons || r.cons === IF.cons) && (!IF.status || r.status === IF.status) &&
    (!q || [r.demand_no, r.item, r.pl].join(' ').toLowerCase().includes(q))).sort(byDateDesc);
};
// allocation / estimate of an indent as read from View NS Demand
const pvOf = no => { const p = previewData?.items?.[no]; return p && !p.error ? { al: [...new Set((p.items || []).map(x => x.label).filter(Boolean))].join(' | '), tip: [...new Set((p.items || []).map(x => x.text))].join(' | '), h: p.header || {} } : null; };

const indExportRows = list => list.map((r, i) => { const v = pvOf(r.demand_no); return [i + 1, r.cons + ' ' + (r.cons_label || ''), r.demand_no, dmyFmt(r.demand_date), r.item, num(r.value), r.status_full || r.status,
  v?.al || '', v?.h.estimate_no || '', v?.h.estimate_date ? dmyFmt(v.h.estimate_date) : '', v?.h.estimate_item_no || '']; });
function render_indent_rows() {
  const box = $('ub-ind-table');
  if (!box || !indentData) return;
  const list = indFiltered();
  const pvn = previewTargets(false, 'ind').length;
  const shown = list.slice(0, IF.show);
  const bar = $('ub-ind-bar');
  if (bar) bar.innerHTML = `<span class="ub-count"><b>${list.length}</b> indent(s)</span><span class="ub-grow"></span>` +
    `<button class="ub-b" data-act="ipreview" ${pvn ? '' : 'disabled'} title="Reads View NS Demand of the indents listed here (the filters apply): allocation and sanctioned estimate">Get indent details (${pvn})</button>` +
    `<button class="ub-b" data-act="ipreviewall" ${list.some(r => r.key) ? '' : 'disabled'}>Re-read all listed</button>` +
    `<button class="ub-b" data-act="xlsind" ${list.length ? '' : 'disabled'}>Download Excel</button>`;
  keepScroll(() => {
    box.innerHTML = shown.length ?
      `<div class="ub-scroll" data-sk="ind"><table class="ub-t"><thead><tr><th>Sl No.</th><th>Indent No.</th><th>Indent Date</th><th>Item Details</th><th>Total Cost ₹</th><th>Status</th><th>Allocation</th><th>Estimate No</th><th>Estimate date</th><th>Estimate Sl No</th></tr></thead><tbody>` +
      shown.map((r, i) => { const v = pvOf(r.demand_no); return `<tr><td>${i + 1}</td><td>${esc(r.demand_no)}</td><td>${esc(dmyFmt(r.demand_date))}</td><td>${esc(cut(r.item, 75))}</td>` +
        `<td class="r">${esc(money(r.value))}</td><td title="${esc(r.status_full || '')}">${esc(r.status)}</td>` +
        (v ? `<td title="${esc(v.tip)}">${esc(v.al)}</td><td>${esc(v.h.estimate_no)}</td><td>${esc(v.h.estimate_date ? dmyFmt(v.h.estimate_date) : '')}</td><td>${esc(v.h.estimate_item_no)}</td>` : '<td></td><td></td><td></td><td></td>') + '</tr>'; }).join('') + '</tbody></table></div>' +
      (list.length > shown.length ? `<button class="ub-b" data-act="more">Show more (${list.length - shown.length} left)</button>` : '') : '<p class="ub-note">No indents match the filters.</p>';
  });
}

// ---------- Forwarded tab: indents "Demand Approved & Forwarded", followed through the Case Tracker ----------
// One line per indent part (and per PO line when a part is split over several). Each line is matched once to a Shell
// sub-item (indent number + depot, then quantity) and the match is then frozen. Indents marked Non-Concern are skipped.
const COLS = ['indent_no', 'item_sno', 'split_no', 'indent_date', 'status', 'status_full', 'consignee_code', 'consignee_name', 'indentor', 'stock_type', 'pl_code', 'description',
  'qty_text', 'value', 'covered_qty_text', 'regn_date', 'purchase_office', 'purchase_section', 'purchase_dept', 'purchase_unit', 'case_no', 'prop_key',
  'proposal_no', 'proposal_date', 'proposal_approved_by', 'proposal_approved_on', 'proposal_mode', 'proposal_value',
  'tender_no', 'tender_closing_date', 'tender_type', 'tender_estimated', 'tender_finalized_on', 'tender_finalized_by', 'tender_decision',
  'po_no', 'po_date', 'po_sr_no', 'po_firm', 'po_value', 'po_delivery_period', 'po_status', 'po_count', 'case_json', 'fetched_at', 'fetch_error',
  'sub_item_id', 'sub_item_name', 'matched_at', 'match_basis', 'ma_text', 'dp_ext', 'supply', 'supply_at', 'game_over',
  'allocation', 'alloc_text', 'est_no', 'est_date', 'est_item_no', 'preview_at'];
const dbRow = l => { const o = {}; for (const c of COLS) o[c] = l[c] === undefined ? null : l[c]; return o; };
const lineKey = l => `${l.indent_no}|${l.item_sno || 0}|${l.split_no || 0}`;
const fwdIndents = () => {
  const seen = new Map();  // an indent that serves several consignees is listed under each of them: keep it once
  for (const r of indentData?.rows || []) if (isForwarded(r) && !seen.has(r.demand_no)) seen.set(r.demand_no, r);
  return [...seen.values()];
};
const savedOf = no => [...dbLines.values()].filter(l => l.indent_no === no);
const concern = no => !flags.get(no);
const subOf = id => subItems?.find(s => String(s.sub_item_id) === String(id));
const isGameOver = l => !!l.game_over || subOf(l.sub_item_id)?.status === 'Bill Passed';

// the case as the extension last read it, or rebuilt from the saved lines
function recFromSaved(rows) {
  const parts = rows.filter(r => r.item_sno > 0 && r.fetched_at);   // lines made from the View Demand page alone are not a case history
  if (!parts.length) return null;
  const cases = {}, items = [];
  for (const r of parts) {
    if (!items.some(i => i.item_sno === r.item_sno)) items.push({ demand_no: r.indent_no, demand_date: r.indent_date, item_sno: r.item_sno, consignee: `${r.consignee_code} ${r.consignee_name}`, stock: r.stock_type,
      description: r.description, case_no: r.case_no, tender: '', purchase_unit: r.purchase_unit, link: r.prop_key || r.case_no ? { rly: '15', file: r.case_no, rly_short: 'SWR', prop: r.prop_key } : null });
    if (r.case_json && (r.prop_key || r.case_no)) cases[`${r.case_no}|${r.prop_key}`] = r.case_json;
  }
  return { fetched_at: Math.max(...parts.map(r => Date.parse(r.fetched_at) || 0)), items, cases, error: '' };
}
let rowsMemo = null;
function fwdRows() {
  if (rowsMemo) return rowsMemo;
  const out = [], sup = supplyData?.items || {};
  for (const ind of fwdIndents()) {
    const saved = savedOf(ind.demand_no), fresh = caseData?.items?.[ind.demand_no];
    const rec = fresh && !fresh.error ? fresh : recFromSaved(saved);
    const lines = flattenIndent(ind, rec, saved, sup, previewData?.items?.[ind.demand_no]);
    // a failed read keeps what was saved
    if (fresh?.error && saved.length) { out.push(...saved.map(s => ({ ...s, fetch_error: fresh.error }))); continue; }
    out.push(...lines);
  }
  rowsMemo = out.map(l => ({ ...l, game_over: isGameOver(l), _supFresh: !!(l.po_no && sup[`${l.po_no}|${l.po_sr_no}`] && !sup[`${l.po_no}|${l.po_sr_no}`].error) }));
  return rowsMemo;
}
const dirty = () => { rowsMemo = null; };

const fetchedAtOf = no => {
  const r = caseData?.items?.[no];
  if (r && !r.error) return r.fetched_at;
  const t = Math.max(0, ...savedOf(no).map(l => Date.parse(l.fetched_at) || 0));
  return t;
};
// indents the next fetch would read: never read, or read over a day ago and no purchase order yet; Non-Concern ones never
function pendingCases(all) {
  const lines = fwdRows(), now = Date.now();
  return fwdIndents().map(r => r.demand_no).filter(no => {
    if (!concern(no)) return false;
    const mine = lines.filter(l => l.indent_no === no);
    if (mine.length && mine.every(l => l.game_over)) return false;
    if (all) return true;
    const t = fetchedAtOf(no);
    return !t || (now - t > 864e5 && !mine.some(l => l.po_no));
  });
}
// PO lines whose supply details are worth reading: matched to a sub-item that is not finished, indent not Non-Concern
function supplyTargets() {
  const seen = new Map();
  for (const l of fwdRows()) {
    if (!l.sub_item_id || l.game_over || !concern(l.indent_no) || !l.po_no || !l.po_sr_no) continue;
    const p = l.case_json?.pos?.find(x => x.no === l.po_no && x.sr_no === l.po_sr_no)?.popup;
    if (p) seen.set(`${p.no}|${p.sr}`, p);
  }
  return [...seen.values()];
}
const sigOf = no => {
  const r = caseData?.items?.[no];
  const sup = fwdRows().filter(l => l.indent_no === no && l.supply_at).map(l => l.supply_at).sort().pop() || '';
  const pv = previewData?.items?.[no];
  return `${r && !r.error ? r.fetched_at : 0}|${sup}|${pv && !pv.error ? pv.fetched_at : 0}`;
};
const unsaved = () => fwdIndents().map(r => r.demand_no).filter(no => {
  const fresh = caseData?.items?.[no];
  const supplied = fwdRows().some(l => l.indent_no === no && l._supFresh);
  const pvNew = previewData?.items?.[no] && !previewData.items[no].error;
  return ((fresh && !fresh.error) || supplied || pvNew) && savedAt.get(no) !== sigOf(no);
});

const missingTable = e => /42P01|does not exist|PGRST205|schema cache|split_no|udm_indent_flag|est_no|allocation|preview_at/i.test(String(e.message));
async function loadDb() {
  dbState = 'loading';
  try {
    let got = [], batch;
    do {
      batch = await nxFetch(`udm_indent_item?select=*&order=indent_no.asc,item_sno.asc,split_no.asc&offset=${got.length}&limit=1000`);
      got = got.concat(batch || []);
    } while (batch?.length === 1000);
    dbLines = new Map(got.map(l => [lineKey(l), l]));
    const fl = await nxFetch('udm_indent_flag?select=indent_no,non_concern&limit=5000');
    flags = new Map((fl || []).filter(x => x.non_concern).map(x => [x.indent_no, true]));
    (fl || []).forEach(x => flagKnown.add(x.indent_no));
    dbState = 'ok';
    dirty();
    got.forEach(l => { if (l.fetched_at) savedAt.set(l.indent_no, `${Date.parse(l.fetched_at)}|${got.filter(x => x.indent_no === l.indent_no && x.supply_at).map(x => x.supply_at).sort().pop() || ''}`); });
  } catch (e) {
    dbState = missingTable(e) ? 'missing' : 'error';
  }
  render_forwarded();
}

// ---- Shell sub-items that carry an indent number ----
const indKey = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const indTail = s => (indKey(s).match(/(\d{7})$/) || [])[1] || '';
const indMatch = (shellNo, no) => !!shellNo && (indKey(shellNo) === indKey(no) || (indTail(shellNo) && indTail(shellNo) === indTail(no)));
let subAt = 0;
async function loadSubItems() {
  subState = 'loading';
  try {
    let pd = [], batch;
    do {
      batch = await nxFetch(`process_detail?select=sub_item_id,indent_number&indent_number=not.is.null&order=sub_item_id.asc&offset=${pd.length}&limit=1000`);
      pd = pd.concat(batch || []);
    } while (batch?.length === 1000);
    pd = pd.filter(x => String(x.indent_number || '').trim());
    const ids = [...new Set(pd.map(x => x.sub_item_id))], info = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const rows = await nxFetch(`sanction_sub_item?select=sub_item_id,sub_item_name,consignee_depot,qty,status,state,total_value&sub_item_id=in.(${ids.slice(i, i + 100).join(',')})`);
      (rows || []).forEach(r => info.set(String(r.sub_item_id), r));
    }
    subItems = pd.map(x => ({ ...(info.get(String(x.sub_item_id)) || { sub_item_id: x.sub_item_id }), indent_number: x.indent_number })).filter(s => s.state !== 'Inactive');
    subState = 'ok'; subAt = Date.now();
  } catch (e) { subState = 'error'; subItems = null; }
  render_forwarded();
}
const depotKeys = code => [].concat(CONSIGNEE_DEPOT[code] || []).map(n => String(n).replace(/\s+/g, '').toUpperCase());
// the sub-item candidates for a line: same indent number and depot; if several, same quantity; not already taken by another line
function suggest(l) {
  if (!subItems || !l.item_sno) return { list: [], pick: null, basis: '' };
  const taken = new Set(fwdRows().filter(x => x.sub_item_id && lineKey(x) !== lineKey(l)).map(x => String(x.sub_item_id)));
  let list = subItems.filter(s => indMatch(s.indent_number, l.indent_no) && !taken.has(String(s.sub_item_id)));
  const dk = depotKeys(l.consignee_code);
  const byDepot = dk.length ? list.filter(s => dk.includes(String(s.consignee_depot || '').replace(/\s+/g, '').toUpperCase())) : [];
  if (byDepot.length) list = byDepot;
  let basis = 'indent+depot';
  if (list.length > 1) {
    const q = parseFloat(String(l.qty_text || '').replace(/,/g, ''));
    const bq = list.filter(s => Number(s.qty) === q);
    if (bq.length && bq.length < list.length) { list = bq; basis = 'indent+depot+qty'; }
  }
  return { list, pick: list.length === 1 && byDepot.length ? list[0] : null, basis };
}

async function upsertLines(rows) {
  for (let i = 0; i < rows.length; i += 100)
    await nxFetch('udm_indent_item?on_conflict=indent_no,item_sno,split_no', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: rows.slice(i, i + 100).map(r => ({ ...dbRow(r), updated_at: new Date().toISOString() })) });
  rows.forEach(r => dbLines.set(lineKey(r), dbRow(r)));
  dirty();
}
async function saveDb() {
  const nos = unsaved();
  if (!nos.length) return;
  const rows = fwdRows().filter(l => nos.includes(l.indent_no));
  try {
    await upsertLines(rows);
    const real = [...new Set(rows.filter(r => r.item_sno > 0).map(r => r.indent_no))];
    for (let i = 0; i < real.length; i += 50)  // the "not read yet" line is no longer needed
      await nxFetch(`udm_indent_item?item_sno=eq.0&indent_no=in.(${real.slice(i, i + 50).join(',')})`, { method: 'DELETE', prefer: 'return=minimal' });
    real.forEach(no => dbLines.delete(`${no}|0|0`));
    nos.forEach(no => savedAt.set(no, sigOf(no)));
    showToast(`Saved ${rows.length} line(s) of ${nos.length} indent(s)`, 'success');
    dbState = 'ok';
  } catch (e) {
    if (missingTable(e)) dbState = 'missing';
    showToast('Could not save: ' + e.message, 'error');
  }
  dirty();
  render_forwarded();
}

async function setMatch(key, subId, basis) {
  const l = fwdRows().find(x => lineKey(x) === key);
  const s = subOf(subId);
  if (!l) return;
  const next = subId ? { ...l, sub_item_id: String(subId), sub_item_name: s?.sub_item_name || '', matched_at: new Date().toISOString(), match_basis: basis || 'manual' }
    : { ...l, sub_item_id: null, sub_item_name: '', matched_at: null, match_basis: '' };
  try { await upsertLines([next]); showToast(subId ? 'Matched and frozen' : 'Match removed', 'success'); }
  catch (e) { showToast('Could not save: ' + e.message, 'error'); }
  render_forwarded();
}
async function confirmAllSuggested() {
  const todo = fwdRows().filter(l => !l.sub_item_id && l.item_sno).map(l => ({ l, s: suggest(l) })).filter(x => x.s.pick);
  if (!todo.length) return;
  const seen = new Set();
  const rows = todo.filter(x => !seen.has(String(x.s.pick.sub_item_id)) && seen.add(String(x.s.pick.sub_item_id)))
    .map(x => ({ ...x.l, sub_item_id: String(x.s.pick.sub_item_id), sub_item_name: x.s.pick.sub_item_name || '', matched_at: new Date().toISOString(), match_basis: x.s.basis }));
  try { await upsertLines(rows); showToast(`Matched ${rows.length} line(s)`, 'success'); }
  catch (e) { showToast('Could not save: ' + e.message, 'error'); }
  render_forwarded();
}
// an indent whose allocation (View NS Demand) is Revenue is not followed: marked Non-Concern by default, once, unless it was ever decided by hand
let revTimer = null;
const revSkip = new Set();
async function setConcernMany(nos, note) {
  try {
    await nxFetch('udm_indent_flag?on_conflict=indent_no', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: nos.map(no => ({ indent_no: no, non_concern: true, note, updated_at: new Date().toISOString() })) });
    nos.forEach(no => { flags.set(no, true); flagKnown.add(no); });
    showToast(`${nos.length} Revenue indent(s) marked Non-Concern`, 'success');
  } catch (e) { showToast('Could not save: ' + e.message, 'error'); }
  render_forwarded(); render_indent_rows();
}
function scheduleRevenue() {
  clearTimeout(revTimer);
  revTimer = setTimeout(async () => {
    if (S?.run?.active || warnTimer) return;
    if (dbState !== 'ok') { if (dbState === 'loading') return; await loadDb(); if (dbState !== 'ok') return; }
    const nos = Object.entries(previewData?.items || {}).filter(([no, p]) => p && !p.error && p.items?.length && p.items.every(x => /^revenue/i.test(x.alloc_type || '')) &&
      !flags.has(no) && !flagKnown.has(no) && !revSkip.has(no)).map(([no]) => no);
    if (!nos.length) return;
    warnThen(`mark ${nos.length} indent(s) with Revenue allocation as Non-Concern (you can untick them later)`, () => setConcernMany(nos, 'Revenue allocation (auto)'), () => nos.forEach(n => revSkip.add(n)));
  }, 2500);
}
async function setConcern(no, nonConcern) {
  try {
    await nxFetch('udm_indent_flag?on_conflict=indent_no', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: [{ indent_no: no, non_concern: nonConcern, updated_at: new Date().toISOString() }] });
    flagKnown.add(no);
    if (nonConcern) flags.set(no, true); else flags.delete(no);
  } catch (e) { showToast('Could not save: ' + e.message, 'error'); }
  render_forwarded();
}
// choose which PO line(s) of the case belong to a part: one line each, with its own sub-item
async function usePoLines(no, item, picks) {
  const ind = fwdIndents().find(r => r.demand_no === no);
  const saved = savedOf(no), rec = (caseData?.items?.[no] && !caseData.items[no].error) ? caseData.items[no] : recFromSaved(saved);
  if (!ind || !rec || !picks.length) return;
  const old = fwdRows().filter(l => l.indent_no === no && l.item_sno === item);
  const fake = picks.map((p, k) => ({ indent_no: no, item_sno: item, split_no: k, po_no: p.split('|')[0], po_sr_no: p.split('|')[1], sub_item_id: old.find(o => (o.split_no || 0) === k)?.sub_item_id || null,
    sub_item_name: old.find(o => (o.split_no || 0) === k)?.sub_item_name || '', matched_at: null, match_basis: '' }));
  const rows = flattenIndent(ind, rec, fake, supplyData?.items || {}).filter(l => l.item_sno === item);
  try {
    await upsertLines(rows);
    await nxFetch(`udm_indent_item?indent_no=eq.${encodeURIComponent(no)}&item_sno=eq.${item}&split_no=gt.${picks.length - 1}`, { method: 'DELETE', prefer: 'return=minimal' });
    [...dbLines.keys()].forEach(k => { const [n, i, s] = k.split('|'); if (n === no && +i === item && +s >= picks.length) dbLines.delete(k); });
    dirty();
    showToast('PO lines recorded', 'success');
  } catch (e) { showToast('Could not save: ' + e.message, 'error'); }
  render_forwarded();
}

function startCases(list, withCases = true) {
  const supply = (!withCases || $('ub-t-sup')?.checked !== false) ? supplyTargets() : [];
  if (withCases && !list.length && !supply.length) return showToast('Nothing to fetch', 'error');
  if (!withCases && !supply.length) return showToast('No matched PO lines to read yet', 'error');
  if (!S?.bot) { $('ub-msg').textContent = 'Bot extension not detected. Install or reload it, then refresh this page.'; return send('ping'); }
  const dates = Object.fromEntries(fwdIndents().filter(r => r.demand_date).map(r => [r.demand_no, r.demand_date]));
  const skip = [...flags.keys()];
  send('start', { pos: [], tasks: { indent: false, bills: false, cases: true }, consignees: [], cases: withCases ? list : [], supply, dates, skip });
  $('ub-msg').textContent = `Started: ${withCases ? list.length + ' indent(s) for case history' : ''}${withCases && supply.length ? ' and ' : ''}${supply.length ? supply.length + ' PO line(s) for supply details' : ''}. Complete login and the DSC PIN in the IREPS tab.`;
}

// indents whose View Demand page was never read (or all of them), skipping Non-Concern and game over ones; each needs its demand key from the indent list
const keyOf = no => fwdIndents().find(r => r.demand_no === no)?.key || '';
function previewTargets(all, scope = 'fwd') {
  if (scope === 'ind') {  // the indents listed in the Indents tab (its filters apply)
    const seen = new Set();
    return indFiltered().filter(r => r.key && concern(r.demand_no) && !seen.has(r.demand_no) && seen.add(r.demand_no))
      .filter(r => all || !(previewData?.items?.[r.demand_no] && !previewData.items[r.demand_no].error)).map(r => ({ no: r.demand_no, key: r.key, kind: r.key_kind }));
  }
  const lines = fwdRows();
  return fwdIndents().filter(r => concern(r.demand_no) && r.key).filter(r => {
    const mine = lines.filter(l => l.indent_no === r.demand_no);
    if (mine.length && mine.every(l => l.game_over)) return false;
    if (all) return true;
    const ok = previewData?.items?.[r.demand_no];
    return !(ok && !ok.error) && !mine.some(l => l.preview_at);
  }).map(r => ({ no: r.demand_no, key: r.key, kind: r.key_kind }));
}
function startPreview(all, scope = 'fwd') {
  const list = previewTargets(all, scope);
  if (!list.length) return showToast((scope === 'ind' ? indFiltered() : fwdIndents()).some(r => !r.key) ? 'Nothing to read. Pull the indent list again once, so the View Demand keys are captured.' : 'Nothing to read', 'error');
  if (!S?.bot) { $('ub-msg').textContent = 'Bot extension not detected. Install or reload it, then refresh this page.'; return send('ping'); }
  send('start', { pos: [], tasks: { indent: false, bills: false, cases: true }, consignees: [], cases: [], supply: [], preview: list, dates: {}, skip: [...flags.keys()] });
  $('ub-msg').textContent = `Started: View Demand of ${list.length} indent(s). Complete login and DSC in the IREPS tab if it asks.`;
}

// ---- columns of the Forwarded table: the chosen ones are remembered in this browser; the mandatory ones cannot be hidden
const HID_KEY = 'udm_bot_fwd_hidden';
const getHidden = () => { try { return new Set(JSON.parse(localStorage.getItem(HID_KEY) || '[]')); } catch { return new Set(); } };
const setHidden = set => { try { localStorage.setItem(HID_KEY, JSON.stringify([...set])); } catch {} };

function colMenu() {
  const hid = getHidden();
  return `<details class="ub-cols" style="display:inline-block;position:relative"><summary class="ub-b" style="display:inline-block">Columns</summary><div style="position:absolute;z-index:5;background:var(--bg,#fff);border:1px solid #8885;padding:8px;min-width:190px;max-height:60vh;overflow:auto">` +
    FCOLS.map(c => `<label style="display:block"><input type="checkbox" data-act="fcol" value="${c.id}" ${c.m || !hid.has(c.id) ? 'checked' : ''} ${c.m ? 'disabled' : ''}> ${esc(c.label)}${c.m ? ' <small>(always shown)</small>' : ''}</label>`).join('') +
    `<button class="ub-b" data-act="fcolall" style="margin-top:6px">Show all</button></div></details>`;
}

function render_forwarded() {
  rowsMemo = null;
  const box = $('ub-fwd');
  if (!box) return;
  const all = fwdIndents();
  $('ub-fwd-n').textContent = all.length ? all.length : '';
  if (!all.length) { box.innerHTML = '<p class="ub-note">No forwarded indents yet. Pull the indent list first (Daily Sequence tab, then Fire Sequence).</p>'; return; }
  const lines = fwdRows();
  const pend = pendingCases(false).length, un = unsaved().length, tg = supplyTargets().length, pvn = previewTargets(false).length;
  const sugg = lines.filter(l => !l.sub_item_id && l.item_sno && suggest(l).pick).length;
  const errs = new Map();
  lines.forEach(l => l.fetch_error && errs.set(l.fetch_error, (errs.get(l.fetch_error) || 0) + 1));
  const errNote = errs.size ? `<p class="ub-banner warn">Case history errors: ${[...errs].slice(0, 3).map(([m, n]) => `${esc(String(m).slice(0, 200))} (${n})`).join(' | ')}</p>` : '';
  const hint = errNote + (dbState === 'missing' ? `<p class="ub-banner warn">Setup needed: run <code>sql/udm_indent.sql</code>, <code>sql/udm_indent_v2.sql</code> and <code>sql/udm_indent_v3.sql</code> in Supabase, then press Reload saved.</p>`
    : dbState === 'error' ? '<p class="ub-banner warn">Could not read saved lines from the database.</p>' : dbState === 'loading' ? '<p class="ub-banner">Reading saved lines…</p>' : '') +
    (subState === 'error' ? '<p class="ub-banner warn">Could not read Shell sub-items for matching.</p>' : subState === 'loading' ? '<p class="ub-banner">Reading Shell sub-items…</p>' : '');
  const cons = new Map();
  lines.forEach(l => cons.set(l.consignee_code, l.consignee_name || ''));
  const opt = (v, t, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
  keepScroll(() => { box.innerHTML = `<div class="ub-toolbar">` +
    `<div class="ub-group"><div class="ub-glabel">Fetch from IREPS</div>` +
    `<button class="ub-b" data-act="fetchcases">Fetch case history (${pend})</button>` +
    `<button class="ub-b" data-act="fetchpreview" ${pvn ? '' : 'disabled'} title="Reads View NS Demand of each indent: allocation and sanctioned estimate">Get indent details (${pvn})</button>` +
    `<button class="ub-b" data-act="fetchsupply" ${tg ? '' : 'disabled'}>Supply details (${tg} PO line(s))</button>` +
    `<button class="ub-b ghost" data-act="fetchall" title="Read the case history of every concerned indent again">Re-read case history</button>` +
    `<button class="ub-b ghost" data-act="fetchpreviewall" title="Read the View Demand page of every concerned indent again">Re-read indent details</button></div>` +
    `<div class="ub-group"><div class="ub-glabel">Match and save</div>` +
    `<button class="ub-b" data-act="matchall" ${sugg ? '' : 'disabled'}>Confirm suggested matches (${sugg})</button>` +
    `<button class="ub-b save" data-act="savecases" ${un ? '' : 'disabled'}>Save to database (${un})</button>` +
    `<button class="ub-b ghost" data-act="reloaddb" title="Read the saved lines and the Shell sub-items again (after mapping indent numbers in Shell)">Reload saved + sub-items</button></div></div>${hint}` +
    `<div class="ub-filters"><label>Consignee <select id="ub-g-cons">${opt('', 'All', FF.cons)}${[...cons].filter(([c]) => c).map(([c, l]) => opt(c, `${c} ${l.split(',')[0]}`, FF.cons)).join('')}</select></label>` +
    `<label>Stage <select id="ub-g-stage">${opt('', 'All', FF.stage)}${STAGES.map(s => opt(s, `${s} (${lines.filter(l => stageOf(l) === s).length})`, FF.stage)).join('')}</select></label>` +
    `<label>Show <select id="ub-g-con">${opt('active', 'Concerned indents', FF.con)}${opt('non', 'Non-Concern indents', FF.con)}${opt('all', 'All', FF.con)}</select></label>` +
    `<label>Match <select id="ub-g-match">${opt('', 'All', FF.match)}${opt('no', 'Not matched', FF.match)}${opt('yes', 'Matched', FF.match)}${opt('over', 'Game over', FF.match)}</select></label>` +
    `<label>Search <input type="text" id="ub-g-q" value="${esc(FF.q)}" placeholder="indent, item, case, tender, PO, firm, sub-item"></label></div>` +
    `<div class="ub-listbar"><span class="ub-count" id="ub-fwd-count"></span><span class="ub-grow"></span>${colMenu()}<button class="ub-b" data-act="xlsfwd">Download Excel</button></div><div id="ub-fwd-table"></div>`;
  render_forwarded_rows(); });
}

function render_forwarded_rows() {
  const box = $('ub-fwd-table');
  if (!box) return;
  const q = FF.q.trim().toLowerCase();
  const list = fwdRows().filter(l => (!FF.cons || l.consignee_code === FF.cons) && (!FF.stage || stageOf(l) === FF.stage) &&
    (FF.con === 'all' || (FF.con === 'non') === !concern(l.indent_no)) &&
    (!FF.match || (FF.match === 'no' ? !l.sub_item_id && !l.game_over : FF.match === 'yes' ? !!l.sub_item_id : l.game_over)) &&
    (!q || [l.indent_no, l.description, l.pl_code, l.allocation, l.est_no, l.case_no, l.tender_no, l.po_no, l.po_firm, l.proposal_no, l.sub_item_id, l.sub_item_name].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => String(b.indent_date).localeCompare(String(a.indent_date)) || String(a.indent_no).localeCompare(String(b.indent_no)) || a.item_sno - b.item_sno || (a.split_no || 0) - (b.split_no || 0));
  const shown = list.slice(0, FF.show);
  const hidden = getHidden(), vis = FCOLS.filter(c => c.m || !hidden.has(c.id));
  const head = vis.map(c => c.h.map(x => `<th>${x}</th>`).join('')).join('');
  const cnt = $('ub-fwd-count'); if (cnt) cnt.innerHTML = `<b>${list.length}</b> line(s)`;
  keepScroll(() => {
    box.innerHTML = shown.length ?
      `<div class="ub-scroll" data-sk="fwd"><table class="ub-t"><thead><tr>${head}</tr></thead><tbody>` +
      shown.map((l, i) => `<tr${concern(l.indent_no) ? '' : ' class="ub-dim"'}>` + vis.map(c => c.td(l, i)).join('') + '</tr>').join('') + '</tbody></table></div>' +
      (list.length > shown.length ? `<button class="ub-b" data-act="morefwd">Show more (${list.length - shown.length} left)</button>` : '') : '<p class="ub-note">No lines match the filters.</p>';
  });
  S.fwdList = list;
}
const matchHtml = l => {
  if (!l.item_sno) {  // parts are known only after the case history is read
    const n = subItems ? subItems.filter(x => indMatch(x.indent_number, l.indent_no)).length : 0;
    return `<td colspan="2"><small>${n ? `${n} sub-item(s) in Shell carry this indent no. Fetch case history to get the parts, then match.` : 'Fetch case history first (parts needed)'}</small></td>`;
  }
  if (l.sub_item_id) return `<td>${esc(l.sub_item_id)}${l.game_over ? ' <b title="Bill passed: nothing more to follow">game over</b>' : ''}</td><td title="matched ${esc(fdate(l.matched_at))} · ${esc(l.match_basis)}">${esc(l.sub_item_name)} ` +
    (l.game_over ? '' : `<button class="ub-b" data-act="unmatch" data-key="${esc(lineKey(l))}" title="Unfreeze this match">✕</button>`) + '</td>';
  if (subState !== 'ok') return '<td colspan="2"><small>' + (subState === 'loading' ? 'reading sub-items…' : '—') + '</small></td>';
  const s = suggest(l);
  if (!s.list.length) return '<td colspan="2"><small>no sub-item with this indent no.</small></td>';
  return `<td colspan="2"><select data-key="${esc(lineKey(l))}" data-basis="${esc(s.basis)}"><option value="">— choose —</option>` +
    s.list.map(x => `<option value="${esc(x.sub_item_id)}" ${s.pick && String(s.pick.sub_item_id) === String(x.sub_item_id) ? 'selected' : ''}>${esc(x.sub_item_id)} · ${esc(cut(x.sub_item_name, 40))} · ${esc(x.consignee_depot || '')} · ${esc(x.qty)} · ${esc(x.status)}</option>`).join('') +
    `</select> <button class="ub-b" data-act="match">Match</button></td>`;
};
const pickerHtml = l => { const unresolved = !l.po_no && l.po_count > 0;
  return (l.candidates?.length > 1 && !l.sub_item_id) ? `<details><summary>${unresolved ? `choose PO line (${l.candidates.length})` : 'change / split'}</summary>` +
    l.candidates.map(c => `<label style="display:block"><input type="checkbox" value="${esc(c.no)}|${esc(c.sr)}" ${c.no === l.po_no && c.sr === l.po_sr_no ? 'checked' : ''}> ${esc(c.no)} / ${esc(c.sr)} · ₹${esc(money(c.value))} · ${esc(cut(c.firm, 20))}${/cancel/i.test(c.status || '') ? ' · cancelled' : ''}</label>`).join('') +
    `<button class="ub-b" data-act="usepo" data-ind="${esc(l.indent_no)}" data-item="${l.item_sno}">Use selected</button></details>` : ''; };
// every column of the Forwarded table. m = mandatory (cannot be hidden)
const FCOLS = [
  { id: 'sl', m: 1, label: 'Sl', h: ['Sl'], td: (l, i) => `<td>${i + 1}</td>` },
  { id: 'indent', m: 1, label: 'Indent No', h: ['Indent No'], td: l => `<td>${esc(l.indent_no)}</td>` },
  { id: 'part', m: 1, label: 'Part', h: ['Part'], td: l => `<td>${l.item_sno || ''}${l.split_no ? '.' + l.split_no : ''}</td>` },
  { id: 'idate', label: 'Indent date', h: ['Indent date'], td: l => `<td>${esc(fdate(l.indent_date))}</td>` },
  { id: 'cons', label: 'Consignee', h: ['Consignee'], td: l => `<td title="${esc(l.consignee_name)}">${esc(l.consignee_code)}<br><small>${esc(cut(String(l.consignee_name).split(',')[0], 18))}</small></td>` },
  { id: 'item', m: 1, label: 'Item detail', h: ['Item detail'], td: l => `<td title="${esc(l.description)}"><small>${esc(l.pl_code)}</small> ${esc(cut(l.description, 75))}</td>` },
  { id: 'qty', label: 'Qty', h: ['Qty'], td: l => `<td>${esc(l.qty_text)}</td>` },
  { id: 'value', label: 'Value ₹', h: ['Value ₹'], td: l => `<td style="text-align:right">${esc(money(l.value))}</td>` },
  { id: 'alloc', label: 'Allocation', h: ['Allocation'], td: l => `<td title="${esc(l.alloc_text)}">${esc(l.allocation)}</td>` },
  { id: 'estno', label: 'Estimate No', h: ['Estimate No'], td: l => `<td>${esc(l.est_no)}</td>` },
  { id: 'estdt', label: 'Estimate date', h: ['Estimate date'], td: l => `<td>${esc(fdate(l.est_date))}</td>` },
  { id: 'estsl', label: 'Estimate Sl No', h: ['Estimate Sl No'], td: l => `<td>${esc(l.est_item_no)}</td>` },
  { id: 'case', label: 'Case', h: ['Case'], td: l => `<td>${esc(l.case_no)}</td>` },
  { id: 'prop', label: 'Proposal', h: ['Proposal'], td: l => `<td>${esc(l.proposal_no)}${l.proposal_date ? '<br><small>' + esc(fdate(l.proposal_date)) + '</small>' : ''}</td>` },
  { id: 'tend', label: 'Tender', h: ['Tender'], td: l => `<td>${esc(l.tender_no)}${l.tender_closing_date ? '<br><small>closes ' + esc(fdate(l.tender_closing_date)) + '</small>' : ''}</td>` },
  { id: 'po', label: 'PO No / Sl', h: ['PO No / Sl'], td: l => `<td>${esc(l.po_no ? l.po_no + ' / ' + l.po_sr_no : '')}${pickerHtml(l)}</td>` },
  { id: 'podt', label: 'PO date', h: ['PO date'], td: l => `<td>${esc(fdate(l.po_date))}</td>` },
  { id: 'firm', label: 'Firm', h: ['Firm'], td: l => `<td title="${esc(l.po_firm)}">${esc(cut(l.po_firm, 22))}</td>` },
  { id: 'poamt', label: 'PO amount ₹', h: ['PO amount ₹'], td: l => `<td style="text-align:right">${esc(money(l.po_value))}</td>` },
  { id: 'dp', label: 'DP', h: ['DP'], td: l => `<td>${esc(fdate(isoDp(l.po_delivery_period)))}</td>` },
  { id: 'postat', label: 'PO status', h: ['PO status'], td: l => `<td>${esc(l.po_status)}</td>` },
  { id: 'stage', label: 'Stage', h: ['Stage'], td: l => `<td title="${esc(l.fetch_error || '')}">${esc(stageOf(l))}${l.fetch_error ? `<br><small class="ub-warn">${esc(String(l.fetch_error).slice(0, 80))}</small>` : ''}</td>` },
  { id: 'ma', label: 'MA', h: ['MA'], td: l => `<td title="${esc(l.ma_text)}"><small>${esc(cut(l.ma_text, 60))}</small></td>` },
  { id: 'dpext', label: 'DP extension', h: ['DP extension'], td: l => `<td>${esc(fdate(l.dp_ext))}</td>` },
  { id: 'match', m: 1, label: 'Sub-item ID / name', h: ['Sub-item ID', 'Sub-item name'], td: l => matchHtml(l) },
  { id: 'nc', m: 1, label: 'Non-concern', h: ['Non-concern'], td: l => `<td><input type="checkbox" data-act="concern" data-ind="${esc(l.indent_no)}" ${concern(l.indent_no) ? '' : 'checked'} title="Skip this indent for fetching and updating"></td>` },
];
const FX = {
  sl: (l, i) => i + 1, indent: l => l.indent_no, part: l => (l.item_sno || '') + (l.split_no ? '.' + l.split_no : ''), idate: l => fdate(l.indent_date),
  cons: l => `${l.consignee_code} ${String(l.consignee_name || '').split(',')[0]}`.trim(), item: l => `${l.pl_code || ''} ${l.description || ''}`.trim(), qty: l => l.qty_text,
  value: l => num(l.value), alloc: l => l.allocation, estno: l => l.est_no, estdt: l => fdate(l.est_date), estsl: l => l.est_item_no, case: l => l.case_no,
  prop: l => [l.proposal_no, l.proposal_date ? fdate(l.proposal_date) : ''].filter(Boolean).join(' '), tend: l => [l.tender_no, l.tender_closing_date ? 'closes ' + fdate(l.tender_closing_date) : ''].filter(Boolean).join(' '),
  po: l => l.po_no ? `${l.po_no} / ${l.po_sr_no}` : '', podt: l => fdate(l.po_date), firm: l => l.po_firm, poamt: l => num(l.po_value), dp: l => fdate(isoDp(l.po_delivery_period)),
  postat: l => l.po_status, stage: l => stageOf(l), ma: l => l.ma_text, dpext: l => fdate(l.dp_ext), match: l => [l.sub_item_id || '', l.sub_item_name || ''], nc: l => concern(l.indent_no) ? '' : 'Non-Concern',
};
function exportForwarded() {
  const list = S.fwdList || [], hidden = getHidden(), vis = FCOLS.filter(c => c.m || !hidden.has(c.id));
  const headers = vis.flatMap(c => c.h);
  const rows = list.map((l, i) => vis.flatMap(c => { const v = FX[c.id](l, i); return Array.isArray(v) ? v : [v]; }));
  downloadXlsx(`UDM-BOT_Forwarded_${fileStamp()}.xlsx`, 'Forwarded', headers, rows);
}
function exportIndents() {
  const list = indFiltered();
  downloadXlsx(`UDM-BOT_Indents_${fileStamp()}.xlsx`, 'Indents', ['Sl No', 'Consignee', 'Indent No', 'Indent Date', 'Item Details', 'Total Cost', 'Status', 'Allocation', 'Estimate No', 'Estimate date', 'Estimate Sl No'], indExportRows(list));
}
const fdate = x => x ? dmyFmt(String(x).slice(0, 10)) : '';
// the PO delivery period is a date when IREPS gives one
const isoDp = x => (/^\d{4}-\d\d-\d\d/.test(String(x || '')) ? String(x).slice(0, 10) : '');

function showTab(name) {
  $('ub-tab-seq').style.display = name === 'seq' ? '' : 'none';
  $('ub-tab-ind').style.display = name === 'ind' ? '' : 'none';
  $('ub-tab-fwd').style.display = name === 'fwd' ? '' : 'none';
  if (name === 'fwd') { if (dbState === 'idle') loadDb(); if (subState === 'idle' || (subState !== 'loading' && Date.now() - subAt > 20000)) loadSubItems(); }  // sub-items mapped in Shell meanwhile are picked up
  root.querySelectorAll('[data-act=tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  try { sessionStorage.setItem('udm_bot_tab', name); } catch (e) { /* ignore */ }
}

function addCons() {
  const code = $('ub-c-code').value.trim(), label = $('ub-c-label').value.trim();
  if (!/^\d{6}$/.test(code)) return showToast('The consignee code is 6 digits, like 023048', 'error');
  setCons([...getCons().filter(c => c.code !== code), { code, label }]);
  render_cons();
  updateFire();
}

const stamp = () => ({ updated_at: new Date().toISOString() });
async function saveRow(sid, body) {
  await nxFetch(`sanction_sub_item?sub_item_id=eq.${sid}`, { method: 'PATCH', body: { ...body, ...stamp() }, prefer: 'return=minimal' });
  Object.assign(S.rows.find(r => String(r.sub_item_id) === String(sid)), body);
}

async function confirmDesc(set) {
  const pick = set.querySelector('input:checked');
  if (!pick) return showToast('Pick the matching description', 'error');
  const res = S.run.results.find(r => r.po === set.dataset.po);
  const g = descGroups(res.records).find(x => x.key === pick.value);
  const q = S.queue.find(x => x.po === set.dataset.po);
  try {
    for (const r of q.rows.filter(r => r.sub_item_name === set.dataset.name)) await saveRow(r.sub_item_id, { udm_po_desc: g.desc });
    S.editing.delete(set.dataset.po + '|' + set.dataset.name);
    render_matrix();
  } catch (e) { showToast('Not saved: ' + e.message, 'error'); }
}

async function confirmConsignee(set) {
  const pick = set.querySelector('input:checked');
  if (!pick) return showToast('Pick the Shell row', 'error');
  const row = S.rows.find(r => String(r.sub_item_id) === pick.value);
  try {
    await saveRow(row.sub_item_id, { udm_consignee: [...slList(row.udm_consignee), set.dataset.ck].join(',') });
    render_matrix();
  } catch (e) { showToast('Not saved: ' + e.message, 'error'); }
}

// One sub-item at a time, one write at a time. Re-reads first so a newer manual edit is never overwritten.
async function applySubItem(sid, accepted, tat, log) {
  const [row] = await fetchRows(`&sub_item_id=eq.${sid}`);
  if (!row) throw new Error('sub-item not found');
  const p = { ...one(row.process_detail) };
  const bills = (row.bill_detail || []).map(b => ({ ...b }));
  const now = () => new Date().toISOString();
  const stale = (current, c) => String(current ?? '') !== String(c.from ?? '');
  const patch = (path, body) => nxFetch(path, { method: 'PATCH', body: { ...body, updated_at: now() }, prefer: 'return=minimal' });
  let billsTouched = false;

  for (const c of accepted.filter(c => c.kind !== 'status')) {
    const tag = `${c.name} · ${c.label}`;
    if (c.kind === 'proc') {
      if (stale(p[c.field], c)) { log(`SKIPPED ${tag}: changed in Shell since the check`); continue; }
      await patch(`process_detail?process_id=eq.${p.process_id}`, { [c.field]: c.to });
      p[c.field] = c.to;
    } else if (c.kind === 'bill') {
      const b = bills.find(x => String(x.bill_id) === String(c.bill_id));
      if (!b || stale(b[c.field], c)) { log(`SKIPPED ${tag}: changed in Shell since the check`); continue; }
      const body = { [c.field]: c.to };
      const num = c.field === 'co7_number' ? c.to : b.co7_number, date = c.field === 'co7_date' ? c.to : b.co7_date;
      if (num && date && b.bill_status !== 'Rejected') body.bill_status = 'Released';
      await patch(`bill_detail?bill_id=eq.${b.bill_id}`, body);
      Object.assign(b, body);
      billsTouched = true;
    } else if (c.kind === 'remark') {
      if (String(row.remarks || '').includes(c.to)) { log(`SKIPPED ${tag}: already in remarks`); continue; }
      const cur = String(row.remarks || ''), block = /\[\[[\s\S]*?\]\]/g;
      let first = true;  // one [[ ]] note only: the new one takes the old one's place
      const next = block.test(cur)
        ? cur.replace(block, () => (first ? ((first = false), c.to) : '')).replace(/[ \t]*\n[ \t]*(\n[ \t]*)+/g, '\n').trim()
        : cur ? `${cur}\n${c.to}` : c.to;
      const body = { remarks: next };
      await patch(`sanction_sub_item?sub_item_id=eq.${sid}`, body);
      row.remarks = body.remarks;
    } else if (c.kind === 'stage') {
      if (stale(p.process_stage, c)) { log(`SKIPPED ${tag}: stage changed in Shell since the check`); continue; }
      const patchBody = c.unreject ? stagePatch(tat, row.status, p, today())
        : stagePatch(tat, REJECTED_STAGE, p, today(), true) || { process_stage: REJECTED_STAGE };
      if (!patchBody) { log(`SKIPPED ${tag}: no stage found in the TAT table`); continue; }
      await patch(`process_detail?process_id=eq.${p.process_id}`, patchBody);
      Object.assign(p, patchBody);
      c.to = patchBody.process_stage;
    } else if (c.kind === 'reject' || c.kind === 'reason') {
      const b = bills.find(x => String(x.bill_id) === String(c.bill_id));
      if (!b) { log(`SKIPPED ${tag}: bill not found`); continue; }
      const note = returnNote(c.bill);
      if (c.kind === 'reject' && (b.bill_status === 'Rejected' || (b.co7_number && b.co7_date) || (b.bill_status || 'Pending') !== c.from)) {
        log(`SKIPPED ${tag}: bill changed in Shell since the check`); continue;
      }
      if (c.kind === 'reason' && String(b.remarks ?? '') !== String(c.from ?? '')) { log(`SKIPPED ${tag}: remarks changed in Shell since the check`); continue; }
      const body = { remarks: b.remarks ? `${b.remarks}\n${note}` : note };
      if (c.kind === 'reject') body.bill_status = 'Rejected';
      await patch(`bill_detail?bill_id=eq.${b.bill_id}`, body);
      Object.assign(b, body);
      billsTouched = true;
    } else {
      const u = c.bill;
      if (bills.some(b => u.co6_number && String(b.co6_number) === String(u.co6_number) && String(b.bill_number) === String(u.bill_number))) {
        log(`SKIPPED ${tag}: already entered`); continue;
      }
      const body = { sub_item_id: row.sub_item_id, created_at: now(),
        bill_status: u.returned ? 'Rejected' : u.co7_number && u.co7_date ? 'Released' : 'Pending' };
      for (const k of ['bill_number', 'bill_date', 'bill_amount', 'co6_number', 'co6_date', 'co7_number', 'co7_date', 'payment_date', 'bill_description'])
        body[k] = u[k] === '' || u[k] === undefined ? null : u[k];
      if (u.returned) body.remarks = returnNote(u);
      await nxFetch('bill_detail', { method: 'POST', body, prefer: 'return=minimal' });
      bills.push(body);
      billsTouched = true;
    }
    log(`OK ${tag}: ${c.to}`);
  }

  if (billsTouched && p.process_id) {
    const total = bills.filter(b => b.bill_status !== 'Rejected' && b.co7_number && b.co7_date)
      .reduce((s, b) => s + (parseFloat(b.bill_amount) || 0), 0);
    await patch(`process_detail?process_id=eq.${p.process_id}`, { total_bills: total });
  }

  const st = accepted.find(c => c.kind === 'status');
  if (!st) return;
  if (row.status !== st.from) return log(`SKIPPED ${st.name} · Status: changed in Shell since the check`);
  if (!statusSupported(st.to, p, bills)) return log(`SKIPPED ${st.name} · Status ${st.to}: accept the date it depends on first`);
  await patch(`sanction_sub_item?sub_item_id=eq.${sid}`, { status: st.to });
  const stage = stagePatch(tat, st.to, p, today());
  if (stage && p.process_id) await patch(`process_detail?process_id=eq.${p.process_id}`, stage);
  log(`OK ${st.name} · Status: ${st.from} → ${st.to}` + (stage ? ` (stage ${stage.process_stage})` : ' (no TAT stage found)'));
}

async function propagate(phase) {
  const scope = phase ? root.querySelector(`.ub-phase[data-phase="${CSS.escape(phase)}"]`) : root;
  const order = ph => { const n = PHASES.indexOf(ph); return n < 0 ? 99 : n; };
  const picked = [...scope.querySelectorAll('input[data-i]:checked')].map(i => S.changes[i.dataset.i])
    .sort((x, y) => order(x.phase) - order(y.phase));  // PO Issued first, Bill Submitted last
  if (!picked.length) return showToast('Nothing is ticked', 'error');
  warnThen(`write ${picked.length} change(s) to the Shell tables`, () => runPropagate(picked));
}
async function runPropagate(picked) {
  root.querySelectorAll('[data-act=go]').forEach(b => { b.disabled = true; });
  $('ub-log').innerHTML = '';
  const log = t => $('ub-log').insertAdjacentHTML('beforeend', `<div>${esc(t)}</div>`);
  const tat = await nxFetch('process_tat?select=*&order=priority.asc').catch(() => []);
  const bySub = new Map();
  picked.forEach(c => bySub.set(c.sub_item_id, [...(bySub.get(c.sub_item_id) || []), c]));
  for (const [sid, list] of bySub) {
    try { await applySubItem(sid, list, tat || [], log); }
    catch (e) { log(`FAILED ${list[0].name}: ${e.message}`); }
  }
  showToast('Propagation finished. See the log below.');
  const keep = $('ub-log').innerHTML;
  await loadQueue();
  $('ub-log').innerHTML = keep;
}

export async function render(container) {
  container.innerHTML = '';
  if (!renderAuthGate(container, 'page:udm_bot', () => { if (!container.querySelector('.ub-wrap')) render(container); })) return;
  container.innerHTML = `
    <style>
      .ub-wrap{padding:20px;height:100%;overflow:auto;box-sizing:border-box;font-family:var(--font-body);color:var(--text-primary);font-size:13px;}
      .ub-title{font-family:var(--font-display);font-weight:700;font-size:20px;letter-spacing:2px;color:var(--accent-cyan);}
      /* tabs: a flat strip with an underline; buttons below are boxed, so the two never look alike */
      .ub-tabs{display:flex;gap:4px;border-bottom:1px solid var(--border);margin:12px 0 0;}
      .ub-tab{background:none;border:0;border-bottom:3px solid transparent;margin-bottom:-1px;padding:10px 18px;font:700 14px var(--font-display);letter-spacing:1.5px;text-transform:uppercase;color:var(--text-secondary,#8d99a8);cursor:pointer;}
      .ub-tab:hover{color:var(--text-primary);} .ub-tab.on{color:var(--accent-cyan);border-bottom-color:var(--accent-cyan);}
      .ub-badge{display:inline-block;min-width:24px;box-sizing:border-box;padding:2px 8px;margin-left:8px;border-radius:11px;background:var(--bg-card);border:1px solid var(--border);font:600 11px var(--font-body);letter-spacing:0;text-align:center;}
      .ub-badge:empty{display:none;}
      /* one status zone under the tabs: the countdown banner and the messages of the scripts; stays visible while the table scrolls */
      #ub-status{position:sticky;top:-20px;z-index:20;margin:0 -20px;padding:10px 20px 4px;background:var(--bg-dark,#0b0f14);max-height:34vh;overflow:auto;}
      .ub-banner{box-sizing:border-box;margin:6px 0;padding:8px 12px;border:1px solid var(--border);border-left:4px solid var(--accent-cyan);background:var(--bg-card);font-size:13px;line-height:1.4;}
      .ub-banner.warn,p.ub-banner.warn{border-left-color:var(--accent-gold);} .ub-banner.danger{border-left-color:#e5534b;}
      #ub-msg:empty{display:none;} #ub-msg pre{white-space:pre-wrap;font-size:11px;}
      .ub-banner .ub-b{margin:0 0 0 10px;padding:3px 10px;}
      .ub-note{margin:8px 0;font-size:12px;color:var(--text-secondary,#8d99a8);} .ub-warn{color:var(--accent-gold);}
      .ub-h,.ub-wrap h2,.ub-wrap h3{font:700 13px var(--font-display);letter-spacing:1.5px;text-transform:uppercase;margin:18px 0 6px;color:var(--text-primary);}
      /* buttons: outlined = action, filled = the main action, gold = writes to the database, dashed = repeat / refresh */
      .ub-b{font:600 12px var(--font-body);letter-spacing:.5px;padding:6px 12px;margin:0;background:transparent;color:var(--accent-cyan);border:1px solid var(--accent-cyan);cursor:pointer;white-space:nowrap;}
      .ub-b:hover:not(:disabled){background:var(--bg-card);} .ub-b:disabled{opacity:.4;cursor:default;}
      .ub-b.primary{background:var(--accent-cyan);color:var(--bg-dark,#0b0f14);font-weight:700;padding:8px 18px;} .ub-b.save{color:var(--accent-gold);border-color:var(--accent-gold);}
      .ub-b.ghost{color:var(--text-secondary,#8d99a8);border:1px dashed var(--border);}
      .ub-toolbar{display:flex;flex-wrap:wrap;gap:14px;margin:12px 0;} .ub-group{border:1px solid var(--border);padding:8px 10px 10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;max-width:100%;}
      .ub-glabel{flex:0 0 100%;font:700 10px var(--font-display);letter-spacing:1.5px;text-transform:uppercase;color:var(--text-secondary,#8d99a8);}
      .ub-filters{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:10px 0;} .ub-filters label{display:flex;gap:6px;align-items:center;font-size:12px;}
      .ub-wrap select,.ub-wrap input[type=text]{height:28px;box-sizing:border-box;font:12px var(--font-body);padding:0 6px;}
      .ub-listbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:10px 0 6px;} .ub-grow{flex:1;} .ub-count{font-size:12px;}
      .ub-cols>div{box-shadow:0 4px 14px #0008;} .ub-cols>summary{list-style:none;} .ub-cols>summary::-webkit-details-marker{display:none;}
      .ub-scroll{overflow:auto;max-height:68vh;border:1px solid var(--border);}
      .ub-t{border-collapse:separate;border-spacing:0;font-size:12px;width:100%;} .ub-t td,.ub-t th{border-right:1px solid var(--border);border-bottom:1px solid var(--border);padding:5px 10px;text-align:left;vertical-align:top;}
      .ub-t th{position:sticky;top:0;z-index:2;background:var(--bg-card);font:700 11px var(--font-display);letter-spacing:1px;text-transform:uppercase;white-space:nowrap;} .ub-t td.r{text-align:right;}
      .ub-wrap > #ub-tab-seq > .ub-t{width:auto;} tr.ub-dim{opacity:.55;}
      .ub-wrap fieldset{border:1px solid var(--border);margin:8px 0;padding:8px 12px;font-size:12px;} .ub-wrap fieldset label{display:block;margin:3px 0;}
      .ub-card{border:1px solid var(--border);padding:8px 12px;margin:8px 0;} .ub-tasks label{display:block;font-size:12px;margin:4px 0;}
      .ub-chip{display:inline-block;border:1px solid var(--border);border-radius:11px;padding:2px 8px;margin:2px 4px;font-size:12px;} .ub-chip button{background:none;border:0;color:var(--accent-gold);cursor:pointer;}
      .ub-add{margin:10px 0;font-size:12px;} #ub-log{font:11px monospace;margin-top:12px;}
    </style>
    <div class="ub-wrap">
      <div class="ub-title">UDM-BOT</div>
      <div class="ub-tabs"><button class="ub-tab on" data-act="tab" data-tab="seq">Daily Sequence</button>
        <button class="ub-tab" data-act="tab" data-tab="ind">Indents<span class="ub-badge" id="ub-ind-n"></span></button>
        <button class="ub-tab" data-act="tab" data-tab="fwd">Forwarded<span class="ub-badge" id="ub-fwd-n"></span></button></div>
      <div id="ub-status"><div id="ub-banner"></div><div id="ub-msg" class="ub-banner"></div></div>
      <div id="ub-tab-seq">
        <div class="ub-h">What to run</div>
        <div class="ub-card ub-tasks"><label><input type="checkbox" id="ub-t-ind" checked> Indent list (Non-Stock Demands, last 180 days)</label>
          <label><input type="checkbox" id="ub-t-bill" checked> Bill status of the POs below</label>
          <label><input type="checkbox" id="ub-t-case" checked> Case history of forwarded indents (needs the indent list)</label>
          <label><input type="checkbox" id="ub-t-sup" checked> Supply details of matched PO lines (from the Case Tracker; replaces the PO bill-status check for them)</label></div>
        <div class="ub-toolbar" style="margin-top:0"><button class="ub-b primary" id="ub-fire" data-act="fire" disabled>▶ Fire Sequence</button>
          <button class="ub-b" id="ub-stop" data-act="stop" style="display:none">Stop</button></div>
        <div class="ub-h">Queue</div>
        <div id="ub-queue">Loading queue…</div><div id="ub-matrix"></div><div id="ub-log"></div>
      </div>
      <div id="ub-tab-ind" style="display:none"><div id="ub-cons" class="ub-card"></div><div id="ub-ind"></div></div>
      <div id="ub-tab-fwd" style="display:none"><div id="ub-fwd"></div></div>
    </div>`;
  root = container;
  S = { editing: new Set(), changes: [] };

  root.querySelector('.ub-wrap').addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'fire') fire();
    else if (act === 'stop') send('stop');
    else if (act === 'mapdesc') confirmDesc(el.closest('fieldset'));
    else if (act === 'assign') confirmConsignee(el.closest('fieldset'));
    else if (act === 'remap') { S.editing.add(el.dataset.po + '|' + el.dataset.name); render_matrix(); }
    else if (act === 'go') propagate(el.dataset.phase);
    else if (act === 'tab') showTab(el.dataset.tab);
    else if (act === 'addcons') addCons();
    else if (act === 'delcons') { setCons(getCons().filter(c => c.code !== el.dataset.code)); render_cons(); updateFire(); }
    else if (act === 'more') { IF.show += 200; render_indent_rows(); }
    else if (act === 'morefwd') { FF.show += 100; render_forwarded_rows(); }
    else if (act === 'fetchcases') startCases(pendingCases(false));
    else if (act === 'fetchall') startCases(pendingCases(true));
    else if (act === 'fetchsupply') startCases([], false);
    else if (act === 'fetchpreview') startPreview(false);
    else if (act === 'fetchpreviewall') startPreview(true);
    else if (act === 'ipreview') startPreview(false, 'ind');
    else if (act === 'ipreviewall') startPreview(true, 'ind');
    else if (act === 'fcolall') { setHidden(new Set()); render_forwarded(); }
    else if (act === 'matchall') { const n = fwdRows().filter(l => !l.sub_item_id && l.item_sno && suggest(l).pick).length; warnThen(`record ${n} sub-item match(es) in udm_indent_item`, confirmAllSuggested); }
    else if (act === 'warncancel') warnCancel();
    else if (act === 'xlsfwd') exportForwarded();
    else if (act === 'xlsind') exportIndents();
    else if (act === 'match') { const s = el.parentElement.querySelector('select'); if (s?.value) setMatch(s.dataset.key, s.value, s.dataset.basis); }
    else if (act === 'unmatch') setMatch(el.dataset.key, null);
    else if (act === 'usepo') usePoLines(el.dataset.ind, +el.dataset.item, [...el.closest('details').querySelectorAll('input:checked')].map(i => i.value));
    else if (act === 'savecases') { const n = unsaved().length; if (n) warnThen(`save ${n} indent(s) to udm_indent_item`, saveDb); }
    else if (act === 'reloaddb') { loadDb(); loadSubItems(); }
  });

  const wrap = root.querySelector('.ub-wrap');
  wrap.addEventListener('change', e => {
    if (e.target.id === 'ub-f-cons') { IF.cons = e.target.value; IF.show = 200; render_indent_rows(); }
    else if (e.target.id === 'ub-f-status') { IF.status = e.target.value; IF.show = 200; render_indent_rows(); }
    else if (e.target.id === 'ub-g-cons') { FF.cons = e.target.value; FF.show = 100; render_forwarded_rows(); }
    else if (e.target.id === 'ub-g-stage') { FF.stage = e.target.value; FF.show = 100; render_forwarded_rows(); }
    else if (e.target.id === 'ub-g-con') { FF.con = e.target.value; FF.show = 100; render_forwarded_rows(); }
    else if (e.target.dataset?.act === 'fcol') { const h = getHidden(); e.target.checked ? h.delete(e.target.value) : h.add(e.target.value); setHidden(h); render_forwarded_rows(); }
    else if (e.target.id === 'ub-g-match') { FF.match = e.target.value; FF.show = 100; render_forwarded_rows(); }
    else if (e.target.dataset?.act === 'concern') setConcern(e.target.dataset.ind, e.target.checked);
    else if (e.target.id === 'ub-t-ind' || e.target.id === 'ub-t-bill' || e.target.id === 'ub-t-sup') updateFire();
  });
  wrap.addEventListener('input', e => {
    if (e.target.id === 'ub-f-q') { IF.q = e.target.value; IF.show = 200; render_indent_rows(); }
    if (e.target.id === 'ub-g-q') { FF.q = e.target.value; FF.show = 100; render_forwarded_rows(); }
  });
  render_cons();
  render_indent();
  render_forwarded();
  updateFire();

  if (onMsg) window.removeEventListener('message', onMsg);
  onMsg = e => {
    if (e.source !== window || e.data?.udmBotReply === undefined) return;
    S.bot = true;
    if (e.data.udmBotReply === 'run') onRun(e.data.run);
    if (e.data.udmBotReply === 'indent') { indentData = e.data.indent; render_indent(); render_forwarded(); }
    if (e.data.udmBotReply === 'cases') { caseData = e.data.cases; render_forwarded(); render_matrix(); }
    if (e.data.udmBotReply === 'preview') { previewData = e.data.preview; render_forwarded(); render_indent_rows(); scheduleRevenue(); }
    if (e.data.udmBotReply === 'supply') { supplyData = e.data.supply; render_forwarded(); render_matrix(); }
  };
  window.addEventListener('message', onMsg);
  await loadQueue();
  send('ping');
  try { const t = sessionStorage.getItem('udm_bot_tab'); if (t === 'ind' || t === 'fwd') showTab(t); } catch (e) { /* kept for this visit only */ }
}

export function destroy(container) {
  window.removeEventListener('message', onMsg);
  container.innerHTML = '';
}

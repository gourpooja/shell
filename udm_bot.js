// ================================================================
// pages/udm_bot.js  —  UDM-BOT
// Daily Sequence: queue sub-items -> bot extension reads UDM by PO
// -> map PO lines -> review Shell vs UDM -> Propagate accepted rows.
// ================================================================
import { nxFetch, showToast, getActiveSession, renderAuthGate } from '../core/services.js';
import { QUEUE_STATUSES, PHASES, REJECTED_STAGE, buildQueue, descGroups, suggestDesc, allocate, compare, statusSupported, stagePatch, returnNote,
  one, slList, norm } from '../core/udm_logic.js';
import { CONSIGNEE_DEPOT } from '../core/udm_consignees.js';
import { isForwarded, flattenIndent, stageOf, STAGES, cut } from '../core/udm_cases.js';

const SQL = "ALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_po_desc text;\nALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_consignee text;\nNOTIFY pgrst, 'reload schema';";
const SELECT = 'sanction_sub_item?select=sub_item_id,sub_item_name,consignee_depot,processing_depot,qty,status,state,total_value,remarks,udm_po_desc,udm_consignee,' +
  'sanction_line_item!inner(item_name,sanction_header!inner(plan_head)),' +
  'process_detail(process_id,process_stage,loa_po_number,loa_po_date,delivery_date,commissioning_date,ptc_date,crn_number,crn_date,' +
  'vendor_name,indent_date,tender_called_on,tender_opened_on),' +
  'bill_detail(bill_id,bill_number,bill_date,bill_amount,bill_description,co6_number,co6_date,co7_number,co7_date,payment_date,bill_status,remarks)';

let root, onMsg, S;
let indentData = null;                       // the last indent list pulled by the extension (survives a re-render)
const IF = { cons: '', status: '', q: '', show: 200 };  // Indents tab filters
const FF = { cons: '', stage: '', q: '', show: 100 };    // Forwarded tab filters
let caseData = null;                                     // what the extension read from the Case Tracker, by indent no.
let dbLines = new Map();                                 // saved lines (udm_indent_item), key "indent_no|item_sno"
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
  fire.disabled = !(ind || bills);
}

function fire() {
  if (!S.bot) {
    $('ub-msg').textContent = 'Bot extension not detected. Install or reload it, then refresh this page.';
    return send('ping');
  }
  const tasks = { indent: !!$('ub-t-ind').checked, bills: !!$('ub-t-bill').checked };
  const po = q => ({ po: q.po, date: q.date || '' });
  send('start', { pos: tasks.bills ? S.queue.map(po) : [], tasks, consignees: tasks.indent ? getCons() : [], casesAuto: tasks.indent && !!$('ub-t-case')?.checked });
  $('ub-msg').textContent = 'Daily Sequence started. Complete login and the DSC PIN in the IREPS tab.';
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
    if (cs) { parts.push(cs.done ? `Case history: ${cs.list.length - cs.errors.length} of ${cs.list.length} indent(s) read.` : `Case history: ${Math.min(cs.i + 1, cs.list.length)} of ${cs.list.length}${run.active ? '…' : ' (stopped)'}.`);
      if (cs.errors.length) parts.push(cs.errors.slice(0, 3).join('; ') + (cs.errors.length > 3 ? '…' : '')); }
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
  if (!S?.rows || !S.run) { box.innerHTML = ''; return; }
  let ask = '', quiet = 0, waiting = 0;
  const body = Object.fromEntries(PHASES.map(ph => [ph, '']));
  S.changes = [];
  for (const res of S.run.results.filter(r => !r.error)) {
    const q = S.queue.find(x => x.po === res.po);
    if (!q) continue;
    const groups = descGroups(res.records);
    const mapped = new Map(), loose = new Map();
    for (const row of q.rows) {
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
        `<button class="btn" data-act="mapdesc">Confirm description</button></fieldset>`;
    }
    for (const [k, rows] of mapped) {
      const g = groups.find(x => x.key === k);
      const { by, pending } = allocate(rows, g, CONSIGNEE_DEPOT);
      // 2. which Shell row does each UDM consignee belong to
      for (const c of pending) {
        ask += `<fieldset data-po="${esc(res.po)}" data-ck="${esc(c.ck)}" data-key="${esc(k)}"><legend>UDM consignee ${esc(c.code)} <small>· received ${c.received} · ${esc(g.desc.slice(0, 50))}</small></legend>` +
          rows.map(r => radio('c' + res.po + k + c.ck, r.sub_item_id, `${esc(r.consignee_depot)} · qty ${esc(r.qty)}`, r.sub_item_id === c.suggest)).join('') +
          `<button class="btn" data-act="assign">Confirm consignee</button></fieldset>`;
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
    `<table class="ub-t">${th}${body[ph]}</table><button class="btn" data-act="go" data-phase="${esc(ph)}">Propagate ${esc(ph)} cases</button></div>` : '').join('');
  box.innerHTML = (ask ? `<h3>Confirm once, remembered after that</h3>${ask}` : '') +
    (sections ? `<h2>Existing (Shell) → Updated (UDM)</h2>${sections}` : '') +
    (quiet ? `<p>${quiet} sub-item(s) already match UDM.</p>` : '') +
    (waiting ? `<p>${waiting} sub-item(s) have no UDM line for their consignee yet.</p>` : '') +
    (S.changes.length ? `<button class="btn" id="ub-go" data-act="go">Propagate all, in order (PO Issued → Item Delivered → CRN Generated → Bill Submitted)</button>` : '');
}

// ---------- Indents tab ----------
const dmyFmt = iso => (iso || '').split('-').reverse().join('-');
const money = n => (n === null || n === undefined || n === '') ? '' : Number(n).toLocaleString('en-IN');

function render_cons() {
  const box = $('ub-cons');
  if (!box) return;
  box.innerHTML = '<b>Consignees pulled from Non-Stock Demands</b> ' +
    (getCons().map(c => `<span class="ub-chip">${esc(c.code)} ${esc(c.label)} <button data-act="delcons" data-code="${esc(c.code)}" title="Remove">×</button></span>`).join('') || '<i>none</i>') +
    `<div class="ub-add"><input id="ub-c-code" placeholder="6-digit code" maxlength="6" size="10"> <input id="ub-c-label" placeholder="name (optional)" size="14"> <button class="btn" data-act="addcons">Add consignee</button></div>`;
}

function render_indent() {
  const box = $('ub-ind');
  if (!box) return;
  const d = indentData, all = d?.rows || [], rows = all.filter(r => !isForwarded(r));
  $('ub-ind-n').textContent = rows.length ? `(${rows.length})` : '';
  if (!all.length && !d?.per?.length) {
    box.innerHTML = '<p>No indent list yet. Tick "Indent list" on the Daily Sequence tab and fire it.</p>';
    return;
  }
  const status = new Map();
  rows.forEach(r => status.set(r.status, (status.get(r.status) || 0) + 1));
  const opt = (v, t, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
  const per = (d.per || []).map(x => `${esc(x.label || x.code)}: ${x.error ? `<span class="ub-warn">${esc(x.error)}</span>` : x.count}`).join(' · ');
  const cons = new Map();
  rows.forEach(r => cons.set(r.cons, r.cons_label || ''));
  box.innerHTML = `<p>Pulled ${d.at ? new Date(d.at).toLocaleString('en-IN') : ''} · ${per}<br><small>${all.length - rows.length} indent(s) "Demand Approved &amp; Forwarded" are in the Forwarded tab.</small></p>` +
    `<div class="ub-filters"><label>Consignee <select id="ub-f-cons">${opt('', 'All', IF.cons)}${[...cons].map(([c, l]) => opt(c, `${c} ${l}`, IF.cons)).join('')}</select></label> ` +
    `<label>Status <select id="ub-f-status">${opt('', 'All', IF.status)}${[...status].sort().map(([s, n]) => opt(s, `${s} (${n})`, IF.status)).join('')}</select></label> ` +
    `<label>Search <input id="ub-f-q" value="${esc(IF.q)}" placeholder="indent no, item"></label></div><div id="ub-ind-table"></div>`;
  render_indent_rows();
}

const byDateDesc = (a, b) => String(b.demand_date).localeCompare(String(a.demand_date)) || String(b.demand_no).localeCompare(String(a.demand_no));

function render_indent_rows() {
  const box = $('ub-ind-table');
  if (!box || !indentData) return;
  const q = IF.q.trim().toLowerCase();
  const list = indentData.rows.filter(r => !isForwarded(r) && (!IF.cons || r.cons === IF.cons) && (!IF.status || r.status === IF.status) &&
    (!q || [r.demand_no, r.item, r.pl].join(' ').toLowerCase().includes(q))).sort(byDateDesc);
  const shown = list.slice(0, IF.show);
  box.innerHTML = `<p>${list.length} indent(s)</p>` + (shown.length ?
    `<table class="ub-t"><tr><th>Sl No.</th><th>Indent No.</th><th>Indent Date</th><th>Item Details</th><th>Total Cost ₹</th><th>Status</th></tr>` +
    shown.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.demand_no)}</td><td>${esc(dmyFmt(r.demand_date))}</td><td>${esc(cut(r.item, 75))}</td>` +
      `<td style="text-align:right">${esc(money(r.value))}</td><td title="${esc(r.status_full || '')}">${esc(r.status)}</td></tr>`).join('') + '</table>' : '') +
    (list.length > shown.length ? `<button class="btn" data-act="more">Show more (${list.length - shown.length} left)</button>` : '');
}

// ---------- Forwarded tab: indents "Demand Approved & Forwarded", followed through the Case Tracker ----------
const fwdIndents = () => (indentData?.rows || []).filter(isForwarded);
const fetchedAtOf = no => {
  const r = caseData?.items?.[no];
  if (r && !r.error) return r.fetched_at;
  for (const l of dbLines.values()) if (l.indent_no === no && l.fetched_at) return new Date(l.fetched_at).getTime();
  return 0;
};
// lines for the table: a fresh read wins, then the saved lines, then a placeholder from the indent list
function fwdLines() {
  const out = [];
  for (const ind of fwdIndents()) {
    const rec = caseData?.items?.[ind.demand_no];
    if (rec && !rec.error) { out.push(...flattenIndent(ind, rec).map(l => ({ ...l, _fresh: true }))); continue; }
    const saved = [...dbLines.values()].filter(l => l.indent_no === ind.demand_no);
    if (saved.length) { out.push(...saved); continue; }
    out.push(...flattenIndent(ind, rec));
  }
  return out;
}
// indents the next fetch would read: never read, or read over a day ago and no purchase order yet
function pendingCases(all) {
  const lines = fwdLines(), now = Date.now();
  return fwdIndents().map(r => r.demand_no).filter(no => {
    if (all) return true;
    const t = fetchedAtOf(no);
    return !t || (now - t > 864e5 && !lines.some(l => l.indent_no === no && l.po_no));
  });
}
const unsaved = () => Object.entries(caseData?.items || {}).filter(([no, r]) => !r.error && savedAt.get(no) !== r.fetched_at).map(([no]) => no);

async function loadDb() {
  dbState = 'loading';
  try {
    let got = [], batch;
    do {
      batch = await nxFetch(`udm_indent_item?select=*&order=indent_no.asc,item_sno.asc&offset=${got.length}&limit=1000`);
      got = got.concat(batch || []);
    } while (batch?.length === 1000);
    dbLines = new Map(got.map(l => [`${l.indent_no}|${l.item_sno}`, l]));
    got.forEach(l => { if (l.fetched_at) savedAt.set(l.indent_no, new Date(l.fetched_at).getTime()); });
    dbState = 'ok';
  } catch (e) {
    dbState = /42P01|does not exist|PGRST205|schema cache/i.test(String(e.message)) ? 'missing' : 'error';
  }
  render_forwarded();
}

async function saveDb() {
  const nos = unsaved();
  if (!nos.length) return;
  const byNo = new Map(fwdIndents().map(r => [r.demand_no, r]));
  const rows = nos.flatMap(no => byNo.has(no) ? flattenIndent(byNo.get(no), caseData.items[no]) : []);
  try {
    for (let i = 0; i < rows.length; i += 100)
      await nxFetch('udm_indent_item?on_conflict=indent_no,item_sno', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: rows.slice(i, i + 100).map(r => ({ ...r, updated_at: new Date().toISOString() })) });
    // indents that now have real item lines: drop the old "not read yet" line (item_sno 0)
    const real = [...new Set(rows.filter(r => r.item_sno > 0).map(r => r.indent_no))];
    for (let i = 0; i < real.length; i += 50)
      await nxFetch(`udm_indent_item?item_sno=eq.0&indent_no=in.(${real.slice(i, i + 50).join(',')})`, { method: 'DELETE', prefer: 'return=minimal' });
    real.forEach(no => dbLines.delete(`${no}|0`));
    nos.forEach(no => { savedAt.set(no, caseData.items[no].fetched_at); });
    showToast(`Saved ${rows.length} line(s) of ${nos.length} indent(s)`, 'success');
    dbState = 'ok';
    rows.forEach(r => dbLines.set(`${r.indent_no}|${r.item_sno}`, r));
  } catch (e) {
    dbState = /42P01|does not exist|PGRST205|schema cache/i.test(String(e.message)) ? 'missing' : dbState;
    showToast('Could not save: ' + e.message, 'error');
  }
  render_forwarded();
}

function startCases(list) {
  if (!list.length) return showToast('Nothing to fetch', 'error');
  if (!S?.bot) { $('ub-msg').textContent = 'Bot extension not detected. Install or reload it, then refresh this page.'; return send('ping'); }
  send('start', { pos: [], tasks: { indent: false, bills: false, cases: true }, consignees: [], cases: list });
  $('ub-msg').textContent = `Case history started for ${list.length} indent(s). Complete login and the DSC PIN in the IREPS tab.`;
}

function render_forwarded() {
  const box = $('ub-fwd');
  if (!box) return;
  const all = fwdIndents();
  $('ub-fwd-n').textContent = all.length ? `(${all.length})` : '';
  if (!all.length) { box.innerHTML = '<p>No forwarded indents yet. Pull the indent list first (Daily Sequence tab).</p>'; return; }
  const lines = fwdLines();
  const pend = pendingCases(false).length, un = unsaved().length;
  const errs = new Map();
  lines.forEach(l => l.fetch_error && errs.set(l.fetch_error, (errs.get(l.fetch_error) || 0) + 1));
  const errNote = errs.size ? `<p class="ub-warn">Case history errors: ${[...errs].slice(0, 3).map(([m, n]) => `${esc(String(m).slice(0, 200))} (${n})`).join(' | ')}</p>` : '';
  const hint = errNote + (dbState === 'missing' ? `<p class="ub-warn">The saving table does not exist yet. Run <code>sql/udm_indent.sql</code> in Supabase, then press Reload.</p>`
    : dbState === 'error' ? '<p class="ub-warn">Could not read saved lines from the database.</p>' : dbState === 'loading' ? '<p>Reading saved lines…</p>' : '');
  const cons = new Map();
  lines.forEach(l => cons.set(l.consignee_code, l.consignee_name || ''));
  const opt = (v, t, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
  box.innerHTML = `<div class="ub-bar"><button class="btn" data-act="fetchcases">Fetch case history (${pend} new / not updated today)</button> ` +
    `<button class="btn" data-act="fetchall">Refresh all (${all.length})</button> <button class="btn" data-act="savecases" ${un ? '' : 'disabled'}>Save to database (${un})</button> ` +
    `<button class="btn" data-act="reloaddb">Reload saved</button></div>${hint}<div id="ub-fwd-prog"></div>` +
    `<div class="ub-filters"><label>Consignee <select id="ub-g-cons">${opt('', 'All', FF.cons)}${[...cons].filter(([c]) => c).map(([c, l]) => opt(c, `${c} ${l.split(',')[0]}`, FF.cons)).join('')}</select></label> ` +
    `<label>Stage <select id="ub-g-stage">${opt('', 'All', FF.stage)}${STAGES.map(s => opt(s, `${s} (${lines.filter(l => stageOf(l) === s).length})`, FF.stage)).join('')}</select></label> ` +
    `<label>Search <input id="ub-g-q" value="${esc(FF.q)}" placeholder="indent, item, case, tender, PO, firm"></label></div><div id="ub-fwd-table"></div>`;
  render_forwarded_rows();
}

function render_forwarded_rows() {
  const box = $('ub-fwd-table');
  if (!box) return;
  const q = FF.q.trim().toLowerCase();
  const list = fwdLines().filter(l => (!FF.cons || l.consignee_code === FF.cons) && (!FF.stage || stageOf(l) === FF.stage) &&
    (!q || [l.indent_no, l.description, l.pl_code, l.case_no, l.tender_no, l.po_no, l.po_firm, l.proposal_no].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => String(b.indent_date).localeCompare(String(a.indent_date)) || String(a.indent_no).localeCompare(String(b.indent_no)) || a.item_sno - b.item_sno);
  const shown = list.slice(0, FF.show);
  const d = x => x ? dmyFmt(String(x).slice(0, 10)) : '';
  const cell = (...parts) => parts.filter(Boolean).map(esc).join('<br>');
  box.innerHTML = `<p>${list.length} item line(s)</p>` + (shown.length ?
    `<table class="ub-t"><tr><th>Indent / Item</th><th>Item</th><th>Qty</th><th>Value ₹</th><th>Case</th><th>Proposal</th><th>Tender</th><th>Purchase Order</th><th>Stage</th></tr>` +
    shown.map(l => `<tr><td>${cell(l.indent_no + (l.item_sno ? ' / ' + l.item_sno : ''), d(l.indent_date), l.consignee_name)}</td>` +
      `<td><small>${esc(l.pl_code)}</small> ${esc(cut(l.description, 75))}</td><td>${esc(l.qty_text)}${l.covered_qty_text ? `<br><small>covered ${esc(l.covered_qty_text)}</small>` : ''}</td>` +
      `<td style="text-align:right">${esc(money(l.value))}</td><td>${cell(l.case_no, l.purchase_unit)}</td>` +
      `<td>${cell(l.proposal_no, d(l.proposal_date) && 'on ' + d(l.proposal_date), l.proposal_mode, l.proposal_approved_on && 'approved ' + d(l.proposal_approved_on))}</td>` +
      `<td>${cell(l.tender_no, l.tender_closing_date && 'closes ' + d(l.tender_closing_date), l.tender_decision)}</td>` +
      `<td>${cell(l.po_no, l.po_date && 'dt. ' + d(l.po_date), l.po_firm, l.po_value && '₹' + money(l.po_value), l.po_count > 1 && !l.po_sr_no && `${l.po_count} PO lines in case (line for this item not pinned)`, l.po_delivery_period && 'DP ' + l.po_delivery_period, l.po_status)}</td>` +
      `<td title="${esc(l.fetch_error || '')}">${esc(stageOf(l))}${l.fetch_error ? `<br><small class="ub-warn">${esc(String(l.fetch_error).slice(0, 160))}</small>` : ''}</td></tr>` +
      (l.case_json && (l.case_json.pos?.length > 1 || l.case_json.proposals?.length > 1 || l.case_json.tenders?.length > 1 || l.case_json.mas?.length)
        ? `<tr class="ub-sub"><td colspan="9"><small>${esc(caseSummary(l.case_json))}</small></td></tr>` : '')).join('') + '</table>' : '') +
    (list.length > shown.length ? `<button class="btn" data-act="morefwd">Show more (${list.length - shown.length} left)</button>` : '');
}
// everything in the case, one line each, for cases with several proposals / tenders / POs
function caseSummary(c) {
  const d = x => x ? dmyFmt(x) : '';
  return [...(c.proposals || []).map(x => `Proposal ${x.no} ${d(x.date)} ${x.mode} ₹${money(x.value)}`),
    ...(c.tenders || []).map(x => `Tender ${x.no} closes ${d(x.closing_date)} ${x.type} ${x.decision}`),
    ...(c.pos || []).map(x => `PO ${x.no} dt. ${d(x.date)} sr ${x.sr_no} ${x.consignee} ${x.firm} ₹${money(x.value)} ${x.status}`),
    ...(c.mas || []).map(x => `MA ${x.ma_no} ${d(x.ma_date)} on PO ${x.po_no}: ${x.description} ${x.from} → ${x.to}`)].join('  ·  ');
}

function showTab(name) {
  $('ub-tab-seq').style.display = name === 'seq' ? '' : 'none';
  $('ub-tab-ind').style.display = name === 'ind' ? '' : 'none';
  $('ub-tab-fwd').style.display = name === 'fwd' ? '' : 'none';
  if (name === 'fwd' && dbState === 'idle') loadDb();
  root.querySelectorAll('[data-act=tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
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
  if (!confirm(`Write ${picked.length} change(s) to the database?`)) return;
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
      .ub-wrap{padding:20px;height:100%;overflow:auto;box-sizing:border-box;font-family:var(--font-body);color:var(--text-primary);}
      .ub-title{font-family:var(--font-display);font-weight:700;font-size:20px;letter-spacing:2px;color:var(--accent-cyan);}
      .ub-t{border-collapse:collapse;margin-top:12px;font-size:12px;} .ub-t td,.ub-t th{border:1px solid var(--border);padding:5px 10px;text-align:left;}
      .ub-head td{background:var(--bg-card);font-weight:600;} .ub-warn{color:var(--accent-gold);}
      .ub-wrap fieldset{border:1px solid var(--border);margin:8px 0;padding:8px 12px;font-size:12px;} .ub-wrap fieldset label{display:block;margin:3px 0;}
      .ub-tabs{margin:8px 0;} .ub-tab.on{outline:2px solid var(--accent-cyan);} .ub-tasks label{display:block;font-size:12px;margin:4px 0;}
      .ub-chip{display:inline-block;border:1px solid var(--border);border-radius:10px;padding:2px 8px;margin:2px 4px;font-size:12px;} .ub-chip button{background:none;border:0;color:var(--accent-gold);cursor:pointer;}
      .ub-add,.ub-filters{margin:10px 0;font-size:12px;} .ub-filters label{margin-right:14px;}
      .ub-wrap .btn{margin:10px 8px 0 0;} #ub-log{font:11px monospace;margin-top:12px;} #ub-msg{margin:10px 0;font-size:13px;}
    </style>
    <div class="ub-wrap">
      <div class="ub-title">UDM-BOT</div>
      <div id="ub-msg"></div>
      <div class="ub-tabs"><button class="btn ub-tab on" data-act="tab" data-tab="seq">Daily Sequence</button>
        <button class="btn ub-tab" data-act="tab" data-tab="ind">Indents <span id="ub-ind-n"></span></button>
        <button class="btn ub-tab" data-act="tab" data-tab="fwd">Forwarded <span id="ub-fwd-n"></span></button></div>
      <div id="ub-tab-seq">
        <div class="ub-tasks"><label><input type="checkbox" id="ub-t-ind" checked> Indent list (Non-Stock Demands, last 180 days)</label>
          <label><input type="checkbox" id="ub-t-bill" checked> Bill status of the POs below</label>
          <label><input type="checkbox" id="ub-t-case" checked> Case history of forwarded indents (needs the indent list)</label></div>
        <button class="btn" id="ub-fire" data-act="fire" disabled>▶ Daily Sequence</button>
        <button class="btn" id="ub-stop" data-act="stop" style="display:none">Stop</button>
        <div id="ub-queue">Loading queue…</div><div id="ub-matrix"></div><div id="ub-log"></div>
      </div>
      <div id="ub-tab-ind" style="display:none"><div id="ub-cons"></div><div id="ub-ind"></div></div>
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
    else if (act === 'savecases') saveDb();
    else if (act === 'reloaddb') loadDb();
  });

  const wrap = root.querySelector('.ub-wrap');
  wrap.addEventListener('change', e => {
    if (e.target.id === 'ub-f-cons') { IF.cons = e.target.value; IF.show = 200; render_indent_rows(); }
    else if (e.target.id === 'ub-f-status') { IF.status = e.target.value; IF.show = 200; render_indent_rows(); }
    else if (e.target.id === 'ub-g-cons') { FF.cons = e.target.value; FF.show = 100; render_forwarded_rows(); }
    else if (e.target.id === 'ub-g-stage') { FF.stage = e.target.value; FF.show = 100; render_forwarded_rows(); }
    else if (e.target.id === 'ub-t-ind' || e.target.id === 'ub-t-bill') updateFire();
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
    if (e.data.udmBotReply === 'cases') { caseData = e.data.cases; render_forwarded(); }
  };
  window.addEventListener('message', onMsg);
  await loadQueue();
  send('ping');
}

export function destroy(container) {
  window.removeEventListener('message', onMsg);
  container.innerHTML = '';
}

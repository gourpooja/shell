// ================================================================
// pages/udm_bot.js  —  UDM-BOT
// Daily Sequence: queue sub-items -> bot extension reads UDM by PO
// -> map PO lines -> review Shell vs UDM -> Propagate accepted rows.
// ================================================================
import { nxFetch, showToast, getActiveSession, renderAuthGate } from '../core/services.js';
import { QUEUE_STATUSES, PHASES, REJECTED_STAGE, buildQueue, descGroups, suggestDesc, allocate, compare, statusSupported, stagePatch, returnNote,
  one, slList, norm } from '../core/udm_logic.js';
import { CONSIGNEE_DEPOT } from '../core/udm_consignees.js';

const SQL = "ALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_po_desc text;\nALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_consignee text;\nNOTIFY pgrst, 'reload schema';";
const SELECT = 'sanction_sub_item?select=sub_item_id,sub_item_name,consignee_depot,processing_depot,qty,status,state,total_value,remarks,udm_po_desc,udm_consignee,' +
  'sanction_line_item!inner(item_name,sanction_header!inner(plan_head)),' +
  'process_detail(process_id,process_stage,loa_po_number,loa_po_date,delivery_date,commissioning_date,ptc_date,crn_number,crn_date,' +
  'vendor_name,indent_date,tender_called_on,tender_opened_on),' +
  'bill_detail(bill_id,bill_number,bill_date,bill_amount,bill_description,co6_number,co6_date,co7_number,co7_date,payment_date,bill_status,remarks)';

let root, onMsg, S;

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
  $('ub-fire').disabled = !S.queue.length;
  render_matrix();
}

function fire() {
  if (!S.bot) {
    $('ub-msg').textContent = 'Bot extension not detected. Install or reload it, then refresh this page.';
    return send('ping');
  }
  const po = q => ({ po: q.po, date: q.date || '' });
  send('start', { pos: S.queue.map(po) });
  $('ub-msg').textContent = 'Daily Sequence started. Complete login and the DSC PIN in the IREPS tab.';
}

function onRun(run) {
  if (!S || !$('ub-stop')) return;
  S.run = run;
  const done = run?.results || [];
  $('ub-stop').style.display = run?.active ? '' : 'none';
  if (run) {
    const failed = done.filter(r => r.error);
    $('ub-msg').textContent = (run.active ? `Checking UDM: ${done.length} of ${run.pos.length} PO(s) done.`
      : `UDM check of ${new Date(run.at).toLocaleString('en-IN')}: ${done.length} of ${run.pos.length} PO(s) read.`) +
      failed.map(f => ` | ${f.po}: ${f.error}`).join('');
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
      .ub-wrap .btn{margin:10px 8px 0 0;} #ub-log{font:11px monospace;margin-top:12px;} #ub-msg{margin:10px 0;font-size:13px;}
    </style>
    <div class="ub-wrap">
      <div class="ub-title">UDM-BOT</div>
      <button class="btn" id="ub-fire" data-act="fire" disabled>▶ Daily Sequence</button>
      <button class="btn" id="ub-stop" data-act="stop" style="display:none">Stop</button>
      <div id="ub-msg"></div><div id="ub-queue">Loading queue…</div><div id="ub-matrix"></div><div id="ub-log"></div>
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
  });

  if (onMsg) window.removeEventListener('message', onMsg);
  onMsg = e => {
    if (e.source !== window || e.data?.udmBotReply === undefined) return;
    S.bot = true;
    if (e.data.udmBotReply === 'run') onRun(e.data.run);
  };
  window.addEventListener('message', onMsg);
  await loadQueue();
  send('ping');
}

export function destroy(container) {
  window.removeEventListener('message', onMsg);
  container.innerHTML = '';
}

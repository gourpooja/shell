// UDM-BOT rules: no DOM and no network, so they can be tested on their own.

// the order the sequence is worked in
export const PHASES = ['PO/LOA Issued', 'Item Delivered', 'CRN Generated', 'Bill Submitted'];
export const REJECTED_STAGE = 'Bills Rejected';
export const QUEUE_STATUSES = ['Bill Submitted', 'CRN Generated', 'Item Delivered', 'PO/LOA Issued'];
const RANK = ['PO/LOA Issued', 'Item Delivered', 'CRN Generated', 'Bill Submitted', 'Bill Passed'];


const LABEL = {
  loa_po_date: 'LOA/PO Date', delivery_due_on: 'Delivery due on', delivery_date: 'Delivery Date', crn_number: 'CRN No', crn_date: 'CRN Date',
  vendor_name: 'Vendor', bill_number: 'Bill No', bill_date: 'Bill Date', bill_amount: 'Bill Amount',
  co6_number: 'CO6 No', co6_date: 'CO6 Date', co7_number: 'CO7 No', co7_date: 'CO7 Date', payment_date: 'Payment Date', bill_description: 'Description',
};

const blank = v => v === null || v === undefined || String(v).trim() === '' || String(v).trim() === '—';
const key = v => String(v ?? '').replace(/\s+/g, '').toUpperCase();
const same = (a, b) => (typeof b === 'number' ? Math.abs(parseFloat(a) - b) < 0.01 : key(a) === key(b));
const latest = list => list.filter(Boolean).sort().pop() || '';
export const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const consKey = c => (String(c || '').match(/\d{6}/) || [''])[0];
export const one = x => (Array.isArray(x) ? x[0] : x) || {};
export const slList = s => String(s || '').split(',').map(v => v.trim()).filter(Boolean);
export const poOf = row => String(one(row.process_detail).loa_po_number || '').trim();

export function buildQueue(rows) {
  const byPo = new Map(), noPo = [];
  const ordered = [...rows].sort((a, b) => QUEUE_STATUSES.indexOf(a.status) - QUEUE_STATUSES.indexOf(b.status));
  for (const r of ordered) {
    const po = poOf(r);
    if (!po) { noPo.push(r); continue; }
    if (!byPo.has(po)) byPo.set(po, { po, date: one(r.process_detail).loa_po_date || '', rows: [] });
    const q = byPo.get(po), d = one(r.process_detail).loa_po_date || '';
    if (d && (!q.date || d < q.date)) q.date = d;
    q.rows.push(r);
  }
  return { queue: [...byPo.values()], noPo };
}

// a receipt with two bills appears twice, so count each receipt number once
function sumReceipts(records, test) {
  const seen = new Map();
  for (const r of records) if (r.dno && test(r)) seen.set(r.sl + '|' + r.dno, Number(r.qty) || 0);
  return [...seen.values()].reduce((a, b) => a + b, 0);
}

// PO Sl numbers move, so lines are grouped by item description; inside a group, by consignee
export function descGroups(records) {
  const groups = new Map();
  for (const r of records) {
    if (!r.desc) continue;
    const k = norm(r.desc);
    if (!groups.has(k)) groups.set(k, { key: k, desc: r.desc, records: [], consignees: new Map() });
    const g = groups.get(k);
    g.records.push(r);
    const ck = consKey(r.code) || r.code || '?';
    if (!g.consignees.has(ck)) g.consignees.set(ck, { ck, code: r.code, records: [] });
    g.consignees.get(ck).records.push(r);
  }
  for (const g of groups.values()) for (const c of g.consignees.values()) c.received = sumReceipts(c.records, () => true);
  return [...groups.values()];
}

// suggest a description for a Shell row; the person still confirms it
export function suggestDesc(row, groups) {
  if (groups.length === 1) return groups[0].key;
  const words = s => new Set(String(s || '').toLowerCase().match(/[a-z]{3,}|\d+\/\d+|\d+/g) || []);
  const mine = words(row.sub_item_name + ' ' + (row.sanction_line_item?.item_name || ''));
  const scored = groups.map(g => ({ k: g.key, n: [...words(g.desc)].filter(w => mine.has(w)).length })).sort((a, b) => b.n - a.n);
  return scored[0]?.n > 0 && scored[0].n > (scored[1]?.n ?? -1) ? scored[0].k : '';
}

// Share one description's UDM consignee lines out to the Shell rows that carry it.
// Automatic only when the consignee is saved on a row or listed in udm_consignees.js; otherwise returned as pending.
export function allocate(rows, group, depotOf = {}) {
  const by = new Map(rows.map(r => [r.sub_item_id, { records: [], share: null }]));
  const pending = [];
  for (const c of group.consignees.values()) {
    let hit = rows.filter(r => slList(r.udm_consignee).includes(c.ck));
    if (!hit.length && depotOf[c.ck]) {
      const names = [].concat(depotOf[c.ck]).map(key);  // any one of the names matches
      hit = rows.filter(r => names.includes(key(r.consignee_depot)));
    }
    if (!hit.length) {
      const named = rows.filter(r => r.consignee_depot && key(c.code).includes(key(r.consignee_depot)));
      const sized = rows.filter(r => Number(r.qty) === c.received);
      pending.push({ ...c, suggest: (named.length === 1 ? named[0] : sized.length === 1 ? sized[0] : null)?.sub_item_id ?? null });
      continue;
    }
    if (hit.length === 1) { by.get(hit[0].sub_item_id).records.push(...c.records); continue; }
    // several Shell rows share this consignee: hand out the received quantity in order
    let left = c.received;
    for (const r of [...hit].sort((a, b) => String(a.sub_item_id).localeCompare(String(b.sub_item_id), undefined, { numeric: true }))) {
      const take = Math.min(left, Number(r.qty) || 0);
      const e = by.get(r.sub_item_id);
      e.records.push(...c.records);
      e.share = (e.share || 0) + take;
      left -= take;
    }
  }
  return { by, pending };
}

const dmy = s => { const m = /(?<![\d-])(\d\d)[-\/](\d\d)[-\/](\d{4})(?!\d)/.exec(s || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
// DMTR gives Delivery Date; RO gives CRN No and CRN Date. One unlabelled number and date does both.
export function receiptFields(r) {
  const out = { dmtr: null, ro: null };
  for (const m of String(r.raw || '').matchAll(/\b(DMTR|RO)\b\s*[:\-]?\s*(.+?)\s*((?<![\d-])\d\d[-\/]\d\d[-\/]\d{4}(?!\d))/gi))
    out[m[1].toLowerCase()] = { no: m[2].trim(), date: dmy(m[3]) };
  if (out.dmtr || out.ro) return out;
  const both = { no: r.dno, date: r.ddt };
  return { dmtr: both, ro: both };
}

function dateProblem(values, today) {
  const chain = ['loa_po_date', 'delivery_date', 'commissioning_date', 'ptc_date', 'crn_date', 'co6_date', 'co7_date'];
  let prev = null;
  for (const f of chain) {
    const v = values[f];
    if (!v) continue;
    if (v > today) return `${LABEL[f] || f} is in the future`;
    if (prev && v < values[prev]) return `${LABEL[f] || f} would be before ${LABEL[prev] || prev}`;
    prev = f;
  }
  return '';
}

// A bill the accounts office sent back ("Bill Returned in IPAS"): no CO7 and no payment, with a reason or the banner
export const isReturned = r => r.bno !== undefined && !r.c7d && !r.pdt && (!!r.reason || /returned/i.test(r.ipas || ''));
const live = r => r.bno !== undefined && !isReturned(r);

// UDM bills for the mapped lines, one per vendor bill + CO6 number
export function udmBills(records) {
  const bills = new Map();
  for (const r of records) {
    if (r.bno === undefined) continue;
    const id = key(r.bno) + '|' + key(r.c6);
    const b = bills.get(id) || { bill_number: r.bno, bill_date: r.bdt, bill_amount: 0, co6_number: r.c6,
      co6_date: r.c6d, co7_number: r.c7, co7_date: r.c7d, payment_date: r.pdt || r.c7d,
      returned: isReturned(r), reason: String(r.reason || '').trim(), return_date: r.rdt || '' };
    b.bill_amount = Math.round((b.bill_amount + (Number(r.amt) || 0)) * 100) / 100;
    bills.set(id, b);
  }
  return [...bills.values()].sort((x, y) => String(x.co6_date).localeCompare(String(y.co6_date)));
}

// the return reason goes into the bill's remarks between double square brackets
export const returnNote = u => `[[${u.reason || 'Bill returned in IPAS'}]]` + (u.return_date ? ` (returned ${u.return_date.split('-').reverse().join('-')})` : '');
const hasNote = (remarks, u) => String(remarks || '').includes(`[[${u.reason || 'Bill returned in IPAS'}]]`);

// Compare one sub-item with its PO lines. Returns { changes, notes }.
export function compare(row, records, today, opts = {}) {
  const p = one(row.process_detail);
  const qty = Number(row.qty) || 0;
  const changes = [], notes = [];
  const add = c => changes.push({ sub_item_id: row.sub_item_id, ...c });
  const full = n => qty > 0 && n >= qty - 1e-6;
  // sub-item remarks: [[...]] notes, never written twice
  const total = Number(row.total_value) || 0;
  const isFinal = amt => total > 0 && Math.abs(amt - total) <= 0.1 * total;  // within 10% of the sub-item value
  const money = n => (Math.round(n * 100) / 100).toFixed(2);
  // Sub-item remarks keep ONE [[...]] note: a new one replaces the old one. The latest event wins; a passed bill beats a returned one.
  let wanted = null;
  const remark = (text, strong) => { if (!wanted || strong || !wanted.strong) wanted = { text, strong: !!strong }; };
  const passedNote = (amt, desc) => `[[Rs${money(amt)} #${desc || ''}# Bill Passed]]`;
  const reasonNote = u => `[[${String(u.reason || 'Bill returned in IPAS').replace(/[\[\]]/g, '')}]]`;
  const passed = u => !u.returned && !blank(u.co7_number) && !blank(u.co7_date);

  records.filter(r => r.status === 'Could not read').forEach(r => notes.push(`PO Sl ${r.sl}: ${r.action}`));

  const proc = (field, value, extra = {}) => {
    if (blank(value) || same(p[field], value)) return;
    const conflict = !blank(p[field]);
    const warn = field.endsWith('_date') ? dateProblem({ ...p, [field]: value }, today) : '';
    add({ kind: 'proc', field, label: LABEL[field], from: p[field] || '', to: value,
      tick: !conflict && !warn && extra.tick !== false, note: warn || (conflict ? 'differs from Shell' : extra.note || '') });
  };

  const poDate = records.find(r => r.poDate)?.poDate;
  proc('loa_po_date', poDate);
  proc('vendor_name', records.find(r => r.vendor)?.vendor);

  const received = opts.share ?? sumReceipts(records, () => true);
  if (full(received)) {
    const last = records.filter(r => r.dno).sort((a, b) => String(a.ddt).localeCompare(String(b.ddt))).pop();
    const f = receiptFields(last);
    if (f.dmtr) proc('delivery_date', f.dmtr.date);
    if (f.ro) { proc('crn_number', f.ro.no); proc('crn_date', f.ro.date); }
  } else if (received > 0) notes.push(`Part supply: received ${received} of ${qty}. Delivery/CRN fields and status are left as they are.`);

  // Bills. Shell keeps every submission: a returned one becomes a Rejected row (reason in remarks), the
  // resubmission is a new row, and that row is filled in when the bill is finally passed.
  const allBills = row.bill_detail || [];
  const liveBills = allBills.filter(b => b.bill_status !== 'Rejected');
  const shared = opts.share !== undefined && opts.share !== null;
  const bills = shared ? [] : udmBills(records);
  if (shared) notes.push('Consignee shared by several Shell rows: bills are not proposed here.');
  const claimed = new Set(), hitOf = new Map();
  const sameCo6 = (b, u) => !blank(u.co6_number) && same(b.co6_number, u.co6_number);
  for (const u of bills) {  // first: Shell bills with the same CO6 number (rejected ones too)
    const h = allBills.find(b => !claimed.has(b) && sameCo6(b, u));
    if (h) { claimed.add(h); hitOf.set(u, h); }
  }
  // a Shell bill entered without a CO6 number belongs to the latest submission of that bill number
  for (const b of liveBills.filter(b => !claimed.has(b) && blank(b.co6_number) && !blank(b.bill_number))) {
    const cand = bills.filter(u => !hitOf.has(u) && same(b.bill_number, u.bill_number));
    const u = cand.filter(x => !x.returned).pop() || cand.pop();
    if (u) { claimed.add(b); hitOf.set(u, b); }
  }
  const strangers = liveBills.filter(b => !claimed.has(b)).length;  // Shell bills UDM does not show
  for (const u of bills) {
    const hit = hitOf.get(u);
    const dates = { loa_po_date: p.loa_po_date, co6_date: u.co6_date, co7_date: u.co7_date };
    if (!hit) {
      if (!(u.bill_amount > 0)) continue;
      const warn = dateProblem(dates, today);
      const orphan = !u.returned && strangers > 0;
      const fin = passed(u) && isFinal(u.bill_amount);
      if (fin) u.bill_description = 'Final';
      if (u.returned) remark(reasonNote(u));
      else if (passed(u)) remark(passedNote(u.bill_amount, u.bill_description), true);
      add({ kind: 'newbill', bill: u, label: (u.returned ? 'Returned bill ' : 'New bill ') + u.bill_number,
        from: orphan ? `${strangers} other bill(s) in Shell` : '',
        to: (u.returned ? 'Rejected: ' + returnNote(u) + ' · ' : '') + `₹${u.bill_amount}` + (u.co6_number ? `, CO6 ${u.co6_number} ${u.co6_date}` : '') +
          (u.co7_number ? `, CO7 ${u.co7_number} ${u.co7_date}` : '') + (fin ? ', description Final' : ''),
        tick: !orphan && !warn, note: warn || (orphan ? 'check it is not already entered' : '') });
      continue;
    }
    if (hit.bill_status === 'Rejected') {  // Shell does not edit a rejected bill; only the reason may be missing
      if (u.returned && !hasNote(hit.remarks, u))
        add({ kind: 'reason', bill_id: hit.bill_id, bill: u, label: `Return reason (bill ${u.bill_number})`, from: hit.remarks || '', to: returnNote(u), tick: true, note: '' });
      if (u.returned) remark(reasonNote(u));
      continue;
    }
    if (u.returned) {
      add({ kind: 'reject', bill_id: hit.bill_id, bill: u, label: `Bill ${u.bill_number} CO6 ${u.co6_number}`, from: hit.bill_status || 'Pending',
        to: 'Rejected ' + returnNote(u), tick: true, note: 'returned in IPAS' });
      remark(reasonNote(u));
      continue;
    }
    for (const f of ['bill_number', 'bill_date', 'bill_amount', 'co6_number', 'co6_date', 'co7_number', 'co7_date', 'payment_date']) {
      if (blank(u[f]) || same(hit[f], u[f])) continue;
      add({ kind: 'bill', bill_id: hit.bill_id, field: f, label: `${LABEL[f]} (bill ${u.bill_number})`,
        from: hit[f] ?? '', to: u[f], tick: blank(hit[f]), note: blank(hit[f]) ? '' : 'differs from Shell' });
    }
    if (passed(u) && (blank(hit.co7_number) || blank(hit.co7_date))) {  // Shell says pending, UDM says passed
      const fin = isFinal(u.bill_amount);
      if (fin && !/final/i.test(hit.bill_description || ''))
        add({ kind: 'bill', bill_id: hit.bill_id, field: 'bill_description', label: `Description (bill ${u.bill_number})`,
          from: hit.bill_description ?? '', to: 'Final', tick: blank(hit.bill_description), note: `amount within 10% of sub-item value ${money(total)}` });
      remark(passedNote(u.bill_amount, fin ? 'Final' : hit.bill_description), true);
    }
  }

  if (wanted && !String(row.remarks || '').includes(wanted.text)) {
    const old = String(row.remarks || '').match(/\[\[[\s\S]*?\]\]/);
    add({ kind: 'remark', label: 'Remarks', from: row.remarks || '', to: wanted.text, tick: true, note: old ? `replaces ${old[0].slice(0, 60)}` : '' });
  }

  // status moves forward only when the whole quantity has reached that point
  const billed = sumReceipts(records, live);
  const co6 = sumReceipts(records, r => live(r) && !!r.c6d);
  const co7 = sumReceipts(records, r => live(r) && !!r.c7d);
  let target = full(co7) ? 'Bill Passed' : full(co6) && full(billed) ? 'Bill Submitted' : '';
  if (!target && full(received)) {
    const last = records.filter(r => r.dno).sort((x, y) => String(x.ddt).localeCompare(String(y.ddt))).pop();
    target = receiptFields(last).ro ? 'CRN Generated' : 'Item Delivered';  // no RO number: delivered, no CRN yet
  }
  if (records.some(isReturned) && !records.some(live)) notes.push('Every bill was returned in IPAS; Shell status is not moved back.');
  const stage = String(p.process_stage || '').trim().toLowerCase();
  if (target && RANK.indexOf(target) > RANK.indexOf(row.status)) {
    if (stage === 'on hold' || stage === 'dropped') notes.push(`Status not changed: stage is ${p.process_stage}.`);
    else add({ kind: 'status', label: 'Status', from: row.status, to: target, tick: true, note: '' });
  }

  // A bill returned in IPAS puts the item in the stage "Bills Rejected"; a resubmitted bill takes it out again.
  if (!shared) {
    const REJ = 'Bills Rejected', cur = String(p.process_stage || '');
    const moving = target && RANK.indexOf(target) > RANK.indexOf(row.status) && stage !== 'on hold' && stage !== 'dropped';
    if (stage === 'on hold' || stage === 'dropped') { /* stage is left alone */ }
    else if (records.some(isReturned) && !records.some(live)) {
      if (cur.toLowerCase() !== REJ.toLowerCase())
        add({ kind: 'stage', label: 'Stage', from: cur, to: REJ, tick: true, note: 'every bill returned in IPAS' });
    } else if (cur.toLowerCase() === REJ.toLowerCase() && records.some(live) && !moving)
      add({ kind: 'stage', unreject: true, label: 'Stage', from: cur, to: 'back to the ' + row.status + ' stage', tick: true, note: 'bill resubmitted' });
  }
  return { changes, notes };
}

// the status can only be written if the date that supports it is in the Shell after the accepted changes
export function statusSupported(status, proc, bills) {
  if (status === 'Item Delivered') return !!proc.delivery_date;
  if (status === 'CRN Generated') return !!proc.crn_date;
  const ok = bills.filter(b => b.bill_status !== 'Rejected');
  if (status === 'Bill Submitted') return ok.some(b => b.co6_date);
  if (status === 'Bill Passed') return ok.some(b => b.co7_date);
  return false;
}

// same formula as pdComputeSchedule() in drgsbc_updation.js
function addDays(dateStr, days) {
  if (!dateStr || !days) return dateStr || '';
  const d = new Date(dateStr);
  d.setDate(d.getDate() + Math.round(days));
  return d.toISOString().slice(0, 10);
}
export function stagePatch(tat, status, row, today, byStage = false) {
  const stageRow = tat.filter(t => byStage ? key(t.process_stage) === key(status) : key(t.status) === key(status)).sort((a, b) => (a.priority || 0) - (b.priority || 0))[0];
  if (!stageRow?.process_stage) return null;
  const isNow = r => r.reference === 'log()' || r.reference === 'today()';
  const base = isNow(stageRow) ? today : row[stageRow.trigger_field] || today;
  const seq = parseInt(stageRow.priority, 10);
  const total = tat.filter(t => parseInt(t.priority, 10) >= seq && parseInt(t.priority, 10) <= 20)
    .reduce((s, t) => s + (parseFloat(t.tat_days) || 0), 0);
  const next = tat.find(t => parseInt(t.priority, 10) === seq + 1);
  const nextBase = next ? (isNow(next) ? today : row[next.trigger_field] || base) : '';
  return {
    process_stage: stageRow.process_stage,
    pending_with: stageRow.pending_with || '—',
    process_pdc: addDays(base, total) || null,
    next_process_due_on: (nextBase ? addDays(nextBase, parseFloat(next.tat_days) || 0) : '') || null,
  };
}

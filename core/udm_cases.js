// ================================================================
// core/udm_cases.js — pure rules for the Forwarded tab (no DOM, no network)
// An indent "Demand Approved & Forwarded to Purchase Unit" is followed through the Case Tracker:
// one line per indent item, with the case, proposal, tender and purchase order details.
// ================================================================
export const FORWARDED = /^demand approved\s*&\s*forwarded/i;
export const isForwarded = r => FORWARDED.test(String(r.status || ''));

const code6 = s => (/\b(\d{6})\b/.exec(String(s || '')) || [])[1] || '';
const nameOf = s => String(s || '').replace(/^\s*\d{6}\s*-?\s*/, '').trim();
const last = a => (a && a.length ? a[a.length - 1] : null);
const byDate = (a, f) => [...(a || [])].sort((x, y) => String(x[f] || '').localeCompare(String(y[f] || '')));

// where the item has got to, from the furthest thing found
export function stageOf(l) {
  if (l.po_no || l.po_count > 0) return 'PO placed';
  if (l.tender_no) return 'Tender';
  if (l.proposal_no) return 'Proposal';
  if (l.case_no) return 'Case opened';
  if (l.fetch_error) return 'Error';
  return l.fetched_at ? 'Not taken up' : 'Not fetched';
}
export const STAGES = ['Not fetched', 'Not taken up', 'Case opened', 'Proposal', 'Tender', 'PO placed', 'Error'];

// ---- modification advices ----
const monthNo = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// "14-AUG-26 (with L.D. ...)" or "14-08-2026" -> 2026-08-14
export function dateIn(s) {
  s = String(s || '');
  let m = /(\d{1,2})[-\/ ]([A-Za-z]{3})[A-Za-z]*[-\/ ](\d{2,4})/.exec(s);
  if (m && monthNo[m[2].toLowerCase()]) { const y = m[3].length === 2 ? 2000 + +m[3] : +m[3]; return `${y}-${String(monthNo[m[2].toLowerCase()]).padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  m = /(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/.exec(s);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
}
const isoDate = x => (/^\d{4}-\d\d-\d\d/.test(String(x || '')) ? String(x).slice(0, 10) : dateIn(x));
const srNum = x => parseInt(String(x || '').replace(/\D/g, ''), 10);
const isDpMa = m => /delivery\s*period/i.test(m.description || '');

// advices that belong to one PO line: its own serial, or the delivery-period advices of the whole PO
export function masOf(d, poNo, sr) {
  return (d?.mas || []).filter(m => m.po_no === poNo && (isDpMa(m) || (srNum(m.sr_no) && srNum(m.sr_no) === srNum(sr))));
}
export const maText = list => [...new Set(list.map(m => `MA ${m.ma_no} ${m.ma_date ? m.ma_date.split('-').reverse().join('-') : ''}: ${m.description}${m.from || m.to ? ` ${m.from || ''} → ${m.to || ''}` : ''}`.replace(/\s+/g, ' ').trim()))].join(' | ');
export const dpExtOf = list => list.filter(isDpMa).map(m => dateIn(m.to)).filter(Boolean).sort().pop() || null;
// the delivery period now in force: the later of the PO line's own date and an extension
export const dpNow = l => [isoDate(l.po_delivery_period), l.dp_ext ? String(l.dp_ext).slice(0, 10) : ''].filter(Boolean).sort().pop() || '';

// ---- one indent (a row of the indent list) + what the extension read for it -> lines ----
// A line is one part (item) of the indent; a part with several PO lines gets one line per PO line (split_no 0, 1, ...).
// `saved` are the lines already recorded for this indent (their sub-item match and PO-line choice are kept), `supply` the supply details just read.
// allocation and estimate of a part, from the View Demand page just read, else as saved
const NOPV = { allocation: '', alloc_text: '', est_no: '', est_date: null, est_item_no: '', preview_at: null };
function pvFields(pv, sno, saved) {
  if (pv && !pv.error && pv.items) {
    const its = sno ? pv.items.filter(x => x.item_sno === sno) : pv.items, h = pv.header || {};
    return { allocation: [...new Set(its.map(x => x.label).filter(Boolean))].join(' | '), alloc_text: [...new Set(its.map(x => x.text).filter(Boolean))].join(' | '),
      est_no: h.estimate_no || '', est_date: h.estimate_date || null, est_item_no: h.estimate_item_no || '', preview_at: new Date(pv.fetched_at).toISOString() };
  }
  const s = saved.find(x => x.item_sno === sno && x.preview_at) || saved.find(x => x.preview_at);
  return s ? { allocation: sno || !saved.some(x => x.item_sno && x.preview_at) ? (s.allocation || '') : [...new Set(saved.filter(x => x.preview_at).map(x => x.allocation))].join(' | '),
    alloc_text: s.alloc_text || '', est_no: s.est_no || '', est_date: s.est_date || null, est_item_no: s.est_item_no || '', preview_at: s.preview_at } : { ...NOPV };
}

export function flattenIndent(ind, rec, saved = [], supply = {}, preview = null) {
  const base = { indent_no: ind.demand_no, indent_date: ind.demand_date || null, status: ind.status || '', status_full: ind.status_full || '' };
  const keep = s => s ? { sub_item_id: s.sub_item_id || null, sub_item_name: s.sub_item_name || '', matched_at: s.matched_at || null, match_basis: s.match_basis || '', game_over: !!s.game_over } : { sub_item_id: null, sub_item_name: '', matched_at: null, match_basis: '', game_over: false };
  if (!rec || rec.error || !rec.items?.length) {
    // case history not read yet: the parts are known from the View NS Demand page (or from lines saved earlier from it)
    const pvItems = preview && !preview.error && preview.items?.length ? [...new Map(preview.items.filter(x => x.item_sno).map(x => [x.item_sno, x])).values()] : [];
    if (pvItems.length) {
      return pvItems.map(it => {
        const sv = saved.find(x => x.item_sno === it.item_sno);
        const m = /^\s*(\d{6,})\s*-\s*(.*)$/s.exec(it.item || '');
        return { ...base, item_sno: it.item_sno, split_no: 0, ...keep(sv), consignee_code: code6(it.consignee) || ind.cons || '', consignee_name: nameOf(it.consignee) || ind.cons_label || '', indentor: ind.indentor || '',
          pl_code: m ? m[1] : (ind.pl || ''), description: m ? m[2] : (it.item || ''), qty_text: it.qty || '', value: it.value ?? null, fetched_at: null, fetch_error: '', ...pvFields(preview, it.item_sno, saved) };
      });
    }
    const svParts = saved.filter(x => x.item_sno > 0 && !x.fetched_at);
    if (!rec && svParts.length) return svParts.map(x => ({ ...base, ...x, split_no: 0, fetched_at: null, fetch_error: '', ...keep(x), ...pvFields(null, x.item_sno, saved) }));
    return [{ ...base, item_sno: 0, split_no: 0, ...keep(saved.find(x => !x.item_sno)), consignee_code: ind.cons || '', consignee_name: ind.cons_label || '', indentor: ind.indentor || '', pl_code: ind.pl || '',
      description: ind.item || '', qty_text: ind.qty || '', value: ind.value ?? null, fetched_at: rec ? new Date(rec.fetched_at).toISOString() : null,
      fetch_error: rec?.error || '', ...pvFields(preview, 0, saved) }];
  }
  const single = rec.items.length === 1;
  const out = [];
  for (const it of rec.items) {
    const d = it.link ? rec.cases?.[`${it.link.file}|${it.link.prop}`] : null;
    const dem = d?.demands?.find(x => x.demand_no === it.demand_no && x.item_sno === it.item_sno) || {};
    const cc = code6(it.consignee) || code6(dem.consignee) || ind.cons || '';
    const prop = last(byDate(d?.proposals, 'date')), tend = last(byDate(d?.tenders, 'closing_date'));
    const part = { ...base, item_sno: it.item_sno || 0, indent_date: it.demand_date || base.indent_date,
      consignee_code: cc, consignee_name: nameOf(it.consignee), indentor: dem.indentor || ind.indentor || '', stock_type: dem.stock || it.stock || '',
      pl_code: dem.pl_code || (single ? ind.pl : '') || '', description: dem.description || it.description || (single ? ind.item : '') || '',
      qty_text: dem.qty || (single ? ind.qty : '') || '', value: dem.value ?? (single ? ind.value : null) ?? null, covered_qty_text: dem.covered_qty || '',
      regn_date: dem.regn_date || null, purchase_office: dem.purchase_office || '', purchase_section: dem.purchase_section || '', purchase_dept: dem.purchase_dept || '',
      purchase_unit: it.purchase_unit || '', case_no: it.case_no || '', prop_key: it.link?.prop || '',
      proposal_no: prop?.no || '', proposal_date: prop?.date || null, proposal_approved_by: prop?.approved_by || '', proposal_approved_on: prop?.approved_on || null,
      proposal_mode: prop?.mode || '', proposal_value: prop?.value ?? null,
      tender_no: tend?.no || '', tender_closing_date: tend?.closing_date || null, tender_type: tend?.type || '', tender_estimated: tend?.estimated ?? null,
      tender_finalized_on: tend?.finalized_on || null, tender_finalized_by: tend?.finalized_by || '', tender_decision: tend?.decision || '',
      case_json: d ? { proposals: d.proposals, tenders: d.tenders, pos: d.pos, mas: d.mas, demands: d.demands } : null,
      fetched_at: new Date(rec.fetched_at).toISOString(), fetch_error: '', ...pvFields(preview, it.item_sno || 0, saved) };
    // PO lines for this part: those of its consignee; cancelled ones only when nothing else is left
    const all = (d?.pos || []).filter(p => code6(p.consignee) === cc);
    const live = all.filter(p => !/cancel/i.test(p.status || ''));
    const pool = live.length ? live : all;
    const mine = saved.filter(x => x.item_sno === part.item_sno && x.po_sr_no).sort((x, y) => (x.split_no || 0) - (y.split_no || 0));
    let chosen = mine.map(x => pool.find(p => p.no === x.po_no && srNum(p.sr_no) === srNum(x.po_sr_no)) || all.find(p => p.no === x.po_no && srNum(p.sr_no) === srNum(x.po_sr_no))).filter(Boolean);
    let how = chosen.length ? 'chosen' : '';
    if (!chosen.length && pool.length === 1) { chosen = [pool[0]]; how = 'only line'; }
    if (!chosen.length && part.value != null) { const v = pool.filter(p => p.value === part.value); if (v.length === 1) { chosen = v; how = 'same value'; } }
    const candidates = pool.map(p => ({ no: p.no, sr: p.sr_no, value: p.value, firm: p.firm, status: p.status, dp: p.delivery_period }));
    const rowFor = (po, k) => {
      const id = po ? `${po.no}|${po.sr_no}` : '';
      const ms = po ? masOf(d, po.no, po.sr_no) : [];
      const sup = id && supply[id] && !supply[id].error ? supply[id] : null;
      const sv = saved.find(x => x.item_sno === part.item_sno && (x.split_no || 0) === k) || (k === 0 ? saved.find(x => x.item_sno === part.item_sno) : null);
      return { ...part, split_no: k, ...keep(sv),
        po_no: po?.no || '', po_date: po?.date || null, po_sr_no: po?.sr_no || '', po_firm: po?.firm || '', po_value: po?.value ?? null,
        po_delivery_period: po?.delivery_period || '', po_status: po?.status || '', po_count: pool.length, po_how: how, candidates,
        ma_text: maText(ms), dp_ext: dpExtOf(ms),
        supply: sup ? sup.records : (sv?.supply || null), supply_at: sup ? new Date(sup.fetched_at).toISOString() : (sv?.supply_at || null) };
    };
    if (chosen.length) chosen.forEach((po, k) => out.push(rowFor(po, k)));
    else out.push(rowFor(null, 0));
  }
  return out;
}

// text for a column that is cut at n letters
export const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '.....' : s; };

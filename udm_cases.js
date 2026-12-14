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
  if (l.po_no) return 'PO placed';
  if (l.tender_no) return 'Tender';
  if (l.proposal_no) return 'Proposal';
  if (l.case_no) return 'Case opened';
  if (l.fetch_error) return 'Error';
  return l.fetched_at ? 'Not taken up' : 'Not fetched';
}
export const STAGES = ['Not fetched', 'Not taken up', 'Case opened', 'Proposal', 'Tender', 'PO placed', 'Error'];

// one indent (a row of the indent list) + what the extension read for it -> lines, one per item
export function flattenIndent(ind, rec) {
  const base = { indent_no: ind.demand_no, indent_date: ind.demand_date || null, status: ind.status || '', status_full: ind.status_full || '' };
  if (!rec || rec.error || !rec.items?.length) {
    return [{ ...base, item_sno: 0, consignee_code: ind.cons || '', consignee_name: ind.cons_label || '', indentor: ind.indentor || '', pl_code: ind.pl || '',
      description: ind.item || '', qty_text: ind.qty || '', value: ind.value ?? null, fetched_at: rec ? new Date(rec.fetched_at).toISOString() : null,
      fetch_error: rec?.error || '' }];
  }
  return rec.items.map(it => {
    const d = it.link ? rec.cases?.[`${it.link.file}|${it.link.prop}`] : null;
    const dem = d?.demands?.find(x => x.demand_no === it.demand_no && x.item_sno === it.item_sno) || {};
    const cc = code6(it.consignee) || code6(dem.consignee) || ind.cons || '';
    const pos = d?.pos || [];
    const mine0 = pos.filter(p => code6(p.consignee) === cc);  // purchase order lines for this item's consignee
    const cand = mine0.length ? mine0 : pos;
    const live = cand.filter(p => !/cancel/i.test(p.status || ''));
    const mine = live.length ? live : cand;
    // A PO line does not say which item it is for. It is pinned to the item only when that is certain:
    // one line, or exactly one line with the item's own value. Otherwise the item gets the PO numbers of the case.
    const byVal = dem.value != null ? mine.filter(p => p.value === dem.value) : [];
    const one = mine.length === 1 ? mine[0] : byVal.length === 1 ? byVal[0] : null;
    const nums = [...new Set(mine.map(p => p.no))];
    const po = one || (mine.length ? { no: nums.join(' / '), date: mine[0].date, sr_no: '', firm: [...new Set(mine.map(p => p.firm))].join(' / '), value: null,
      delivery_period: mine[0].delivery_period, status: [...new Set(mine.map(p => p.status))].join(' / ') } : null);
    const prop = last(byDate(d?.proposals, 'date')), tend = last(byDate(d?.tenders, 'closing_date'));
    return { ...base, item_sno: it.item_sno || 0, indent_date: it.demand_date || base.indent_date,
      consignee_code: cc, consignee_name: nameOf(it.consignee), indentor: dem.indentor || ind.indentor || '', stock_type: dem.stock || it.stock || '',
      pl_code: dem.pl_code || ind.pl || '', description: dem.description || it.description || ind.item || '', qty_text: dem.qty || ind.qty || '',
      value: dem.value ?? ind.value ?? null, covered_qty_text: dem.covered_qty || '',
      regn_date: dem.regn_date || null, purchase_office: dem.purchase_office || '', purchase_section: dem.purchase_section || '', purchase_dept: dem.purchase_dept || '',
      purchase_unit: it.purchase_unit || '', case_no: it.case_no || '', prop_key: it.link?.prop || '',
      proposal_no: prop?.no || '', proposal_date: prop?.date || null, proposal_approved_by: prop?.approved_by || '', proposal_approved_on: prop?.approved_on || null,
      proposal_mode: prop?.mode || '', proposal_value: prop?.value ?? null,
      tender_no: tend?.no || '', tender_closing_date: tend?.closing_date || null, tender_type: tend?.type || '', tender_estimated: tend?.estimated ?? null,
      tender_finalized_on: tend?.finalized_on || null, tender_finalized_by: tend?.finalized_by || '', tender_decision: tend?.decision || '',
      po_no: po?.no || '', po_date: po?.date || null, po_sr_no: po?.sr_no || '', po_firm: po?.firm || '', po_value: po?.value ?? null,
      po_delivery_period: po?.delivery_period || '', po_status: po?.status || '', po_count: mine.length,
      case_json: d ? { proposals: d.proposals, tenders: d.tenders, pos: d.pos, mas: d.mas, demands: d.demands } : null,
      fetched_at: new Date(rec.fetched_at).toISOString(), fetch_error: '' };
  });
}

// text for a column that is cut at n letters
export const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '.....' : s; };

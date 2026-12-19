// Britannia distributors: Britannia's own exports instead of a billing software's registers. Only sales and stock.
// Every quantity is in packets (pieces), the unit the Daily Client Sheet bills in, so stock adds up across files:
//  - Daily Client Sheet: the bills (sheet "Raw Details"), plus what came back to the godown, per load and item
//    (sheet "Collection Sheet": billed − delivered = short supply + returns), which goes back into stock.
//  - Wholesale: wholesale bills (BR-…), no GST split in the file.
//  - Purchase: Britannia's invoices to the distributor (SAP export), packets from "Alternate Qty" (PAK).
//  - Credit notes: only billing type ZRE moves goods (sent back to Britannia, in cases → packets). The rest
//    (schemes, margins, claims) are money only and are skipped.
// Opening stock comes from the ordinary Stock Statement upload.
import Decimal from 'decimal.js';
import XLSX from 'xlsx';

const Z = new Decimal(0);
const dec = v => {
  if (v === null || v === undefined || v === '') return Z;
  const s = String(v).replace(/[,₹\s]/g, '');
  return /^-?\d*\.?\d+(e-?\d+)?$/i.test(s) ? new Decimal(s) : Z;
};
const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9%]/g, '').replace(/%/g, '');
const issue = (level, message, rows = []) => ({ level, message, rows: rows.slice(0, 30), count: rows.length });
const f = (key, label, kind, match, required) => ({ key, label, kind, match, ...(required ? { required: true } : {}) });
const SUPPLIER = 'Britannia Industries';

// "NC CRACKER LITE 295G 24PK ROI RC" -> 24 packets in a case
export const packOf = name => {
  const m = String(name || '').match(/(\d+)\s*PK\b/i) || String(name || '').match(/(\d+)\s*(?:PKT|PCS|PC)\b/i);
  return m ? Number(m[1]) : null;
};
// SAP pads material codes: "000000000009002589" -> "9002589"
const material = v => (v === null || v === undefined ? v : String(v).trim().replace(/^0+(?=\d)/, ''));

const TYPES = {
  br_sales: {
    key: 'br_sales', label: 'Britannia Daily Client Sheet', short: 'Daily sheet', table: 'doc_lines', docType: 'sales', company: 'britannia',
    titles: [], sheet: 'Raw Details', additive: true, replaceBy: 'doc_no',
    detect: h => h.has('billno') && h.has('prodcode') && h.has('saleqty'),
    // two discount columns, one discount
    derived: [{ name: 'Discount (special + trade)', sum: ['Spl_disc_amt', 'Tr_disc_amt'] }],
    fields: [
      f('doc_date', 'Bill date', 'date', ['billdate'], 1),
      f('doc_no', 'Bill number', 'text', ['billno'], 1),
      f('party_code', 'Shop code', 'text', ['custcode']),
      f('party_name', 'Shop name', 'text', ['custname']),
      f('sku_code', 'Item code', 'text', ['prodcode'], 1),
      f('sku_name', 'Item name', 'text', ['prodname'], 1),
      f('hsn', 'HSN code', 'text', ['hsncode']),
      f('qty', 'Quantity (packets)', 'qty', ['saleqty'], 1),
      // (the packet rate is printed rounded to paise, so it is not read: Quantity × Rate would never equal the amount)
      f('mrp', 'MRP', 'money', ['mrppkt']),
      f('amount', 'Amount (before discount)', 'money', ['grossamt']),
      f('discount', 'Discount', 'money', ['discountspecialtrade']),
      f('taxable', 'Taxable amount', 'money', ['taxableamt'], 1),
      f('igst_pct', 'IGST %', 'pct', ['igstpercentage']),
      f('igst', 'IGST amount', 'money', ['igstamount']),
      f('cgst_pct', 'CGST %', 'pct', ['cgstpercentage']),
      f('cgst', 'CGST amount', 'money', ['cgstamount'], 1),
      f('sgst_pct', 'SGST %', 'pct', ['sgstpercentage']),
      f('sgst', 'SGST amount', 'money', ['sgstamount'], 1),
      f('cess', 'Cess amount', 'money', ['cessamt']),
      f('load_no', 'Load number', 'text', ['loadnumber']),
    ],
    afterImport: dailyExtras,
  },
  br_wholesale: {
    key: 'br_wholesale', label: 'Britannia Wholesale', short: 'Wholesale', table: 'doc_lines', docType: 'sales', company: 'britannia',
    titles: [], additive: true, replaceBy: 'doc_no',
    detect: h => h.has('docno') && h.has('material') && h.has('totalqty'),
    fields: [
      f('doc_date', 'Bill date', 'date', ['docdate'], 1),
      f('doc_no', 'Bill number', 'text', ['docno'], 1),
      f('sku_code', 'Item code', 'text', ['material'], 1),
      f('sku_name', 'Item name', 'text', ['materialdesc'], 1),
      f('mrp', 'MRP', 'money', ['mrp']),
      f('qty', 'Quantity (packets)', 'qty', ['totalqty'], 1),
      f('taxable', 'Amount', 'money', ['netamount'], 1),
    ],
    finish(out, issues) {
      for (const r of out) r.party_name ||= 'Wholesale';
      if (out.length) issues.push(issue('warning', 'This file has no GST split, so its amounts are counted as sales just as they are in the file.'));
    },
  },
  br_purchase: {
    key: 'br_purchase', label: 'Britannia Purchase (SAP export)', short: 'Purchase', table: 'doc_lines', docType: 'purchase', company: 'britannia',
    titles: [],
    detect: h => h.has('alternateqty') && h.has('material') && h.has('invoiceno'),
    fields: [
      f('doc_date', 'Invoice date', 'date', ['invoicedate'], 1),
      f('doc_no', 'Invoice number', 'text', ['invoiceno'], 1),
      f('supplier_bill_no', 'GST invoice number', 'text', ['gstinvoiceno']),
      f('sku_code', 'Item code', 'text', ['material'], 1),
      f('sku_name', 'Item name', 'text', ['materialdesc'], 1),
      f('brand', 'Brand', 'text', ['branddesc']),
      f('hsn', 'HSN code', 'text', ['hsncode']),
      f('qty', 'Quantity (packets)', 'qty', ['alternateqty'], 1),
      f('mrp', 'MRP', 'money', ['mrp']),
      f('taxable', 'Taxable amount', 'money', ['grossamount'], 1),
      f('cgst_pct', 'CGST %', 'pct', ['cgst']),
      f('cgst', 'CGST amount', 'money', ['cgstamount'], 1),
      f('sgst_pct', 'SGST %', 'pct', ['sgstugst']),
      f('sgst', 'SGST amount', 'money', ['sgstugstamt'], 1),
      f('igst_pct', 'IGST %', 'pct', ['igst']),
      f('igst', 'IGST amount', 'money', ['igstamount']),
    ],
    finish(out) { for (const r of out) r.party_name = SUPPLIER; },
  },
  br_credit: {
    key: 'br_credit', label: 'Britannia Credit Notes (goods sent back)', short: 'Sent back', table: 'doc_lines', docType: 'debit_note', company: 'britannia',
    titles: [],
    detect: h => h.has('creditnoteno') && h.has('billingtype') && h.has('materialcode'),
    keepRow: rec => String(rec.billing_type || '').trim().toUpperCase() === 'ZRE',
    empty: 'This file has no ZRE lines (goods sent back to Britannia), so there is nothing to add to stock. Scheme and claim credit notes are not used.',
    fields: [
      f('doc_date', 'Posting date', 'date', ['postingdate'], 1),
      f('doc_no', 'Credit note number', 'text', ['creditnoteno'], 1),
      f('billing_type', 'Billing type (only ZRE is used)', 'text', ['billingtype'], 1),
      f('note_type', 'Reason', 'text', ['orderreason']),
      f('sku_code', 'Item code', 'text', ['materialcode'], 1),
      f('sku_name', 'Item name', 'text', ['materialdescription'], 1),
      f('qty', 'Quantity (cases)', 'qty', ['targetquantity'], 1),
      f('taxable', 'Value', 'money', ['taxablevalue'], 1),
      f('ref_no', 'Britannia invoice number', 'text', ['depotinvoiceno']),
      f('ref_date', 'Britannia invoice date', 'date', ['depotinvoicedate']),
    ],
    finish(out, issues) {
      const noPack = [];
      for (const r of out) {
        r.sku_code = material(r.sku_code);
        r.party_name = SUPPLIER;
        const pack = packOf(r.sku_name);
        if (!pack) noPack.push(r.row_no);
        r.cases = r.qty.abs();
        r.qty = r.cases.times(pack || 1);            // cases -> packets, like every other Britannia file
        r.taxable = r.taxable.abs();                  // Britannia prints these as minus
      }
      if (noPack.length) issues.push(issue('error', 'The case size (like "24PK") is not in the item name on some lines, so cases could not be turned into packets.', noPack));
    },
  },
};
export const BRITANNIA_TYPES = TYPES;
export const BRITANNIA_SHEETS = Object.values(TYPES).map(t => t.sheet).filter(Boolean);

/** Adds the columns a type builds from others (two discount columns -> one) to the headers and rows. */
export function addDerived(T, headers, body) {
  for (const d of T?.derived || []) {
    if (!d.sum.every(h => headers.includes(h)) || headers.includes(d.name)) continue;
    headers.push(d.name);
    for (const r of body.rows) r[d.name] = d.sum.reduce((a, h) => a.plus(dec(r[h])), Z).toFixed();
    if (body.totals) body.totals[d.name] = null;
  }
}

const sheetRows = (wb, name) => {
  const ws = wb.Sheets[wb.SheetNames.find(n => n.trim().toLowerCase() === name.toLowerCase())];
  return ws ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false }) : null;
};
const asObjects = grid => {
  const head = (grid[0] || []).map(h => String(h ?? '').trim());
  return grid.slice(1).map((r, i) => ({ _row: i + 2, ...Object.fromEntries(head.map((h, j) => [norm(h) || `c${j}`, r[j]])) }));
};

/**
 * Daily Client Sheet, after the bills are read (r.rows hold exact decimal strings):
 *  - each bill line gets its brand from the "Master" sheet
 *  - what came back to the godown per load and item ("Collection Sheet": billed − delivered) is added as returns,
 *    dated with the load's latest bill date, valued before GST like the bills it came from.
 */
function dailyExtras(buffer, r) {
  if (!r.rows.length) return;
  const wb = XLSX.read(buffer, { type: 'buffer', dense: true });
  const master = sheetRows(wb, 'Master');
  const brandOf = new Map();
  if (master) for (const m of asObjects(master)) if (m.material && m.branddesc) brandOf.set(String(m.material).trim(), String(m.branddesc).trim());
  for (const x of r.rows) x.brand = brandOf.get(String(x.sku_code).trim()) || null;
  r.skuBrands = brandOf;   // kept, for files without brands (wholesale)

  const coll = sheetRows(wb, 'Collection Sheet');
  if (!coll) {
    r.issues.push(issue('warning', 'This file has no "Collection Sheet", so goods that came back to the godown are not added back to stock.'));
    return;
  }
  // per load: the latest bill date; per load + item: taxable share of the bill value (to take GST out of the returned value)
  const loadDate = new Map(), share = new Map();
  for (const x of r.rows) {
    const load = String(x.load_no || '').trim();
    if (!load) continue;
    if (!loadDate.has(load) || x.doc_date > loadDate.get(load)) loadDate.set(load, x.doc_date);
    const k = `${load}|${x.sku_code}`;
    const s = share.get(k) || { taxable: Z, total: Z };
    const t = dec(x.taxable);
    s.taxable = s.taxable.plus(t);
    s.total = s.total.plus(t).plus(dec(x.cgst)).plus(dec(x.sgst)).plus(dec(x.igst)).plus(dec(x.cess));
    share.set(k, s);
  }
  const unknown = [];
  let qty = Z, value = Z, n = 0;
  for (const c of asObjects(coll)) {
    const load = String(c.loadno ?? '').trim();
    if (!load || /total/i.test(load)) continue;
    const back = dec(c.invoiceqty).minus(dec(c.totaldeliveredqty));
    if (back.lte(0)) continue;
    const date = loadDate.get(load);
    if (!date) { unknown.push(c._row); continue; }
    const code = String(c.materialno ?? '').trim();
    const withTax = dec(c.netamount).minus(dec(c.totalamounttobecollected)).toDecimalPlaces(2);
    const s = share.get(`${load}|${code}`);
    const taxable = s && s.total.gt(0) ? withTax.times(s.taxable).div(s.total).toDecimalPlaces(2) : withTax;
    const tax = withTax.minus(taxable);
    const half = tax.div(2).toDecimalPlaces(2);
    r.rows.push({
      row_no: 100000 + c._row, doc_type: 'credit_note', doc_date: date, doc_no: `Load ${load}`, party_name: 'Came back to godown',
      note_type: 'Short supply / returned', sku_code: code, sku_name: c.materialnodesc ?? null, brand: brandOf.get(code) || c.branddesc || null,
      qty: back.toFixed(), mrp: dec(c.mrp).toFixed(2), taxable: taxable.toFixed(2), cgst: half.toFixed(2), sgst: tax.minus(half).toFixed(2),
      doc_value: '0',
    });
    qty = qty.plus(back); value = value.plus(taxable); n++;
  }
  // a return "bill" is the load: its value is the sum of its lines
  const byDoc = new Map();
  for (const x of r.rows) if (x.doc_type === 'credit_note') byDoc.set(x.doc_no, (byDoc.get(x.doc_no) || Z).plus(dec(x.taxable)).plus(dec(x.cgst)).plus(dec(x.sgst)));
  for (const x of r.rows) if (x.doc_type === 'credit_note') x.doc_value = byDoc.get(x.doc_no).toFixed(2);
  if (unknown.length) r.issues.push(issue('warning', 'Some loads in the "Collection Sheet" have no bills in "Raw Details", so what came back on them is not counted.', unknown));
  r.stats.returned_qty = qty.toFixed();
  r.stats.returned_value = value.toFixed(2);
  r.stats.returned_lines = n;
}

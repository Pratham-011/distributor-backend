// Britannia distributors: Britannia's own exports instead of a billing software's registers. Only sales and stock.
// Every quantity is in packets (pieces), the unit the Daily Client Sheet bills in, so stock adds up across files:
//  - Daily Client Sheet: what was really delivered, per load and item (sheet "Collection Sheet", "Total Delivered
//    Qty"), dated with the sheet's own date (in its file name). What was billed but not delivered never left the
//    godown, so it is simply not sold. The amount collected includes GST: it is split at the item's purchase GST rate.
//  - Wholesale: wholesale bills (BR-…); the amount includes GST, split at the item's purchase GST rate.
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
    titles: [], sheet: 'Collection Sheet', additive: true, replaceBy: 'doc_no', layout: 2,
    detect: h => h.has('loadno') && h.has('materialno') && h.has('totaldeliveredqty'),
    fields: [
      f('doc_no', 'Load number', 'text', ['loadno'], 1),
      f('sku_code', 'Item code', 'text', ['materialno'], 1),
      f('sku_name', 'Item name', 'text', ['materialnodesc'], 1),
      f('brand', 'Brand', 'text', ['branddesc']),
      f('mrp', 'MRP', 'money', ['mrp']),
      f('qty', 'Delivered quantity (packets)', 'qty', ['totaldeliveredqty'], 1),
      f('gross', 'Amount to be collected (with GST)', 'money', ['totalamounttobecollected'], 1),
    ],
    prepare: dailyPrepare,
    finish(out, issues, ctx) {
      // the whole sheet is one day: the date in its file name
      if (!ctx?.date) issues.push(issue('error', 'The date of this Daily Client Sheet was not found in its file name. Please name the file with its date, like "Britannia_Daily Client Sheet 12-11-2026.xlsx", and upload it again.'));
      // items billed but not delivered at all are not sales
      const kept = out.filter(r => !(r.qty.isZero() && r.gross.isZero()));
      out.splice(0, out.length, ...kept);
      for (const r of out) {
        const load = String(r.doc_no).trim();
        r.doc_date = ctx?.date || null;
        r.doc_no = `Load ${load}`;
        r.load_no = load;
        r.party_name = ctx?.da?.get(load) || `Load ${load}`;
      }
      splitGst(out, issues, ctx, 'daily');
    },
    afterImport: dailyExtras,
  },
  br_wholesale: {
    key: 'br_wholesale', label: 'Britannia Wholesale', short: 'Wholesale', table: 'doc_lines', docType: 'sales', company: 'britannia',
    titles: [], additive: true, replaceBy: 'doc_no', layout: 2,
    detect: h => h.has('docno') && h.has('material') && h.has('totalqty'),
    fields: [
      f('doc_date', 'Bill date', 'date', ['docdate'], 1),
      f('doc_no', 'Bill number', 'text', ['docno'], 1),
      f('sku_code', 'Item code', 'text', ['material'], 1),
      f('sku_name', 'Item name', 'text', ['materialdesc'], 1),
      f('mrp', 'MRP', 'money', ['mrp']),
      f('qty', 'Quantity (packets)', 'qty', ['totalqty'], 1),
      f('gross', 'Amount (with GST)', 'money', ['netamount'], 1),
    ],
    prepare: async ({ rates }) => ({ rates: await rates() }),
    finish(out, issues, ctx) {
      for (const r of out) r.party_name ||= 'Wholesale';
      splitGst(out, issues, ctx, 'wholesale');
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

const pad = n => String(n).padStart(2, '0');
/** The date in a file name: "Britannia_Daily Client Sheet 12-11-2026.xlsx" -> 2026-11-12 (day first; or 2026-11-12). */
export function sheetDateOf(fileName) {
  const s = String(fileName || '');
  let y, mo, d, m = s.match(/(?:^|\D)(\d{4})[-._](\d{1,2})[-._](\d{1,2})(?!\d)/);
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else {
    m = s.match(/(?:^|\D)(\d{1,2})[-._ ](\d{1,2})[-._ ](\d{4}|\d{2})(?!\d)/);
    if (!m) return null;
    [d, mo, y] = [+m[1], +m[2], m[3].length === 2 ? 2000 + +m[3] : +m[3]];
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

/**
 * Daily Client Sheet, before its rows are read: the sheet's date (file name), who took each load out
 * ("Cash Collection Details"), the GST rate of each item on the sheet's own bills ("Raw Details", used when the
 * item has not been bought yet) and the purchase GST rates.
 */
async function dailyPrepare({ buffer, fileName, rates }) {
  const wb = XLSX.read(buffer, { type: 'buffer', dense: true });
  const da = new Map();
  const cash = sheetRows(wb, 'Cash Collection Details');
  if (cash) for (const c of asObjects(cash)) {
    const load = String(c.loadno ?? '').trim();
    if (load && c.daname) da.set(load, String(c.daname).trim());
  }
  const saleRates = new Map();
  const raw = sheetRows(wb, 'Raw Details');
  if (raw) for (const x of asObjects(raw)) {
    const code = String(x.prodcode ?? '').trim();
    if (code && !saleRates.has(code) && x.taxpercentage !== null && x.taxpercentage !== undefined && x.taxpercentage !== '') saleRates.set(code, dec(x.taxpercentage));
  }
  return { date: sheetDateOf(fileName), da, saleRates, rates: await rates(), wb };
}

/**
 * The amount in these files includes GST. The GST on a sale is at the same rate as on the purchase of the item,
 * so it is split at the item's purchase rate: taxable = amount − GST, CGST = SGST = half.
 * (Daily sheet: an item not bought yet takes the rate on the sheet's own bills.)
 */
function splitGst(out, issues, ctx, kind) {
  const fromBills = [], none = [], differs = [];
  for (const r of out) {
    const code = String(r.sku_code ?? '').trim();
    let rate = ctx?.rates?.get(code);
    if (rate === undefined && ctx?.saleRates?.has(code)) { rate = ctx.saleRates.get(code); fromBills.push(r.row_no); }
    if (rate === undefined) { rate = Z; none.push(r.row_no); }
    else if (ctx?.saleRates?.has(code) && !ctx.saleRates.get(code).eq(rate)) differs.push(r.row_no);
    const gross = r.gross.toDecimalPlaces(2);
    const half = gross.times(rate).div(2).div(rate.plus(100)).toDecimalPlaces(2);
    r.taxable = gross.minus(half.times(2));
    r.amount = r.taxable;
    r.cgst = half; r.sgst = half; r.cgst_pct = rate.div(2); r.sgst_pct = rate.div(2);
    r.igst = Z; r.igst_pct = Z;
  }
  if (fromBills.length) issues.push(issue('info', 'Some items are not in any purchase file yet, so their GST is taken at the rate on this sheet\'s bills ("Raw Details").', fromBills));
  if (differs.length) issues.push(issue('warning', 'On some items the GST rate of their latest purchase is not the rate on this sheet\'s bills ("Raw Details"). The purchase rate is used; check the item\'s rate.', differs));
  if (none.length) issues.push(issue('warning', `Some items are not in any purchase file yet${kind === 'daily' ? ' (nor on this sheet\'s bills)' : ''}, so their GST rate is not known and their whole amount is counted as sales. Upload the purchase file first to split the GST.`, none));
}

/**
 * Daily Client Sheet, after its rows are read (r.rows hold exact decimal strings):
 *  - each line gets its brand from the "Master" sheet (else the sheet's own "Brand Desc")
 *  - a note of how much was billed and how much of it was really delivered (only that is sold).
 */
function dailyExtras(buffer, r, ctx) {
  const wb = ctx?.wb || XLSX.read(buffer, { type: 'buffer', dense: true });
  const master = sheetRows(wb, 'Master');
  const brandOf = new Map();
  if (master) for (const m of asObjects(master)) if (m.material && m.branddesc) brandOf.set(String(m.material).trim(), String(m.branddesc).trim());
  for (const x of r.rows) x.brand = brandOf.get(String(x.sku_code).trim()) || x.brand || null;
  r.skuBrands = brandOf;   // kept, for files without brands (wholesale)

  const coll = sheetRows(wb, 'Collection Sheet');
  let billed = Z, delivered = Z;
  if (coll) for (const c of asObjects(coll)) {
    const load = String(c.loadno ?? '').trim();
    if (!load || /total/i.test(load)) continue;
    billed = billed.plus(dec(c.invoiceqty));
    delivered = delivered.plus(dec(c.totaldeliveredqty));
  }
  const notDelivered = billed.minus(delivered);
  Object.assign(r.stats, { billed_qty: billed.toFixed(), delivered_qty: delivered.toFixed(), not_delivered_qty: notDelivered.toFixed() });
  if (billed.gt(0)) {
    const n = x => Number(x).toLocaleString('en-IN');
    r.issues.push(issue('info', `Counted as sold: ${n(delivered)} packets delivered, of ${n(billed)} billed. ` +
      `The other ${n(notDelivered)} (returned to the godown or short supplied) were not delivered, so they are not sold and stay in stock.`));
  }
}

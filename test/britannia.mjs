// Britannia businesses: their own upload types, sales and stock only, counted by material number in packets.
// Uses Britannia's real exports (not part of the repo):
//   RATE_LIMIT_DISABLED=1 CENTRAL_ADMIN_KEY=test-panel-key PORT=4100 node src/index.js
//   node test/britannia.mjs <folder with the Britannia files>
// The stock the app shows for two items is checked against a count made here straight from the Excel files.
import fs from 'node:fs';
import path from 'node:path';
import XLSX from 'xlsx';
import Decimal from 'decimal.js';
import { sheetDateOf } from '../src/excel/britannia.js';

const [dir] = process.argv.slice(2);
const B = process.env.API || 'http://localhost:4100/api';
const PANEL = { 'x-central-admin-key': process.env.CENTRAL_ADMIN_KEY || 'test-panel-key' };
const FILES = {
  daily: 'Britannia_Daily Client Sheet 12-11-2026.xlsx', wholesale: 'Wholsale.xlsx', purchase: 'purchase 01-08-25 to 11-12-26.xlsx',
  credit: 'Akash Mkt Credit Note.xlsx', credit2: 'Akash Mkt Credit Note (1).xlsx',
};
let fails = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✕ ') + m); if (!c) fails++; };
const json = { 'Content-Type': 'application/json' };
const call = async (method, p, body, H = {}) => {
  const r = await fetch(B + p, { method, headers: { ...H, ...(body ? json : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
async function signup(email, business, company) {
  const r = await call('POST', '/auth/register', { name: email.split('@')[0], email, password: 'Correct-horse-9', business_name: business, state_code: '27', ...(company ? { company } : {}) });
  return { Authorization: 'Bearer ' + (await call('POST', '/auth/verify', { email, code: r.demo_code })).token };
}
async function upload(H, name, buf = fs.readFileSync(path.join(dir, name))) {
  const fd = new FormData(); fd.append('files', new Blob([buf]), name);
  const p = (await (await fetch(B + '/uploads/preview', { method: 'POST', headers: H, body: fd })).json()).files[0];
  if (p.error || !p.report_type) return { p };
  const c = await call('POST', '/uploads/commit', { token: p.token, report_type: p.report_type, header_row: p.header_row, mapping: p.mapping, date_format: p.date_format }, H);
  return { p, c };
}
const n = v => Number(v || 0);

// ---- the count made straight from the files ----
const sheet = (file, name) => {
  const wb = XLSX.read(fs.readFileSync(path.join(dir, file)), { type: 'buffer', dense: true });
  // headers like "Material \nNo" have line breaks in them
  return XLSX.utils.sheet_to_json(wb.Sheets[name || wb.SheetNames[0]], { defval: null })
    .map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/\s+/g, ' ').trim(), v])));
};
const dmy = s => String(s).split('-').reverse().join('-');            // "10-11-2026" -> "2026-11-10"
// sold = only what was delivered ("Total Delivered Qty"), not what was billed
function expected(code, base, asOn) {
  const bought = purchases.filter(r => String(r.Material) === code && dmy(r['Invoice Date']) > base && dmy(r['Invoice Date']) <= asOn)
    .reduce((a, r) => a + n(r['Alternate Qty']), 0);
  const sold = delivered.filter(r => String(r['Material No']) === code).reduce((a, r) => a + n(r['Total Delivered Qty']), 0);
  return { bought, sold };
}
console.log('Reading the files for the independent count…');
const purchases = sheet(FILES.purchase);
const raw = sheet(FILES.daily, 'Raw Details');
const coll = sheet(FILES.daily, 'Collection Sheet').filter(r => r['Load No'] && !/total/i.test(r['Load No']));
const delivered = coll.filter(r => n(r['Total Delivered Qty']) || n(r['Total Amount to be Collected']));
// GST on a sale is at the item's purchase rate (its latest purchase), else the rate on the sheet's bills
const lastBuy = new Map();
for (const r of purchases) {
  const d = dmy(r['Invoice Date']), k = String(r.Material).replace(/^0+/, '');
  if (n(r['Gross Amount']) > 0 && (!lastBuy.has(k) || d >= lastBuy.get(k).d)) lastBuy.set(k, { d, pct: n(r['CGST %']) + n(r['SGST / UGST %']) + n(r['IGST %']) });
}
const billRate = new Map(raw.map(r => [String(r.Prod_code), n(r.Tax_percentage)]));
const rateOf = code => lastBuy.get(code)?.pct ?? billRate.get(code) ?? 0;
let grossD = new Decimal(0), taxableD = new Decimal(0);
for (const r of delivered) {
  const g = new Decimal(String(n(r['Total Amount to be Collected']))).toDecimalPlaces(2), rate = rateOf(String(r['Material No']));
  const half = g.times(rate).div(2).div(100 + rate).toDecimalPlaces(2);
  grossD = grossD.plus(g); taxableD = taxableD.plus(g.minus(half.times(2)));
}
const WANT = { lines: delivered.length, qty: delivered.reduce((a, r) => a + n(r['Total Delivered Qty']), 0), billed: coll.reduce((a, r) => a + n(r['Invoice Qty']), 0),
  loads: new Set(delivered.map(r => r['Load No'])).size, gross: grossD.toFixed(2), taxable: taxableD.toFixed(2) };
console.log(`  from the file: ${WANT.lines} lines delivered, ${WANT.qty} of ${WANT.billed} packets, ${WANT.loads} loads, ₹${WANT.gross} with GST = ₹${WANT.taxable} before GST`);

console.log('Company at sign-up');
const br = await signup('owner@brit.test', 'Akash Britannia', 'britannia');
const cad = await signup('owner@cad.test', 'Cadbury Shop');
ok((await call('GET', '/auth/me', null, br)).user?.company === 'britannia', 'a Britannia sign-up is a Britannia business');
ok((await call('GET', '/auth/me', null, cad)).user?.company === 'cadbury', 'a sign-up that does not say is a Cadbury business (older sign-up pages)');
ok((await call('POST', '/auth/register', { name: 'x', email: 'x@y.test', password: 'Correct-horse-9', business_name: 'X', state_code: '27', company: 'nestle' })).status === 400, 'an unknown company is refused');

console.log('Upload types per company');
const brTypes = (await call('GET', '/uploads/meta', null, br)).types.map(t => t.key);
const cadTypes = (await call('GET', '/uploads/meta', null, cad)).types.map(t => t.key);
ok(['br_sales', 'br_wholesale', 'br_purchase', 'br_credit', 'stock'].every(k => brTypes.includes(k)) && !brTypes.includes('outstanding') && !brTypes.includes('sales'), `Britannia: ${brTypes.join(', ')}`);
ok(!cadTypes.some(k => k.startsWith('br_')) && cadTypes.includes('delivery'), `Cadbury: ${cadTypes.join(', ')}`);
const wrong = await upload(cad, FILES.wholesale);
ok(!wrong.p.report_type, 'a Britannia file is not recognised for a Cadbury business');
const forced = await call('POST', '/uploads/commit', { token: wrong.p.token, report_type: 'br_wholesale', header_row: 0, mapping: {} }, cad);
ok(forced.status === 400, 'and a Cadbury business cannot save it as a Britannia file');

console.log('Opening stock (Stock Statement as on 09/11/2026, in packets, by material number)');
const OPEN = { '9003451': 500, '9003168': 2000 };
const st = await upload(br, 'stock 09-11-2026.csv', Buffer.from('Stock Statement As On 09/11/2026\nItem Code,Item Name,MRP,Batch,Closing Qty\n' +
  '9003451,50-50 CHEEZE DIPPED 15+15G 288PK DIS,10,A1,500\n9003168,GDCA 30.2+4.3G ( 34.5G) 180PK Z,5,B1,2000\n'));
ok(st.c?.upload?.period?.to === '2026-11-09', `stock statement saved as on ${st.c?.upload?.period?.to}${st.p.error ? ` (${st.p.error})` : ''}`);

console.log('Britannia files');
const t0 = Date.now();
const pu = await upload(br, FILES.purchase);
ok(pu.p.report_type === 'br_purchase' && pu.c?.upload?.rows === 19046, `purchase: ${pu.c?.upload?.rows} lines, ${pu.p.check?.reconciliation?.filter(x => x.status === 'match').length} totals match the file (${Math.round((Date.now() - t0) / 1000)} s)`);
const da = await upload(br, FILES.daily);
ok(da.p.report_type === 'br_sales' && da.c?.upload?.rows === WANT.lines && da.c?.upload?.period?.from === '2026-11-12' && da.c?.upload?.period?.to === '2026-11-12',
  `daily sheet: ${da.c?.upload?.rows} delivered lines, dated ${da.c?.upload?.period?.from} (the date in the file name)`);
ok(n(da.c?.stats?.delivered_qty) === WANT.qty && n(da.c?.stats?.billed_qty) === WANT.billed, `delivered ${da.c?.stats?.delivered_qty} of ${da.c?.stats?.billed_qty} billed`);
ok(!(da.p.check?.reconciliation || []).some(x => x.status === 'mismatch') && da.p.check?.reconciliation?.some(x => x.field === 'qty' && x.status === 'match'),
  `totals match the sheet's Grand Total: ${da.p.check?.reconciliation?.map(x => `${x.field} ${x.status}`).join(', ')}`);
const renamed = await upload(br, 'Daily Client Sheet.xlsx', fs.readFileSync(path.join(dir, FILES.daily)));
ok(renamed.p.check?.errors && renamed.p.check.issues.some(i => /date of this Daily Client Sheet/.test(i.message)), 'a daily sheet without its date in the file name is refused, with what to do');
ok(sheetDateOf('Britannia_Daily Client Sheet 12-11-2026.xlsx') === '2026-11-12' && sheetDateOf('sheet 2026-11-12.xlsx') === '2026-11-12' && sheetDateOf('sheet 31-02-2026.xlsx') === null, 'dates in file names are read day first');
const wh = await upload(br, FILES.wholesale);
ok(wh.p.report_type === 'br_wholesale' && wh.c?.upload?.rows === 15, `wholesale: ${wh.c?.upload?.rows} lines`);
const cn = await upload(br, FILES.credit);
ok(cn.p.report_type === 'br_credit' && cn.c?.upload?.rows === 192, `credit notes: ${cn.c?.upload?.rows} ZRE lines kept out of ${cn.p.data_rows} rows`);

console.log('Sales');
const s = await call('GET', '/reports/sales?from=2026-11-12&to=2026-11-12', null, br);
ok(s.totals?.taxable === WANT.taxable && n(s.totals?.qty) === WANT.qty && s.totals?.docs === WANT.loads,
  `12 Nov: ₹${s.totals?.taxable} before GST, ${s.totals?.qty} packets delivered, ${s.totals?.docs} loads`);
ok(n(s.totals?.value).toFixed(2) === WANT.gross, `taxable + GST = ₹${s.totals?.value}, the amount to be collected (₹${WANT.gross} in the file)`);
const before = await call('GET', '/reports/sales?from=2026-11-10&to=2026-11-11', null, br);
ok(!before.totals?.lines, 'nothing is dated with the bill dates (10-11 Nov)');
ok(s.brands?.some(b => b.name === 'Good Day') && !s.brands?.some(b => b.name === 'Other' || b.name === null), `brands from the Master sheet: ${s.brands?.slice(0, 4).map(b => b.name).join(', ')} …`);
const w = await call('GET', '/reports/sales?from=2026-10-24&to=2026-10-24', null, br);
ok(n(w.totals?.taxable) < 80649 && (n(w.totals?.taxable) + n(w.totals?.cgst) + n(w.totals?.sgst)).toFixed(2) === '80649.00' && !w.brands?.some(b => !b.name || b.name === 'Other'), `wholesale on 24 Oct: ₹${w.totals?.taxable} + GST ₹${(n(w.totals?.cgst) + n(w.totals?.sgst)).toFixed(2)} = ₹80,649 in the file, brands from purchases: ${w.brands?.map(b => b.name).join(', ')}`);

console.log('Stock as on 12/11/2026, against the count from the files');
const stock = await call('GET', '/reports/stock?as_on=2026-11-12', null, br);
ok(stock.base === '2026-11-09', `starts from the stock statement of ${stock.base}`);
for (const code of Object.keys(OPEN)) {
  const it = stock.items.find(i => i.code === code);
  const e = expected(code, '2026-11-09', '2026-11-12');
  const want = OPEN[code] + e.bought - e.sold;
  ok(it && n(it.opening) === OPEN[code] && n(it.bought) === e.bought && n(it.sold) === e.sold && n(it.returned_in) === 0 && n(it.qty) === want,
    `${code}: ${OPEN[code]} + bought ${e.bought} − delivered ${e.sold} = ${want}; app: ${it?.opening} + ${it?.bought} + ${it?.returned_in} − ${it?.sold} = ${it?.qty}`);
}
ok(stock.items.every(i => i.brand && i.brand !== 'Other'), 'every stock item has its Britannia brand');

console.log('Goods sent back to Britannia (ZRE), in packets');
const ov = await call('GET', '/reports/overview?from=2025-08-01&to=2026-05-11', null, br);
ok(n(ov.debit_note?.qty) === 94782 && ov.debit_note?.taxable === '1261047.00', `${ov.debit_note?.qty} packets, ₹${ov.debit_note?.taxable}`);
const cn2 = await upload(br, FILES.credit2);
const ov2 = await call('GET', '/reports/overview?from=2025-08-01&to=2026-05-11', null, br);
ok(cn2.c?.replaced?.length === 1 && n(ov2.debit_note?.qty) === 94782, 'the second credit note file for the same dates replaces the first (not counted twice)');

console.log('Uploading the same daily sheet again');
const again = await upload(br, FILES.daily);
const s2 = await call('GET', '/reports/sales?from=2026-11-12&to=2026-11-12', null, br);
const st2 = await call('GET', '/reports/stock?as_on=2026-11-12', null, br);
console.log(`    (replaced: ${JSON.stringify(again.c?.replaced)}, ₹${s2.totals?.taxable}, 9003451: ${st2.items?.find(i => i.code === '9003451')?.qty} vs ${stock.items.find(i => i.code === '9003451').qty})`);
ok(again.c?.replaced?.length === 1 && s2.totals?.taxable === WANT.taxable && st2.items.find(i => i.code === '9003451').qty === stock.items.find(i => i.code === '9003451').qty, 'replaces the earlier copy: sales and stock unchanged');
const undo = await call('POST', `/uploads/${again.c.upload.id}/undo`, {}, br);
const s3 = await call('GET', '/reports/sales?from=2026-11-12&to=2026-11-12', null, br);
ok(undo.ok && !s3.totals?.lines, 'undoing it takes those sales out');

console.log('Company set by the admin panel');
const orgs = (await call('GET', '/platform/orgs', null, PANEL)).orgs || [];
const cadOrg = orgs.find(o => o.name === 'Cadbury Shop');
ok(cadOrg?.company === 'cadbury' && orgs.find(o => o.name === 'Akash Britannia')?.company === 'britannia', 'the business list shows each company');
ok((await call('PATCH', `/platform/orgs/${cadOrg.id}/company`, { company: 'nestle' }, PANEL)).status === 400, 'an unknown company is refused');
ok((await call('PATCH', `/platform/orgs/${cadOrg.id}/company`, { company: 'britannia' }, PANEL)).company === 'britannia'
  && (await call('GET', '/auth/me', null, cad)).user?.company === 'britannia', 'switching a business to Britannia takes effect for its people');
const kid = await call('POST', `/platform/orgs/${orgs.find(o => o.name === 'Akash Britannia').id}/new-company`, { name: 'Akash Second', state_code: '27', record: false }, PANEL);
const kidOrg = (await call('GET', '/platform/orgs', null, PANEL)).orgs.find(o => o.name === 'Akash Second');
ok(kid.ok && kidOrg?.company === 'britannia', 'a company added to a Britannia business is Britannia too');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);

// One business with Cadbury and Britannia goods: both companies' files, each company's stock counted on its own,
// and the stock check between two stock counts (what should be in the godown against what was counted).
//   RATE_LIMIT_DISABLED=1 CENTRAL_ADMIN_KEY=test-panel-key PORT=4100 node src/index.js
//   node test/both-brands.mjs <folder with the Britannia files> <folder with the fixtures (node test/fixtures.mjs <folder>)>
import fs from 'node:fs';
import path from 'node:path';

const [brDir, fxDir] = process.argv.slice(2);
const B = process.env.API || 'http://localhost:4100/api';
const PANEL = { 'x-central-admin-key': process.env.CENTRAL_ADMIN_KEY || 'test-panel-key' };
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
async function upload(H, file, buf, extra = {}) {
  const fd = new FormData(); fd.append('files', new Blob([buf ?? fs.readFileSync(file)]), path.basename(file));
  const p = (await (await fetch(B + '/uploads/preview', { method: 'POST', headers: H, body: fd })).json()).files[0];
  if (p.error || !p.report_type) return { p };
  const c = await call('POST', '/uploads/commit', { token: p.token, report_type: p.report_type, header_row: p.header_row, mapping: p.mapping,
    date_format: p.date_format, stock_company: p.stock_company, ...extra }, H);
  return { p, c };
}
const br = f => path.join(brDir, f), fx = f => path.join(fxDir, f);
const brStock = (asOn, rows) => Buffer.from(`Stock Statement As On ${asOn}\nItem Code,Item Name,MRP,Batch,Closing Qty\n` +
  rows.map(([c, name, q]) => `${c},${name},10,B1,${q}`).join('\n') + '\n');

console.log('A business with both companies');
const both = await signup('owner@both.test', 'Akash Both', 'both');
ok((await call('GET', '/auth/me', null, both)).user?.company === 'both', 'sign-up can choose Cadbury and Britannia');
const types = (await call('GET', '/uploads/meta', null, both)).types.map(t => t.key);
ok(['sales', 'purchase', 'outstanding', 'delivery', 'br_sales', 'br_wholesale', 'br_purchase', 'br_credit', 'stock'].every(k => types.includes(k)), 'it can upload both companies\' files');

console.log('Cadbury files');
for (const f of ['sales.xlsx', 'purchase.xlsx', 'credit_note.xlsx', 'debit_note.xlsx']) {
  const u = await upload(both, fx(f));
  ok(u.c?.upload?.company === 'cadbury', `${f}: read as Cadbury's ${u.p.report_type}${u.p.error ? ' ' + u.p.error : ''}${u.c?.error ? ' ' + u.c.error : ''}`);
}
const cst = await upload(both, fx('stock.xlsx'));
ok(cst.p.report_type === 'stock' && cst.p.stock_company === 'cadbury' && cst.p.stock_companies?.length === 2, `Cadbury stock count: guessed ${cst.p.stock_company} from its item codes, both offered`);
const cadDate = cst.c?.upload?.period?.to;
ok(cst.c?.upload?.company === 'cadbury' && !!cadDate, `saved as Cadbury's stock count of ${cadDate}`);

console.log('Britannia files');
for (const f of ['Britannia_Daily Client Sheet 12-11-2026.xlsx', 'Wholsale.xlsx', 'Akash Mkt Credit Note.xlsx']) {
  const u = await upload(both, br(f));
  ok(u.c?.upload?.company === 'britannia' && u.p.report_type.startsWith('br_'), `${f}: read as Britannia's ${u.p.report_type}${u.c?.error ? ' ' + u.c.error : ''}`);
}
const b9 = await upload(both, br('stock 09-11-2026.csv'), brStock('09/11/2026', [['9003451', 'GOOD DAY', 500], ['9003168', 'MARIE GOLD', 2000]]));
ok(b9.p.stock_company === 'britannia' && b9.c?.upload?.company === 'britannia', `Britannia stock count of 09/11: guessed ${b9.p.stock_company}${b9.p.error ? ' ' + b9.p.error : ''}`);

// a Britannia count on the same day as the Cadbury count must not replace it
const cadDmy = cadDate.split('-').reverse().join('/');
const same = await upload(both, br('stock same day.csv'), brStock(cadDmy, [['9003451', 'GOOD DAY', 1]]));
ok(same.c?.upload?.company === 'britannia' && !same.c.replaced?.length && !same.p.existing?.length, `a Britannia count on ${cadDate} does not replace Cadbury's count of that day`);
const wrong = await upload(both, br('stock x.csv'), brStock('08/11/2026', [['9003451', 'GOOD DAY', 1]]), { stock_company: 'nestle' });
ok(wrong.c?.status === 400, 'a stock count must be Cadbury\'s or Britannia\'s: ' + wrong.c?.error);

console.log('Each company\'s stock on its own');
const cs = await call('GET', '/reports/stock?company=cadbury', null, both);
ok(cs.companies?.map(c => c.key).join() === 'cadbury,britannia' && cs.company === 'cadbury', 'stock page offers Cadbury and Britannia');
ok(cs.base === cadDate && cs.items.length > 0 && !cs.items.some(i => ['9003451', '9003168'].includes(i.code)), `Cadbury stock starts from Cadbury's count (${cs.base}) and has no Britannia item`);
const sum = t => Number(t.opening) + Number(t.bought) + Number(t.returned_in) - Number(t.sold) - Number(t.returned_out);
ok(Math.abs(sum(cs.totals) - Number(cs.totals.qty)) < 0.01, `Cadbury: ${cs.totals.opening} + ${cs.totals.bought} + ${cs.totals.returned_in} − ${cs.totals.sold} − ${cs.totals.returned_out} = ${cs.totals.qty}`);
const bs = await call('GET', '/reports/stock?company=britannia&as_on=2026-11-12', null, both);
const it = c => bs.items.find(i => i.code === c);
ok(bs.base === '2026-11-09' && it('9003451')?.qty === '194' && it('9003168')?.qty === '-1443', `Britannia stock from its own count of ${bs.base}: 9003451 = ${it('9003451')?.qty}, 9003168 = ${it('9003168')?.qty}`);
ok(Math.abs(sum(bs.totals) - Number(bs.totals.qty)) < 0.01, `Britannia: ${bs.totals.opening} + ${bs.totals.bought} + ${bs.totals.returned_in} − ${bs.totals.sold} − ${bs.totals.returned_out} = ${bs.totals.qty}`);
ok(!bs.items.some(i => cs.items.some(c => c.code === i.code)), 'no item is in both companies\' stock');

console.log('Stock check between two counts');
let ch = await call('GET', '/reports/stock/check?company=britannia', null, both);
ok(ch.check && ch.check.from === cadDate && ch.check.to === '2026-11-09', `with two Britannia counts it compares ${ch.check?.from} → ${ch.check?.to}`);
const b11 = await upload(both, br('stock 12-11-2026.csv'), brStock('12/11/2026', [['9003451', 'GOOD DAY', 190], ['9003168', 'MARIE GOLD', 0]]));
ok(b11.c?.upload?.company === 'britannia', 'Britannia count of 12/11 saved');
ch = await call('GET', '/reports/stock/check?company=britannia', null, both);
const c = ch.check, ci = code => c?.items.find(i => i.code === code);
ok(c?.from === '2026-11-09' && c?.to === '2026-11-12', `the latest two counts: ${c?.from} → ${c?.to}`);
ok(ci('9003451')?.expected === '194' && ci('9003451')?.counted === '190' && ci('9003451')?.diff === '-4' && ci('9003451')?.status === 'short',
  `9003451: should have 194, counted 190 → ${ci('9003451')?.diff} (${ci('9003451')?.status})`);
ok(ci('9003168')?.expected === '-1443' && ci('9003168')?.diff === '1443' && ci('9003168')?.status === 'extra',
  `9003168: should have −1443 (sold more than it had), counted 0 → +${ci('9003168')?.diff} (${ci('9003168')?.status})`);
const T = c.totals;
ok(Math.abs((Number(T.counted) - Number(T.expected)) - (Number(T.extra_qty) - Number(T.short_qty))) < 0.01,
  `totals add up: counted ${T.counted} − should have ${T.expected} = extra ${T.extra_qty} − missing ${T.short_qty}`);
ok(c.items_checked === c.items_ok + c.items_short + c.items_extra && c.items[0].status !== 'ok', `${c.items_short} items missing, ${c.items_extra} extra, ${c.items_ok} match; differences listed first`);
ok(JSON.stringify(c.days_without_sales) === '["2026-11-10","2026-11-11"]', `the daily sheet is for 12 Nov, so 10 and 11 Nov are listed as days without a sales file: ${JSON.stringify(c.days_without_sales)}`);
const gap = await call('GET', `/reports/stock/check?company=britannia&from=${cadDate}&to=2026-11-09`, null, both);
ok(gap.check?.days_without_sales?.length > 0, `between ${cadDate} and 09/11 the days without a sales file are listed (${gap.check?.days_without_sales?.length})`);
const led = await call('GET', '/reports/stock/item?company=britannia&code=9003451&as_on=2026-11-12&from=2026-11-09', null, both);
ok(led.base === '2026-11-09' && led.opening === '500.000' && led.closing === '194', `item ledger between the counts: ${led.opening} → ${led.closing}`);
ok((await call('GET', '/reports/stock/check?company=cadbury', null, both)).check === null, 'Cadbury has one count: no check yet');

console.log('Switching every report between the companies');
const R = (p, from, to, co) => call('GET', `/reports/${p}?from=${from}&to=${to}${co ? '&company=' + co : ''}`, null, both);
const Y = ['2026-01-01', '2026-12-31'];
const [sAll, sCad, sBr] = [await R('sales', ...Y), await R('sales', ...Y, 'cadbury'), await R('sales', ...Y, 'britannia')];
ok(Math.abs(Number(sCad.totals.taxable) + Number(sBr.totals.taxable) - Number(sAll.totals.taxable)) < 0.01 && Number(sCad.totals.taxable) > 0 && Number(sBr.totals.taxable) > 0,
  `sales: Cadbury ₹${sCad.totals.taxable} + Britannia ₹${sBr.totals.taxable} = all ₹${sAll.totals.taxable}`);
const brNov = await R('sales', '2026-11-12', '2026-11-12', 'britannia'), cadNov = await R('sales', '2026-11-12', '2026-11-12', 'cadbury');
ok(brNov.totals.taxable === '460312.02' && brNov.totals.docs === 5 && !Number(cadNov.totals?.taxable), `12 Nov (delivered only): Britannia ₹${brNov.totals.taxable} (${brNov.totals.docs} loads), Cadbury ₹${cadNov.totals?.taxable ?? 0}`);
ok(!sBr.brands.some(b => sCad.brands.some(c => c.name === b.name)), 'sales by brand: no Britannia brand in Cadbury\'s list and the other way round');
const [rCad, rBr] = [await R('returns', '2025-01-01', '2026-12-31', 'cadbury'), await R('returns', '2025-01-01', '2026-12-31', 'britannia')];
ok(Number(rBr.debit_note?.qty) === 94782 && Number(rCad.debit_note?.qty) !== 94782, `returns: Britannia sent back ${rBr.debit_note?.qty} packets; Cadbury ${rCad.debit_note?.qty}`);
const dCad = await call('GET', '/reports/dates?company=cadbury', null, both), dBr = await call('GET', '/reports/dates?company=britannia', null, both);
ok(dBr.latest.sales === '2026-11-12' && dCad.latest.sales < '2026-11-01' && dCad.latest.stock === cadDate,
  `uploaded days per company: Britannia sales up to ${dBr.latest.sales}, Cadbury up to ${dCad.latest.sales}, Cadbury stock ${dCad.latest.stock}`);
const ov = await R('overview', ...Y, 'britannia');
ok(ov.status === undefined || ov.status === 200, 'home page numbers load for one company');
ok((await call('GET', '/reports/sales?from=2026-01-01&to=2026-12-31&company=nestle', null, both)).totals.taxable === sAll.totals.taxable, 'an unknown company shows every file');

console.log('Undo keeps the companies apart');
await call('POST', `/uploads/${same.c.upload.id}/undo`, {}, both);
const cs2 = await call('GET', '/reports/stock?company=cadbury', null, both);
ok(cs2.base === cadDate && cs2.items.length === cs.items.length && cs2.summary.value === cs.summary.value, 'undoing the Britannia count leaves Cadbury\'s stock as it was');

console.log('One-company businesses');
const cad = await signup('owner@cadonly.test', 'Cadbury Only');
await upload(cad, fx('sales.xlsx'));
const cso = await call('GET', '/reports/stock', null, cad);
ok(cso.companies?.length === 1 && cso.company === 'cadbury', 'a Cadbury business sees only Cadbury stock (no switch)');
const st = await upload(cad, fx('stock.xlsx'));
ok(st.p.stock_company === 'cadbury' && !st.p.stock_companies && st.c?.upload?.company === 'cadbury', 'its stock count is Cadbury\'s without asking');

console.log('Admin panel and requests');
const orgs = (await call('GET', '/platform/orgs', null, PANEL)).orgs;
const cadOrg = orgs.find(o => o.name === 'Cadbury Only');
ok((await call('PATCH', `/platform/orgs/${cadOrg.id}/company`, { company: 'both' }, PANEL)).status === 200
  && (await call('GET', '/auth/me', null, cad)).user?.company === 'both', 'the panel can make a Cadbury business Cadbury and Britannia');
const rq = await call('POST', '/requests', { kind: 'add_business', message: '', payload: { business_name: 'Third', state_code: '27', login: 'same', company: 'both' } }, cad);
ok(rq.status < 300, 'a customer can ask for a business with both companies');

process.exit(fails ? 1 : 0);

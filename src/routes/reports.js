// Report APIs. All sums happen in Postgres NUMERIC and come back as exact strings.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Router } from 'express';
import { db } from '../db.js';
import { requireAuth } from '../auth.js';
import { HttpError, wrap } from '../http.js';
import { REPORT_TYPES } from '../excel/reportTypes.js';
import { BRANDS, COMPANIES, brandsIn } from '../company.js';

export const reportsRouter = Router();
reportsRouter.use(requireAuth);

// ?company=cadbury|britannia: every report counts only that company's files. A business with both companies' goods
// switches between them; without it a report counts every file. The queries below read doc_lines and stock_items by
// name, so the filter is added once here, to every query of the request.
const view = new AsyncLocalStorage();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
reportsRouter.use((req, res, next) => {
  const company = req.query.company;
  if (!BRANDS.includes(company) || !UUID.test(req.user.org_id)) return next();
  view.run({ org: req.user.org_id, company }, next);
});
// org id (checked above) and company (one of BRANDS) are safe to write into the query
function scoped(sql) {
  const v = view.getStore();
  if (!v) return sql;
  const own = t => `(select * from ${t} where org_id='${v.org}' and upload_id in (select id from uploads where org_id='${v.org}' and company='${v.company}'))`;
  return sql.replace(/\b(from|join)\s+(doc_lines|stock_items)\b/g, (m, kw, t) => `${kw} ${own(t)} ${t}`);
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
function range(req) {
  const { from, to } = req.query;
  if (!ISO.test(from || '') || !ISO.test(to || '')) throw new HttpError(400, 'Please choose a date range.');
  if (from > to) throw new HttpError(400, 'The start date is after the end date.');
  return [req.user.org_id, from, to];
}
const q = async (sql, p) => (await db.query(scoped(sql), p)).rows;
const one = async (sql, p) => (await db.query(scoped(sql), p)).rows[0];

// ---- settled / unsettled ----
// A bill is "settled" when its number is in a Delivery Report Collection file (table settled_bills). Numbers are compared as
// series + number, letters and digits only, so "A/15728", "A\\15728" and "A15728" are the same bill. ?settle=settled|unsettled
// narrows the sales, credit-note, GST and outstanding numbers; anything else shows every bill. Purchases are never split.
// (translate() drops the separators; the settled keys are looked up once per query, not once per row, so big files stay fast)
const KEY = col => `coalesce(translate(upper(${col}), '/\\ .-_', ''), '')`;
// ("is true" / "is not true" keep Postgres from turning the lookup into a row-by-row join, which is very slow on big files)
const IS_SETTLED = col => `(${KEY(col)} in (select sb.bill_key from settled_bills sb where sb.org_id=$1))`;
const settleOf = req => (['settled', 'unsettled'].includes(req.query.settle) ? req.query.settle : 'all');
const settleSql = (s, col) => (s === 'settled' ? ` and ${IS_SETTLED(col)} is true` : s === 'unsettled' ? ` and ${IS_SETTLED(col)} is not true` : '');

// For queries over every kind of line at once (stock): sales by their own number, credit notes by the bill they were
// raised against; purchases and debit notes always count.
const LINES = s => (s === 'all' ? '' : ` and (doc_lines.doc_type in ('purchase','debit_note')
  or (doc_lines.doc_type='sales' and ${IS_SETTLED('doc_lines.doc_no')} is ${s === 'settled' ? '' : 'not '}true)
  or (doc_lines.doc_type='credit_note' and ${IS_SETTLED('doc_lines.ref_no')} is ${s === 'settled' ? '' : 'not '}true))`);

// Money received on the chosen dates ($1 org, $2 from, $3 to), one row per bill paid:
//  - the Daily Sales Collection Report (a receipt line that is in two uploaded files counts once), split by bill number
//  - the cash taken at delivery (Delivery Report Collection; those bills are settled by definition). Cheques taken at delivery
//    are NOT counted from there: the same cheque is entered again in the Daily Sales Collection Report, which is counted.
const MONEY = s => `money as (
    select c.rec_no v_no, c.coll_date d, c.party_name, c.party_code, coalesce(c.salesman, 'Not given') collected_by, c.mode,
           c.bank, c.cheque_no, c.cheque_date, c.received amount, c.bill_no, c.bill_key
    from (select distinct on (rec_no, bill_key) * from collections where org_id=$1 and coll_date between $2 and $3
          order by rec_no, bill_key, id desc) c
    where c.received <> 0${settleSql(s, 'c.bill_key')}
    union all
    select 'Load ' || coalesce(sb.load_no, '-'), sb.settled_on, sb.party_name, null::text, 'At delivery', m.mode,
           null::text, null::text, null::date, m.amount, sb.bill_no, sb.bill_key
    from (select distinct on (bill_key) * from settled_bills where org_id=$1 and settled_on between $2 and $3
          order by bill_key, settled_on desc, id desc) sb
    cross join lateral (values ('Cash', sb.cash)) m(mode, amount)
    where m.amount > 0${s === 'unsettled' ? ' and false' : ''})`;

/**
 * Settled bills (delivered up to asOn) that still have money to collect:
 * bill amount − cash taken at delivery − cheques − everything else collected since (cash, RTGS, discount, returns).
 * Cheques: a cheque taken at delivery is entered again in the Daily Sales Collection Report, so the larger of the two
 * counts (never both): a bill whose delivery cheque is not yet in an uploaded collection report is still paid.
 * The salesman is the one who collected on the bill last, else the one in the latest Outstanding statement.
 * Only settled bills have this information, so "unsettled" has nothing to show.
 */
async function leftToCollect(org, asOn, s) {
  if (s === 'unsettled') return null;
  const PAID = `(greatest(sb.cheque, coalesce(c.cheques, 0)) + coalesce(c.others, 0))`;
  return q(`
    with sb as (
      select distinct on (bill_key) bill_key, bill_no, series, party_name, bill_amount, cash, cheque, settled_on, load_no
      from settled_bills where org_id=$1 and settled_on <= $2 order by bill_key, settled_on desc, id desc),
    c as (
      select bill_key, max(coll_date) last_paid,
             coalesce(sum(received) filter (where mode = 'Cheque'), 0) cheques,
             coalesce(sum(received) filter (where mode <> 'Cheque'), 0) + sum(discount + returned) others,
             (array_agg(salesman order by coll_date desc, id desc))[1] salesman
      from (select distinct on (rec_no, bill_key) * from collections where org_id=$1 and coll_date <= $2
            order by rec_no, bill_key, id desc) x group by bill_key),
    o as (   -- the latest Outstanding statement: its salesman for the bill, and its balance to compare with
      select ${KEY('bill_no')} k, max(salesman) salesman, sum(balance) balance from outstanding_bills
      where org_id=$1 and as_on = (select max(as_on) from outstanding_bills where org_id=$1) group by 1)
    select sb.bill_key, sb.bill_no, sb.series, sb.party_name, sb.bill_amount, sb.cash, sb.cheque, sb.settled_on::text settled_on, sb.load_no,
           ${PAID} paid, c.last_paid::text last_paid, coalesce(c.salesman, o.salesman, 'Not known') salesman, o.balance statement_balance,
           sb.bill_amount - sb.cash - ${PAID} left_amt, ($2::date - sb.settled_on) days
    from sb left join c on c.bill_key = sb.bill_key left join o on o.k = sb.bill_key
    where sb.bill_amount - sb.cash - ${PAID} >= 1
    order by sb.settled_on, sb.bill_key`, [org, asOn]);
}
const leftBySalesman = rows => {
  const m = new Map();
  for (const r of rows) {
    const x = m.get(r.salesman) || { name: r.salesman, bills: 0, bill_amount: 0, received: 0, left: 0 };
    x.bills++; x.bill_amount += Number(r.bill_amount); x.received += Number(r.cash) + Number(r.paid); x.left += Number(r.left_amt);
    m.set(r.salesman, x);
  }
  return [...m.values()].map(x => ({ ...x, bill_amount: x.bill_amount.toFixed(2), received: x.received.toFixed(2), left: x.left.toFixed(2) }))
    .sort((a, b) => b.left - a.left);
};

// Common WHERE for a doc type in a date range: $1 org, $2 from, $3 to.
// A credit note follows the bill it was raised against (Ref. Inv No); purchases and debit notes are always counted.
const W = (type, s = 'all') => `org_id=$1 and doc_type='${type}' and doc_date between $2 and $3` +
  (type === 'sales' ? settleSql(s, 'doc_lines.doc_no') : type === 'credit_note' ? settleSql(s, 'doc_lines.ref_no') : '');

async function docTotals(type, p, s = 'all') {
  return one(`
    select count(*)::int lines, count(distinct doc_no)::int docs, count(distinct party_code)::int parties,
           coalesce(sum(qty),0) qty, coalesce(sum(amount),0) gross, coalesce(sum(discount),0) discount,
           coalesce(sum(taxable),0) taxable, coalesce(sum(cgst),0) cgst, coalesce(sum(sgst),0) sgst,
           coalesce(sum(igst),0) igst, coalesce(sum(cess),0) cess,
           coalesce(sum(cgst+sgst+igst+cess),0) tax,
           (select coalesce(sum(v),0) from (select max(doc_value) v from doc_lines where ${W(type, s)} group by doc_no) d) value
    from doc_lines where ${W(type, s)}`, p);
}

const byBrand = (type, p, limit = 50, s = 'all') => q(`
  select brand name, sum(qty) qty, sum(taxable) taxable from doc_lines where ${W(type, s)}
  group by brand order by sum(taxable) desc limit ${limit}`, p);

async function latestSnapshot(orgId, onOrBefore) {
  const r = await one(`select max(as_on) d from outstanding_bills where org_id=$1 ${onOrBefore ? 'and as_on <= $2' : ''}`,
    onOrBefore ? [orgId, onOrBefore] : [orgId]);
  return r?.d || null;
}

const BUCKETS = `case when age_weeks <= 1 then '0-1 week' when age_weeks <= 4 then '2-4 weeks'
  when age_weeks <= 8 then '5-8 weeks' when age_weeks <= 12 then '9-12 weeks' else 'Over 12 weeks' end`;
const BUCKET_ORDER = ['0-1 week', '2-4 weeks', '5-8 weeks', '9-12 weeks', 'Over 12 weeks'];

async function outstandingSummary(orgId, asOn, s = 'all') {
  if (!asOn) return null;
  const p = [orgId, asOn];
  const S = settleSql(s, 'outstanding_bills.bill_no');
  const t = await one(`select count(*)::int bills, count(distinct coalesce(party_code, party_name))::int parties,
      coalesce(sum(balance),0) total, coalesce(sum(balance) filter (where age_weeks > 4),0) over_4,
      coalesce(sum(balance) filter (where age_weeks > 8),0) over_8,
      count(distinct coalesce(party_code, party_name)) filter (where age_weeks > 8)::int over_8_parties
    from outstanding_bills where org_id=$1 and as_on=$2${S}`, p);
  const b = await q(`select ${BUCKETS} name, count(*)::int bills, sum(balance) balance from outstanding_bills
    where org_id=$1 and as_on=$2${S} group by 1`, p);
  t.buckets = BUCKET_ORDER.map(n => b.find(x => x.name === n) || { name: n, bills: 0, balance: '0' });
  t.as_on = asOn;
  return t;
}

// ---------- which dates have data ----------
reportsRouter.get('/dates', wrap(async (req, res) => {
  const org = req.user.org_id;
  const rows = await q(`
    select doc_type t, doc_date::text d from doc_lines where org_id=$1 group by 1,2
    union all select 'outstanding', as_on::text from outstanding_bills where org_id=$1 group by 2
    union all select 'stock', as_on::text from stock_items where org_id=$1 group by 2
    union all select 'delivery', settled_on::text from settled_bills where org_id=$1 group by 2
    union all select 'collection', coll_date::text from collections where org_id=$1 group by 2
    order by 2 desc`, [org]);
  const latest = {};
  const days = {};
  for (const r of rows) {
    latest[r.t] ||= r.d;
    (days[r.d] ||= []).push(r.t);
  }
  res.json({ latest, days: Object.entries(days).slice(0, 400).map(([date, types]) => ({ date, types })) });
}));

// ---------- overview ----------
reportsRouter.get('/overview', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const [sales, cn, purchase, dn] = await Promise.all(['sales', 'credit_note', 'purchase', 'debit_note'].map(t => docTotals(t, p, s)));
  const receipts = await one(`with ${MONEY(s)} select count(*)::int n, coalesce(sum(amount),0) total,
      coalesce(sum(amount) filter (where mode='Cash'),0) cash, coalesce(sum(amount) filter (where mode<>'Cash'),0) bank from money`, p);
  const asOn = await latestSnapshot(p[0], p[2]) || await latestSnapshot(p[0]);   // outstanding is a position: show the nearest one we have
  const daily = await q(`with ${MONEY(s)}
    select days.d::text date, coalesce(s.taxable,0) sales, coalesce(r.amount,0) collected from
      (select doc_date d from doc_lines where ${W('sales', s)} union select d from money) days
      left join (select doc_date, sum(taxable) taxable from doc_lines where ${W('sales', s)} group by 1) s on s.doc_date=days.d
      left join (select d, sum(amount) amount from money group by 1) r on r.d=days.d
    order by 1`, p);
  res.json({
    sales, credit_note: cn, purchase, debit_note: dn, receipts,
    net_sales: (await one(`select ($1::numeric - $2::numeric) v`, [sales.taxable, cn.taxable])).v,
    outstanding: await outstandingSummary(p[0], asOn, s),
    brands: await byBrand('sales', p, 8, s),
    daily,
  });
}));

// ---------- settled / unsettled summary ----------
// For the dates chosen: sales bills, credit notes and (the latest) outstanding, split into settled and unsettled,
// plus whether any Delivery Report Collection file has been uploaded at all.
reportsRouter.get('/settlement', wrap(async (req, res) => {
  const p = range(req);
  const org = p[0];
  const files = await one(`select count(distinct bill_key)::int bills, count(distinct upload_id)::int files, max(settled_on)::text latest from settled_bills where org_id=$1`, [org]);
  const split = async type => {
    const row = async s => one(`select count(distinct doc_no)::int bills, coalesce(sum(taxable),0) taxable from doc_lines where ${W(type, s)}`, p);
    const [settled, unsettled] = await Promise.all([row('settled'), row('unsettled')]);
    return { settled, unsettled };
  };
  const [sales, credit_note] = await Promise.all([split('sales'), split('credit_note')]);
  res.json({ has_files: files.files > 0, settled_bills: files.bills, files: files.files, latest_load: files.latest, sales, credit_note });
}));

// Every bill in the Delivery Report Collection files loaded on the chosen dates, looked up in the Sales Register
// (any date): found with the same bill amount, found with a different amount, or not in any uploaded Sales Register.
reportsRouter.get('/settlement/check', wrap(async (req, res) => {
  const p = range(req);
  const rows = await q(`
    with sb as (
      select distinct on (bill_key) bill_key, bill_no, series, party_name, bill_amount, cash, cheque, credit, load_no, settled_on
      from settled_bills where org_id=$1 and settled_on between $2 and $3 order by bill_key, settled_on desc),
    reg as (
      select ${KEY('doc_lines.doc_no')} k, max(doc_no) doc_no, max(doc_date)::text date, max(party_name) party, max(doc_value) value
      from doc_lines where org_id=$1 and doc_type='sales'
        and (${KEY('doc_lines.doc_no')} in (select bill_key from sb)) is true
      group by 1)
    select sb.bill_key, sb.series, sb.bill_no, sb.party_name, sb.bill_amount, sb.cash, sb.cheque, sb.credit, sb.load_no, sb.settled_on::text settled_on,
           reg.doc_no reg_no, reg.date reg_date, reg.party reg_party, reg.value reg_value,
           case when reg.k is null then 'missing' when abs(reg.value - sb.bill_amount) <= 1 then 'match' else 'differs' end status
    from sb left join reg on reg.k = sb.bill_key
    order by case when reg.k is null then 1 when abs(reg.value - sb.bill_amount) <= 1 then 3 else 2 end, sb.settled_on, sb.bill_key`, p);
  const count = st => rows.filter(r => r.status === st).length;
  res.json({ summary: { bills: rows.length, match: count('match'), differs: count('differs'), missing: count('missing') }, rows: rows.slice(0, 5000) });
}));

// ---------- sales ----------
reportsRouter.get('/sales', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const totals = await docTotals('sales', p, s);
  const [brands, series, b2b, parties, skus, daily] = await Promise.all([
    byBrand('sales', p, 50, s),
    q(`select coalesce(nullif(substring(doc_no from '^[A-Za-z]+'),''),'Numbers only') name, count(distinct doc_no)::int invoices, sum(taxable) taxable
       from doc_lines where ${W('sales', s)} group by 1 order by 3 desc`, p),
    q(`select coalesce(gstr1_section, case when gstin is null then 'B2C' else 'B2B' end) name, count(distinct doc_no)::int invoices,
          sum(taxable) taxable, sum(cgst+sgst+igst+cess) tax
       from doc_lines where ${W('sales', s)} group by 1 order by 1`, p),
    q(`select party_code code, max(party_name) name, count(distinct doc_no)::int bills, sum(qty) qty, sum(taxable) taxable
       from doc_lines where ${W('sales', s)} group by party_code order by sum(taxable) desc limit 25`, p),
    q(`select sku_code code, max(sku_name) name, max(brand) brand, sum(qty) qty, sum(taxable) taxable
       from doc_lines where ${W('sales', s)} group by sku_code order by sum(taxable) desc limit 25`, p),
    q(`select doc_date::text date, sum(taxable) taxable, count(distinct doc_no)::int invoices from doc_lines where ${W('sales', s)} group by 1 order by 1`, p),
  ]);
  res.json({ totals, brands, series, b2b, parties, skus, daily,
    round_off: (await one(`select ($1::numeric - $2::numeric - $3::numeric) v`, [totals.value, totals.taxable, totals.tax])).v });
}));

// ---------- GST ----------
reportsRouter.get('/gst', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const [sales, cn, purchase, dn] = await Promise.all(['sales', 'credit_note', 'purchase', 'debit_note'].map(t => docTotals(t, p, s)));
  const pos = await one(`select ($1::numeric - $2::numeric) net_output, ($3::numeric - $4::numeric) net_input,
     ($1::numeric - $2::numeric) - ($3::numeric - $4::numeric) position`, [sales.tax, cn.tax, purchase.tax, dn.tax]);
  const hsn = await q(`select hsn, string_agg(distinct brand, ', ') brands, sum(qty) qty, sum(taxable) taxable,
      sum(cgst) cgst, sum(sgst) sgst, sum(igst) igst, sum(cess) cess, sum(cgst+sgst+igst+cess) tax
    from doc_lines where ${W('sales', s)} group by hsn order by sum(taxable) desc`, p);
  const rates = await q(`select (cgst_pct+sgst_pct+igst_pct)::text rate, sum(taxable) taxable, sum(cgst) cgst, sum(sgst) sgst, sum(igst) igst, sum(cess) cess
    from doc_lines where ${W('sales', s)} group by 1 order by 1`, p);
  const noGstin = await one(`select count(distinct doc_no)::int invoices, coalesce(sum(taxable),0) taxable from doc_lines
    where ${W('sales', s)} and upper(coalesce(party_type,''))='REGISTERED' and gstin is null`, p);
  res.json({ sales, credit_note: cn, purchase, debit_note: dn, ...pos, hsn, rates, no_gstin: noGstin });
}));

// ---------- returns ----------
reportsRouter.get('/returns', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const [cn, dn, sales] = await Promise.all([docTotals('credit_note', p, s), docTotals('debit_note', p), docTotals('sales', p, s)]);
  const [cnList, cnTypes, cnBrands, dnBrands, dnSkus, dnList] = await Promise.all([
    q(`select doc_no, doc_date::text date, max(party_name) party, max(note_type) type, count(*)::int lines, sum(qty) qty, max(doc_value) value
       from doc_lines where ${W('credit_note', s)} group by doc_no, doc_date order by doc_date, doc_no`, p),
    q(`select coalesce(note_type,'Not given') name, count(distinct doc_no)::int notes, sum(taxable) taxable, sum(cgst+sgst+igst+cess) tax
       from doc_lines where ${W('credit_note', s)} group by 1 order by 3 desc`, p),
    byBrand('credit_note', p, 50, s),
    byBrand('debit_note', p),
    q(`select max(sku_name) name, sum(qty) qty, sum(taxable) taxable from doc_lines where ${W('debit_note')}
       group by sku_code order by sum(taxable) desc limit 15`, p),
    q(`select doc_no, doc_date::text date, max(party_name) party, count(*)::int lines, sum(qty) qty, max(doc_value) value
       from doc_lines where ${W('debit_note')} group by doc_no, doc_date order by doc_date`, p),
  ]);
  res.json({ credit_note: cn, debit_note: dn, sales_taxable: sales.taxable, cn_list: cnList, cn_types: cnTypes,
    cn_brands: cnBrands, dn_brands: dnBrands, dn_skus: dnSkus, dn_list: dnList });
}));

// ---------- purchases ----------
reportsRouter.get('/purchases', wrap(async (req, res) => {
  const p = range(req);
  const totals = await docTotals('purchase', p);
  const [bills, brands] = await Promise.all([
    q(`select doc_no, doc_date::text date, max(supplier_bill_no) bill_no, max(supplier_bill_date)::text bill_date, max(party_name) supplier,
          count(*)::int lines, sum(qty) qty, sum(taxable) taxable, sum(cgst+sgst+igst+cess) tax, max(doc_value) value
       from doc_lines where ${W('purchase')} group by doc_no, doc_date order by doc_date, doc_no`, p),
    byBrand('purchase', p),
  ]);
  res.json({ totals, bills, brands });
}));

// ---------- money received ----------
// From the Daily Sales Collection Report and the cash / cheques taken at delivery (see MONEY), split by salesman and by shop
// into Cash / Cheque / Online (RTGS), plus what is still left to collect on settled bills.
const SPLIT = `count(*)::int n, sum(amount) amount,
  coalesce(sum(amount) filter (where mode='Cash'),0) cash, count(*) filter (where mode='Cash')::int cash_n,
  coalesce(sum(amount) filter (where mode='Cheque'),0) cheque, count(*) filter (where mode='Cheque')::int cheque_n,
  coalesce(sum(amount) filter (where mode='Online'),0) online, count(*) filter (where mode='Online')::int online_n`;

reportsRouter.get('/collections', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const M = `with ${MONEY(s)}`;
  const [totals, modes, people, parties, daily, files, left] = await Promise.all([
    one(`${M} select count(*)::int n, count(distinct bill_key)::int bills, coalesce(sum(amount),0) total from money`, p),
    q(`${M} select mode name, count(*)::int n, sum(amount) amount from money group by 1 order by 3 desc`, p),
    q(`${M} select collected_by key, collected_by name, ${SPLIT} from money group by 1
       order by (collected_by = 'At delivery') desc, sum(amount) desc`, p),
    q(`${M} select coalesce(party_code, party_name) key, max(party_name) name, max(party_code) code, ${SPLIT}
       from money group by 1 order by sum(amount) desc limit 50`, p),
    q(`${M} select d::text date, sum(amount) amount, count(*)::int n from money group by 1 order by 1`, p),
    one(`select (select count(*) from collections where org_id=$1)::int lines, (select max(coll_date)::text from collections where org_id=$1) latest`, [p[0]]),
    leftToCollect(p[0], p[2], s),
  ]);
  res.json({ totals, modes, people, parties, daily, has_files: files.lines > 0, latest: files.latest,
    left: left && { as_on: p[2], bills: left.length, total: left.reduce((x, r) => x + Number(r.left_amt), 0).toFixed(2), by_salesman: leftBySalesman(left) } });
}));

// Every payment for the chosen dates: all of them (no `by`), or those behind one salesman (by=person) or shop (by=party)
reportsRouter.get('/collections/receipts', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const key = String(req.query.key ?? '');
  const col = { person: 'collected_by', party: 'coalesce(party_code, party_name)' }[req.query.by];
  if (req.query.by && (!col || !key)) throw new HttpError(400, 'Please choose a salesman or a shop.');
  const receipts = await q(`with ${MONEY(s)}
    select v_no, d::text date, party_name, party_code, null city, collected_by, mode, null account, bank, cheque_no,
           cheque_date::text cheque_date, amount, bill_no
    from money ${col ? `where ${col} = $4` : ''}
    order by ${col ? `case mode when 'Cash' then 1 when 'Cheque' then 2 else 3 end, ` : ''}d, v_no limit 10000`, col ? [...p, key] : p);
  res.json({ receipts });
}));

// Settled bills still to be collected (as on the last chosen day), optionally for one salesman
reportsRouter.get('/collections/left', wrap(async (req, res) => {
  const p = range(req), s = settleOf(req);
  const rows = await leftToCollect(p[0], p[2], s) || [];
  const who = req.query.salesman;
  const statement = (await one(`select max(as_on)::text d from outstanding_bills where org_id=$1`, [p[0]]))?.d || null;
  res.json({ as_on: p[2], statement_as_on: statement, bills: who === undefined ? rows : rows.filter(r => r.salesman === who) });
}));

// ---------- stock ----------
// Stock in hand per item, counted from the uploaded files:
//   last stock count (Stock Statement) + bought (purchases) + came back from shops (credit notes)
//   − sold (sales) − sent back to the company (debit notes)
// Without a Stock Statement on or before "as on", the count starts at the first uploaded day (stock held before that
// isn't in any file). Each company's goods are counted on their own: its own files and its own Stock Statements, so a
// business with Cadbury and Britannia goods sees each company's stock separately (?company=cadbury|britannia).
//  - sold per day: sales in the 30 days up to "as on", over the days that have sales uploaded
//  - value: quantity × latest purchase rate on or before "as on" (or the statement's own rate)
const LOW_DAYS = 7, EXCESS_DAYS = 45, EXPIRY_DAYS = 60;
// rows of one company's uploads ($n = the company)
const OWN = n => ` and upload_id in (select id from uploads where org_id=$1 and company=$${n})`;
const STOCK_FILES = Object.values(REPORT_TYPES).filter(t => t.table === 'doc_lines' || t.key === 'stock').map(t => t.key);
const SIGNS = { opening: 1, bought: 1, returned_in: 1, sold: -1, returned_out: -1 };
const round3 = n => String(Number(n.toFixed(3)));

/** The companies whose stock this business can see (its own setting, plus any company it has files of) and the one asked for. */
async function stockCompany(req) {
  const setting = brandsIn(req.user.org_company);
  const have = (await q(`select distinct company from uploads where org_id=$1 and status='active' and company is not null
    and report_type = any($2::text[])`, [req.user.org_id, STOCK_FILES])).map(r => r.company);
  const companies = [...setting, ...BRANDS.filter(b => !setting.includes(b) && have.includes(b))];
  const company = companies.includes(req.query.company) ? req.query.company : companies[0];
  return { companies: companies.map(key => ({ key, name: COMPANIES[key] })), company };
}
// Britannia's files have no settled / unsettled bills: its stock always counts every bill
const stockSettle = (req, company) => (company === 'britannia' ? 'all' : settleOf(req) === 'settled' ? 'settled' : 'all');

reportsRouter.get('/stock', wrap(async (req, res) => {
  const org = req.user.org_id;
  const { companies, company } = await stockCompany(req);
  const s = stockSettle(req, company);
  const span = await one(`select min(doc_date)::text first, max(doc_date)::text last from doc_lines where org_id=$1${OWN(2)}`, [org, company]);
  const lastStatement = (await one(`select max(as_on)::text d from stock_items where org_id=$1${OWN(2)}`, [org, company]))?.d;
  const latest = [span?.last, lastStatement].filter(Boolean).sort().at(-1) || null;
  if (!latest) return res.json({ companies, company, as_on: null, items: [] });
  const asOn = ISO.test(req.query.as_on || '') ? req.query.as_on : latest;
  const base = (await one(`select max(as_on)::text d from stock_items where org_id=$1 and as_on <= $2${OWN(3)}`, [org, asOn, company]))?.d || null;
  const p = [org, asOn, base, company];   // $3 = statement date used as the starting point, or null = from the first upload

  const [items, window] = await Promise.all([
    q(`with st as (
         select sku_code, max(sku_name) name, max(brand) brand, sum(closing_qty) qty, max(mrp) mrp,
                sum(value) / nullif(sum(closing_qty), 0) rate,
                min(expiry) filter (where closing_qty > 0) expiry,
                coalesce(sum(closing_qty) filter (where expiry <= $2::date + ${EXPIRY_DAYS}), 0) expiring_qty
         from stock_items where org_id=$1 and as_on = $3::date${OWN(4)} group by sku_code),
       mv as (
         select sku_code, max(sku_name) name, max(brand) brand,
                coalesce(sum(qty) filter (where doc_type='purchase'), 0) bought,
                coalesce(sum(qty) filter (where doc_type='credit_note'), 0) returned_in,
                coalesce(sum(qty) filter (where doc_type='sales'), 0) sold,
                coalesce(sum(qty) filter (where doc_type='debit_note'), 0) returned_out
         from doc_lines where org_id=$1 and doc_date <= $2 and ($3::date is null or doc_date > $3::date)${OWN(4)}${LINES(s)} group by sku_code),
       s30 as (
         select sku_code, sum(qty) qty from doc_lines
         where org_id=$1 and doc_type='sales' and doc_date > $2::date - 30 and doc_date <= $2${OWN(4)}${LINES(s)} group by sku_code),
       pr as (
         select distinct on (sku_code) sku_code, taxable / nullif(qty, 0) rate from doc_lines
         where org_id=$1 and doc_type='purchase' and qty > 0 and doc_date <= $2${OWN(4)} order by sku_code, doc_date desc),
       mrp as (   -- latest MRP printed on any sales or purchase line up to "as on"
         select distinct on (sku_code) sku_code, mrp from doc_lines
         where org_id=$1 and mrp > 0 and doc_date <= $2${OWN(4)} order by sku_code, doc_date desc)
       select coalesce(st.sku_code, mv.sku_code) code, coalesce(st.name, mv.name) name, coalesce(st.brand, mv.brand) brand,
              coalesce(st.qty, 0) opening, coalesce(mv.bought, 0) bought, coalesce(mv.returned_in, 0) returned_in,
              coalesce(mv.sold, 0) sold, coalesce(mv.returned_out, 0) returned_out,
              coalesce(st.qty, 0) + coalesce(mv.bought, 0) + coalesce(mv.returned_in, 0) - coalesce(mv.sold, 0) - coalesce(mv.returned_out, 0) qty,
              round(coalesce(pr.rate, st.rate), 4) rate, coalesce(mrp.mrp, st.mrp) mrp, coalesce(s30.qty, 0) sold30,
              st.expiry::text expiry, coalesce(st.expiring_qty, 0) expiring_qty
       from st full outer join mv on mv.sku_code = st.sku_code
       left join s30 on s30.sku_code = coalesce(st.sku_code, mv.sku_code)
       left join pr on pr.sku_code = coalesce(st.sku_code, mv.sku_code)
       left join mrp on mrp.sku_code = coalesce(st.sku_code, mv.sku_code)`, p),
    one(`select count(distinct doc_date)::int days from doc_lines where org_id=$1 and doc_type='sales' and doc_date > $2::date - 30 and doc_date <= $2${OWN(3)}`, [org, asOn, company]),
  ]);

  // the whole count in one line: last count + bought + came back − sold − sent back = in stock (every item, also
  // the ones left out of the table below)
  const totals = { opening: 0, bought: 0, returned_in: 0, sold: 0, returned_out: 0, qty: 0 };
  const values = { opening: 0, bought: 0, returned_in: 0, sold: 0, returned_out: 0, qty: 0 };
  const days = window.days;
  for (const it of items) {
    const rate = it.rate == null ? null : Number(it.rate);
    for (const k of Object.keys(totals)) {
      totals[k] += Number(it[k]);
      if (rate != null) values[k] += Number(it[k]) * rate;
    }
    const qty = Number(it.qty), perDay = days ? Number(it.sold30) / days : 0;
    it.qty = round3(qty);
    it.value = it.rate != null && qty > 0 ? (qty * Number(it.rate)).toFixed(2) : qty > 0 ? null : '0.00';
    it.per_day = perDay.toFixed(2);
    it.cover = perDay > 0 && qty > 0 ? Math.floor(qty / perDay) : null;
    it.status = qty < 0 ? 'minus'
      : qty === 0 ? (perDay > 0 ? 'out' : 'none')
        : it.cover === null ? 'no_sales'
          : it.cover < LOW_DAYS ? 'low' : it.cover > EXCESS_DAYS ? 'excess' : 'ok';
    it.near_expiry = Number(it.expiring_qty) > 0 && qty > 0;
  }
  // items that never had stock in this period and aren't selling aren't worth a row
  const list = items.filter(i => i.status !== 'none')
    .sort((a, b) => Number(b.value || 0) - Number(a.value || 0) || Number(b.sold30) - Number(a.sold30));
  const sum = (l, k) => l.reduce((a, x) => a + Math.round(Number(x[k] || 0) * 100), 0) / 100;
  const inStock = list.filter(i => Number(i.qty) > 0);
  const brands = Object.values(inStock.reduce((m, i) => {
    const b = (m[i.brand || 'Other'] ||= { name: i.brand || 'Other', items: 0, qty: 0, value: 0 });
    b.items++; b.qty += Number(i.qty); b.value += Number(i.value || 0);
    return m;
  }, {})).map(b => ({ ...b, value: b.value.toFixed(2) })).sort((a, b) => b.value - a.value);
  const count = st => list.filter(i => i.status === st).length;
  res.json({
    companies, company,
    as_on: asOn, latest, first: span?.first || null, base, sales_days: days, settle: s,
    limits: { low: LOW_DAYS, excess: EXCESS_DAYS, expiry: EXPIRY_DAYS },
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round3(v)])),
    totals_value: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.toFixed(2)])),
    summary: {
      value: sum(inStock, 'value').toFixed(2), unvalued: inStock.filter(i => i.value == null).length,
      items: inStock.length, qty: sum(inStock, 'qty'),
      out: count('out'), low: count('low'), minus: count('minus'), no_sales: count('no_sales'),
      minus_qty: round3(-list.filter(i => i.status === 'minus').reduce((a, i) => a + Number(i.qty), 0)),
      excess_value: sum(list.filter(i => i.status === 'excess'), 'value').toFixed(2),
      no_sales_value: sum(list.filter(i => i.status === 'no_sales'), 'value').toFixed(2),
      near_expiry: list.filter(i => i.near_expiry).length,
    },
    brands, items: list,
  });
}));

// Stock check between two physical counts (Stock Statements) of one company: what the files say should be in the
// godown on the later count, against what was counted. A shortage is stock that left without a bill (or a file that
// is missing); extra stock is stock that came in without a purchase in the files (or a bill made but the goods not sent).
reportsRouter.get('/stock/check', wrap(async (req, res) => {
  const org = req.user.org_id;
  const { companies, company } = await stockCompany(req);
  const counts = await q(`select as_on::text d, count(distinct sku_code)::int items, sum(closing_qty) qty from stock_items
    where org_id=$1${OWN(2)} group by as_on order by as_on desc limit 120`, [org, company]);
  const out = { companies, company, counts };
  if (counts.length < 2) return res.json({ ...out, check: null });
  const isCount = d => counts.some(c => c.d === d);
  let to = isCount(req.query.to) ? req.query.to : counts[0].d;
  let from = isCount(req.query.from) && req.query.from < to ? req.query.from : counts.find(c => c.d < to)?.d;
  if (!from) [to, from] = [counts[0].d, counts[1].d];
  const p = [org, from, to, company];

  const [rows, gaps] = await Promise.all([
    q(`with a as (select sku_code, max(sku_name) name, max(brand) brand, sum(closing_qty) qty, sum(value) / nullif(sum(closing_qty), 0) rate
           from stock_items where org_id=$1 and as_on = $2::date${OWN(4)} group by sku_code),
         b as (select sku_code, max(sku_name) name, max(brand) brand, sum(closing_qty) qty, sum(value) / nullif(sum(closing_qty), 0) rate
           from stock_items where org_id=$1 and as_on = $3::date${OWN(4)} group by sku_code),
         mv as (select sku_code, max(sku_name) name, max(brand) brand,
                  coalesce(sum(qty) filter (where doc_type='purchase'), 0) bought,
                  coalesce(sum(qty) filter (where doc_type='credit_note'), 0) returned_in,
                  coalesce(sum(qty) filter (where doc_type='sales'), 0) sold,
                  coalesce(sum(qty) filter (where doc_type='debit_note'), 0) returned_out
           from doc_lines where org_id=$1 and doc_date > $2::date and doc_date <= $3::date${OWN(4)} group by sku_code),
         pr as (select distinct on (sku_code) sku_code, taxable / nullif(qty, 0) rate from doc_lines
           where org_id=$1 and doc_type='purchase' and qty > 0 and doc_date <= $3::date${OWN(4)} order by sku_code, doc_date desc)
       select coalesce(a.sku_code, b.sku_code, mv.sku_code) code, coalesce(b.name, a.name, mv.name) name, coalesce(b.brand, a.brand, mv.brand) brand,
              coalesce(a.qty, 0) opening, coalesce(mv.bought, 0) bought, coalesce(mv.returned_in, 0) returned_in,
              coalesce(mv.sold, 0) sold, coalesce(mv.returned_out, 0) returned_out, coalesce(b.qty, 0) counted, b.sku_code is not null in_count,
              round(coalesce(pr.rate, b.rate, a.rate), 4) rate
       from a full join b on b.sku_code = a.sku_code
       full join mv on mv.sku_code = coalesce(a.sku_code, b.sku_code)
       left join pr on pr.sku_code = coalesce(a.sku_code, b.sku_code, mv.sku_code)`, p),
    // days between the counts without a sales file: until they are uploaded, their sales look like missing stock
    q(`select d::date::text as gap_day from generate_series($2::date + 1, $3::date, interval '1 day') d
       where not exists (select 1 from doc_lines where org_id=$1 and doc_type='sales' and doc_date = d::date${OWN(4)})
       order by 1`, p),
  ]);

  const t = { opening: 0, bought: 0, returned_in: 0, sold: 0, returned_out: 0, expected: 0, counted: 0,
    short_qty: 0, short_value: 0, extra_qty: 0, extra_value: 0, unvalued: 0 };
  const items = [];
  for (const r of rows) {
    const expected = Object.entries(SIGNS).reduce((a, [k, sign]) => a + sign * Number(r[k]), 0);
    const diff = Number(r.counted) - expected;
    const rate = r.rate == null ? null : Number(r.rate);
    const it = { ...r, ...Object.fromEntries(['opening', 'bought', 'returned_in', 'sold', 'returned_out', 'counted'].map(k => [k, round3(Number(r[k]))])),
      expected: round3(expected), diff: round3(diff),
      diff_value: rate == null ? null : (diff * rate).toFixed(2),
      status: Math.abs(diff) < 0.0005 ? 'ok' : diff < 0 ? 'short' : 'extra' };
    for (const k of Object.keys(SIGNS)) t[k] += Number(r[k]);
    t.expected += expected; t.counted += Number(r.counted);
    if (it.status === 'short') { t.short_qty -= diff; t.short_value -= rate == null ? 0 : diff * rate; }
    if (it.status === 'extra') { t.extra_qty += diff; t.extra_value += rate == null ? 0 : diff * rate; }
    if (it.status !== 'ok' && rate == null) t.unvalued++;
    items.push(it);
  }
  // biggest money first: what to look at first
  items.sort((x, y) => (x.status === 'ok') - (y.status === 'ok') || Math.abs(Number(y.diff_value || 0)) - Math.abs(Number(x.diff_value || 0)) || Math.abs(y.diff) - Math.abs(x.diff));
  const n = st => items.filter(i => i.status === st).length;
  res.json({
    ...out,
    check: {
      from, to, items,
      totals: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, k.endsWith('_value') ? v.toFixed(2) : k === 'unvalued' ? v : round3(v)])),
      items_checked: items.length, items_ok: n('ok'), items_short: n('short'), items_extra: n('extra'),
      days_without_sales: gaps.map(g => g.gap_day),
    },
  });
}));

// Every purchase, sale and return of one item over the period the Stock page counts (or between two counts: ?from=),
// with the running stock
reportsRouter.get('/stock/item', wrap(async (req, res) => {
  const org = req.user.org_id;
  const code = String(req.query.code || '');
  const asOn = ISO.test(req.query.as_on || '') ? req.query.as_on : null;
  if (!code || !asOn) throw new HttpError(400, 'Please choose an item.');
  const { company } = await stockCompany(req);
  const s = stockSettle(req, company);
  const base = ISO.test(req.query.from || '') && req.query.from < asOn ? req.query.from
    : (await one(`select max(as_on)::text d from stock_items where org_id=$1 and as_on <= $2${OWN(3)}`, [org, asOn, company]))?.d || null;
  const opening = base ? (await one(`select coalesce(sum(closing_qty),0) q from stock_items where org_id=$1 and as_on=$2 and sku_code=$3${OWN(4)}`, [org, base, code, company])).q : '0';
  const lines = await q(`select doc_date::text date, doc_type type, doc_no, party_name, party_code, sum(qty) qty, sum(taxable) taxable
    from doc_lines where org_id=$1 and sku_code=$2 and doc_date <= $3 and ($4::date is null or doc_date > $4::date)${OWN(5)}${LINES(s)}
    group by doc_date, doc_type, doc_no, party_name, party_code
    order by doc_date, case doc_type when 'purchase' then 1 when 'credit_note' then 2 when 'debit_note' then 3 else 4 end, doc_no
    limit 5000`, [org, code, asOn, base, company]);
  let bal = Number(opening);
  for (const l of lines) {
    const inward = l.type === 'purchase' || l.type === 'credit_note';
    l.in = inward ? l.qty : null;
    l.out = inward ? null : l.qty;
    bal += (inward ? 1 : -1) * Number(l.qty);
    l.balance = round3(bal);
  }
  res.json({ base, opening, closing: round3(bal), lines: lines.reverse() });   // newest first
}));

// In and out per item for the chosen dates, from the registers (works without a Stock Statement)
reportsRouter.get('/stock/movement', wrap(async (req, res) => {
  const p = range(req);
  const { company } = await stockCompany(req);
  const s = company === 'britannia' ? 'all' : settleOf(req);
  const items = await q(`select sku_code code, max(sku_name) name, max(brand) brand,
      coalesce(sum(qty) filter (where doc_type='purchase'),0) purchased,
      coalesce(sum(qty) filter (where doc_type='sales'),0) sold,
      coalesce(sum(qty) filter (where doc_type='credit_note'),0) returned_in,
      coalesce(sum(qty) filter (where doc_type='debit_note'),0) returned_out
    from doc_lines where org_id=$1 and doc_date between $2 and $3${OWN(4)}${LINES(s)} group by sku_code
    order by sum(qty) filter (where doc_type='sales') desc nulls last limit 2000`, [...p, company]);
  for (const i of items) i.net = round3(Number(i.purchased) + Number(i.returned_in) - Number(i.sold) - Number(i.returned_out));
  res.json({ company, items });
}));

// ---------- outstanding ----------
reportsRouter.get('/outstanding', wrap(async (req, res) => {
  const org = req.user.org_id;
  const snapshots = (await q(`select as_on::text d from outstanding_bills where org_id=$1 group by 1 order by 1 desc limit 60`, [org])).map(r => r.d);
  const asOn = ISO.test(req.query.as_on || '') ? req.query.as_on : await latestSnapshot(org, ISO.test(req.query.to || '') ? req.query.to : null) || snapshots[0];
  if (!asOn) return res.json({ snapshots, summary: null });
  const p = [org, asOn], s = settleOf(req), S = settleSql(s, 'outstanding_bills.bill_no');
  const [summary, salesmen, parties, oldest] = await Promise.all([
    outstandingSummary(org, asOn, s),
    q(`select salesman name, count(*)::int bills,
          coalesce(sum(balance) filter (where age_weeks <= 1),0) b1, coalesce(sum(balance) filter (where age_weeks between 2 and 4),0) b2,
          coalesce(sum(balance) filter (where age_weeks between 5 and 8),0) b3, coalesce(sum(balance) filter (where age_weeks between 9 and 12),0) b4,
          coalesce(sum(balance) filter (where age_weeks > 12),0) b5, sum(balance) total
       from outstanding_bills where org_id=$1 and as_on=$2${S} group by 1 order by sum(balance) desc`, p),
    q(`select coalesce(party_code,'') code, max(party_name) name, max(salesman) salesman, count(*)::int bills, max(age_weeks) oldest, sum(balance) balance
       from outstanding_bills where org_id=$1 and as_on=$2${S} group by coalesce(party_code, party_name), party_code order by sum(balance) desc limit 25`, p),
    q(`select bill_date::text date, bill_no, party_name, salesman, age_weeks, balance from outstanding_bills
       where org_id=$1 and as_on=$2${S} order by age_weeks desc, bill_date limit 20`, p),
  ]);
  res.json({ snapshots, as_on: asOn, summary, salesmen, parties, oldest });
}));

// Every unpaid bill of one salesman in a statement (Salesman-wise table on the Outstanding page)
reportsRouter.get('/outstanding/salesman', wrap(async (req, res) => {
  const org = req.user.org_id;
  const asOn = ISO.test(req.query.as_on || '') ? req.query.as_on : await latestSnapshot(org);
  const bills = await q(`select bill_date::text date, bill_no, trn, party_name, party_code, bill_amount, received, balance, age_weeks
    from outstanding_bills where org_id=$1 and as_on=$2 and salesman is not distinct from $3${settleSql(settleOf(req), 'outstanding_bills.bill_no')}
    order by age_weeks desc, bill_date, bill_no limit 10000`, [org, asOn, req.query.name ?? null]);
  res.json({ as_on: asOn, bills });
}));

// "How much does this party owe?" — search box on the Outstanding page
reportsRouter.get('/outstanding/search', wrap(async (req, res) => {
  const term = String(req.query.q || '').trim();
  if (term.length < 2) return res.json({ bills: [] });
  const asOn = ISO.test(req.query.as_on || '') ? req.query.as_on : await latestSnapshot(req.user.org_id);
  const bills = await q(`select bill_date::text date, bill_no, party_name, party_code, salesman, bill_amount, received, balance, age_weeks
    from outstanding_bills where org_id=$1 and as_on=$2 and (party_name ilike $3 or party_code ilike $3 or bill_no ilike $3)${settleSql(settleOf(req), 'outstanding_bills.bill_no')}
    order by party_name, bill_date limit 300`, [req.user.org_id, asOn, '%' + term.replace(/[%_]/g, '') + '%']);
  res.json({ as_on: asOn, bills });
}));

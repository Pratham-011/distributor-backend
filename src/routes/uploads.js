import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import Decimal from 'decimal.js';
import { db, bulkInsert } from '../db.js';
import { requireAuth, requireRole, hasRole } from '../auth.js';
import { HttpError, wrap, uuidParam } from '../http.js';
import { logActivity, periodText } from '../activity.js';
import { putFile, getFile, removeFile } from '../storage.js';
import { REPORT_TYPES, typesFor, typeAllowed, suggestMapping } from '../excel/reportTypes.js';
import { readGrid, guessHeaderRow, bannerOf, headersOf, detectType, periodOf, bodyOf, signatureOf, sha256, cellText } from '../excel/read.js';
import { applyMapping } from '../excel/importer.js';
import { addDerived } from '../excel/britannia.js';
import { COMPANIES, brandsIn } from '../company.js';
import { inLine, jobIdOf, jobState } from '../excel/queue.js';

const TMP = process.env.TMP_UPLOAD_DIR || './data/tmp';
const TMP_TTL_MS = 2 * 60 * 60 * 1000;
// largest file accepted; the browser gets it from /meta, and http.js uses the same setting for its message
export const MAX_FILE_MB = Number(process.env.MAX_FILE_MB) || 25;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 20 } });

export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);
uploadsRouter.param('id', uuidParam);

// ---------- helpers ----------
async function saveTmp(orgId, file) {
  const token = crypto.randomUUID();
  await fs.mkdir(TMP, { recursive: true });
  await fs.writeFile(path.join(TMP, token + '.bin'), file.buffer);
  await fs.writeFile(path.join(TMP, token + '.json'), JSON.stringify({ org_id: orgId, name: file.originalname, size: file.size, at: Date.now() }));
  return token;
}
async function loadTmp(orgId, token) {
  if (!/^[0-9a-f-]{36}$/.test(token || '')) throw new HttpError(400, 'Bad file reference.');
  try {
    const meta = JSON.parse(await fs.readFile(path.join(TMP, token + '.json'), 'utf8'));
    if (meta.org_id !== orgId) throw new Error();
    const buffer = await fs.readFile(path.join(TMP, token + '.bin'));
    return { meta, buffer };
  } catch {
    throw new HttpError(410, 'This file has expired. Please choose it again.');
  }
}
async function dropTmp(token) {
  await fs.rm(path.join(TMP, token + '.bin'), { force: true });
  await fs.rm(path.join(TMP, token + '.json'), { force: true });
}
export async function cleanTmp() {
  try {
    for (const f of await fs.readdir(TMP)) {
      if (!f.endsWith('.json')) continue;
      const meta = JSON.parse(await fs.readFile(path.join(TMP, f), 'utf8'));
      if (Date.now() - meta.at > TMP_TTL_MS) await dropTmp(f.replace('.json', ''));
    }
  } catch { /* nothing to clean */ }
}

// Reading a big file takes seconds of uninterrupted work; a short pause between stages lets the server answer
// other requests (progress questions, reports, health checks) in between.
const breathe = () => new Promise(r => setImmediate(r));

// ids of suggested corrections the person accepted, like "134:discount"
const acceptList = a => (Array.isArray(a) ? a.filter(x => typeof x === 'string' && /^\d+:[a-z_]+$/.test(x)).slice(0, 20000) : []);

const companyOfUser = user => user.org_company || 'cadbury';

/**
 * Whose stock a Stock Statement is. A business of one company: that company's. A business with both companies'
 * goods says which (the upload screen asks, with our guess from the item codes already chosen).
 */
function stockCompanyOf(user, chosen) {
  const brands = brandsIn(companyOfUser(user));
  if (brands.length === 1) return brands[0];
  if (brands.includes(chosen)) return chosen;
  throw new HttpError(400, `Please choose whose stock this is: ${brands.map(b => COMPANIES[b]).join(' or ')}.`);
}

/** Our guess for a Stock Statement of a business with both companies: the company most of its item codes were bought or sold under. */
async function guessStockCompany(orgId, body, codeColumn, brands) {
  const codes = codeColumn ? [...new Set(body.rows.map(r => cellText(r[codeColumn]).replace(/^0+(?=\d)/, '')).filter(Boolean))].slice(0, 5000) : [];
  if (!codes.length) return brands[0];
  const hits = (await db.query(
    `select u.company, count(distinct d.sku_code)::int n from doc_lines d join uploads u on u.id = d.upload_id
     where d.org_id=$1 and d.sku_code = any($2::text[]) group by u.company order by n desc`, [orgId, codes])).rows;
  return hits.find(h => brands.includes(h.company))?.company || brands[0];
}

/**
 * The GST rate (CGST + SGST + IGST %) of each Britannia item: from its latest purchase, else from earlier
 * Britannia sales lines. The GST on a sale is at the same rate as on the purchase.
 */
async function gstRates(orgId) {
  const rows = (await db.query(
    `select distinct on (sku_code) sku_code, pct, tax, taxable from (
       select d.sku_code, d.cgst_pct + d.sgst_pct + d.igst_pct pct, d.cgst + d.sgst + d.igst tax, d.taxable,
              case when d.doc_type = 'purchase' then 1 else 2 end pri, d.doc_date, d.id
       from doc_lines d join uploads u on u.id = d.upload_id
       where d.org_id=$1 and u.company='britannia' and u.status='active' and d.doc_type in ('purchase','sales') and d.taxable > 0
         and (d.doc_type = 'purchase' or d.cgst_pct + d.sgst_pct + d.igst_pct > 0)) x
     order by sku_code, pri, doc_date desc, id desc`, [orgId])).rows;
  const RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];
  const out = new Map();
  for (const r of rows) {
    let pct = new Decimal(r.pct);
    // a purchase line without the % printed: the rate its GST amount is of the taxable amount
    if (pct.isZero() && Number(r.tax) > 0) {
      const got = Number(r.tax) / Number(r.taxable) * 100;
      pct = new Decimal(RATES.reduce((a, x) => (Math.abs(x - got) < Math.abs(a - got) ? x : a), 0));
    }
    out.set(String(r.sku_code).trim(), pct);
  }
  return out;
}

/**
 * The mapping applied to a file's rows. A file type may first read what it needs from the rest of the workbook,
 * its file name and earlier uploads (prepare; Britannia: the sheet date, GST rates), and add to the rows after.
 */
async function importRows(orgId, type, buffer, fileName, body, mapping, opts) {
  const T = REPORT_TYPES[type];
  const ctx = T.prepare ? await T.prepare({ buffer, fileName, rates: () => gstRates(orgId) }) : null;
  const r = applyMapping(type, body, mapping, { ...opts, ctx });
  if (!r.errors) T.afterImport?.(buffer, r, ctx);
  return r;
}

function sampleValues(body, headers) {
  const out = {};
  for (const h of headers) {
    const vals = [];
    for (const r of body.rows) {
      const v = cellText(r[h]);
      if (v && !vals.includes(v)) vals.push(v);
      if (vals.length >= 3) break;
    }
    out[h] = vals;
  }
  return out;
}

async function overlapInfo(orgId, type, period, hash, stockCompany = null) {
  const dup = (await db.query(
    `select id, created_at, file_name from uploads where org_id=$1 and file_hash=$2 and status='active' limit 1`, [orgId, hash])).rows[0];
  let existing = [];
  // settled-bill files add up (many loads a day): only the very same file counts as a repeat
  if (period.from && period.to && !REPORT_TYPES[type]?.additive) {
    existing = (await db.query(
      `select id, file_name, period_from, period_to, created_at, row_count from uploads
       where org_id=$1 and report_type=$2 and status='active' and period_from <= $4 and period_to >= $3
         and ($5::text is null or company = $5)
       order by created_at`, [orgId, type, period.from, period.to, stockCompany])).rows;
  }
  return { duplicate: dup || null, existing };
}

/**
 * Everything the mapping screen needs for one file. The file is read once; when the person has chosen
 * columns (opts.mapping) the check runs with those, otherwise with the saved format or our suggestion.
 */
async function analyse(orgId, buffer, fileName, opts = {}) {
  await breathe();
  let { grid } = readGrid(buffer, fileName);
  await breathe();
  const headerRow = opts.header_row ?? guessHeaderRow(grid);
  const banner = bannerOf(grid, headerRow);
  const headers = headersOf(grid, headerRow);
  const company = opts.company || 'cadbury';
  const type = opts.report_type || detectType(banner, headers, company);
  if (REPORT_TYPES[type]?.hidden) {
    throw new HttpError(400, `The ${REPORT_TYPES[type].label} is no longer used. Money received now comes from the Daily Sales Collection Report and the Delivery Report Collection: please upload those instead.`);
  }
  if (type && !typeAllowed(REPORT_TYPES[type], company)) throw new HttpError(400, 'This kind of file is not used by your business.');
  const period = periodOf(banner);
  const body = bodyOf(grid, headerRow, headers);
  if (type) addDerived(REPORT_TYPES[type], headers, body);
  const hash = sha256(buffer);

  const result = {
    file_name: fileName, size: buffer.length, header_row: headerRow, banner: banner.slice(0, 8),
    headers, samples: sampleValues(body, headers), data_rows: body.rows.length, has_totals: !!body.totals,
    rows_preview: grid.slice(0, Math.min(grid.length, 30)).map((r, i) => ({ row: i + 1, text: r.map(cellText).filter(Boolean).slice(0, 6).join(' · ') })),
    report_type: type, period, template: null, mapping: {}, date_format: 'DMY', needs_mapping: true,
  };
  grid = null;   // everything needed from the sheet is in body / result now
  if (!type) return result;

  const sig = signatureOf(type, headers);
  const tpl = (await db.query(
    `select * from mapping_templates where org_id=$1 and report_type=$2 and signature=$3`, [orgId, type, sig])).rows[0];
  if (tpl && tpl.header_row === headerRow) {
    Object.assign(result, { template: { id: tpl.id, name: tpl.name }, mapping: tpl.mapping, date_format: tpl.date_format });
  } else {
    // new layout: start from the latest saved format for this type, fill the rest by name
    const prev = (await db.query(
      `select * from mapping_templates where org_id=$1 and report_type=$2 order by updated_at desc limit 1`, [orgId, type])).rows[0];
    const guess = suggestMapping(type, headers);
    const carried = {};
    const keys = new Set(REPORT_TYPES[type].fields.map(f => f.key));
    if (prev) for (const [k, h] of Object.entries(prev.mapping)) if (keys.has(k) && headers.includes(h)) carried[k] = h;
    result.mapping = { ...guess, ...carried };
    if (prev) result.date_format = prev.date_format;
  }
  if (opts.mapping) {
    result.mapping = opts.mapping;
    result.date_format = opts.date_format || result.date_format;
  }
  await breathe();
  // a Stock Statement is one company's stock; with both companies' goods the person says whose (we guess first)
  const brands = brandsIn(company);
  let stockCompany = null;
  if (type === 'stock') {
    stockCompany = brands.includes(opts.stock_company) ? opts.stock_company
      : brands.length > 1 ? await guessStockCompany(orgId, body, result.mapping.sku_code, brands) : brands[0];
  }
  // Dry run so the person sees problems before saving (it uses up the rows read from the sheet)
  const dry = await importRows(orgId, type, buffer, fileName, body, result.mapping, { dateFormat: result.date_format, banner: period, homeState: opts.homeState, accept: opts.accept, company: stockCompany || company });
  result.check = { errors: dry.errors, issues: dry.issues, reconciliation: dry.reconciliation, stats: dry.stats, period: dry.period };
  result.needs_mapping = !result.template || dry.errors;
  if (stockCompany) Object.assign(result, { stock_company: stockCompany, stock_companies: brands.length > 1 ? brands : null });
  Object.assign(result, await overlapInfo(orgId, type, dry.period, hash, stockCompany));
  return result;
}

// ---------- routes ----------
uploadsRouter.get('/meta', (req, res) => {
  const types = typesFor(companyOfUser(req.user));
  res.json({ max_file_mb: MAX_FILE_MB, types, fields: Object.fromEntries(types.map(t => [t.key, REPORT_TYPES[t.key].fields.map(({ key, label, kind, required }) => ({ key, label, kind, required: !!required }))])) });
});

uploadsRouter.post('/preview', requireRole('writer'), upload.array('files', 20), wrap(async (req, res) => {
  if (!req.files?.length) throw new HttpError(400, 'Please choose at least one file.');
  cleanTmp();
  const job = jobIdOf(req);
  const out = [];
  for (const f of req.files) {
    f.originalname = Buffer.from(f.originalname, 'latin1').toString('utf8');
    if (!/\.(xlsx?|csv)$/i.test(f.originalname)) { out.push({ file_name: f.originalname, error: 'Only Excel (.xls, .xlsx) or CSV files can be uploaded.' }); continue; }
    try {
      const token = await saveTmp(req.user.org_id, f);
      out.push({ token, ...(await inLine(job, () => analyse(req.user.org_id, f.buffer, f.originalname, { homeState: req.user.org_state, company: companyOfUser(req.user) }))) });
    } catch (e) {
      out.push({ file_name: f.originalname, error: e instanceof HttpError ? e.message : (e.message || 'Could not read this file.') });
    }
  }
  res.json({ files: out });
}));

// the person removed a file from the list before saving it
uploadsRouter.delete('/preview/:token', requireRole('writer'), wrap(async (req, res) => {
  const token = req.params.token;
  if (!/^[0-9a-f-]{36}$/.test(token)) throw new HttpError(400, 'Bad file reference.');
  try {
    const meta = JSON.parse(await fs.readFile(path.join(TMP, token + '.json'), 'utf8'));
    if (meta.org_id === req.user.org_id) await dropTmp(token);
  } catch { /* already gone */ }
  res.json({ ok: true });
}));

// re-analyse after the person changes the header row, the file type or the column choices
uploadsRouter.post('/preview/:token', requireRole('writer'), wrap(async (req, res) => {
  const { meta, buffer } = await loadTmp(req.user.org_id, req.params.token);
  const opts = { header_row: req.body.header_row, report_type: req.body.report_type, homeState: req.user.org_state, company: companyOfUser(req.user), stock_company: req.body.stock_company };
  if (req.body.mapping) Object.assign(opts, { mapping: req.body.mapping, date_format: req.body.date_format, accept: acceptList(req.body.accept) });
  const a = await inLine(jobIdOf(req), () => analyse(req.user.org_id, buffer, meta.name, opts));
  res.json({ token: req.params.token, ...a });
}));

uploadsRouter.post('/commit', requireRole('writer'), wrap(async (req, res) => {
  const { token, report_type, header_row, mapping, date_format = 'DMY', save_template = true, template_name } = req.body;
  const T = REPORT_TYPES[report_type];
  if (!T || T.hidden) throw new HttpError(400, 'Please choose what kind of file this is.');
  if (!typeAllowed(T, companyOfUser(req.user))) throw new HttpError(400, 'This kind of file is not used by your business.');
  // whose goods the file is about: the file type says, except a Stock Statement (one company's stock)
  const company = T.company || stockCompanyOf(req.user, req.body.stock_company);
  const { meta, buffer } = await loadTmp(req.user.org_id, token);
  // the whole save holds the file's rows in memory, so it takes its turn in the line like a check
  return inLine(jobIdOf(req), () => commitFile(req, res, { token, report_type, header_row, mapping, date_format, save_template, template_name, T, meta, buffer, company }));
}));

async function commitFile(req, res, { token, report_type, header_row, mapping, date_format, save_template, template_name, T, meta, buffer, company }) {
  await breathe();
  let { grid } = readGrid(buffer, meta.name);
  await breathe();
  const headers = headersOf(grid, header_row);
  const banner = periodOf(bannerOf(grid, header_row));
  const body = bodyOf(grid, header_row, headers);
  grid = null;
  addDerived(T, headers, body);
  for (const h of Object.values(mapping || {})) if (h && !headers.includes(h)) throw new HttpError(400, `Column "${h}" is not in this file.`);
  const accept = acceptList(req.body.accept);
  await breathe();
  const r = await importRows(req.user.org_id, report_type, buffer, meta.name, body, mapping, { dateFormat: date_format, banner, homeState: req.user.org_state, accept, company });
  const corrections = r.issues.find(i => i.corrections)?.corrections || [];
  if (r.errors) throw new HttpError(422, 'This file has problems that must be fixed before saving.', { issues: r.issues, reconciliation: r.reconciliation });

  const orgId = req.user.org_id;
  const hash = sha256(buffer);
  const uploadId = crypto.randomUUID();
  const key = `${orgId}/${(r.period.from || 'undated').slice(0, 7)}/${uploadId}/${meta.name.replace(/[^\w.\- ]+/g, '_')}.gz`;
  const storedBytes = await putFile(key, buffer);

  let replaced = [];
  try {
    replaced = await db.tx(async t => {
      // 1. saved format
      let templateId = null;
      if (save_template) {
        const sig = signatureOf(report_type, headers);
        const name = (template_name || `${T.label} format`).slice(0, 80);
        templateId = (await t.query(
          `insert into mapping_templates (org_id, report_type, name, signature, headers, header_row, mapping, date_format, created_by, times_used)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,1)
           on conflict (org_id, report_type, signature) do update
             set mapping=excluded.mapping, header_row=excluded.header_row, date_format=excluded.date_format,
                 name=coalesce(nullif($3,''), mapping_templates.name), updated_at=now(), times_used=mapping_templates.times_used+1
           returning id`,
          [orgId, report_type, name, sig, JSON.stringify(headers), header_row, JSON.stringify(mapping), date_format, req.user.id])).rows[0].id;
      }

      // 2. replace earlier data for the same dates (or the same bills)
      const rep = await replaceExisting(t, orgId, report_type, r.period, hash, r.rows, company);

      // 3. upload record
      await t.query(
        `insert into uploads (id, org_id, report_type, file_name, file_hash, size_bytes, stored_bytes, storage_path, period_from, period_to,
                              row_count, totals_ok, reconciliation, issues, template_id, uploaded_by, import_settings, company)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [uploadId, orgId, report_type, meta.name, hash, buffer.length, storedBytes, key, r.period.from, r.period.to,
          r.rows.length, r.reconciliation.every(x => x.status !== 'mismatch'), JSON.stringify(r.reconciliation),
          JSON.stringify(r.issues), templateId, req.user.id, JSON.stringify({ header_row, mapping, date_format, accept: corrections.map(c => c.id) }), company]);

      // 4. rows
      await insertRows(t, T, orgId, uploadId, report_type, r);
      return rep;
    });
  } catch (e) {
    await removeFile(key).catch(() => {});
    throw e;
  }
  await dropTmp(token);
  await logActivity(req, 'upload.saved',
    `Uploaded ${T.label} "${meta.name}" for ${periodText(r.period.from, r.period.to)} (${r.rows.length} rows)` +
      (replaced.length ? `, replacing ${replaced.map(n => `"${n}"`).join(', ')}` : '') +
      (corrections.length ? `, with ${corrections.length} accepted correction${corrections.length > 1 ? 's' : ''} (` +
        corrections.slice(0, 5).map(c => `row ${c.row} ${c.label} ${c.from} → ${c.to}`).join('; ') + (corrections.length > 5 ? '; …' : '') + ')' : ''),
    { upload_id: uploadId, report_type, company, file_name: meta.name, period: r.period, rows: r.rows.length, replaced, corrections });
  res.json({
    upload: { id: uploadId, report_type, company, file_name: meta.name, period: r.period, rows: r.rows.length, stored_bytes: storedBytes, size_bytes: buffer.length },
    stats: r.stats, issues: r.issues, reconciliation: r.reconciliation, replaced,
  });
}

// Where a file is in the line (the browser asks while it waits for an upload, check or save)
uploadsRouter.get('/progress/:job', (req, res) => res.json(jobState(req.params.job)));

// rows left in each of these uploads; one with none left is marked replaced
async function recount(t, table, ids) {
  for (const id of ids) {
    const n = (await t.query(`select count(*)::int n from ${table} where upload_id=$1`, [id])).rows[0].n;
    await t.query(`update uploads set row_count=$1, status=case when $1=0 then 'replaced' else status end where id=$2`, [n, id]);
  }
}

async function replaceExisting(t, orgId, type, period, hash, rows = [], company = null) {
  const T = REPORT_TYPES[type];
  if (T.additive) {
    // files of this kind add up: uploading the very same file again replaces its earlier copy, nothing else
    const same = (await t.query(`select id, file_name from uploads where org_id=$1 and report_type=$2 and status='active' and file_hash=$3`, [orgId, type, hash])).rows;
    for (const o of same) {
      await t.query(`delete from ${T.table} where upload_id=$1`, [o.id]);
      await t.query(`update uploads set row_count=0, status='replaced' where id=$1`, [o.id]);
    }
    // ...and a bill that is in an earlier file of this kind is replaced by the new file's copy of it (a corrected sheet)
    const docs = T.replaceBy === 'doc_no' ? [...new Set(rows.map(x => x.doc_no))] : [];
    if (!docs.length) return same.map(o => o.file_name);
    const hit = (await t.query(
      `delete from doc_lines d using uploads u where u.id=d.upload_id and u.org_id=$1 and u.report_type=$2 and u.status='active'
         and d.org_id=$1 and d.doc_no = any($3::text[]) returning d.upload_id, u.file_name`, [orgId, type, docs])).rows;
    const ids = [...new Set(hit.map(h => h.upload_id))];
    await recount(t, 'doc_lines', ids);
    return [...new Set([...same.map(o => o.file_name), ...hit.map(h => h.file_name)])];
  }
  if (!period.from || !period.to) return [];
  // a Stock Statement replaces only the same company's statement (a business may count Cadbury and Britannia separately)
  const own = type === 'stock' ? company : null;
  const olds = (await t.query(
    `select id, file_name from uploads where org_id=$1 and report_type=$2 and status='active' and period_from <= $4 and period_to >= $3
       and ($5::text is null or company = $5)`,
    [orgId, type, period.from, period.to, own])).rows;
  if (!olds.length) return [];
  const ids = olds.map(o => o.id);
  const table = T.table;
  if (table === 'doc_lines') {
    // only this kind of file's lines: a Britannia purchase and a Britannia wholesale file can share dates with other files
    await t.query(`delete from doc_lines where org_id=$1 and doc_date between $3 and $4
      and upload_id in (select id from uploads where org_id=$1 and report_type=$2)`, [orgId, type, period.from, period.to]);
  } else if (own) {
    await t.query(`delete from ${table} where org_id=$1 and ${ROW_DATE[table]} between $2 and $3
      and upload_id in (select id from uploads where org_id=$1 and report_type=$4 and company=$5)`, [orgId, period.from, period.to, type, own]);
  } else {
    await t.query(`delete from ${table} where org_id=$1 and ${ROW_DATE[table]} between $2 and $3`, [orgId, period.from, period.to]);
  }
  await recount(t, table, ids);
  return olds.map(o => o.file_name);
}

// Britannia lines without a brand (the wholesale file has none) take the item's brand from its latest purchase,
// else from the "Master" sheet of the Daily Client Sheets (sku_brands), else from any other line of it
async function fillBrands(t, orgId, skuBrands) {
  if (skuBrands?.size) {
    await t.query(`insert into sku_brands (org_id, sku_code, brand) select $1, s, b from unnest($2::text[], $3::text[]) x(s, b)
      on conflict (org_id, sku_code) do update set brand=excluded.brand, updated_at=now()`, [orgId, [...skuBrands.keys()], [...skuBrands.values()]]);
  }
  await t.query(`
    update doc_lines d set brand = p.brand
    from (select distinct on (sku_code) sku_code, brand from (
            select sku_code, brand, 1 pri, doc_date dt, id from doc_lines where org_id=$1 and doc_type='purchase' and brand is not null
            union all select sku_code, brand, 2, null, null from sku_brands where org_id=$1
            union all select sku_code, brand, 3, doc_date, id from doc_lines where org_id=$1 and doc_type<>'purchase' and brand is not null) x
          order by sku_code, pri, dt desc nulls last, id desc nulls last) p
    where d.org_id=$1 and d.brand is null and d.sku_code = p.sku_code`, [orgId]);
}

async function insertRows(t, T, orgId, uploadId, type, r) {
  if (T.table === 'doc_lines') {
    const cols = ['doc_date', 'doc_no', 'party_code', 'party_name', 'party_type', 'gstin', 'sku_code', 'sku_name', 'brand', 'hsn', 'qty', 'rate', 'mrp',
      'amount', 'discount', 'taxable', 'igst_pct', 'igst', 'cgst_pct', 'cgst', 'sgst_pct', 'sgst', 'cess_pct', 'cess', 'net_amount', 'doc_value',
      'gstr1_section', 'note_type', 'ref_no', 'ref_date', 'supplier_bill_no', 'supplier_bill_date'];
    await bulkInsert(t, 'doc_lines', r.rows.map(x => {
      // a Britannia file's type says which register its lines are (sales, purchase ...); a line may say otherwise (returns)
      const o = { org_id: orgId, upload_id: uploadId, doc_type: x.doc_type || T.docType || type, row_no: x.row_no };
      for (const c of cols) o[c] = x[c] ?? null;
      for (const c of ['qty', 'rate', 'mrp', 'amount', 'discount', 'taxable', 'igst_pct', 'igst', 'cgst_pct', 'cgst', 'sgst_pct', 'sgst', 'cess_pct', 'cess', 'net_amount', 'doc_value']) o[c] ??= '0';
      if (o.gstin) o.gstin = o.gstin.toUpperCase();
      return o;
    }), 300);
    if (T.company === 'britannia') await fillBrands(t, orgId, r.skuBrands);
  } else if (type === 'delivery') {
    await bulkInsert(t, 'settled_bills', r.rows.map(x => ({
      org_id: orgId, upload_id: uploadId, row_no: x.row_no, bill_key: x.bill_key, series: x.series ?? null, bill_no: x.bill_no,
      party_name: x.party_name ?? null, bill_amount: x.bill_amount ?? '0', cash: x.cash ?? '0', cheque: x.cheque ?? '0', credit: x.credit ?? '0',
      pending: x.pending ?? '0', scheme: x.scheme ?? '0', cd: x.cd ?? '0', load_no: x.load_no ?? null, settled_on: r.period.to,
    })), 500);
  } else if (type === 'collection') {
    await bulkInsert(t, 'collections', r.rows.map(x => ({
      org_id: orgId, upload_id: uploadId, row_no: x.row_no, coll_date: r.period.to, salesman: x.salesman ?? null, salesman_code: x.salesman_code ?? null,
      rec_no: x.rec_no, party_name: x.party_name ?? null, party_code: x.party_code ?? null, bill_no: x.bill_no, bill_key: x.bill_key, bill_date: x.bill_date ?? null,
      bill_amount: x.bill_amount ?? '0', prev_received: x.prev_received ?? '0', received: x.received ?? '0', discount: x.discount ?? '0', balance: x.balance ?? '0',
      returned: x.returned ?? '0', mode: x.mode, cheque_no: x.cheque_no ?? null, cheque_date: x.cheque_date ?? null, bank: x.bank ?? null,
    })), 500);
  } else if (type === 'receipt') {
    await bulkInsert(t, 'receipts', r.rows.map(x => ({
      org_id: orgId, upload_id: uploadId, row_no: x.row_no, v_date: x.v_date, v_no: x.v_no, party_code: x.party_code ?? null,
      party_name: x.party_name ?? null, city: x.city ? x.city.replace(/\s+/g, ' ').trim() : null, amount: x.amount, account: x.account ?? null,
      mode: x.mode, cheque_no: x.cheque_no ?? null, cheque_date: x.cheque_date ?? null, bank: x.bank ?? null, collected_by: x.collected_by,
    })));
  } else if (type === 'stock') {
    await bulkInsert(t, 'stock_items', r.rows.map(x => ({
      org_id: orgId, upload_id: uploadId, row_no: x.row_no, as_on: r.period.to, sku_code: x.sku_code, sku_name: x.sku_name ?? null,
      brand: x.brand ?? null, batch: x.batch ?? null, expiry: x.expiry ?? null, opening_qty: x.opening_qty ?? null, in_qty: x.in_qty ?? null,
      out_qty: x.out_qty ?? null, closing_qty: x.closing_qty ?? '0', rate: x.rate ?? null, mrp: x.mrp ?? null, value: x.value ?? null,
    })), 500);
  } else {
    await bulkInsert(t, 'outstanding_bills', r.rows.map(x => ({
      org_id: orgId, upload_id: uploadId, row_no: x.row_no, as_on: r.period.to, bill_date: x.bill_date ?? null, trn: x.trn ?? null,
      bill_no: x.bill_no, party_code: x.party_code ?? null, party_name: x.party_name, salesman: x.salesman,
      bill_amount: x.bill_amount, received: x.received ?? '0', balance: x.balance, age_weeks: x.age_weeks ?? 0,
    })), 1000);
  }
}

uploadsRouter.get('/', wrap(async (req, res) => {
  const rows = (await db.query(
    `select u.id, u.report_type, u.company, u.file_name, u.size_bytes, u.stored_bytes, u.period_from, u.period_to, u.row_count, u.status,
            u.totals_ok, u.issues, u.created_at, us.name uploaded_by, u.uploaded_by uploaded_by_id, u.undone_at, ub.name undone_by
     from uploads u left join users us on us.id=u.uploaded_by left join users ub on ub.id=u.undone_by
     where u.org_id=$1 and u.status <> 'deleted' order by u.created_at desc limit 300`, [req.user.org_id])).rows;
  res.json({ uploads: rows.map(r => ({ ...r, warnings: (r.issues || []).filter(i => i.level === 'warning').length, issues: undefined })) });
}));

uploadsRouter.get('/:id', wrap(async (req, res) => {
  const u = (await db.query(`select * from uploads where id=$1 and org_id=$2`, [req.params.id, req.user.org_id])).rows[0];
  if (!u) throw new HttpError(404, 'Upload not found.');
  res.json({ upload: u });
}));

uploadsRouter.get('/:id/download', wrap(async (req, res) => {
  const u = (await db.query(`select * from uploads where id=$1 and org_id=$2 and status <> 'deleted'`, [req.params.id, req.user.org_id])).rows[0];
  if (!u) throw new HttpError(404, 'Upload not found.');
  const buf = await getFile(u.storage_path);
  await logActivity(req, 'upload.downloaded', `Downloaded the original file "${u.file_name}"`, { upload_id: u.id });
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(u.file_name)}`);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.send(buf);
}));

// ---------- undo ----------
// Undo takes an upload's data out of the reports and puts back what it replaced, day by day:
// for each day the upload covered, the latest earlier upload for that day is read again from its
// stored original file. Days that a later upload has since taken over are left alone.
// The undone upload's own file is kept, so it can still be downloaded.

const ROW_DATE = { doc_lines: 'doc_date', receipts: 'v_date', outstanding_bills: 'as_on', stock_items: 'as_on', settled_bills: 'settled_on', collections: 'coll_date' };

function daysOf(from, to) {
  const out = [];
  for (let d = new Date(from + 'T00:00:00Z'), end = new Date(to + 'T00:00:00Z'); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** Reads a stored original file again, the same way it was read when it was saved. */
async function readBack(u, homeState, company) {
  let s = u.import_settings, exact = true;
  if (!s && u.template_id) {
    // uploads saved before import settings were kept: use their saved format
    s = (await db.query(`select header_row, mapping, date_format from mapping_templates where id=$1`, [u.template_id])).rows[0];
    exact = false;
  }
  if (!s) return null;
  const buffer = await getFile(u.storage_path);
  let { grid } = readGrid(buffer, u.file_name);
  const headers = headersOf(grid, s.header_row);
  const body = bodyOf(grid, s.header_row, headers);
  const banner = periodOf(bannerOf(grid, s.header_row));
  grid = null;
  addDerived(REPORT_TYPES[u.report_type], headers, body);
  const r = await importRows(u.org_id, u.report_type, buffer, u.file_name, body, s.mapping, { dateFormat: s.date_format, banner, homeState, accept: s.accept || [], company });
  // with the exact settings the file was accepted once already; a saved format may have changed since
  return r.rows.length && (exact || !r.errors) ? r : null;
}

uploadsRouter.post('/:id/undo', requireRole('writer'), wrap(async (req, res) => {
  const u = await findUpload(req);
  if (u.status === 'undone') throw new HttpError(409, 'This upload has already been undone.');
  if (u.uploaded_by !== req.user.id && !hasRole(req.user, 'admin')) throw new HttpError(403, 'Only an Admin can undo an upload made by someone else.');
  const restored = await takeOut(req, u, 'undone');
  await logActivity(req, 'upload.undone',
    `Undid the upload of ${REPORT_TYPES[u.report_type].label} "${u.file_name}" for ${periodText(u.period_from, u.period_to)}` +
      (restored.length ? `; brought back the data from ${restored.map(n => `"${n}"`).join(', ')}` : ''),
    { upload_id: u.id, report_type: u.report_type, restored });
  res.json({ ok: true, restored });
}));

// Delete = undo (if not undone already), then the original file is removed from storage (Supabase)
// and the upload's record is removed from the database. The activity log keeps a line about it.
uploadsRouter.delete('/:id', requireRole('admin'), wrap(async (req, res) => {
  const u = await findUpload(req);
  let restored = [];
  if (u.status === 'undone') await db.query(`update uploads set status='deleted' where id=$1`, [u.id]);
  else restored = await takeOut(req, u, 'deleted');
  const purged = await purge(u);
  await logActivity(req, 'upload.deleted',
    `Deleted the upload of ${REPORT_TYPES[u.report_type].label} "${u.file_name}" for ${periodText(u.period_from, u.period_to)} and its original file` +
      (restored.length ? `; brought back the data from ${restored.map(n => `"${n}"`).join(', ')}` : ''),
    { upload_id: u.id, report_type: u.report_type, file_name: u.file_name, restored, file_removed: purged });
  res.json({ ok: true, restored, file_removed: purged });
}));

/** Removes a deleted upload's file from storage, then its record. If storage fails, the record stays (status 'deleted') for a retry. */
async function purge(u) {
  try {
    await removeFile(u.storage_path);
  } catch (e) {
    console.error(`[delete] ${u.id}: ${e.message} (will retry when the server restarts)`);
    return false;
  }
  await db.query(`delete from uploads where id=$1 and status='deleted'`, [u.id]);
  return true;
}

/** On start: finish any deletes whose file could not be removed earlier. */
export async function purgeDeleted() {
  // undone_at is set only by the new delete; older deletes already removed their files and must stay as markers
  const left = (await db.query(`select * from uploads where status='deleted' and undone_at is not null`)).rows;
  for (const u of left) await purge(u);
  if (left.length) console.log(`[delete] retried ${left.length} deleted upload(s)`);
}

async function findUpload(req) {
  const u = (await db.query(`select * from uploads where id=$1 and org_id=$2 and status <> 'deleted'`, [req.params.id, req.user.org_id])).rows[0];
  if (!u) throw new HttpError(404, 'Upload not found.');
  return u;
}

/** Takes an upload's rows out of the reports and restores what it replaced. Returns the restored file names. */
async function takeOut(req, u, finalStatus) {
  const orgId = req.user.org_id;
  const T = REPORT_TYPES[u.report_type];

  // which earlier upload owned each day before this one replaced it.
  // Uploads taken out with undo/delete (undone_at set) already gave their days back, so they don't count.
  const restore = new Map();   // upload id -> { prev, days }
  // files that add up (settled bills) never replaced anything, so there is nothing to bring back
  if (u.period_from && u.period_to && !T.additive) {
    const others = (await db.query(
      `select * from uploads where org_id=$1 and report_type=$2 and id<>$3 and undone_at is null
         and period_from <= $5 and period_to >= $4 and company is not distinct from $6 order by created_at`,
      [orgId, u.report_type, u.id, u.period_from, u.period_to, u.company])).rows;
    for (const day of daysOf(u.period_from, u.period_to)) {
      const covering = others.filter(o => o.period_from <= day && o.period_to >= day);
      if (covering.some(o => o.created_at > u.created_at)) continue;   // a later upload owns this day now
      const prev = covering.at(-1);
      if (!prev || prev.status === 'deleted') continue;
      if (!restore.has(prev.id)) restore.set(prev.id, { prev, days: new Set() });
      restore.get(prev.id).days.add(day);
    }
  }

  const batches = [];
  for (const { prev, days } of restore.values()) {
    // a file of one company's own kind is read as that company's, even if the business has switched since
    const company = REPORT_TYPES[prev.report_type].company || prev.company || companyOfUser(req.user);
    const r = await inLine(crypto.randomUUID(), () => readBack(prev, req.user.org_state, company)).catch(() => null);
    if (!r) {
      throw new HttpError(409, `This upload cannot be taken out automatically: the earlier file "${prev.file_name}" that it replaced could not be read back. ` +
        'Upload the correct file again instead; it will replace this one.');
    }
    const key = ROW_DATE[T.table];
    const rows = key === 'as_on' ? (days.has(prev.period_to) ? r.rows : []) : r.rows.filter(x => days.has(x[key]));
    batches.push({ prev, days: [...days], r: { ...r, rows, period: { from: prev.period_from, to: prev.period_to } } });
  }

  await db.tx(async t => {
    const cur = (await t.query(`select status from uploads where id=$1 for update`, [u.id])).rows[0];
    if (cur.status !== u.status) throw new HttpError(409, 'This upload was just changed by someone else. Please refresh the page.');
    await t.query(`delete from ${T.table} where upload_id=$1`, [u.id]);
    await t.query(`update uploads set status=$3, row_count=0, undone_at=now(), undone_by=$2 where id=$1`, [u.id, req.user.id, finalStatus]);
    const dateCol = ROW_DATE[T.table];
    for (const { prev, days, r } of batches) {
      // nothing of prev should be left on these days, but never insert twice
      await t.query(`delete from ${T.table} where upload_id=$1 and ${dateCol} = any($2::date[])`, [prev.id, days]);
      await insertRows(t, T, orgId, prev.id, prev.report_type, r);
      const n = (await t.query(`select count(*)::int n from ${T.table} where upload_id=$1`, [prev.id])).rows[0].n;
      await t.query(`update uploads set row_count=$1, status=case when $1>0 then 'active' else status end where id=$2`, [n, prev.id]);
    }
  });

  return batches.filter(b => b.r.rows.length).map(b => b.prev.file_name);
}

// ---------- saved formats ----------
export const templatesRouter = Router();
templatesRouter.use(requireAuth);
templatesRouter.param('id', uuidParam);
templatesRouter.get('/', wrap(async (req, res) => {
  res.json({ templates: (await db.query(
    `select t.id, t.report_type, t.name, t.headers, t.header_row, t.mapping, t.date_format, t.times_used, t.updated_at, u.name created_by
     from mapping_templates t left join users u on u.id=t.created_by where t.org_id=$1 order by t.report_type, t.updated_at desc`, [req.user.org_id])).rows });
}));
templatesRouter.patch('/:id', requireRole('writer'), wrap(async (req, res) => {
  const t = (await db.query(`select * from mapping_templates where id=$1 and org_id=$2`, [req.params.id, req.user.org_id])).rows[0];
  if (!t) throw new HttpError(404, 'Saved format not found.');
  const mapping = req.body.mapping ?? t.mapping;
  for (const h of Object.values(mapping)) if (h && !t.headers.includes(h)) throw new HttpError(400, `Column "${h}" is not in this format.`);
  const missing = REPORT_TYPES[t.report_type].fields.filter(f => f.required && !mapping[f.key]);
  if (missing.length) throw new HttpError(400, 'Please choose a column for: ' + missing.map(f => f.label).join(', '));
  await db.query(`update mapping_templates set name=coalesce($1,name), mapping=$2, date_format=coalesce($3,date_format), updated_at=now() where id=$4`,
    [req.body.name ?? null, JSON.stringify(mapping), req.body.date_format ?? null, t.id]);
  await logActivity(req, 'format.changed', `Changed the saved file format "${req.body.name || t.name}" (${REPORT_TYPES[t.report_type].label})`,
    { template_id: t.id, before: t.mapping, after: mapping });
  res.json({ ok: true });
}));
templatesRouter.delete('/:id', requireRole('admin'), wrap(async (req, res) => {
  const t = (await db.query(`delete from mapping_templates where id=$1 and org_id=$2 returning name, report_type`, [req.params.id, req.user.org_id])).rows[0];
  if (t) await logActivity(req, 'format.forgotten', `Forgot the saved file format "${t.name}" (${REPORT_TYPES[t.report_type].label})`);
  res.json({ ok: true });
}));

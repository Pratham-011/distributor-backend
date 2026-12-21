// Reads .xls / .xlsx / .csv into a grid and finds the banner, header row, period and TOTALS row.
import crypto from 'node:crypto';
import XLSX from 'xlsx';
import { REPORT_TYPES, norm } from './reportTypes.js';
import { BRITANNIA_SHEETS } from './britannia.js';

const isEmpty = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const cellText = v => (v instanceof Date ? fmtDate(v) : isEmpty(v) ? '' : String(v).trim());
const pad = n => String(n).padStart(2, '0');
export const fmtDate = d => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
export const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const MAX_ROWS = 250000;

export function readGrid(buffer, fileName = '') {
  let wb;
  try {
    // sheetRows caps what is read: a crafted file that claims millions of rows can't use up the server's memory
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: true, dense: true, sheetRows: MAX_ROWS, raw: /\.csv$/i.test(fileName) ? false : undefined });
  } catch {
    throw new Error('This file could not be opened. Please upload the Excel (.xls / .xlsx) or CSV file exactly as exported.');
  }
  // These exports carry empty Sheet1/Sheet2; use the sheet that has the most filled rows, unless the workbook has a
  // sheet a file type names (Britannia's Daily Client Sheet: what was delivered is in "Collection Sheet").
  // Rows are counted straight from the parsed sheet and only the chosen sheet is turned into a grid,
  // so a workbook with several sheets isn't held in memory twice.
  let best = null;
  const named = wb.SheetNames.find(n => BRITANNIA_SHEETS.some(s => s.toLowerCase() === n.trim().toLowerCase()));
  if (named && filledRows(wb.Sheets[named]) > 0) best = { name: named, filled: 1 };
  else for (const name of wb.SheetNames) {
    const filled = filledRows(wb.Sheets[name]);
    if (!best || filled > best.filled) best = { name, filled };
  }
  if (!best || best.filled === 0) throw new Error('This file is empty.');
  const grid = XLSX.utils.sheet_to_json(wb.Sheets[best.name], { header: 1, raw: true, defval: null, blankrows: true });
  return { sheet: best.name, grid };
}

// Rows with at least one value inside the sheet's range (the same rows sheet_to_json would return as filled).
// In dense mode each row is an array of cells: at ws['!data'][row] in SheetJS 0.20+ (ws[row] in 0.18).
function filledRows(ws) {
  if (!ws?.['!ref']) return 0;
  const r = XLSX.utils.decode_range(ws['!ref']);
  const data = ws['!data'] || ws;
  let n = 0;
  for (let R = r.s.r; R <= r.e.r; R++) {
    const row = data[R];
    if (!row) continue;
    for (let C = r.s.c; C <= r.e.c; C++) if (row[C] && !isEmpty(row[C].v)) { n++; break; }
  }
  return n;
}

export function guessHeaderRow(grid) {
  for (let i = 0; i < Math.min(40, grid.length); i++) {
    const cells = grid[i].filter(c => !isEmpty(c));
    if (cells.length >= 5 && cells.filter(c => typeof c === 'string').length >= 4) return i;
  }
  return 0;
}

export function bannerOf(grid, headerRow) {
  const out = [];
  for (let i = 0; i < headerRow; i++) for (const c of grid[i]) if (!isEmpty(c)) out.push(cellText(c));
  return out;
}

const looksLikeStock = (text, h) => REPORT_TYPES.stock.titles.some(x => text.includes(x)) || h.has('closingqty') || h.has('clqty') || h.has('closingstock');

// Britannia's exports have no title rows: they are known by their columns. Anything else can only be a Stock Statement.
function britanniaType(banner, h) {
  const t = Object.values(REPORT_TYPES).find(t => t.company === 'britannia' && t.detect?.(h));
  return t ? t.key : looksLikeStock(banner.join(' | ').toLowerCase(), h) ? 'stock' : null;
}

export function detectType(banner, headers, company = 'cadbury') {
  const h = new Set(headers.map(norm));
  if (company === 'britannia') return britanniaType(banner, h);
  // Cadbury and Britannia: Britannia's exports are known by their own columns, anything else is read as Cadbury's
  if (company === 'both') {
    const br = Object.values(REPORT_TYPES).find(t => t.company === 'britannia' && t.detect?.(h));
    if (br) return br.key;
  }
  const text = banner.join(' | ').toLowerCase();
  for (const t of Object.values(REPORT_TYPES)) if (t.company !== 'britannia' && t.titles.some(x => text.includes(x))) return t.key;
  // fall back to header shape
  if (h.has('billno') && h.has('series') && h.has('cash') && h.has('cheque') && h.has('credit') && h.has('partyname')) return 'delivery';
  if (h.has('crntype')) return 'credit_note';
  if (h.has('creditaccount') && h.has('debitaccount')) return 'receipt';
  if (h.has('recno') && h.has('billno') && (h.has('recievedamt') || h.has('receivedamt'))) return 'collection';
  if (h.has('balance') && h.has('billamount')) return 'outstanding';
  if (h.has('suppliername') && h.has('refinvno')) return 'debit_note';
  if (h.has('suppliername') && h.has('vno')) return 'purchase';
  if (h.has('invno') && h.has('partyname')) return 'sales';
  if ((h.has('closingqty') || h.has('clqty') || h.has('closingstock')) && !h.has('partyname')) return 'stock';
  return null;
}

export function periodOf(banner) {
  const text = banner.join(' ');
  let m = text.match(/From\s*:?\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})\s*To\s*:?\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})/i);
  if (m) return { from: `${m[3]}-${pad(m[2])}-${pad(m[1])}`, to: `${m[6]}-${pad(m[5])}-${pad(m[4])}` };
  m = text.match(/As\s*On\s*(?:Date)?\s*:?\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})/i);
  if (m) { const d = `${m[3]}-${pad(m[2])}-${pad(m[1])}`; return { from: d, to: d }; }
  // Daily Sales Collection Report: "For Date : 13/11/2026"
  m = text.match(/For\s*Date\s*:?\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})/i);
  if (m) { const d = `${m[3]}-${pad(m[2])}-${pad(m[1])}`; return { from: d, to: d }; }
  // Delivery Report Collection: "Load No: 1554   Date : 12/11/2026" (and more load lines, each with a date)
  const loads = [...text.matchAll(/load\s*no\s*:?\s*\d+[^|]*?date\s*:?\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})/gi)]
    .map(x => `${x[3]}-${pad(x[2])}-${pad(x[1])}`).sort();
  if (loads.length) return { from: loads[0], to: loads[loads.length - 1], loads: [...text.matchAll(/load\s*no\s*:?\s*(\d+)/gi)].map(x => x[1]) };
  return { from: null, to: null };
}

export function headersOf(grid, headerRow) {
  const raw = grid[headerRow] || [];
  const seen = {};
  return raw.map((c, j) => {
    let h = cellText(c) || `Column ${j + 1}`;
    if (seen[h]) h = `${h} (${++seen[h]})`; else seen[h] = 1;
    return h;
  });
}

export const isTotalsRow = row => row.some(c => typeof c === 'string' && /^\s*(grand\s*)?totals?\s*:?\s*$/i.test(c));

/** Rows below the header as objects keyed by header, plus the TOTALS row if present. */
export function bodyOf(grid, headerRow, headers) {
  const rows = [];
  let totals = null;
  for (let i = headerRow + 1; i < grid.length; i++) {
    const r = grid[i] || [];
    if (!r.some(c => !isEmpty(c))) continue;
    const obj = { _row: i + 1 };
    headers.forEach((h, j) => { obj[h] = r[j] ?? null; });
    if (isTotalsRow(r)) { totals = obj; continue; }
    rows.push(obj);
  }
  return { rows, totals };
}

// a type read differently from before (layout 2 …) does not reuse formats saved for the old way
export const signatureOf = (type, headers) =>
  crypto.createHash('sha1').update(type + (REPORT_TYPES[type]?.layout ? '#' + REPORT_TYPES[type].layout : '') + '|' + headers.map(norm).join('|')).digest('hex');

export const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

export { cellText, isEmpty };

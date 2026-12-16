const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');
const { receiptMonth } = require('./src/utils');
require('dotenv').config();

const SHEET_ID = process.env.GOOGLE_SHEET_ID;

function parseDate(s) {
  if (!s) return null;
  const str = String(s);
  const m = str.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    let yr = Number(m[3]);
    if (yr < 100) yr += 2000;
    let h = 0, min = 0, sec = 0;
    const tm = str.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (tm) {
      h = Number(tm[1]); min = Number(tm[2]) || 0; sec = Number(tm[3]) || 0;
      if (tm[4]) {
        if (/PM/i.test(tm[4]) && h !== 12) h += 12;
        if (/AM/i.test(tm[4]) && h === 12) h = 0;
      } else if (h > 12) {
        // already 24h-ish, keep
      } else {
        // ambiguous; keep hour as-is
      }
    }
    return new Date(yr, mo - 1, d, h, min, sec, 0);
  }
  const iso = str.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  return null;
}

function getSortDate(r) {
  const p = r.parsed || {};
  const d = parseDate(p.date);
  if (d && !isNaN(d)) return d;
  const c = r.createdAt ? new Date(r.createdAt) : null;
  return c && !isNaN(c) ? c : null;
}

function rowFromRecord(r) {
  const p = r.parsed || {};
  return [
    r.id, r.createdAt, p.vendor || '', p.date || '', p.receiptNumber || '',
    p.currency || '', p.fuelType || '', p.gallons ?? '', p.pricePerGallon ?? '',
    p.subtotal ?? '', p.tax ?? '', p.total ?? '', p.paymentMethod || '',
    Array.isArray(p.items) ? p.items.length : 0, '',
  ];
}

async function main() {
  const records = require('./server_records.json');
  const auth = new google.auth.GoogleAuth({ keyFile: path.resolve('./key.json'), scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth });

  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets(properties(sheetId,title))' });
  const title = meta.data.sheets?.[0]?.properties?.title || 'Sheet1';
  const cur = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${title}!A1:R200` });
  fs.writeFileSync('./sheet_backup_before_rewrite.json', JSON.stringify({ title, values: cur.data.values || [] }, null, 2));
  console.log('Backup saved: sheet_backup_before_rewrite.json, rows:', (cur.data.values || []).length);

  const prepared = [];
  for (const r of records) {
    const month = receiptMonth(r);
    const sortDate = getSortDate(r);
    prepared.push({ r, month, sortDate });
  }
  prepared.sort((a, b) => {
    const ad = a.sortDate ? a.sortDate.getTime() : Infinity;
    const bd = b.sortDate ? b.sortDate.getTime() : Infinity;
    return ad - bd;
  });

  const blocks = [];
  for (const item of prepared) {
    if (blocks.length === 0 || blocks[blocks.length - 1].month !== item.month) {
      blocks.push({ month: item.month, rows: [] });
    }
    blocks[blocks.length - 1].rows.push(item);
  }
  for (const b of blocks) {
    b.cost = Math.round(b.rows.reduce((s, x) => s + (Number(x.r.parsed?.total) || 0), 0) * 100) / 100;
    b.gal = Math.round(b.rows.reduce((s, x) => s + (Number(x.r.parsed?.gallons) || 0), 0) * 100) / 100;
  }

  const grid = [['id','createdAt','vendor','date','receiptNumber','currency','fuelType','gallons','pricePerGallon','subtotal','tax','total','paymentMethod','itemCount','','Month','Month total cost','Month total gallons']];
  const rowIds = [];
  for (const b of blocks) {
    for (let i = 0; i < b.rows.length; i++) {
      const item = b.rows[i];
      const row = rowFromRecord(item.r);
      if (i === 0) row.push(b.month, b.cost, b.gal);
      else row.push('', '', '');
      grid.push(row);
      rowIds.push(item.r.id);
    }
  }

  console.log('Blocks:', blocks.map(b => `${b.month} [${b.rows.length}] cost=${b.cost} gal=${b.gal}`).join(' | '));

  await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${title}!A1:R300` });
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `${title}!A1:R${grid.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: grid },
  });

  const verify = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${title}!A1:R${grid.length}` });
  const rows = verify.data.values || [];
  console.log('Verification rows:', rows.length, '(expect', grid.length, ')');
  let ok = true;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] !== rowIds[i - 1]) { ok = false; console.log('ID mismatch at row', i); }
  }
  console.log('ID check:', ok ? 'OK' : 'MISMATCH');
  const pVals = rows.slice(1).map(r => r[15] || '');
  console.log('P cells:', pVals.filter(v => v).join(', '));
  const pSeen = new Map();
  for (let i = 1; i < rows.length; i++) { if (rows[i][15]) pSeen.set(rows[i][15], i); }
  console.log('P block count:', pSeen.size, 'vs blocks:', blocks.length);
  blocks.forEach(b => {
    const idx = pSeen.get(b.month);
    const r = rows[idx];
    console.log(`Block ${b.month}: first data row ${idx + 1}, Q=${r[16]} R=${r[17]}, expected cost=${b.cost} gal=${b.gal}`);
  });
}

main().catch(e => { console.error(e); process.exit(1); });

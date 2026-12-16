// Google Sheets live sync via a service account (configured in .env)
const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');
const { receiptMonth } = require('./utils');

const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];

// Columns A..N — data fields. Column O left empty (visual gap). P = month, shown once per month in
// chronological order (on the first data row of the month's block), with Q = month total cost and R =
// month total gallons on that same row. Other rows in the month are blank in P/Q/R.
const DATA_HEADERS = ['id', 'createdAt', 'vendor', 'date', 'receiptNumber', 'currency', 'fuelType', 'gallons', 'pricePerGallon', 'subtotal', 'tax', 'total', 'paymentMethod', 'itemCount'];
const TOTAL_HEADERS = [...DATA_HEADERS, '', 'Month', 'Month total cost', 'Month total gallons'];

function sheetsConfigured() {
  return Boolean(process.env.GOOGLE_SA_KEY && process.env.GOOGLE_SHEET_ID);
}

function getSheets() {
  const keyPath = path.resolve(__dirname, '..', process.env.GOOGLE_SA_KEY);
  if (!fs.existsSync(keyPath)) throw new Error(`Google service account key not found: ${keyPath}`);
  const auth = new google.auth.GoogleAuth({ keyFile: keyPath, scopes: SCOPES });
  return google.sheets({ version: 'v4', auth });
}

function monthFromSheetValue(v) {
  if (!v) return null;
  const s = String(v);
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    let yr = Number(m[3]);
    if (yr < 100) yr += 2000;
    const mo = Number(m[1]);
    if (mo >= 1 && mo <= 12) return `${yr}-${String(mo).padStart(2, '0')}`;
  }
  const iso = s.match(/(\d{4})-(\d{2})/);
  if (iso) {
    const mo = Number(iso[2]);
    if (mo >= 1 && mo <= 12) return `${iso[1]}-${iso[2]}`;
  }
  return null;
}

function rowFromRecord(r) {
  const p = r.parsed || {};
  return [
    r.id,
    r.createdAt,
    p.vendor || '',
    p.date || '',
    p.receiptNumber || '',
    p.currency || '',
    p.fuelType || '',
    p.gallons ?? '',
    p.pricePerGallon ?? '',
    p.subtotal ?? '',
    p.tax ?? '',
    p.total ?? '',
    p.paymentMethod || '',
    Array.isArray(p.items) ? p.items.length : 0,
    '', // col O — intentionally blank
  ];
}

async function updateHeaderRow(sheets, spreadsheetId, range, values) {
  await sheets.spreadsheets.values.update({
    spreadsheetId, range, valueInputOption: 'USER_ENTERED', requestBody: { values: [values] },
  });
}


// Appends one record. Writes columns A..N (+ blank O). P carries the month once per month
// (first data row of that month's block, chronologically ordered); that same row carries Q = month
// total cost and R = month total gallons (plain values recomputed from that month's existing rows plus
// this record). Later rows of a month are blank in P/Q/R. When this record appends a NEW month the
// new row doubles as the block start (carries month/Q/R); when it joins an EXISTING month the new
// row is blank in P/Q/R and the block start row gets its Q/R updated in place.
async function appendRecord(record) {
  if (!sheetsConfigured()) return { skipped: 'not configured' };
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheets = getSheets();
  const month = receiptMonth(record);
  if (!month) throw new Error('Cannot determine receipt month');

  // Inspect row 1 and the data extent.
  const row1 = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'Sheet1!A1:R1' });
  const row1First = row1.data.values?.[0]?.[0];
  const hasHeader = row1First === 'id';
  let firstDataRow; // 1-based row index of the first data row (excludes header)
  let newRow;

  if (hasHeader) {
    firstDataRow = 2;
    // Ensure the P/Q/R header cells exist (legacy header rows that predate these columns)
    const pCell = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'Sheet1!P1:R1' });
    const cells = pCell.data.values?.[0] || [];
    if (!cells[0]) {
      await updateHeaderRow(sheets, spreadsheetId, 'Sheet1!P1:R1', ['Month', 'Month total cost', 'Month total gallons']);
    }
  } else {
    // No header present: write one at row 1 only if the sheet is truly empty; otherwise leave legacy data untouched.
    const colRes = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'Sheet1!A1:B1' });
    const dataExists = (colRes.data.values || []).length > 0;
    if (!dataExists) {
      await updateHeaderRow(sheets, spreadsheetId, 'Sheet1!A1:R1', TOTAL_HEADERS);
      firstDataRow = 2;
    } else {
      firstDataRow = 1;
    }
  }

  // Count existing rows in col A (header + data) to determine the next row index.
  const colRes = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'Sheet1!A1:A300' });
  const rowsCount = (colRes.data.values || []).length;
  newRow = rowsCount + 1; // since 'A1' is row 1, empty appends before it count as 0 -> last data row = newRow - 1

  // Month-block totals (plain values recomputed from this month's existing rows + the new record),
  // so the totals show once per month on that month's first data row — not as running totals.
  const dataCount = rowsCount - (firstDataRow === 2 ? 1 : 0); // number of existing data rows
  let totalCost = Number(record.parsed?.total) || 0;
  let totalGallons = Number(record.parsed?.gallons) || 0;

  if (dataCount > 0) {
    const [dRes, hRes, lRes] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId, range: `Sheet1!D${firstDataRow}:D${rowsCount}` }),
      sheets.spreadsheets.values.get({ spreadsheetId, range: `Sheet1!H${firstDataRow}:H${rowsCount}` }),
      sheets.spreadsheets.values.get({ spreadsheetId, range: `Sheet1!L${firstDataRow}:L${rowsCount}` }),
    ]);
    const dVals = dRes.data.values || [];
    const hVals = hRes.data.values || [];
    const lVals = lRes.data.values || [];
    for (let i = 0; i < dVals.length; i++) {
      if (monthFromSheetValue((dVals[i] || [])[0]) === month) {
        totalCost += Number((lVals[i] || [])[0]) || 0;
        totalGallons += Number((hVals[i] || [])[0]) || 0;
      }
    }
  }

  const totalCostRounded = Math.round(totalCost * 100) / 100;
  const totalGallonsRounded = Math.round(totalGallons * 100) / 100;

  // Find this month's existing block-start row (its first data row) — its month literal lives in P.
  let blockStartRow = null;
  if (dataCount > 0) {
    const pRes = await sheets.spreadsheets.values.get({ spreadsheetId, range: `Sheet1!P${firstDataRow}:P${rowsCount}` });
    const pVals = pRes.data.values || [];
    for (let i = 0; i < pVals.length; i++) {
      if ((pVals[i] || [])[0] === month) { blockStartRow = firstDataRow + i; break; }
    }
  }

  if (blockStartRow !== null && blockStartRow !== newRow) {
    // Month already has a block: the new row is a continuation — blank P/Q/R on it, and the
    // block-start row carries the updated monthly totals.
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Sheet1!A${newRow}:R${newRow}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[...rowFromRecord(record), '', '', '']] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Sheet1!Q${blockStartRow}:R${blockStartRow}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[totalCostRounded, totalGallonsRounded]] },
    });
  } else {
    // First row of this month's block — month + totals live on it.
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Sheet1!A${newRow}:R${newRow}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[...rowFromRecord(record), month, totalCostRounded, totalGallonsRounded]] },
    });
  }
  return { ok: true, row: newRow, month, updates: { updatedRange: `Sheet1!A${newRow}:R${newRow}` } };
}

// Finds the row containing the given id and deletes it (best-effort).
async function deleteRecord(id) {
  if (!sheetsConfigured()) return { skipped: 'not configured' };
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheets = getSheets();
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets(properties(sheetId,title))' });
  const title = meta.data.sheets?.[0]?.properties?.title || 'Sheet1';
  const sheetId = meta.data.sheets?.[0]?.properties?.sheetId;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${title}!A1:A300` });
  const rows = res.data.values || [];
  const rowIdx = rows.findIndex(r => r && r[0] === id);
  if (rowIdx === -1) return { ok: false, reason: 'not found in sheet' };
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: rowIdx, endIndex: rowIdx + 1 } } }] },
  });
  return { ok: true, deletedRow: rowIdx + 1 };
}

module.exports = { sheetsConfigured, getSheets, appendRecord, deleteRecord, HEADERS: TOTAL_HEADERS, rowFromRecord };

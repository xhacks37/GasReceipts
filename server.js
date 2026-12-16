require('dotenv').config();
const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const store = require('./src/store');
const llm = require('./src/llm');
const sheets = require('./src/sheets');
const { receiptMonth } = require('./src/utils');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const uploadsDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpeg|jpg|webp|gif|bmp)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image uploads are allowed'));
  },
});


function toCsvRow(obj) {
  const flat = {
    id: obj.id,
    createdAt: obj.createdAt,
    vendor: obj.parsed?.vendor,
    date: obj.parsed?.date,
    receiptNumber: obj.parsed?.receiptNumber,
    currency: obj.parsed?.currency,
    fuelType: obj.parsed?.fuelType,
    gallons: obj.parsed?.gallons,
    pricePerGallon: obj.parsed?.pricePerGallon,
    subtotal: obj.parsed?.subtotal,
    tax: obj.parsed?.tax,
    total: obj.parsed?.total,
    paymentMethod: obj.parsed?.paymentMethod,
    itemCount: Array.isArray(obj.parsed?.items) ? obj.parsed.items.length : 0,
  };
  const esc = v => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return Object.keys(flat).map(k => esc(flat[k])).join(',');
}

// Health / config
app.get('/api/health', (req, res) => {
  res.json({ ok: true, llmBaseUrl: llm.BASE_URL, llmModel: llm.MODEL });
});

// Scan by upload (receipt image)
app.post('/api/scan/image', upload.single('image'), async (req, res) => {
  let savedName = null;
  try {
    if (!req.file) return res.status(400).json({ error: 'No image uploaded', debug: req.body });
    savedName = `${crypto.randomUUID()}.png`;
    fs.writeFileSync(path.join(uploadsDir, savedName), req.file.buffer);
    const dataUri = `data:${req.file.mimetype || 'image/png'};base64,${req.file.buffer.toString('base64')}`;
    // The LLM call retries internally (see src/llm.js) — the image is held in memory for the
    // whole call, so a retry never requires the browser to re-upload it.
    const parsed = await llm.parseReceiptImage(dataUri);
    const record = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      imagePath: `/uploads/${savedName}`,
      source: 'image',
      parsed,
      raw: null,
    };
    store.add(record);
    if (sheets.sheetsConfigured()) {
      try { await sheets.appendRecord(record); } catch (e) { console.error('Sheets sync failed:', e.message); }
    }
    res.status(201).json(record);
  } catch (err) {
    console.error('scan/image error:', err.message);
    // Parse failed (after all retries): remove the saved image so uploads/ doesn't fill with
    // orphaned files and the next attempt starts clean.
    if (savedName) {
      try { fs.unlinkSync(path.join(uploadsDir, savedName)); } catch (unlinkErr) { console.warn('Could not delete failed image:', unlinkErr.message); }
    }
    res.status(502).json({ error: 'Failed to parse receipt', detail: err.message });
  }
});

// Scan by pasted text (no image)
app.post('/api/scan/text', async (req, res) => {
  try {
    const text = (req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Provide text to parse' });
    const parsed = await llm.parseReceiptText(text);
    const record = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      imagePath: null,
      source: 'text',
      parsed,
      raw: text,
    };
    store.add(record);
    if (sheets.sheetsConfigured()) {
      try { await sheets.appendRecord(record); } catch (e) { console.error('Sheets sync failed:', e.message); }
    }
    res.status(201).json(record);
  } catch (err) {
    console.error('scan/text error:', err.message);
    res.status(502).json({ error: 'Failed to parse receipt', detail: err.message });
  }
});

// List / get / delete
app.get('/api/records', (req, res) => res.json(store.list()));
app.get('/api/records/:id', (req, res) => {
  const r = store.get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json(r);
});
app.delete('/api/records/:id', async (req, res) => {
  const r = store.get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  if (r.imagePath) {
    const abs = path.join(__dirname, r.imagePath);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  }
  let sheetsResult = { skipped: 'not configured' };
  if (sheets.sheetsConfigured()) {
    try {
      sheetsResult = await sheets.deleteRecord(r.id);
    } catch (e) {
      sheetsResult = { ok: false, reason: e.message };
      console.error('Sheets delete failed:', e.message);
    }
  }
  store.remove(req.params.id);
  res.json({ ok: true, sheets: sheetsResult });
});

function escCsv(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// CSV export of all records: per-receipt rows + monthly totals (computed at download time)
app.get('/api/export.csv', (req, res) => {
  const records = store.list();
  const header = 'id,createdAt,vendor,date,receiptNumber,currency,fuelType,gallons,pricePerGallon,subtotal,tax,total,paymentMethod,itemCount';
  const body = records.map(toCsvRow).join('\n');

  // Monthly totals: group by the month each receipt was dated (receipt date)
  const byMonth = new Map();
  for (const r of records) {
    const month = receiptMonth(r);
    if (!month) continue;
    const cur = byMonth.get(month) || { receipts: 0, total: 0, gallons: 0, currency: null };
    cur.receipts += 1;
    const t = Number(r.parsed?.total);
    if (!isNaN(t)) cur.total += t;
    const g = Number(r.parsed?.gallons);
    if (!isNaN(g)) cur.gallons += g;
    cur.currency = r.parsed?.currency || cur.currency;
    byMonth.set(month, cur);
  }
  const monthRows = [...byMonth.keys()].sort().map(m => {
    const cur = byMonth.get(m);
    return `${escCsv(m)},${cur.receipts},${cur.total.toFixed(2)},${cur.gallons.toFixed(2)},${escCsv(cur.currency)}`;
  });

  const parts = [header];
  if (body) parts.push(body);
  parts.push('');
  parts.push('Monthly totals (computed at download time, grouped by receipt month)');
  parts.push('Month,Receipts,Total cost,Gallons,Currency');
  parts.push(...monthRows);
  // Explicit current-month total at download time
  const currentMonth = new Date().toISOString().slice(0, 7);
  const cur = byMonth.get(currentMonth);
  parts.push('');
  parts.push(`Current month,${escCsv(currentMonth)},${cur ? cur.receipts : 0},${cur ? cur.total.toFixed(2) : '0.00'},${cur ? cur.gallons.toFixed(2) : '0.00'},${cur ? escCsv(cur.currency) : ''}`);
  parts.push('');
  parts.push(`Downloaded,${escCsv(new Date().toISOString())}`);

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="gas-receipts.csv"');
  res.send(parts.join('\n'));
});

// Optional: push a single record to your own webhook (e.g. Apps Script -> Google Sheets).
// Configure SHEETIFY_WEBHOOK_URL to enable. This is your own endpoint, not anyone else's service.
app.post('/api/records/:id/sync', async (req, res) => {
  const r = store.get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  // Primary: Google Sheets (.env). Fallback: your own webhook URL.
  if (sheets.sheetsConfigured()) {
    try {
      const out = await sheets.appendRecord(r);
      return res.json({ ok: true, sheet: 'google-sheets', ...out });
    } catch (err) {
      return res.status(502).json({ error: 'Google Sheets sync failed', detail: err.message });
    }
  }
  const url = process.env.SHEETIFY_WEBHOOK_URL;
  if (!url) return res.status(400).json({ error: 'Neither GOOGLE_SA_KEY/GOOGLE_SHEET_ID nor SHEETIFY_WEBHOOK_URL configured' });
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(r),
      signal: AbortSignal.timeout(15000),
    });
    const detail = await resp.text();
    if (!resp.ok) return res.status(502).json({ error: 'Webhook failed', detail });
    res.json({ ok: true, detail: detail.slice(0, 1000) });
  } catch (err) {
    res.status(502).json({ error: 'Webhook error', detail: err.message });
  }
});

// Uploads static route (registered BEFORE SPA fallback so 404s on /uploads are natural)
app.use('/uploads', express.static(uploadsDir));

app.use((req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`Sheetify-copy running on http://localhost:${PORT}`);
  console.log(`LLM: ${llm.BASE_URL} (${llm.MODEL})`);
});

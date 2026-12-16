const $ = s => document.querySelector(s);
const statusEl = $('#status');

function setStatus(msg, isErr = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('err', isErr);
}

// Tabs
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
    $('#imageForm').hidden = btn.dataset.tab !== 'image';
    $('#textForm').hidden = btn.dataset.tab !== 'text';
  });
});

// Image preview + drag & drop
const dz = $('#dropzone'), fileInput = $('#imageInput'), preview = $('#preview');
const dropHint = $('#dropHint'), fileInfo = $('#fileInfo'), fileName = $('#fileName'), fileMeta = $('#fileMeta'), removeBtn = $('#removeFile');

function fmtBytes(n) {
  if (n == null || isNaN(n)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(v < 10 ? 1 : 0)) + ' ' + units[i];
}

function clearPreview() {
  const src = preview.src;
  if (src && src.startsWith('blob:')) URL.revokeObjectURL(src);
  preview.src = '';
  preview.hidden = true;
  dropHint.hidden = false;
  fileInfo.hidden = true;
  removeBtn.hidden = true;
  dz.classList.remove('is-selected');
}

function showFile(file) {
  if (!file) { clearPreview(); fileInput.value = ''; return; }
  const src = preview.src;
  if (src && src.startsWith('blob:')) URL.revokeObjectURL(src);
  preview.src = URL.createObjectURL(file);
  preview.hidden = false;
  dropHint.hidden = true;
  fileInfo.hidden = false;
  fileName.textContent = file.name || 'selected file';
  fileMeta.textContent = fmtBytes(file.size) + ' · ' + (file.type || 'image');
  removeBtn.hidden = false;
  dz.classList.add('is-selected');
}

fileInput.addEventListener('change', () => showFile(fileInput.files[0]));
removeBtn.addEventListener('click', () => {
  fileInput.value = '';
  showFile(null);
});
['dragover', 'drop'].forEach(ev => dz.addEventListener(ev, e => {
  e.preventDefault();
  dz.classList.toggle('dragover', ev === 'dragover');
}));
dz.addEventListener('drop', e => {
  e.preventDefault();
  dz.classList.remove('dragover');
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith('image/')) {
    fileInput.files = e.dataTransfer.files;
    showFile(f);
  }
});

// Scan handlers
$('#imageForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!fileInput.files[0]) return setStatus('Choose an image first.', true);
  const btn = e.target.querySelector('button');
  btn.disabled = true; setStatus('Parsing receipt with local LLM... (this may take a minute)');
  try {
    const fd = new FormData();
    fd.append('image', fileInput.files[0]);
    const res = await fetch('/api/scan/image', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || data.error || 'Parse failed');
    setStatus('Parsed: ' + (data.parsed && data.parsed.vendor || 'unknown vendor') + ' - ' + (data.parsed && data.parsed.fuelType || 'fuel') + ' ' + (data.parsed && data.parsed.gallons != null ? Number(data.parsed.gallons).toFixed(2) + ' gal' : '? gal') + ' - total ' + (data.parsed && data.parsed.total != null ? data.parsed.total : '?') + ' ' + (data.parsed && data.parsed.currency || ''));
    loadRecords();
  } catch (err) {
    setStatus('Error: ' + err.message, true);
  } finally { btn.disabled = false; }
});

$('#textForm').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('#receiptText').value.trim();
  if (!text) return setStatus('Paste some receipt text first.', true);
  const btn = e.target.querySelector('button');
  btn.disabled = true; setStatus('Parsing receipt with local LLM...');
  try {
    const res = await fetch('/api/scan/text', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || data.error || 'Parse failed');
    setStatus('Parsed: ' + (data.parsed && data.parsed.vendor || 'unknown vendor') + ' - total ' + (data.parsed && data.parsed.total != null ? data.parsed.total : '?'));
    $('#receiptText').value = '';
    loadRecords();
  } catch (err) {
    setStatus('Error: ' + err.message, true);
  } finally { btn.disabled = false; }
});

// Records
async function loadRecords() {
  try {
    const res = await fetch('/api/records');
    const records = await res.json();
    $('#count').textContent = records.length;
    $('#recordsWrap').innerHTML = records.length ? '' : '<p class="status">No records yet.</p>';
    for (const r of records) renderRecord(r);
  } catch (err) {
    $('#recordsWrap').innerHTML = '<p class="status err">Failed to load records: ' + esc(err.message) + '</p>';
  }
}

function fmtMoney(n, cur) {
  if (n === null || n === undefined || isNaN(n)) return '-';
  return Number(n).toFixed(2) + ' ' + (cur || '');
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function renderRecord(r) {
  const p = r.parsed || {};
  const items = Array.isArray(p.items) ? p.items : [];
  const div = document.createElement('div');
  div.className = 'record';
  if (items.length) {
    const rows = items.map(i => '<tr><td>' + esc(i.description) + '</td><td>' + (i.qty != null ? esc(i.qty) : '-') + '</td><td>' + fmtMoney(i.unitPrice, p.currency) + '</td><td>' + fmtMoney(i.amount, p.currency) + '</td></tr>').join('');
    div.innerHTML = '<h3>' + esc(p.vendor || 'Unidentified vendor') + '</h3>' +
      '<small>' + esc(new Date(r.createdAt).toLocaleString()) + ' \u00b7 ' + esc(r.source) + (p.receiptNumber ? ' \u00b7 #' + esc(p.receiptNumber) : '') + '</small>' +
      '<div class="summary"><span>' + esc(p.date || 'unknown date') + '</span><span>' + esc(p.fuelType || 'fuel') + '</span><span>' + (p.gallons != null ? Number(p.gallons).toFixed(2) + ' gal' : '? gal') + '</span><span>' + fmtMoney(p.pricePerGallon, p.currency) + '/gal</span><span>subtotal ' + fmtMoney(p.subtotal, p.currency) + '</span><span>tax ' + fmtMoney(p.tax, p.currency) + '</span><span><strong>total ' + fmtMoney(p.total, p.currency) + '</strong></span>' + (p.paymentMethod ? '<span>via ' + esc(p.paymentMethod) + '</span>' : '') + '</div>' +
      '<table><thead><tr><th>Description</th><th>Qty (gal)</th><th>Unit</th><th>Amount</th></tr></thead><tbody>' + rows + '</tbody></table>' +
      '<div class="actions"><button class="btn danger" data-id="' + r.id + '">Delete</button></div>';
  } else {
    div.innerHTML = '<h3>' + esc(p.vendor || 'Unidentified vendor') + '</h3>' +
      '<small>' + esc(new Date(r.createdAt).toLocaleString()) + ' \u00b7 ' + esc(r.source) + (p.receiptNumber ? ' \u00b7 #' + esc(p.receiptNumber) : '') + '</small>' +
      '<div class="summary"><span>' + esc(p.date || 'unknown date') + '</span><span>' + esc(p.fuelType || 'fuel') + '</span><span>' + (p.gallons != null ? Number(p.gallons).toFixed(2) + ' gal' : '? gal') + '</span><span>' + fmtMoney(p.pricePerGallon, p.currency) + '/gal</span><span>subtotal ' + fmtMoney(p.subtotal, p.currency) + '</span><span>tax ' + fmtMoney(p.tax, p.currency) + '</span><span><strong>total ' + fmtMoney(p.total, p.currency) + '</strong></span>' + (p.paymentMethod ? '<span>via ' + esc(p.paymentMethod) + '</span>' : '') + '</div>' +
      '<div class="actions"><button class="btn danger" data-id="' + r.id + '">Delete</button></div>';
  }
  const del = div.querySelector('.btn.danger');
  del.addEventListener('click', async () => {
    if (!confirm('Delete this record?')) return;
    const resp = await fetch('/api/records/' + r.id, { method: 'DELETE' });
    const data = await resp.json().catch(() => ({}));
    if (data && data.sheets && data.sheets.ok === false) {
      alert('Local record deleted, but the Google Sheets row could not be deleted: ' + (data.sheets.reason || 'unknown error'));
    }
    loadRecords();
  });
  $('#recordsWrap').appendChild(div);
}

// Health info footer
fetch('/api/health').then(r => r.json()).then(h => {
  $('#llmInfo').textContent = 'LLM: ' + h.llmModel + ' @ ' + h.llmBaseUrl;
}).catch(() => {});

loadRecords();

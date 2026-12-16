// Shared receipt-month computation (US M/D/YY or ISO, fallback to scan month)
function receiptMonth(r) {
  const s = String(r.parsed?.date || '');
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    let yr = Number(m[3]);
    if (yr < 100) yr += 2000;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${yr}-${String(mo).padStart(2, '0')}`;
  }
  const iso = s.match(/(\d{4})-(\d{2})/);
  if (iso) {
    const mo = Number(iso[2]);
    if (mo >= 1 && mo <= 12) return `${iso[1]}-${iso[2]}`;
  }
  const fallback = String(r.createdAt || '').slice(0, 7);
  return fallback || null;
}

module.exports = { receiptMonth };

'use strict';
/**
 * Jadwal tagihan & isolir (murni, tanpa DB) — semua nilai diatur dari front-end (menu Automation).
 *
 * Aturan:
 *  - Tagihan terbit tiap tanggal `invoice_day` pada jam `invoice_time` (periode = bulan berjalan).
 *  - Isolir jatuh pada tanggal `isolir_day` jam `isolir_time`: tanggal pertama SETELAH tagihan terbit
 *    (bisa bulan berikutnya, mis. tagihan 24 -> isolir tgl 1).
 *  - Tanggal isolir dipakai persis sesuai pengaturan (tidak dipotong, tidak digeser otomatis).
 *  - Tanggal isolir = tanggal jatuh tempo = acuan pembukuan (invoices.due_date), tidak ada input terpisah.
 */

const DEFAULTS = Object.freeze({
  invoice_day: 24,
  invoice_time: '00:01',
  isolir_day: 1,
  isolir_time: '02:00',
});

function pad(n) { return String(n).padStart(2, '0'); }
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); } // m = 1..12
function clampDay(y, m, d) { return Math.min(Math.max(1, d), daysInMonth(y, m)); }
function toKey(p) { return `${p.y}-${pad(p.m)}-${pad(p.d)}`; }
function utcMs(p) { return Date.UTC(p.y, p.m - 1, p.d); }
function addDays(p, n) {
  const dt = new Date(utcMs(p) + n * 86400000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}
function diffDays(a, b) { return Math.round((utcMs(b) - utcMs(a)) / 86400000); } // b - a

function parseTime(str) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str == null ? '' : str).trim());
  if (!m) return null;
  const h = Number(m[1]); const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return { h, m: mi, text: `${pad(h)}:${pad(mi)}` };
}

function parseDateKey(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

/** Normalisasi nilai mentah (dari settings / form) ke jadwal; nilai kosong/tak valid -> default. */
function normalizeSchedule(raw = {}) {
  const num = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };
  const it = parseTime(raw.invoice_time); const st = parseTime(raw.isolir_time);
  return {
    invoice_day: num(raw.invoice_day, DEFAULTS.invoice_day),
    invoice_time: it ? it.text : DEFAULTS.invoice_time,
    isolir_day: num(raw.isolir_day, DEFAULTS.isolir_day),
    isolir_time: st ? st.text : DEFAULTS.isolir_time,
  };
}

/** Baca jadwal dari fungsi getSetting(key, default). */
function readSchedule(getSetting) {
  return normalizeSchedule({
    invoice_day: getSetting('billing_invoice_day', DEFAULTS.invoice_day),
    invoice_time: getSetting('billing_invoice_time', DEFAULTS.invoice_time),
    isolir_day: getSetting('billing_isolir_day', getSetting('isolir_day', DEFAULTS.isolir_day)),
    isolir_time: getSetting('billing_isolir_time', DEFAULTS.isolir_time),
  });
}

/**
 * Tanggal isolir untuk tagihan yang terbit pada `issue` {y,m,d}.
 * = tanggal `isolir_day` pertama yang jatuh SETELAH tanggal terbit, lalu dibatasi maksimal
 * terbit + 10 hari (aturan keras, juga untuk tagihan yang diterbitkan manual di tanggal lain).
 */
function computeDueDate(issue, schedule) {
  const s = normalizeSchedule(schedule);
  let y = issue.y; let m = issue.m;
  let due = { y, m, d: clampDay(y, m, s.isolir_day) };
  if (utcMs(due) <= utcMs(issue)) {
    m += 1; if (m > 12) { m = 1; y += 1; }
    due = { y, m, d: clampDay(y, m, s.isolir_day) };
  }
  return due;
}

/** Validasi jadwal; cek selisih terburuk di semua bulan (termasuk Februari/tahun kabisat). */
function validateSchedule(raw = {}) {
  const errors = [];
  const s = normalizeSchedule(raw);
  if (raw.invoice_time != null && raw.invoice_time !== '' && !parseTime(raw.invoice_time)) errors.push('Jam terbit tagihan tidak valid (format HH:MM).');
  if (raw.isolir_time != null && raw.isolir_time !== '' && !parseTime(raw.isolir_time)) errors.push('Jam isolir tidak valid (format HH:MM).');
  if (s.invoice_day < 1 || s.invoice_day > 28) errors.push('Tanggal terbit tagihan harus 1-28.');
  if (s.isolir_day < 1 || s.isolir_day > 31) errors.push('Tanggal isolir harus 1-31.');
  let minOffset = Infinity; let maxOffset = -Infinity;
  if (!errors.length) {
    for (const y of [2024, 2025]) {
      for (let m = 1; m <= 12; m++) {
        const issue = { y, m, d: s.invoice_day };
        let y2 = y; let m2 = m;
        let due = { y: y2, m: m2, d: clampDay(y2, m2, s.isolir_day) };
        if (utcMs(due) <= utcMs(issue)) { m2 += 1; if (m2 > 12) { m2 = 1; y2 += 1; } due = { y: y2, m: m2, d: clampDay(y2, m2, s.isolir_day) }; }
        const off = diffDays(issue, due);
        if (off < minOffset) minOffset = off;
        if (off > maxOffset) maxOffset = off;
      }
    }
  }
  return { ok: errors.length === 0, errors, schedule: s, minOffset: isFinite(minOffset) ? minOffset : null, maxOffset: isFinite(maxOffset) ? maxOffset : null };
}

/** Pratinjau untuk UI: contoh siklus berikutnya dari tanggal `from` {y,m,d}. */
function previewCycle(from, schedule) {
  const s = normalizeSchedule(schedule);
  let issue = { y: from.y, m: from.m, d: clampDay(from.y, from.m, s.invoice_day) };
  if (utcMs(issue) < utcMs(from)) {
    let m = from.m + 1; let y = from.y; if (m > 12) { m = 1; y += 1; }
    issue = { y, m, d: clampDay(y, m, s.invoice_day) };
  }
  const due = computeDueDate(issue, s);
  return { issue, due, offsetDays: diffDays(issue, due) };
}

/** Bagian tanggal/jam lokal pada zona waktu `tz`. */
function nowParts(tz, date = new Date()) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Asia/Jakarta', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const o = {}; for (const p of f.formatToParts(date)) o[p.type] = p.value;
  return { y: Number(o.year), m: Number(o.month), d: Number(o.day), hh: Number(o.hour), mm: Number(o.minute) };
}

/** Sudah waktunya jalan? (tanggal cocok & jam sudah lewat & belum dijalankan hari ini; menutup server mati sesaat). */
function isDue(now, dayOfMonth, timeText, lastRunKey) {
  const t = parseTime(timeText) || parseTime('00:00');
  const target = clampDay(now.y, now.m, dayOfMonth);
  // Sekali per bulan; bila server mati pada tanggal terbit, disusul selama masih bulan yang sama.
  if (String(lastRunKey || '').slice(0, 7) === toKey(now).slice(0, 7)) return false;
  if (now.d < target) return false;
  return now.d > target || now.hh * 60 + now.mm >= t.h * 60 + t.m;
}

/** Isolir harian: sudah lewat jam isolir & belum dijalankan hari ini. */
function isDailyDue(now, timeText, lastRunKey) {
  const t = parseTime(timeText) || parseTime('00:00');
  if (now.hh * 60 + now.mm < t.h * 60 + t.m) return false;
  return String(lastRunKey || '') !== toKey(now);
}

module.exports = {
  DEFAULTS, pad, daysInMonth, clampDay, toKey, addDays, diffDays,
  parseTime, parseDateKey, normalizeSchedule, readSchedule, computeDueDate, validateSchedule,
  previewCycle, nowParts, isDue, isDailyDue,
};

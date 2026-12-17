#!/usr/bin/env node
/**
 * Cek kenapa isolir otomatis belum jalan. Aman: hanya MEMBACA database.
 *   node scripts/cek-isolir.js            -> laporan
 *   node scripts/cek-isolir.js --reset    -> hapus penanda "isolir sudah jalan hari ini"
 *                                            agar cron mengulang dalam 1 menit
 *   node scripts/cek-isolir.js --db /path/billing.db
 */
const path = require('path');
const fs = require('fs');
const root = path.join(__dirname, '..');
const Database = require(path.join(root, 'node_modules', 'better-sqlite3'));
const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : path.join(root, 'database', 'billing.db');
const reset = args.includes('--reset');

let settings = {};
try { settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')); } catch (_) {}
const tz = settings.timezone || 'Asia/Jakarta';
const db = new Database(dbPath, { readonly: !reset });
const app = (k) => { try { const r = db.prepare('SELECT value FROM app_settings WHERE key=?').get(k); return r ? JSON.parse(r.value) : ''; } catch (_) { return ''; } };

const p = {};
new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  .formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
const today = `${p.year}-${p.month}-${p.day}`;
const nowHM = `${p.hour}:${p.minute}`;
const isoTime = String(settings.billing_isolir_time || '00:10');

console.log(`Sekarang (${tz}): ${today} ${nowHM}`);
console.log(`Jadwal: tagihan terbit tgl ${settings.billing_invoice_day ?? 24} ${settings.billing_invoice_time || '00:05'}, isolir tgl ${settings.billing_isolir_day ?? settings.isolir_day ?? 1} jam ${isoTime}`);
const last = app('billing_last_isolir_run');
console.log(`Isolir terakhir dijalankan cron: ${last || '(belum pernah)'}`);
if (last === today) console.log('  ⚠ Sudah dijalankan HARI INI, jadi tidak jalan lagi sampai besok. Pakai --reset untuk mengulang.');
else if (nowHM < isoTime) console.log(`  ⚠ Belum waktunya: jam isolir ${isoTime}, sekarang ${nowHM}.`);
else console.log('  ✔ Cron akan menjalankan isolir pada menit berikutnya (jika aplikasi hidup).');

const rows = db.prepare(`
  SELECT c.id, c.name, c.status, c.auto_isolate, p.billing_type, i.id AS inv, i.period_month m, i.period_year y, i.due_date, i.created_at
  FROM invoices i JOIN customers c ON c.id = i.customer_id LEFT JOIN packages p ON p.id = c.package_id
  WHERE i.status = 'unpaid' ORDER BY c.id, i.id`).all();
console.log(`\nTagihan belum lunas: ${rows.length}`);
let ready = 0;
for (const r of rows) {
  let why;
  if (!['active', 'ditangguhkan'].includes(r.status)) why = `dilewati: status pelanggan "${r.status}"`;
  else if (r.auto_isolate === 0) why = 'dilewati: Auto Isolir pelanggan MATI';
  else if (r.billing_type === 'prepaid') why = 'dilewati: paket prabayar (pakai tanggal expired)';
  else if (!r.due_date) why = 'jatuh tempo KOSONG (dihitung dari tanggal dibuat)';
  else if (String(r.due_date).slice(0, 10) > today) why = `BELUM jatuh tempo (jatuh tempo ${String(r.due_date).slice(0, 10)})`;
  else { why = `✔ SIAP diisolir (jatuh tempo ${String(r.due_date).slice(0, 10)})`; ready++; }
  console.log(`- #${r.id} ${r.name} | tagihan ${r.m}/${r.y} | ${why}`);
}
console.log(`\nSiap diisolir: ${ready}`);
if (reset) {
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('billing_last_isolir_run', '\"\"') ON CONFLICT(key) DO UPDATE SET value='\"\"'").run();
  console.log('Penanda direset. Cron akan menjalankan isolir dalam ±1 menit.');
}

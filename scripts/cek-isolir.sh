#!/bin/bash
# Cek jejak isolir pelanggan: log server + status di database + status profil router.
# Pemakaian: ./scripts/cek-isolir.sh "<nama atau username PPPoE>" [YYYY-MM-DD]
# Contoh   : ./scripts/cek-isolir.sh "Siti" 2026-12-13
set -u
CUST="${1:-}"; DAY="${2:-}"
if [ -z "$CUST" ]; then echo "Pakai: $0 \"<nama atau username PPPoE>\" [YYYY-MM-DD]"; exit 1; fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOGS="$ROOT/logs"
PAT='Isolir otomatis|suspendCustomer|GAGAL ubah profil|Status database TIDAK|CRON\] Gagal isolir|activateCustomer|Tetap update status|Cron Isolir|router_sync_error|Mikrotik sync error'

echo "=== 1. Baris log terkait \"$CUST\"${DAY:+ tanggal $DAY}"
for f in "$LOGS/combined.log" "$LOGS/error.log"; do
  [ -f "$f" ] || { echo "(tidak ada: $f)"; continue; }
  echo "--- $(basename "$f")"
  if [ -n "$DAY" ]; then
    grep -i "$CUST" "$f" | grep -E "$PAT" | grep "$DAY" | tail -40 | cut -c1-300
  else
    grep -i "$CUST" "$f" | grep -E "$PAT" | tail -40 | cut -c1-300
  fi
done

echo
echo "=== 2. Status di database"
cd "$ROOT" && node -e "
const db=require('./config/database');
const q=\"SELECT id,name,status,pppoe_username,connection_type,router_sync_error FROM customers WHERE name LIKE ? OR pppoe_username LIKE ?\";
const rows=db.prepare(q).all('%$CUST%','%$CUST%');
if(!rows.length) console.log('Pelanggan tidak ditemukan');
for(const r of rows){ console.log(JSON.stringify(r));
  const inv=db.prepare(\"SELECT id,period_month,period_year,status,due_date FROM invoices WHERE customer_id=? ORDER BY id DESC LIMIT 4\").all(r.id);
  console.log('   tagihan terakhir:', JSON.stringify(inv)); }
process.exit(0);" 2>/dev/null || echo "(gagal membaca database; jalankan dari folder project)"

echo
echo "=== 3. Ringkasan"
echo "Status database (customers.status) harus 'suspended' jika isolir sudah berhasil."
echo "Jika log berisi 'GAGAL ubah profil' -> router gagal, status tidak diubah (wajar)."
echo "Jika log berisi 'Isolir otomatis' tapi status masih 'active' -> kirim seluruh baris di bagian 1."

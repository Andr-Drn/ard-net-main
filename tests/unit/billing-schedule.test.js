'use strict';
const assert = require('assert');
const S = require('../../utils/billingSchedule');

// 1) Aturan pengguna: tagihan tgl 24, isolir tgl 1 -> valid (maks 8 hari)
let v = S.validateSchedule({ invoice_day: 24, isolir_day: 1 });
assert.ok(v.ok, v.errors.join(';'));
assert.strictEqual(v.maxOffset, 8);   // 24 Jan -> 1 Feb (bulan 31 hari)
assert.strictEqual(v.minOffset, 5);   // 24 Feb -> 1 Mar (Feb 28 hari)

// 2) Tanggal isolir dipakai apa adanya: tidak ada batas 10 hari lagi
v = S.validateSchedule({ invoice_day: 24, isolir_day: 5 });
assert.ok(v.ok); assert.strictEqual(v.maxOffset, 12);
v = S.validateSchedule({ invoice_day: 24, isolir_day: 13 });
assert.ok(v.ok); assert.strictEqual(v.maxOffset, 20);
v = S.validateSchedule({ invoice_day: 1, isolir_day: 12 });
assert.ok(v.ok);

// 3) Format jam & rentang tanggal
assert.ok(!S.validateSchedule({ invoice_day: 24, isolir_day: 1, isolir_time: '25:00' }).ok);
assert.ok(!S.validateSchedule({ invoice_day: 30, isolir_day: 1 }).ok);
assert.ok(S.validateSchedule({ invoice_day: 24, isolir_day: 1, isolir_time: '8:30' }).ok);

// 4) computeDueDate lintas bulan / tahun
const sc = { invoice_day: 24, isolir_day: 1 };
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 11, d: 24 }, sc), { y: 2026, m: 12, d: 1 });
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 12, d: 24 }, sc), { y: 2027, m: 1, d: 1 });
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 2, d: 24 }, sc), { y: 2026, m: 3, d: 1 });
// isolir tgl 31 di bulan pendek -> dijepit ke akhir bulan
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 2, d: 25 }, { invoice_day: 25, isolir_day: 31 }), { y: 2026, m: 2, d: 28 });

// 5) Tagihan di luar jadwal (tgl 5) tetap jatuh tempo di tanggal isolir yang diatur (tgl 1 bulan berikut)
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 11, d: 5 }, sc), { y: 2026, m: 12, d: 1 });
// isolir tgl 13 dan tagihan tgl 13 -> jatuh tempo bulan berikutnya tgl 13
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 12, d: 13 }, { invoice_day: 13, isolir_day: 13 }), { y: 2027, m: 1, d: 13 });
// tagihan tgl 13 dengan isolir tgl 1 -> tidak dipotong ke tgl 23
assert.deepStrictEqual(S.computeDueDate({ y: 2026, m: 12, d: 13 }, sc), { y: 2027, m: 1, d: 1 });

// 6) Penjadwalan
const now = { y: 2026, m: 11, d: 24, hh: 0, mm: 1 };
assert.ok(S.isDue(now, 24, '00:01', ''));
assert.ok(!S.isDue({ ...now, mm: 0 }, 24, '00:01', ''));
assert.ok(!S.isDue(now, 24, '00:01', '2026-11-24'));
assert.ok(S.isDue({ ...now, hh: 5 }, 24, '00:01', '2026-10-24')); // telat start -> tetap jalan
assert.ok(S.isDue({ y: 2026, m: 2, d: 28, hh: 3, mm: 0 }, 31, '02:00', ''));
assert.ok(S.isDailyDue({ y: 2026, m: 12, d: 1, hh: 2, mm: 0 }, '02:00', '2026-11-30'));
assert.ok(!S.isDailyDue({ y: 2026, m: 12, d: 1, hh: 2, mm: 0 }, '02:00', '2026-12-01'));

// 7) Pratinjau
const pv = S.previewCycle({ y: 2026, m: 11, d: 25 }, sc);
assert.deepStrictEqual(pv.issue, { y: 2026, m: 12, d: 24 });
assert.deepStrictEqual(pv.due, { y: 2027, m: 1, d: 1 });

console.log('billing-schedule.test.js OK');

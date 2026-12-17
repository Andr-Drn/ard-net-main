// Pilih acak teks {a|b|c}. Dipisah agar tidak ikut memuat modul Baileys.
function parseSpintax(text) {
  if (!text) return '';
  return String(text).replace(/\{([^{}|]+(?:\|[^{}|]+)+)\}/g, (m, choices) => {
    const a = choices.split('|');
    return a[Math.floor(Math.random() * a.length)];
  });
}
module.exports = { parseSpintax };

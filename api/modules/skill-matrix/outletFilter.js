/**
 * Cabang yang dipakai satu permintaan: semua cabang LO bila tidak ada filter, atau satu cabang pilihan.
 * Mengembalikan null bila cabang pilihan bukan milik LO itu.
 */
export function resolveOutletIds(allIds, requested) {
  if (requested === undefined || requested === null || requested === '') return allIds;
  const id = Number(requested);
  return allIds.includes(id) ? [id] : null;
}

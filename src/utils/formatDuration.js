/** Durasi dari menit: 627 -> "10j 27m". Kosong, bukan angka, atau negatif -> "-". */
export function minutesToHM(minutes) {
  if (minutes == null || minutes === '') return '-';
  const n = Number(minutes);
  if (!Number.isFinite(n) || n < 0) return '-';
  const total = Math.round(n);
  return `${Math.floor(total / 60)}j ${String(total % 60).padStart(2, '0')}m`;
}

/** Durasi dari jam desimal (bisa string dari MySQL): 10.45 -> "10j 27m". */
export function hoursToHM(hours) {
  if (hours == null || hours === '') return '-';
  const n = Number(hours);
  return Number.isFinite(n) ? minutesToHM(n * 60) : '-';
}

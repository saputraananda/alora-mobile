// Telat >= 60 menit (dihitung dari 08:00) setara jam masuk 09:00 ke atas.
export const LATE_OVERTIME_DEDUCT_MIN_MINUTES = 60;

export function lateHoursNeeded(lateMinutes) {
  return Math.round((Math.max(0, Number(lateMinutes) || 0) / 60) * 100) / 100;
}

export function canChooseLateOvertimeDeduct({ lateMinutes, usableOvertimeHours }) {
  const minutes = Number(lateMinutes) || 0;
  if (minutes < LATE_OVERTIME_DEDUCT_MIN_MINUTES) return false;
  const needed = lateHoursNeeded(minutes);
  return needed > 0 && (Number(usableOvertimeHours) || 0) >= needed;
}

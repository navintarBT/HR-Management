// OT hours — shared by ສະຫຼຸບ OT / ຈັດການ OT (pages/overtime) and the ລວມ OT
// column of ລາຍງານການສະແກນ (pages/attendance/daily.tsx), so both count the same.

// Overnight-safe: an OT range like 22:00-02:00 crosses midnight.
export function computeHours(startTime: string, endTime: string): number {
  const [sh, sm] = startTime.split(':').map(Number);
  const [eh, em] = endTime.split(':').map(Number);
  let minutes = eh * 60 + em - (sh * 60 + sm);
  // <= 0, not < 0 — an equal start/end (00:00–00:00, the synthetic span a
  // "ແບບມື້" full-day OT entry is saved with) is a full day, not zero.
  if (minutes <= 0) minutes += 24 * 60;
  return Math.round((minutes / 60) * 100) / 100;
}

// The OT total as one figure: every full 24 hours is a ມື້, what's left is
// hours (and minutes) — 25 ຊມ. reads "1 ມື້ 1 ຊົ່ວໂມງ", 5.5 ຊມ. "5 ຊົ່ວໂມງ 30
// ນາທີ" rather than "5.5" (asked for 28/11/2026: two columns, total hours and
// days, confused people). Only whole days count — 47 ຊມ. is "1 ມື້ 23
// ຊົ່ວໂມງ", not 2 ມື້.
export function formatOtTotal(hours: number): string {
  const totalMinutes = Math.round(hours * 60);
  const days = Math.floor(totalMinutes / (24 * 60));
  const wholeHours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [days > 0 && `${days} ມື້`, wholeHours > 0 && `${wholeHours} ຊົ່ວໂມງ`, minutes > 0 && `${minutes} ນາທີ`].filter(Boolean);
  return parts.length ? parts.join(' ') : '-';
}

// The OT hours marked in yellow in the print and the Excel — ລວມຊົ່ວໂມງ on
// ຈັດການ OT, ລວມ OT on ສະຫຼຸບ OT and on ລາຍງານການສະແກນ (asked for 2026-12-09/11).
export const OT_HOURS_MARK = { fill: '#FFF7CC', header: '#FFE58F', color: '#614700' };

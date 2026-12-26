import dayjs from 'dayjs';
import type { Employee, Leave } from '../types';

// ວັນພັກປະຈຳປີ when an employee's own is blank — the server's
// DEFAULT_ANNUAL_LEAVE_DAYS (server/src/utils/leaveDeduction.js), asked for
// 2026-12-15.
export const DEFAULT_ANNUAL_LEAVE_DAYS = 15;
export const annualLeaveQuota = (emp?: Employee | null) => emp?.annualLeaveDays ?? DEFAULT_ANNUAL_LEAVE_DAYS;

// ຍັງເຫຼືອ / ຍັງຈັກມື້ once the year's leave has gone past it — instead of a
// count below zero.
export const OUT_OF_LEAVE_TEXT = 'ໝົດສິດລາ';
export const OUT_OF_LEAVE_COLOR = '#CF1322';

// How many of a leave's days count against `year`'s ວັນພັກປະຈຳປີ — each day
// against the year it falls in, so a leave over a year end (29/12 – 03/01)
// counts its December days in the old year and its January days in the new
// one (asked for 26/12/2026; leaveDeduction.js quotaDaysIn). One wholly in
// that year: its billableDays (rest days and closures left out), as ever.
export function leaveDaysInYear(leave: Leave, year: number): number {
  const start = dayjs(dayjs(leave.startDate).format('YYYY-MM-DD'));
  const end = dayjs(dayjs(leave.endDate).format('YYYY-MM-DD'));
  if (end.year() < year || start.year() > year) return 0;
  if (start.year() === year && end.year() === year) return leave.billableDays ?? end.diff(start, 'day') + 1;
  const rest = new Set((leave.restDayOverlaps ?? []).map((o) => o.date));
  let days = 0;
  for (let d = start; !d.isAfter(end, 'day'); d = d.add(1, 'day')) {
    if (d.year() === year && !rest.has(d.format('YYYY-MM-DD'))) days += 1;
  }
  return days;
}

// ຫມາຍເຫດ's words for a leave's days past the year's ວັນພັກປະຈຳປີ — counted
// as absences, each at its ວັນຫ້າມຂາດ / ມື້ທຳມະດາ tier (Leave.overQuotaDays).
export function formatOverQuotaDays(days?: Leave['overQuotaDays']): string {
  if (!days?.length) return '';
  const list = days.map((d) => `${dayjs(d.date).format('DD/MM')}${d.severity ? ` ${d.severity}` : ''}`).join(', ');
  return `ເກີນສິດລາ ${days.length} ມື້ (${list}) — ນັບເປັນມື້ຂາດ`;
}

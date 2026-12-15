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

// ຫມາຍເຫດ's words for a leave's days past the year's ວັນພັກປະຈຳປີ — counted
// as absences, each at its ວັນຫ້າມຂາດ / ມື້ທຳມະດາ tier (Leave.overQuotaDays).
export function formatOverQuotaDays(days?: Leave['overQuotaDays']): string {
  if (!days?.length) return '';
  const list = days.map((d) => `${dayjs(d.date).format('DD/MM')}${d.severity ? ` ${d.severity}` : ''}`).join(', ');
  return `ເກີນສິດລາ ${days.length} ມື້ (${list}) — ນັບເປັນມື້ຂາດ`;
}

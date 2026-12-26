import dayjs from 'dayjs';
import type { Leave } from '../types';

// A Leave's startDate/endDate are full timestamps; a plain date key on both
// sides keeps a day-by-day walk from missing the leave's first or last day.
const dateKeyOf = (value: string) => dayjs(value).format('YYYY-MM-DD');

const employeeIdOf = (leave: Leave) =>
  leave.employee && typeof leave.employee === 'object' ? leave.employee._id : (leave.employee as string | undefined);

// Which of a leave's own days are its free days (ປ) and which are charged
// (its x1 count, at its deductAmount tier): the days that aren't one of its
// restDayOverlaps, in date order — the first deductDaysX2 free, the next
// deductDaysX1 charged, the same "first 3 days free" order leaveDeduction.js
// counts them in. Lets a leave that crosses into another month count in each
// month only by the days that fall in it — its full totals used to land in
// every month it touched (a 4-day leave over a month end was charged 8).
// Its days past the year's ວັນພັກປະຈຳປີ (overQuotaDays — the last ones in each
// year it reaches, as a leave over a year end counts each day in its own
// year) are absences instead — neither kind.
export type LeaveDayKind = 'grace' | 'charged';
export function leaveDayKinds(leave: Leave): Map<string, LeaveDayKind> {
  const restOverlaps = new Set([...(leave.restDayOverlaps ?? []), ...(leave.overQuotaDays ?? [])].map((o) => o.date));
  const kinds = new Map<string, LeaveDayKind>();
  let grace = leave.deductDaysX2 ?? 0;
  let charged = leave.deductDaysX1 ?? 0;
  const end = dayjs(dateKeyOf(leave.endDate));
  for (let d = dayjs(dateKeyOf(leave.startDate)); !d.isAfter(end, 'day'); d = d.add(1, 'day')) {
    const key = d.format('YYYY-MM-DD');
    if (restOverlaps.has(key)) continue;
    if (grace > 0) {
      kinds.set(key, 'grace');
      grace -= 1;
    } else if (charged > 0) {
      kinds.set(key, 'charged');
      charged -= 1;
    }
  }
  return kinds;
}

// How one day inside an approved leave reads on ຕັ້ງຄ່າແຜນວຽກ and
// ປະຫວັດການສະແກນ (asked for 2026-12-23) — the same split ສະຫຼຸບມື້ເຮັດວຽກ
// counts:
//  - free: ປ — one of the leave's free days (someone with a full year gets the
//    first 3 billable days of each leave free; under a year, none);
//  - leave: ລາ — a day past those, charged at the leave's deductAmount;
//  - rest: the employee's own rest day or a company holiday inside the leave
//    (restDayOverlaps) — not a leave day at all, so ພັກ / ຮ້ານປິດ;
//  - overQuota: past the year's ວັນພັກປະຈຳປີ — counted as an absence
//    (ໝົດສິດລາ, client decision 2026-12-15).
export type LeaveDayLook = 'free' | 'leave' | 'rest' | 'overQuota';
export interface LeaveDayInfo {
  look: LeaveDayLook;
  leave: Leave;
  holidayName?: string;
  severity?: 'X2' | 'X3' | null;
}

// Every day of the given approved leaves, keyed `${employeeId}_${dateKey}`.
// Where two leaves share a day, the first one listed keeps it.
export function leaveDayIndex(leaves: Leave[]): Map<string, LeaveDayInfo> {
  const index = new Map<string, LeaveDayInfo>();
  for (const leave of leaves) {
    const empId = employeeIdOf(leave);
    if (!empId) continue;
    const kinds = leaveDayKinds(leave);
    const rest = new Map((leave.restDayOverlaps ?? []).map((o) => [o.date, o]));
    const overQuota = new Map((leave.overQuotaDays ?? []).map((o) => [o.date, o]));
    const end = dayjs(dateKeyOf(leave.endDate));
    for (let d = dayjs(dateKeyOf(leave.startDate)); !d.isAfter(end, 'day'); d = d.add(1, 'day')) {
      const key = d.format('YYYY-MM-DD');
      const indexKey = `${empId}_${key}`;
      if (index.has(indexKey)) continue;
      const restDay = rest.get(key);
      const over = overQuota.get(key);
      if (restDay) {
        index.set(indexKey, { look: 'rest', leave, holidayName: restDay.type === 'holiday' ? restDay.holidayName ?? '' : undefined });
      } else if (over) {
        index.set(indexKey, { look: 'overQuota', leave, severity: over.severity ?? null });
      } else {
        index.set(indexKey, { look: kinds.get(key) === 'grace' ? 'free' : 'leave', leave });
      }
    }
  }
  return index;
}

// The cell's words and hover text for one leave day.
export const OVER_QUOTA_LABEL = 'ໝົດສິດລາ';
export function leaveDayLabel(info: LeaveDayInfo): string {
  if (info.look === 'free') return 'ປ';
  if (info.look === 'rest') return info.holidayName !== undefined ? 'ຮ້ານປິດ' : 'ພັກ';
  if (info.look === 'overQuota') return OVER_QUOTA_LABEL;
  return 'ລາ';
}
export function leaveDayTitle(info: LeaveDayInfo): string {
  if (info.look === 'free') return 'ລາ — ມື້ຟຣີ (ຄົບ 1 ປີ: 3 ມື້ທຳອິດຂອງໃບລາບໍ່ຕັດ)';
  if (info.look === 'rest')
    return info.holidayName !== undefined
      ? `ຮ້ານປິດ${info.holidayName ? ` (${info.holidayName})` : ''} — ຢູ່ໃນໃບລາ ແຕ່ບໍ່ນັບເປັນມື້ລາ`
      : 'ວັນພັກ — ຢູ່ໃນໃບລາ ແຕ່ບໍ່ນັບເປັນມື້ລາ';
  if (info.look === 'overQuota')
    return `ເກີນວັນພັກປະຈຳປີ — ນັບເປັນມື້ຂາດ${info.severity ? ` (${info.severity})` : ''}`;
  const tier = info.leave.deductAmount;
  return tier && tier !== 'X0' ? `ລາ — ຕັດ ${tier}` : 'ລາ — ບໍ່ຕັດ (X0)';
}

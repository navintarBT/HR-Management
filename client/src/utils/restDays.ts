import dayjs, { type Dayjs } from 'dayjs';
import type { Employee, RestDayHistory, RestDayScheduleRow, RestDayToday } from '../types';

// An employee's own restrictedRestDays (ຕັ້ງຄ່າສະເພາະລາຍບຸກຄົນ) fully replaces
// the position's when non-empty — same precedence as the server's
// mergeRestDayRule in restDayRules.js.
export function effectiveRestrictedRestDays(employee?: Employee | null): number[] {
  if (employee?.restrictedRestDays?.length) return employee.restrictedRestDays;
  const position = employee && typeof employee.position === 'object' ? employee.position : undefined;
  return position?.restrictedRestDays ?? [];
}

// Mirrors firstMondayOfMonthAfter in server/src/utils/restDaySchedule.js —
// the first Monday after today that opens a month (falls on its 1st–7th),
// where HR's plan for that month's rest days starts.
export function firstMondayOfMonthAfter(today: Dayjs): Dayjs {
  const day = today.startOf('day');
  let monday = day.subtract((day.day() + 6) % 7, 'day').add(7, 'day');
  while (monday.date() > 7) monday = monday.add(7, 'day');
  return monday;
}

// The coming Mondays, `weeks` of them, the first after today — the weeks
// ວາງແຜນວັນພັກ offers ahead, and the default start of a rest-day change
// (from 18/12/2026 one can start today or any later day, any weekday).
export function upcomingMondays(today: Dayjs, weeks = 17): Dayjs[] {
  const day = today.startOf('day');
  const next = day.subtract((day.day() + 6) % 7, 'day').add(7, 'day');
  return Array.from({ length: weeks }, (_, i) => next.add(i * 7, 'day'));
}

// Same value as FROM_THE_START in server/src/utils/restDaySchedule.js — the
// effectiveDate of a row that set someone's rest day up before changes had
// dates, so it applies to every earlier day. Shown as words, never as a date.
export const REST_DAY_FROM_THE_START = '0000-01-01';

// Mirrors restDaysOn in server/src/utils/restDaySchedule.js — keep the two in
// step. Which weekdays someone rests on as of dateKey, from their rest-day
// changes (GET /rest-day-history/schedule returns exactly the rows needed for
// the range a page shows). No rows: `fallback` — their Employee.defaultRestDay,
// what applies today — holds for every date. Reading defaultRestDay directly,
// as the pages used to, re-read every earlier day as the new rest day the
// moment it changed.
export function restDaysOn(rows: RestDayScheduleRow[] | undefined, fallback: number[] | null | undefined, dateKey: string): number[] {
  if (!rows?.length) return fallback ?? [];
  const sorted = [...rows].sort(
    (a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
  let inForce: number[] | null = null;
  for (const row of sorted) {
    if (row.effectiveDate > dateKey) break;
    inForce = row.newRestDay;
  }
  return inForce ?? sorted[0].previousRestDay ?? [];
}

export function groupRestRowsByEmployee(rows: RestDayScheduleRow[] | undefined) {
  const map = new Map<string, RestDayScheduleRow[]>();
  for (const row of rows ?? []) {
    if (!map.has(row.employee)) map.set(row.employee, []);
    map.get(row.employee)!.push(row);
  }
  return map;
}

// Mirrors restDaysThisMorning in server/src/utils/restDaySchedule.js — the rest
// days someone started today on, before any change HR made today: a change made
// today for today gives what it changed from; else what's in force today.
// A back-dated correction's row on today (source 'correction') isn't one either.
const NOT_MADE_TODAY_SOURCES = ['position-swap', 'correction'];
export function restDaysThisMorning(todayRow: RestDayScheduleRow | undefined, restNow: number[], todayKey: string): number[] {
  const madeToday = !!todayRow && !NOT_MADE_TODAY_SOURCES.includes(todayRow.source ?? '') && dayjs(todayRow.createdAt).format('YYYY-MM-DD') === todayKey;
  return madeToday ? todayRow.previousRestDay ?? [] : restNow;
}

// A change HR made today that started today, which can still be taken back
// today (DELETE /rest-day-history/:id) — one not in effect yet always can.
export const takenBackToday = (r: RestDayHistory, todayKey: string) =>
  r.effectiveDate === todayKey && !NOT_MADE_TODAY_SOURCES.includes(r.source ?? '') && dayjs(r.createdAt).format('YYYY-MM-DD') === todayKey;

// What saving `next` from today does to today, as settleToday in
// server/src/utils/restDaySchedule.js does it — today keeps what it was this
// morning unless the change makes it a rest day, and a day already recorded
// (scanned) stays as recorded:
//  'restsNow'   — a work day becomes a rest day now;
//  'keptOff'    — their rest day this morning stays off today;
//  'backToWork' — off only by a change made earlier today, a work day again;
//  'recorded'   — the rest day moves on or off today, but today is already
//                 scanned, which counts as a day worked either way;
//  null         — nothing changes for today.
export type TodayOutcome = 'restsNow' | 'keptOff' | 'backToWork' | 'recorded' | null;
export function todayOutcome(today: RestDayToday, next: number[], dow: number): TodayOutcome {
  const offNow = today.restNow.includes(dow);
  const offNext = next.includes(dow);
  const offMorning = today.restThisMorning.includes(dow);
  if (today.recorded) return offNext !== offNow || offNext !== offMorning ? 'recorded' : null;
  if (offNext) return offNow ? null : 'restsNow';
  if (offMorning) return 'keptOff';
  return offNow ? 'backToWork' : null;
}

export const TODAY_OUTCOME_TEXT: Record<Exclude<TodayOutcome, null>, string> = {
  restsNow: 'ມື້ນີ້ເປັນມື້ພັກທັນທີ — ຖ້າມາສະແກນມື້ນີ້ ຍັງນັບເປັນມື້ເຮັດວຽກ',
  keptOff: 'ມື້ນີ້ຍັງເປັນມື້ພັກ (ວັນພັກເກົ່າ) ບໍ່ນັບຂາດ — ວັນພັກໃໝ່ເລີ່ມນັບແຕ່ມື້ນີ້ໄປ; ຖ້າມາສະແກນມື້ນີ້ ນັບເປັນມື້ເຮັດວຽກ',
  backToWork: 'ມື້ນີ້ກັບເປັນມື້ເຮັດວຽກ — ຖ້າບໍ່ມາສະແກນ ຈະນັບຂາດ',
  recorded: 'ມື້ນີ້ສະແກນແລ້ວ — ນັບເປັນມື້ເຮັດວຽກຕາມການສະແກນ',
};

import dayjs from 'dayjs';

const DAYS = ['ອາທິດ', 'ຈັນ', 'ອັງຄານ', 'ພຸດ', 'ພະຫັດ', 'ສຸກ', 'ເສົາ'];
const MONTHS = ['ມັງກອນ', 'ກຸມພາ', 'ມີນາ', 'ເມສາ', 'ພຶດສະພາ', 'ມິຖຸນາ', 'ກໍລະກົດ', 'ສິງຫາ', 'ກັນຍາ', 'ຕຸລາ', 'ພະຈິກ', 'ທັນວາ'];

// "ສຸກ 30 ຕຸລາ" (with the year when it isn't this year).
export function shiftDayLabel(dateKey: string) {
  const d = dayjs(dateKey);
  const year = d.year() !== dayjs().year() ? ` ${d.year()}` : '';
  return `${DAYS[d.day()]} ${d.date()} ${MONTHS[d.month()]}${year}`;
}

// "ທັນວາ 2026" for "2026-12".
export const monthLabel = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

export const timeLabel =(value?: string | null) => (value ? dayjs(value).format('HH:mm') : '');
export const dateTimeLabel = (value?: string | null) => (value ? dayjs(value).format('DD/MM/YYYY HH:mm') : '-');
// "01/12 05:57".
export const shortDateTime = (value?: string | null) => (value ? dayjs(value).format('DD/MM HH:mm') : '');
export const KIND_LABEL = { in: 'ເຂົ້າວຽກ', out: 'ອອກວຽກ' } as const;

// Night work runs past midnight, so a time can fall on the day after its
// shift-day — said in words rather than left to be guessed (asked for
// 2026-12-09: "18:00 → 06:00 ມື້ຖັດໄປ").
export const NEXT_DAY = 'ມື້ຖັດໄປ';
export const dateKeyOf = (value: dayjs.ConfigType) => dayjs(value).format('YYYY-MM-DD');

// A shift's hours: "08:00 → 17:00", "18:00 → 06:00 ມື້ຖັດໄປ".
export const shiftRangeLabel = (shift: { start: string; end: string }) =>
  `${shift.start} → ${shift.end}${shift.end <= shift.start ? ` ${NEXT_DAY}` : ''}`;
// A day with no shift that runs noon to noon (a DJ — lib/shift.ts Kept.night).
export const NIGHT_RANGE = `12:00 → 11:59 ${NEXT_DAY}`;

// A time on shift-day `day`: "05:57", "05:57 ມື້ຖັດໄປ" on the day after,
// "28/11 05:57" further away.
export function timeOnDay(value: string | null | undefined, day: string) {
  if (!value) return '';
  const at = dayjs(value);
  const date = at.format('YYYY-MM-DD');
  if (date === day) return at.format('HH:mm');
  if (date === dayjs(day).add(1, 'day').format('YYYY-MM-DD')) return `${at.format('HH:mm')} ${NEXT_DAY}`;
  return at.format('DD/MM HH:mm');
}

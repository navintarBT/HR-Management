const Employee = require('../models/Employee');
const AttendanceDaily = require('../models/AttendanceDaily');
const Shift = require('../models/Shift');
const Leave = require('../models/Leave');
const RestDayHistory = require('../models/RestDayHistory');
require('../models/Department'); // populated below
require('../models/Position');
const { toDateKey } = require('./attendanceProcessor');
const { loadRestDaySchedules, restDaysOn, addDays, weekdayOf } = require('./restDaySchedule');
const { followsIrregularRule } = require('./substituteRule');

// ວັນພັກອາດບໍ່ຖືກ on the dashboard (asked for 2026-12-23): someone whose rest
// day in the system isn't the day they really take off, read from their last
// weeks — the system takes the rest day on file at its word, so a wrong one
// went unnoticed for weeks (10388 had Tuesday on file but came in every
// Tuesday and was off every Thursday; 10315 had none at all and was marked
// ຂາດ X2 every Thursday):
//  - workedOnRest: came in on their rest day, the same weekday, the last
//    STREAK weeks or more in a row;
//  - absentSameDay: an absence the nightly sweep marked (not one HR set as a
//    punishment) on the same weekday, the last STREAK weeks or more in a row.
// Only someone with a scanner code and a regular shift: the ມາບໍ່ປົກກະຕິ
// rule's people (DJs, anyone without a regular shift) are never judged absent
// and have no set week to read. Weeks before the rest day on file became that
// day (or stopped being it) don't count — a change HR has made ends the alert.
// Someone absent on MOST_ABSENT_DAYS weekdays or more isn't off on a wrong
// rest day, they've stopped coming (on 23/12/2026 some twenty "active" people
// had been absent every day for 8 weeks) — not this alert's question.
const STREAK = 3;
const LOOKBACK_WEEKS = 8;
const MOST_ABSENT_DAYS = 4;

// Came in that day: an in and an out, or a lone scan from 10:00 on. A lone
// early-morning scan is most likely the night before's out (a night worker
// with the wrong shift on file lands it on the next day).
function worked(daily) {
  if (!daily || ['absent', 'leave', 'substituted'].includes(daily.status)) return false;
  const scans = [daily.firstIn, daily.lastOut].filter(Boolean);
  if (scans.length >= 2) return true;
  return scans.length === 1 && new Date(scans[0]).getHours() >= 10;
}

async function restDayAlerts(now = new Date()) {
  const today = toDateKey(now);
  const yesterday = addDays(today, -1);
  const from = addDays(today, -7 * LOOKBACK_WEEKS);

  const employees = await Employee.find(
    { status: 'active', deviceUserId: { $nin: [null, ''] } },
    'employeeCode firstName lastName department position defaultRestDay restrictedRestDays hireDate deviceUserId defaultShiftCategory defaultShiftStart defaultShiftEnd allowsSubstituteStatus'
  )
    .populate('department', 'name')
    .populate('position', 'name restrictedRestDays allowsSubstituteStatus')
    .lean();
  const people = employees.filter((e) => !followsIrregularRule(e));
  const ids = people.map((e) => e._id);
  if (!ids.length) return [];

  const [dailies, overrides, leaves, schedules, waiting] = await Promise.all([
    AttendanceDaily.find({ employee: { $in: ids }, date: { $gte: from, $lte: yesterday } }, 'employee date status firstIn lastOut disciplinaryNote').lean(),
    Shift.find({ employee: { $in: ids }, date: { $gte: from, $lte: yesterday }, status: { $in: ['scheduled', 'rest', 'swapped'] } }, 'employee date status').lean(),
    Leave.find(
      { status: 'approved', employee: { $in: ids }, startDate: { $lte: new Date(`${yesterday}T23:59:59.999`) }, endDate: { $gte: new Date(`${from}T00:00:00`) } },
      'employee startDate endDate'
    ).lean(),
    loadRestDaySchedules(ids, from, today),
    RestDayHistory.find({ employee: { $in: ids }, effectiveDate: { $gt: today } }, 'employee effectiveDate newRestDay')
      .sort({ effectiveDate: 1, createdAt: 1 })
      .lean(),
  ]);

  const dailyOf = new Map(dailies.map((d) => [`${d.employee}_${d.date}`, d]));
  // Any one-off for the day — a planned shift, rest or swap — says nothing
  // about the week's pattern either way.
  const overrideOf = new Map(overrides.map((s) => [`${s.employee}_${s.date}`, s.status]));
  const onLeave = new Set();
  for (const l of leaves) {
    for (let k = toDateKey(l.startDate); k <= toDateKey(l.endDate); k = addDays(k, 1)) onLeave.add(`${l.employee}_${k}`);
  }
  const plannedOf = new Map();
  for (const row of waiting) {
    const id = String(row.employee);
    if (!plannedOf.has(id)) plannedOf.set(id, { effectiveDate: row.effectiveDate, newRestDay: row.newRestDay });
  }

  const alerts = [];
  for (const e of people) {
    const id = String(e._id);
    const schedule = schedules.get(id);
    const restOn = (k) => restDaysOn(schedule, e.defaultRestDay, k);
    const restNow = restOn(today);
    const hireKey = e.hireDate ? toDateKey(e.hireDate) : null;
    const workedOnRest = [];
    const absentSameDay = [];
    for (let dow = 0; dow < 7; dow += 1) {
      // That weekday's past days, latest first.
      let k = yesterday;
      while (weekdayOf(k) !== dow) k = addDays(k, -1);
      const isRestNow = restNow.includes(dow);
      let weeks = 0;
      let since = null;
      for (; k >= from && !(hireKey && k < hireKey); k = addDays(k, -7)) {
        const key = `${id}_${k}`;
        // Only the weeks it's been (or not been) a rest day on file.
        if (restOn(k).includes(dow) !== isRestNow) break;
        if (onLeave.has(key) || overrideOf.has(key)) continue;
        const daily = dailyOf.get(key);
        const counts = isRestNow ? worked(daily) : daily?.status === 'absent' && !daily.disciplinaryNote;
        if (!counts) break;
        weeks += 1;
        since = k;
      }
      if (weeks >= STREAK) (isRestNow ? workedOnRest : absentSameDay).push({ day: dow, weeks, since });
    }
    if (!workedOnRest.length && !absentSameDay.length) continue;
    if (absentSameDay.length >= MOST_ABSENT_DAYS) continue;
    alerts.push({
      employee: {
        _id: e._id,
        employeeCode: e.employeeCode,
        firstName: e.firstName,
        lastName: e.lastName,
        department: e.department,
        position: e.position,
        defaultRestDay: e.defaultRestDay,
        restrictedRestDays: e.restrictedRestDays,
      },
      restNow,
      workedOnRest,
      absentSameDay,
      planned: plannedOf.get(id) ?? null,
      // Both at once — came in on the rest day on file AND off on another day
      // every week — is the clearest sign the wrong day is on file.
      strong: workedOnRest.length > 0 && absentSameDay.length > 0,
    });
  }
  const longest = (a) => Math.max(...[...a.workedOnRest, ...a.absentSameDay].map((x) => x.weeks));
  // Not handled yet first, the clearest of those first, the longest-running next.
  return alerts.sort(
    (a, b) =>
      Number(!!a.planned) - Number(!!b.planned) ||
      Number(b.strong) - Number(a.strong) ||
      longest(b) - longest(a) ||
      String(a.employee.employeeCode).localeCompare(String(b.employee.employeeCode))
  );
}

module.exports = { restDayAlerts, STREAK, LOOKBACK_WEEKS, MOST_ABSENT_DAYS };

const mongoose = require('mongoose');
const RestDayHistory = require('../models/RestDayHistory');
const Employee = require('../models/Employee');
const Shift = require('../models/Shift');
const AttendanceDaily = require('../models/AttendanceDaily');

// Which weekdays an employee rests on, as of any given date — from their
// RestDayHistory rows (models/RestDayHistory.js). Everything that judges a
// day (the absence sweep, the outage fill, night-shift attribution, leave
// deductions, and the pages via GET /rest-day-history/schedule) asks this
// instead of reading Employee.defaultRestDay, which only says what applies
// TODAY. Mirrored in client/src/utils/restDays.ts — keep the two in step.

// Local-day helpers (attendanceProcessor.js requires this file, so it can't
// require that one back).
function toDateKey(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(dateKey, days) {
  const d = new Date(`${dateKey}T00:00:00`);
  d.setDate(d.getDate() + days);
  return toDateKey(d);
}
function weekdayOf(dateKey) {
  return new Date(`${dateKey}T00:00:00`).getDay();
}
// Monday-to-Sunday weeks, same as ຕາຕະລາງກະ.
function mondayOf(dateKey) {
  const dow = weekdayOf(dateKey);
  return addDays(dateKey, dow === 0 ? -6 : 1 - dow);
}
const isDateKey = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
// A date that exists — 2026-02-31 has the shape but rolls over into March.
const isRealDateKey = (v) => isDateKey(v) && toDateKey(new Date(`${v}T00:00:00`)) === v;

// The Monday after today — where a rest-day change made by hand starts when
// no day is picked (startOfChange below).
function nextMondayAfter(today) {
  return addDays(mondayOf(today), 7);
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function sameRestDays(a, b) {
  const x = [...(a ?? [])].sort();
  const y = [...(b ?? [])].sort();
  return x.length === y.length && x.every((d, i) => d === y[i]);
}

function sortRows(rows) {
  return [...rows].sort(
    (a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || new Date(a.createdAt) - new Date(b.createdAt)
  );
}

// From one employee's rows — any subset holding the latest row on or before
// dateKey, or (when there is none) their earliest row — the rest days in force
// on dateKey. No rows at all: `fallback` (their Employee.defaultRestDay)
// applies to every date.
function restDaysOn(rows, fallback, dateKey) {
  if (!rows?.length) return fallback ?? [];
  const sorted = sortRows(rows);
  let inForce = null;
  for (const row of sorted) {
    if (row.effectiveDate > dateKey) break;
    inForce = row.newRestDay;
  }
  return inForce ?? sorted[0].previousRestDay ?? [];
}

// Exactly the rows restDaysOn needs for any day in [fromKey, toKey], per
// employee (Map of employee id → rows): the latest change on or before
// fromKey, the first one after it, and every one inside the range — instead
// of an employee's whole history, which grows every month for staff whose
// rest day rotates monthly. `employeeIds` null = everyone.
async function loadRestDaySchedules(employeeIds, fromKey, toKey) {
  const scope = employeeIds ? { employee: { $in: employeeIds.map((id) => new mongoose.Types.ObjectId(String(id))) } } : {};
  const firstPer = (match, direction) =>
    RestDayHistory.aggregate([
      { $match: { ...scope, ...match } },
      { $sort: { employee: 1, effectiveDate: direction, createdAt: direction } },
      { $group: { _id: '$employee', doc: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$doc' } },
    ]);
  const fields = 'employee effectiveDate previousRestDay newRestDay source createdAt';
  const [latestBefore, firstAfter, inside] = await Promise.all([
    firstPer({ effectiveDate: { $lte: fromKey } }, -1),
    firstPer({ effectiveDate: { $gt: fromKey } }, 1),
    RestDayHistory.find({ ...scope, effectiveDate: { $gt: fromKey, $lte: toKey } }, fields).lean(),
  ]);
  const byEmployee = new Map();
  const seen = new Set();
  for (const row of [...latestBefore, ...firstAfter, ...inside]) {
    const id = String(row._id);
    if (seen.has(id)) continue;
    seen.add(id);
    const key = String(row.employee);
    if (!byEmployee.has(key)) byEmployee.set(key, []);
    byEmployee.get(key).push({
      _id: id,
      employee: key,
      effectiveDate: row.effectiveDate,
      previousRestDay: row.previousRestDay ?? [],
      newRestDay: row.newRestDay ?? [],
      source: row.source,
      createdAt: row.createdAt,
    });
  }
  return byEmployee;
}

// One employee, one date — for the per-scan night-shift check.
async function restDaysOnFor(employeeId, dateKey) {
  const [schedules, employee] = await Promise.all([
    loadRestDaySchedules([employeeId], dateKey, dateKey),
    Employee.findById(employeeId, 'defaultRestDay').lean(),
  ]);
  return restDaysOn(schedules.get(String(employeeId)), employee?.defaultRestDay, dateKey);
}

// When a change made by hand starts: the day asked for — today or any day
// after it, any weekday (decided 18/12/2026; from 15/11 it had to be a coming
// Monday) — else the next Monday. Days before today are history, only to look
// at, so a rest day already behind them is never changed after the fact. A
// week a change starts partway through can end up with two rest days or none:
// HR sees to that themselves (agreed 18/12/2026). Today itself is settled by
// settleToday below. The same for everyone, someone with no rest day yet
// included. `reason`: 'chosen' or 'nextMonday' (none asked for).
// `allowPast`: the 📅 dialog for one person may also start on a day already
// past (ຍ້າຍວັນພັກຍ້ອນຫຼັງ, from 24/12/2026 — restDayCorrection.js
// applyBackdatedChange puts those days right); a week's plan never does.
function startOfChange(requestedDate, now = new Date(), { allowPast = false } = {}) {
  const today = toDateKey(now);
  if (!requestedDate) return { effectiveDate: nextMondayAfter(today), reason: 'nextMonday' };
  if (!isRealDateKey(requestedDate)) throw badRequest('ວັນທີ່ມີຜົນບໍ່ຖືກຕ້ອງ');
  if (requestedDate < today) {
    if (allowPast) return { effectiveDate: requestedDate, reason: 'past' };
    throw badRequest('ມື້ທີ່ຜ່ານມາແລ້ວ ແກ້ວັນພັກບໍ່ໄດ້ (ເບິ່ງໄດ້ແຕ່ປະຫວັດ) — ເລືອກມື້ນີ້ ຫຼື ມື້ຂ້າງໜ້າ');
  }
  return { effectiveDate: requestedDate, reason: 'chosen' };
}

// Records "from effectiveDate on, `employeeId` rests on newRestDay" — the
// one place rows are written. A change on a date that already has one
// replaces it (and one that lands back on what was in force before removes
// it); the next later change's "previous" is kept pointing at this one; and
// once in effect (effectiveDate today or earlier — a change by hand that starts
// today, or a position swap applied by the system) Employee.defaultRestDay is
// switched straight away. Returns the row, or null when nothing changes.
async function recordRestDayChange({ employeeId, newRestDay, effectiveDate, source, changedBy, changedByEmail, now = new Date() }) {
  const today = toDateKey(now);
  const employee = await Employee.findById(employeeId, 'defaultRestDay').lean();
  if (!employee) return null;
  const dayBefore = addDays(effectiveDate, -1);
  const before = await loadRestDaySchedules([employeeId], dayBefore, effectiveDate);
  const sameDate = await RestDayHistory.findOne({ employee: employeeId, effectiveDate }).sort({ createdAt: -1 });
  const previous = sameDate ? sameDate.previousRestDay : restDaysOn(before.get(String(employeeId)), employee.defaultRestDay, dayBefore);

  let row = null;
  if (sameRestDays(previous, newRestDay)) {
    if (sameDate) await RestDayHistory.deleteMany({ employee: employeeId, effectiveDate });
  } else if (sameDate) {
    sameDate.newRestDay = newRestDay;
    sameDate.source = source;
    sameDate.changedBy = changedBy;
    sameDate.changedByEmail = changedByEmail;
    sameDate.appliedAt = effectiveDate <= today ? now : null;
    row = await sameDate.save();
  } else {
    row = await RestDayHistory.create({
      employee: employeeId,
      previousRestDay: previous,
      newRestDay,
      effectiveDate,
      source,
      changedBy,
      changedByEmail,
      appliedAt: effectiveDate <= today ? now : null,
    });
  }

  await relinkNextChange(employeeId, effectiveDate, row ? newRestDay : previous);
  if (effectiveDate <= today) {
    // A change in effect taken out (one made today for today, saved back to
    // what it changed from) with no change left at all: Employee.defaultRestDay
    // is all there is, and it still holds what that one set — what it changed
    // from applies again (as removeRestDayChange does).
    if (!row && sameDate && !(await RestDayHistory.exists({ employee: employeeId }))) {
      await Employee.updateOne({ _id: employeeId }, { defaultRestDay: previous });
    } else {
      await refreshCurrentRestDay(employeeId, today);
    }
  }
  await dropShiftMoveStartsOnRestDays(employeeId, effectiveDate, today);
  return row;
}

// A shift move (ຍ້າຍກະລ່ວງໜ້າ) puts its new shift on its start day as a
// working day, but never on a rest day (scheduledShiftChange.js
// pinNewScheduleForEffectiveDate). A rest day moved onto that day afterwards
// takes it back: the start-day entry goes, the day stays a day off, and the new
// shift starts on their next working day. Seen 26/11/2026: 10004's move to
// 21:00–05:00 from 30/11, then their rest day moved to Monday 30/11 sixteen
// minutes later — the entry kept 30/11 a work day, and the day off became a
// ຂາດ X2. Only the entry the move made itself (a day HR set by hand stays as
// it is), and only days still to come (days up to today are history).
async function dropShiftMoveStartsOnRestDays(employeeId, fromKey, today = toDateKey(new Date())) {
  // eslint-disable-next-line global-require -- scheduledShiftChange.js requires this file
  const { SHIFT_CHANGE_PIN_NOTE } = require('./scheduledShiftChange');
  const from = fromKey > today ? fromKey : addDays(today, 1);
  const starts = await Shift.find({ employee: employeeId, date: { $gte: from }, status: 'scheduled', note: SHIFT_CHANGE_PIN_NOTE }, 'date').lean();
  if (!starts.length) return 0;
  const dates = starts.map((s) => s.date).sort();
  const [schedules, employee] = await Promise.all([
    loadRestDaySchedules([employeeId], dates[0], dates[dates.length - 1]),
    Employee.findById(employeeId, 'defaultRestDay').lean(),
  ]);
  const onRest = starts.filter((s) => restDaysOn(schedules.get(String(employeeId)), employee?.defaultRestDay, s.date).includes(weekdayOf(s.date)));
  if (onRest.length) await Shift.deleteMany({ _id: { $in: onRest.map((s) => s._id) } });
  return onRest.length;
}

// The one-off ພັກ settleToday leaves on today, told apart from one HR set.
const TODAY_KEPT_OFF_NOTE = 'ສ້າງອັດຕະໂນມັດ — ມື້ນີ້ຍັງພັກຕາມວັນພັກເກົ່າ (ຍ້າຍວັນພັກມີຜົນມື້ນີ້)';

// The rest days someone started today on, before any change HR made today —
// for settleToday, read before a change starting today is saved. `todayRow`:
// their change dated today, if any; `restNow`: what's in force today. A change
// HR made today for today (being redone or taken back) gives what it changed
// from; one dated today but made earlier, or a position swap applied today,
// was planned ahead, so today started on it. A back-dated correction's row on
// today only puts back what was in force today (restDayCorrection.js), so
// today started on it too. Mirrored in client/src/utils/restDays.ts
// restDaysThisMorning.
const NOT_MADE_TODAY_SOURCES = ['position-swap', 'correction'];
function restDaysThisMorning(todayRow, restNow, today) {
  const madeToday = todayRow && !NOT_MADE_TODAY_SOURCES.includes(todayRow.source) && toDateKey(todayRow.createdAt) === today;
  return madeToday ? todayRow.previousRestDay ?? [] : restNow ?? [];
}

// A rest-day change that starts today (allowed from 18/12/2026) lands on a day
// already under way, so today is settled here, after it's saved. Today keeps
// what it was this morning — a change made after it began never turns it into
// a ຂາດ (agreed 18/12/2026) — unless the change makes it a rest day:
//  - a day already decided (scanned — a scan counts as a day worked, rest day
//    or not — on leave, ມາແທນ, a hand-set ຂາດ) stays as it is;
//  - off by the rest days now in force: a shift move's start-day entry on it
//    goes, as dropShiftMoveStartsOnRestDays does for later days, so it really
//    is off;
//  - their rest day this morning (`morningRest`: restDaysThisMorning) but a
//    work day by the new days: it stays off with a one-off ພັກ
//    (TODAY_KEPT_OFF_NOTE), which HR can take off on ຕັ້ງຄ່າແຜນວຽກ — not over a
//    day HR set by hand (a one-off time, a cover, a ພັກ, a swap day);
//  - a work day this morning stays one: no ພັກ of ours is left on it.
// Saving again or taking the change back the same day settles today again from
// the same morning. True when today is being kept off.
async function settleToday({ employeeId, morningRest, now = new Date() }) {
  const today = toDateKey(now);
  const dow = weekdayOf(today);
  const offNow = (await restDaysOnFor(employeeId, today)).includes(dow);
  const keepOff = !offNow && (morningRest ?? []).includes(dow);
  if (!keepOff) await Shift.deleteMany({ employee: employeeId, date: today, status: 'rest', note: TODAY_KEPT_OFF_NOTE });
  if (await AttendanceDaily.exists({ employee: employeeId, date: today })) return false;
  if (offNow) {
    // eslint-disable-next-line global-require -- scheduledShiftChange.js requires this file
    const { SHIFT_CHANGE_PIN_NOTE } = require('./scheduledShiftChange');
    await Shift.deleteMany({ employee: employeeId, date: today, status: 'scheduled', note: SHIFT_CHANGE_PIN_NOTE });
    return false;
  }
  if (!keepOff) return false;
  const setForToday = await Shift.find({ employee: employeeId, date: today, status: { $in: ['scheduled', 'swapped', 'rest'] } }, 'status note').lean();
  if (setForToday.length) return setForToday.length === 1 && setForToday[0].note === TODAY_KEPT_OFF_NOTE;
  await Shift.create({ employee: employeeId, date: today, status: 'rest', note: TODAY_KEPT_OFF_NOTE });
  return true;
}

// A later change still says what it changed FROM — keep that pointing at
// whatever is in force just before it.
async function relinkNextChange(employeeId, afterDate, restDaysBefore) {
  const next = await RestDayHistory.findOne({ employee: employeeId, effectiveDate: { $gt: afterDate } }).sort({ effectiveDate: 1, createdAt: 1 });
  if (next && !sameRestDays(next.previousRestDay, restDaysBefore)) {
    next.previousRestDay = restDaysBefore;
    await next.save();
  }
}

async function refreshCurrentRestDay(employeeId, today) {
  const employee = await Employee.findById(employeeId, 'defaultRestDay').lean();
  const schedules = await loadRestDaySchedules([employeeId], today, today);
  const current = restDaysOn(schedules.get(String(employeeId)), employee?.defaultRestDay, today);
  if (!sameRestDays(current, employee?.defaultRestDay)) await Employee.updateOne({ _id: employeeId }, { defaultRestDay: current });
}

// Cancels a change that hasn't taken effect yet. (One made today that started
// today is taken back by DELETE /rest-day-history/:id with removeRestDayChange.)
async function cancelRestDayChange(row, now = new Date()) {
  if (row.effectiveDate <= toDateKey(now)) {
    const err = new Error('ຍົກເລີກໄດ້ສະເພາະການປ່ຽນທີ່ຍັງບໍ່ທັນມີຜົນ ຫຼື ທີ່ເຮັດມື້ນີ້ແລະມີຜົນມື້ນີ້');
    err.status = 400;
    throw err;
  }
  await row.deleteOne();
  await relinkNextChange(row.employee, row.effectiveDate, row.previousRestDay);
}

// Takes a change out whether or not it has taken effect, and puts the rest day
// in force today back to match — undoing a reverted position swap.
async function removeRestDayChange(row, now = new Date()) {
  const today = toDateKey(now);
  await row.deleteOne();
  await relinkNextChange(row.employee, row.effectiveDate, row.previousRestDay);
  const left = await RestDayHistory.exists({ employee: row.employee });
  // With no change left at all, Employee.defaultRestDay is all there is, and it
  // still holds what this change set: what it changed from applies again.
  if (!left) {
    if (row.effectiveDate <= today) await Employee.updateOne({ _id: row.employee }, { defaultRestDay: row.previousRestDay });
    return;
  }
  await refreshCurrentRestDay(row.employee, today);
}

// Switches Employee.defaultRestDay over for every change whose day has come.
// Run on startup and on the usual 15-minute timer (index.js).
async function applyDueRestDayChanges(now = new Date()) {
  const today = toDateKey(now);
  const due = await RestDayHistory.find({ appliedAt: null, effectiveDate: { $lte: today } }).sort({ effectiveDate: 1, createdAt: 1 });
  const latest = new Map();
  for (const row of due) latest.set(String(row.employee), row);
  for (const row of latest.values()) {
    // eslint-disable-next-line no-await-in-loop
    await Employee.updateOne({ _id: row.employee }, { defaultRestDay: row.newRestDay });
  }
  if (due.length) await RestDayHistory.updateMany({ _id: { $in: due.map((r) => r._id) } }, { appliedAt: now });
  return due.length;
}

// effectiveDate of a row that applies to every earlier day — sorts before any
// real date, so restDaysOn and the range queries need nothing special for it.
const FROM_THE_START = '0000-01-01';

// Rows recorded before effectiveDate existed took effect the moment they
// were saved — date them that way. Except someone's first row when they had
// no rest day before it (and any re-pick saved the same day): that is their
// rest day being set up, not changed, and every page has always read it for
// every date. Dating it would leave the days before it with no rest day at
// all — on the live data, the setup of 243 people on 14/10/2026 would have
// turned 298 of their 1–13/10 rest days into ຂ. One-off; a no-op once done.
async function migrateRestDayHistory() {
  const rows = await RestDayHistory.find(
    { $or: [{ effectiveDate: null }, { effectiveDate: { $exists: false } }] },
    'employee createdAt changedByEmail'
  ).lean();
  if (!rows.length) return 0;
  const firsts = await RestDayHistory.aggregate([
    { $match: { employee: { $in: [...new Set(rows.map((r) => String(r.employee)))].map((id) => new mongoose.Types.ObjectId(id)) } } },
    { $sort: { employee: 1, createdAt: 1 } },
    { $group: { _id: '$employee', previousRestDay: { $first: '$previousRestDay' }, createdAt: { $first: '$createdAt' } } },
  ]);
  const setupDay = new Map(firsts.filter((f) => !f.previousRestDay?.length).map((f) => [String(f._id), toDateKey(f.createdAt)]));
  await RestDayHistory.bulkWrite(
    rows.map((r) => ({
      updateOne: {
        filter: { _id: r._id },
        update: {
          $set: {
            effectiveDate: setupDay.get(String(r.employee)) === toDateKey(r.createdAt) ? FROM_THE_START : toDateKey(r.createdAt),
            appliedAt: r.createdAt,
            source: (r.changedByEmail ?? '').startsWith('ລະບົບ') ? 'position-swap' : 'migration',
          },
        },
      },
    }))
  );
  return rows.length;
}

module.exports = {
  restDaysOn,
  loadRestDaySchedules,
  restDaysOnFor,
  startOfChange,
  nextMondayAfter,
  recordRestDayChange,
  dropShiftMoveStartsOnRestDays,
  restDaysThisMorning,
  settleToday,
  refreshCurrentRestDay,
  TODAY_KEPT_OFF_NOTE,
  cancelRestDayChange,
  removeRestDayChange,
  applyDueRestDayChanges,
  migrateRestDayHistory,
  sameRestDays,
  addDays,
  weekdayOf,
  isDateKey,
  isRealDateKey,
  badRequest,
  sortRows,
  FROM_THE_START,
};

const express = require('express');
const mongoose = require('mongoose');
const RestDayHistory = require('../models/RestDayHistory');
const Employee = require('../models/Employee');
const Position = require('../models/Position');
const Shift = require('../models/Shift');
const Leave = require('../models/Leave');
const AttendanceDaily = require('../models/AttendanceDaily');
const { authenticate, requireRole } = require('../middleware/auth');
const { resolveRestDayForEmployee, resolveRestDayForPosition, mergeRestDayRule } = require('../utils/restDayRules');
const {
  loadRestDaySchedules,
  startOfChange,
  nextMondayAfter,
  recordRestDayChange,
  cancelRestDayChange,
  removeRestDayChange,
  restDaysThisMorning,
  settleToday,
  restDaysOn,
  sameRestDays,
  addDays,
  weekdayOf,
  isDateKey,
  badRequest,
} = require('../utils/restDaySchedule');
const { recomputeLeavesAfterRestChange } = require('../utils/leaveDeduction');
const { toDateKey } = require('../utils/attendanceProcessor');
const RestDayCorrection = require('../models/RestDayCorrection');
const { previewCorrection, applyCorrection, undoCorrection, previewBackdatedDays, applyBackdatedChange } = require('../utils/restDayCorrection');

const router = express.Router();
// How far ahead a queued shift on a new rest day is still worth warning about.
const CONFLICT_HORIZON_DAYS = 62;

// The history list (ປະຫວັດປ່ຽນວັນພັກ). Rows are written only through the
// routes below / a position swap — never edited directly.
router.get('/', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const { _start = 0, _end = 10, _sort = 'createdAt', _order = 'desc', ...filters } = req.query;
    const query = {};
    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === '') continue;
      query[key] = value;
    }
    const start = Number(_start) || 0;
    const end = Number(_end) || start + 10;
    const [items, total] = await Promise.all([
      RestDayHistory.find(query)
        .populate({ path: 'employee', populate: 'department position' })
        .populate('changedBy')
        .sort({ [_sort]: _order === 'asc' ? 1 : -1 })
        .skip(start)
        .limit(end - start),
      RestDayHistory.countDocuments(query),
    ]);
    res.set('X-Total-Count', String(total));
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// What a page showing [from, to] needs to tell anyone's recurring rest day on
// each of those days (client/src/utils/restDays.ts restDaysOn): per employee,
// the changes bracketing and inside the range. Employees with none rest on
// their Employee.defaultRestDay throughout.
router.get('/schedule', authenticate, requireRole('admin', 'manager', 'employee'), async (req, res, next) => {
  try {
    const { from, to } = req.query;
    if (!isDateKey(from) || !isDateKey(to) || to < from) return res.status(400).json({ message: 'from/to ຕ້ອງເປັນ YYYY-MM-DD' });
    let employeeIds = null;
    if (req.user.role === 'employee') employeeIds = req.user.employeeId ? [req.user.employeeId._id] : [];
    const schedules = await loadRestDaySchedules(employeeIds, from, to);
    res.json([...schedules.values()].flat());
  } catch (err) {
    next(err);
  }
});

async function loadEmployeeForChange(employeeId) {
  if (!employeeId) {
    const err = new Error('ກະລຸນາເລືອກພະນັກງານ');
    err.status = 400;
    throw err;
  }
  const employee = await Employee.findById(employeeId);
  if (!employee) {
    const err = new Error('ບໍ່ພົບພະນັກງານ');
    err.status = 404;
    throw err;
  }
  return employee;
}

const horizonOf = (effectiveDate) => addDays(effectiveDate, CONFLICT_HORIZON_DAYS);
const conflictsOn = (shifts, restDays) =>
  shifts
    .filter((s) => restDays.includes(weekdayOf(s.date)))
    .map((s) => ({ date: s.date, startTime: s.startTime, endTime: s.endTime }))
    .sort((a, b) => a.date.localeCompare(b.date));
const changeSummary = (row) => ({ _id: row._id, effectiveDate: row.effectiveDate, newRestDay: row.newRestDay });

// What saving `restDays` for `employee` from `requestedDate` (today or any
// later day; left out: startOfChange's default) would do — the rest days after the
// position's ຂໍ້ຈຳກັດວັນພັກ (redirected to its fallback, or refused), the
// day it takes effect, what they rest on just before it, the waiting change
// on that same day it replaces and the other waiting ones it leaves in
// place, queued shifts that would still bring them in on a new rest day, and
// how many leaves would be worked out again. Starting today, `startsToday`
// says what today is so far (settleToday): the rest days it started on and
// those in force now, and whether it has a record yet (a scan, mostly).
//
// A start date already past (ຍ້າຍວັນພັກຍ້ອນຫຼັງ, from 24/12/2026): the change
// covers today too, so `startsToday` is there as for one starting today;
// `replaces` is every change from that date to today; and `past` says what the
// days from it to yesterday become (restDayCorrection.js).
async function planChange(employee, requestedRestDays, requestedDate, now = new Date()) {
  const today = toDateKey(now);
  const restDays = await resolveRestDayForEmployee(employee, employee.position, requestedRestDays ?? []);
  const { effectiveDate, reason } = startOfChange(requestedDate, now, { allowPast: true });
  const dayBefore = addDays(effectiveDate, -1);
  const backdated = effectiveDate < today;
  const fromToday = effectiveDate <= today;
  // Queued shifts that would bring them in on a new rest day: only days to come.
  const conflictFrom = backdated ? today : effectiveDate;
  const [schedules, sameDate, replaced, pending, queuedShifts, leavesAffected, recordedToday] = await Promise.all([
    loadRestDaySchedules([employee._id], dayBefore, today > dayBefore ? today : dayBefore),
    RestDayHistory.findOne({ employee: employee._id, effectiveDate: fromToday ? today : effectiveDate }).sort({ createdAt: -1 }).lean(),
    backdated ? RestDayHistory.find({ employee: employee._id, effectiveDate: { $gte: effectiveDate, $lte: today } }).sort({ effectiveDate: 1 }).lean() : [],
    RestDayHistory.find({ employee: employee._id, effectiveDate: { $gt: today, $ne: effectiveDate } }).sort({ effectiveDate: 1 }).lean(),
    Shift.find({ employee: employee._id, date: { $gte: conflictFrom, $lte: horizonOf(conflictFrom) }, status: 'scheduled' }, 'date startTime endTime').lean(),
    Leave.countDocuments({ employee: employee._id, status: { $in: ['pending', 'approved'] }, endDate: { $gte: new Date(`${effectiveDate}T00:00:00`) } }),
    fromToday ? AttendanceDaily.exists({ employee: employee._id, date: today }) : null,
  ]);
  const rows = schedules.get(String(employee._id));
  const before = restDaysOn(rows, employee.defaultRestDay, dayBefore);
  // What's in force today: the change dated today, if any.
  const restNow = backdated ? restDaysOn(rows, employee.defaultRestDay, today) : sameDate ? sameDate.newRestDay : before;
  const past = backdated ? await previewBackdatedDays({ employeeId: employee._id, from: effectiveDate, restDays }, now) : null;
  return {
    restDays,
    redirected: !sameRestDays(restDays, requestedRestDays ?? []),
    effectiveDate,
    reason,
    defaultStart: nextMondayAfter(today),
    before,
    unchanged: backdated ? past.unchanged && sameRestDays(restNow, restDays) && !replaced.some((r) => r.effectiveDate === today) : sameRestDays(before, restDays),
    replaces: backdated ? replaced.map(changeSummary) : sameDate ? [changeSummary(sameDate)] : [],
    pending: pending.map(changeSummary),
    conflicts: conflictsOn(queuedShifts, restDays),
    leavesAffected,
    recalcFrom: effectiveDate,
    startsToday: fromToday ? { restThisMorning: restDaysThisMorning(sameDate, restNow, today), restNow, recorded: !!recordedToday } : null,
    backdated,
    past,
  };
}

router.post('/preview', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const employee = await loadEmployeeForChange(req.body.employee);
    res.json(await planChange(employee, req.body.restDays, req.body.effectiveDate));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

// Changes someone's recurring rest day from the day asked for — today or any
// later day (or startOfChange's default, next Monday). One starting today
// settles today too (settleToday). A waiting change on that same day is
// replaced; waiting ones on other days stay. Their leaves from that day on
// are worked out again. From 24/12/2026 the day may also be one already past
// (ຍ້າຍວັນພັກຍ້ອນຫຼັງ): those days are put right too — the sweep's ຂາດ off
// the days that become rest days, and for former rest days with no scan the
// choice sent (`unscannedChoice`: 'absent' | 'rest') — and the change carries
// on from today (restDayCorrection.js applyBackdatedChange).
router.post('/', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const employee = await loadEmployeeForChange(req.body.employee);
    const plan = await planChange(employee, req.body.restDays, req.body.effectiveDate);
    if (plan.backdated) {
      if (plan.unchanged) throw badRequest('ບໍ່ມີຫຍັງປ່ຽນ — ວັນພັກເປັນແບບນີ້ຢູ່ແລ້ວ');
      const done = await applyBackdatedChange({
        employeeId: employee._id,
        from: plan.effectiveDate,
        restDays: plan.restDays,
        unscannedChoice: req.body.unscannedChoice,
        reason: req.body.reason,
        user: req.user,
      });
      return res.status(201).json({
        ...plan,
        correction: { _id: done.correction._id },
        counts: done.counts,
        leavesRecalculated: done.leavesRecalculated,
        keptOffToday: done.keptOffToday,
      });
    }
    const row = await recordRestDayChange({
      employeeId: employee._id,
      newRestDay: plan.restDays,
      effectiveDate: plan.effectiveDate,
      source: 'manual',
      changedBy: req.user.employeeId ? req.user.employeeId._id : undefined,
      changedByEmail: req.user.email,
    });
    // Before the leaves: a ພັກ kept for today is a day off they don't count.
    const keptOffToday = plan.startsToday
      ? await settleToday({ employeeId: employee._id, morningRest: plan.startsToday.restThisMorning })
      : false;
    const leavesRecalculated = await recomputeLeavesAfterRestChange(employee._id, plan.recalcFrom);
    res.status(201).json({ ...plan, change: row, leavesRecalculated, keptOffToday });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

// ວາງແຜນວັນພັກ: many people's rest days from one day, worked out in a
// handful of queries rather than a planChange per person. Each row says what
// saving it would do — 'change'; 'replace' (the change already waiting on
// that day); 'cancel' (back to what they rest on just before it, so the
// waiting change goes); 'none' — or, in `error`, why it can't be saved. From
// today, each row's `today` is what planChange's `startsToday` is for one.
//
// From 24/12/2026 the day may also be one already past (asked for: "ແກ້ຍ້ອນຫຼັງ
// ໄດ້ແບບກົດຊ່ອງໃນຕາຕະລາງ" — the people whose rest day on file isn't the real
// one): each row is then 'backdated' (or 'none'), done as the 📅 dialog does
// one (restDayCorrection.js applyBackdatedChange) — `past` says what the days
// from it to yesterday become, `today` what today does — so fewer at a time.
const MAX_PLAN_ROWS = 1000;
const MAX_BACKDATED_ROWS = 100;
async function planMany(effectiveDate, changes, now = new Date()) {
  // Today or a later day — or one already past (back-dated).
  if (!effectiveDate) throw badRequest('ເລືອກວັນທີ່ມີຜົນ');
  const backdated = startOfChange(effectiveDate, now, { allowPast: true }).reason === 'past';
  if (!Array.isArray(changes) || !changes.length) throw badRequest('ບໍ່ມີການປ່ຽນໃຫ້ບັນທຶກ');
  if (changes.length > MAX_PLAN_ROWS) throw badRequest(`ບັນທຶກໄດ້ສູງສຸດ ${MAX_PLAN_ROWS} ຄົນຕໍ່ຄັ້ງ`);
  if (backdated && changes.length > MAX_BACKDATED_ROWS) throw badRequest(`ຍ້າຍວັນພັກຍ້ອນຫຼັງ ບັນທຶກໄດ້ສູງສຸດ ${MAX_BACKDATED_ROWS} ຄົນຕໍ່ຄັ້ງ`);
  const requested = new Map();
  for (const c of changes) {
    const days = c?.restDays;
    if (!mongoose.isObjectIdOrHexString(c?.employee) || !Array.isArray(days) || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw badRequest('ຂໍ້ມູນວັນພັກບໍ່ຖືກຕ້ອງ');
    }
    requested.set(String(c.employee), [...new Set(days)]);
  }
  const ids = [...requested.keys()];
  const dayBefore = addDays(effectiveDate, -1);
  const today = toDateKey(now);
  const fromToday = effectiveDate === today;
  // Queued shifts that would bring them in on a new rest day: only days to come.
  const conflictFrom = backdated ? today : effectiveDate;
  const [employees, schedules, waitingRows, todayRows, queuedShifts, leaves, recordedToday] = await Promise.all([
    Employee.find({ _id: { $in: ids } }, 'employeeCode firstName lastName position defaultRestDay restrictedRestDays restDayFallback').lean(),
    loadRestDaySchedules(ids, dayBefore, backdated ? today : dayBefore),
    RestDayHistory.find({ employee: { $in: ids }, effectiveDate }).sort({ createdAt: 1 }).lean(),
    backdated ? RestDayHistory.find({ employee: { $in: ids }, effectiveDate: today }).sort({ createdAt: 1 }).lean() : [],
    Shift.find({ employee: { $in: ids }, date: { $gte: conflictFrom, $lte: horizonOf(conflictFrom) }, status: 'scheduled' }, 'employee date startTime endTime').lean(),
    Leave.find({ employee: { $in: ids }, status: { $in: ['pending', 'approved'] }, endDate: { $gte: new Date(`${effectiveDate}T00:00:00`) } }, 'employee').lean(),
    fromToday || backdated ? AttendanceDaily.find({ employee: { $in: ids }, date: today }, 'employee').lean() : [],
  ]);
  const recorded = new Set(recordedToday.map((a) => String(a.employee)));
  const positionIds = employees.map((e) => e.position).filter(Boolean);
  const positions = new Map((await Position.find({ _id: { $in: positionIds } }, 'restrictedRestDays restDayFallback').lean()).map((p) => [String(p._id), p]));
  const byId = new Map(employees.map((e) => [String(e._id), e]));
  const waiting = new Map(waitingRows.map((r) => [String(r.employee), r]));
  // The latest change dated today, per person (sorted oldest first).
  const todayRowOf = new Map(todayRows.map((r) => [String(r.employee), r]));
  const shiftsOf = new Map();
  for (const s of queuedShifts) shiftsOf.set(String(s.employee), [...(shiftsOf.get(String(s.employee)) ?? []), s]);
  const leavesOf = new Map();
  for (const l of leaves) leavesOf.set(String(l.employee), (leavesOf.get(String(l.employee)) ?? 0) + 1);

  const rows = [];
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    rows.push(await planRow(id));
  }
  async function planRow(id) {
    const employee = byId.get(id);
    if (!employee) return { employee: id, action: 'none', error: 'ບໍ່ພົບພະນັກງານ' };
    const base = { employee: id, employeeCode: employee.employeeCode ?? '', name: `${employee.firstName ?? ''} ${employee.lastName ?? ''}`.trim() };
    let restDays;
    try {
      restDays = resolveRestDayForPosition(mergeRestDayRule(employee, positions.get(String(employee.position))), requested.get(id));
    } catch (err) {
      return { ...base, action: 'none', error: err.message };
    }
    const before = restDaysOn(schedules.get(id), employee.defaultRestDay, dayBefore);
    if (backdated) {
      // As planChange works out one starting on a day already past.
      let past;
      try {
        past = await previewBackdatedDays({ employeeId: id, from: effectiveDate, restDays }, now);
      } catch (err) {
        if (!err.status) throw err;
        return { ...base, restDays, action: 'none', error: err.message };
      }
      const restNow = restDaysOn(schedules.get(id), employee.defaultRestDay, today);
      const todayRow = todayRowOf.get(id);
      const moves = !past.unchanged || !sameRestDays(restNow, restDays) || !!todayRow;
      return {
        ...base,
        restDays,
        redirected: !sameRestDays(restDays, requested.get(id)),
        before,
        planned: restDaysOn(schedules.get(id), employee.defaultRestDay, effectiveDate),
        action: moves ? 'backdated' : 'none',
        conflicts: moves ? conflictsOn(shiftsOf.get(id) ?? [], restDays) : [],
        leavesAffected: moves ? leavesOf.get(id) ?? 0 : 0,
        today: { restThisMorning: restDaysThisMorning(todayRow, restNow, today), restNow, recorded: recorded.has(id) },
        past,
      };
    }
    const planned = waiting.get(id)?.newRestDay ?? before;
    let action = 'none';
    if (!sameRestDays(planned, restDays)) action = sameRestDays(before, restDays) ? 'cancel' : waiting.has(id) ? 'replace' : 'change';
    return {
      ...base,
      restDays,
      redirected: !sameRestDays(restDays, requested.get(id)),
      before,
      planned,
      action,
      conflicts: action === 'change' || action === 'replace' ? conflictsOn(shiftsOf.get(id) ?? [], restDays) : [],
      leavesAffected: action === 'none' ? 0 : leavesOf.get(id) ?? 0,
      today: fromToday ? { restThisMorning: restDaysThisMorning(waiting.get(id), planned, today), restNow: planned, recorded: recorded.has(id) } : undefined,
    };
  }
  return { effectiveDate, backdated, rows, errors: rows.filter((r) => r.error) };
}

router.post('/bulk/preview', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    res.json(await planMany(req.body.effectiveDate, req.body.changes));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

// Saves a plan — all of it or, when any row can't be saved, none of it.
// Back-dated: each person as the 📅 dialog saves one (applyBackdatedChange),
// with the one choice sent for former rest days with no scan; each is kept as
// its own correction, taken back from 📅 the same day.
router.post('/bulk', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const plan = await planMany(req.body.effectiveDate, req.body.changes);
    if (plan.errors.length) {
      return res.status(400).json({ message: `ບັນທຶກບໍ່ໄດ້ ${plan.errors.length} ຄົນ — ຍັງບໍ່ໄດ້ບັນທຶກຫຍັງ`, errors: plan.errors });
    }
    const todo = plan.rows.filter((r) => r.action !== 'none');
    if (plan.backdated) return res.json(await saveBackdatedPlan(plan, todo, req));
    const who = { changedBy: req.user.employeeId ? req.user.employeeId._id : undefined, changedByEmail: req.user.email };
    let leavesRecalculated = 0;
    let keptOffToday = 0;
    // A few people at a time — each is independent of the others.
    for (let i = 0; i < todo.length; i += 10) {
      // eslint-disable-next-line no-await-in-loop
      const done = await Promise.all(
        todo.slice(i, i + 10).map(async (r) => {
          await recordRestDayChange({ employeeId: r.employee, newRestDay: r.restDays, effectiveDate: plan.effectiveDate, source: 'plan', ...who });
          // Before the leaves, as for one person (POST /).
          const keptOff = r.today ? await settleToday({ employeeId: r.employee, morningRest: r.today.restThisMorning }) : false;
          const leaves = r.leavesAffected || keptOff ? await recomputeLeavesAfterRestChange(r.employee, plan.effectiveDate) : 0;
          return { keptOff, leaves };
        })
      );
      leavesRecalculated += done.reduce((sum, d) => sum + d.leaves, 0);
      keptOffToday += done.filter((d) => d.keptOff).length;
    }
    res.json({
      effectiveDate: plan.effectiveDate,
      changed: todo.filter((r) => r.action !== 'cancel').length,
      cancelled: todo.filter((r) => r.action === 'cancel').length,
      leavesRecalculated,
      keptOffToday,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

async function saveBackdatedPlan(plan, todo, req) {
  const { unscannedChoice } = req.body;
  if (!todo.length) throw badRequest('ບໍ່ມີຫຍັງປ່ຽນ — ວັນພັກເປັນແບບນີ້ຢູ່ແລ້ວ');
  if (todo.some((r) => r.past?.needsChoice) && !['absent', 'rest'].includes(unscannedChoice)) {
    throw badRequest('ເລືອກກ່ອນວ່າວັນພັກເກົ່າທີ່ບໍ່ໄດ້ມາ ຈະໃຫ້ເປັນ ຂາດ ຫຼື ມື້ພັກ');
  }
  const reason = (req.body.reason ?? '').trim() || `ຍ້າຍວັນພັກຍ້ອນຫຼັງ ແຕ່ ${plan.effectiveDate} (ວາງແຜນວັນພັກ)`;
  const result = { effectiveDate: plan.effectiveDate, backdated: true, changed: 0, cancelled: 0, absencesRemoved: 0, leavesRecalculated: 0, keptOffToday: 0, failed: [] };
  // One person at a time: each is a correction of its own, and one going wrong
  // leaves the others done (said in `failed`).
  for (const r of todo) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const done = await applyBackdatedChange({
        employeeId: r.employee,
        from: plan.effectiveDate,
        restDays: r.restDays,
        unscannedChoice: r.past?.needsChoice ? unscannedChoice : null,
        reason,
        user: req.user,
      });
      result.changed += 1;
      result.absencesRemoved += done.counts?.absencesRemoved ?? 0;
      result.leavesRecalculated += done.leavesRecalculated ?? 0;
      if (done.keptOffToday) result.keptOffToday += 1;
    } catch (err) {
      if (!err.status) console.error('[rest-day bulk back-dated]', r.employeeCode, err);
      result.failed.push({ employee: r.employee, employeeCode: r.employeeCode, name: r.name, error: err.status ? err.message : 'ບັນທຶກບໍ່ສຳເລັດ' });
    }
  }
  return result;
}

// ແກ້ວັນພັກຍ້ອນຫຼັງ (utils/restDayCorrection.js) — admin only: it rewrites
// days already past (history, the sweep's ຂາດ, leaves). Above /:id so the
// paths aren't read as an id.
router.post('/corrections/preview', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    res.json(await previewCorrection(req.body));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

router.post('/corrections', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    res.status(201).json(await applyCorrection(req.body, req.user));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

// The list (and taking back a back-dated move the same day) is open to a
// manager too: they move rest days from 📅, past start dates included.
router.get('/corrections', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const query = {};
    if (req.query.employee) {
      if (!mongoose.isValidObjectId(req.query.employee)) return res.status(400).json({ message: 'employee ບໍ່ຖືກຕ້ອງ' });
      query.employee = req.query.employee;
    }
    const items = await RestDayCorrection.find(query, '-removedRows -removedAbsences')
      .populate('employee', 'employeeCode firstName lastName')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json(items);
  } catch (err) {
    next(err);
  }
});

router.post('/corrections/:id/undo', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Not found' });
    const { correction, notRestored, leavesRecalculated } = await undoCorrection(req.params.id, req.user, new Date(), {
      onlyOnward: req.user.role !== 'admin',
    });
    res.json({ id: correction._id, undoneAt: correction.undoneAt, notRestored, leavesRecalculated });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

// Cancels a change that hasn't taken effect yet — or one HR made today that
// started today, taken back the same day (from 18/12/2026): the rest days
// in force today go back to what they were, and today is settled again.
router.delete('/:id', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const row = await RestDayHistory.findById(req.params.id);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const today = toDateKey(new Date());
    // A back-dated correction's rows go only with the correction (its undo).
    if (row.source === 'correction') return res.status(400).json({ message: 'ແຖວນີ້ມາຈາກການແກ້ຍ້ອນຫຼັງ — ຍົກເລີກໄດ້ທີ່ການແກ້ຍ້ອນຫຼັງ' });
    if (row.effectiveDate === today && row.source !== 'position-swap' && toDateKey(row.createdAt) === today) {
      await removeRestDayChange(row);
      // Today started on what this change changed from (restDaysThisMorning).
      await settleToday({ employeeId: row.employee, morningRest: row.previousRestDay });
    } else {
      await cancelRestDayChange(row);
    }
    const leavesRecalculated = await recomputeLeavesAfterRestChange(row.employee, row.effectiveDate);
    res.json({ id: req.params.id, leavesRecalculated });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
});

module.exports = router;

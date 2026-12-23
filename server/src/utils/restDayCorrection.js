const Employee = require('../models/Employee');
const RestDayHistory = require('../models/RestDayHistory');
const RestDayCorrection = require('../models/RestDayCorrection');
const AttendanceDaily = require('../models/AttendanceDaily');
const Shift = require('../models/Shift');
const Leave = require('../models/Leave');
const {
  restDaysOn,
  sameRestDays,
  sortRows,
  addDays,
  weekdayOf,
  isRealDateKey,
  badRequest,
  recordRestDayChange,
  restDaysThisMorning,
  settleToday,
  refreshCurrentRestDay,
} = require('./restDaySchedule');
const { toDateKey, markAbsent } = require('./attendanceProcessor');
const { recomputeLeavesAfterRestChange } = require('./leaveDeduction');

// ແກ້ວັນພັກຍ້ອນຫຼັງ (asked for 2026-12-23) — for an admin, when the rest day on
// file was wrong for days already past: "from `from` to `to` (before today),
// this person really rested on `restDays`". A rest-day change by hand can only
// start today or later (restDaySchedule.js startOfChange), so a wrong one left
// every real day off a ຂາດ, week after week (10388 had Tuesday on file but was
// off every Thursday; 10315 had none and was marked ຂາດ every Thursday). Here:
//  - the history (RestDayHistory) says `restDays` for every day of the range,
//    and what it said before the range and after it stays as it was — a
//    change already on file inside the range is replaced;
//  - each day that becomes a rest day loses the ຂາດ the nightly sweep put on
//    it (one HR set as a punishment — disciplinaryNote — stays); a day scanned
//    stays as scanned (it reads as a rest day worked);
//  - each day that stops being a rest day: scanned, it simply counts as a day
//    worked; not scanned, the admin decides — ຂາດ, or a one-off ພັກ (nothing
//    is marked on its own: agreed 2026-12-23);
//  - leaves reaching the range are worked out again (rest days inside a leave
//    aren't leave days).
// Today and later are never touched — that's the 📅 dialog's job. Days with a
// one-off set for them (a planned shift, ພັກ, swap) or on leave are decided by
// that, not the recurring rest day, so they're left alone. Scans already judged
// stay judged (keep-scan-judgement): only what's on file about the days off
// changes. Each correction is kept (models/RestDayCorrection.js) and can be
// undone as a whole.
//
// ຍ້າຍວັນພັກຍ້ອນຫຼັງ (asked for 2026-12-24: "rests Friday now; from the 14th
// make it Monday") — the 📅 dialog with a start date already past: the days
// from it to yesterday are put right as above, and the change carries on from
// today as a change starting today does (applyBackdatedChange below).

const SOURCE = 'correction';
const MAX_DAYS = 400;
// The one-off ພັກ put on a former rest day with no scan, when the admin picks
// that over ຂາດ.
const CORRECTION_REST_NOTE = 'ແກ້ວັນພັກຍ້ອນຫຼັງ — ວັນພັກເກົ່າທີ່ບໍ່ໄດ້ມາ ໃຫ້ເປັນມື້ພັກ';

function readRequest(body = {}, now = new Date()) {
  const { employee, from, to, restDays, unscannedChoice, reason } = body;
  const today = toDateKey(now);
  if (!employee) throw badRequest('ເລືອກພະນັກງານ');
  if (!isRealDateKey(from) || !isRealDateKey(to)) throw badRequest('ເລືອກຊ່ວງວັນທີ');
  if (from > to) throw badRequest('ວັນເລີ່ມຕ້ອງບໍ່ຫຼັງວັນສຸດທ້າຍ');
  if (to >= today) throw badRequest('ແກ້ຍ້ອນຫຼັງໄດ້ເຖິງມື້ວານເທົ່ານັ້ນ — ມື້ນີ້ ແລະ ມື້ຂ້າງໜ້າ ໃຊ້ການປ່ຽນວັນພັກປົກກະຕິ');
  const span = Math.round((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 864e5) + 1;
  if (span > MAX_DAYS) throw badRequest(`ຊ່ວງຍາວເກີນໄປ (ສູງສຸດ ${MAX_DAYS} ມື້)`);
  if (!Array.isArray(restDays) || restDays.some((d) => !Number.isInteger(d) || d < 0 || d > 6) || new Set(restDays).size !== restDays.length || restDays.length > 6) {
    throw badRequest('ວັນພັກບໍ່ຖືກຕ້ອງ');
  }
  if (unscannedChoice != null && !['absent', 'rest'].includes(unscannedChoice)) throw badRequest('ເລືອກວ່າວັນພັກເກົ່າທີ່ບໍ່ໄດ້ມາຈະເປັນຫຍັງ');
  return { employeeId: employee, from, to, restDays: [...restDays].sort(), unscannedChoice: unscannedChoice ?? null, reason: (reason ?? '').trim() };
}

// The history after the correction, from all of one person's rows: the rows
// inside the range go, one dated `from` says `restDays`, and the day after the
// range goes back to what it said before — the row already dated that day
// kept (relinked) when there is one. A row that ends up changing nothing is
// left out. Pure — for the preview and the save alike.
function correctedTimeline(rows, fallback, { from, to, restDays }) {
  const before = (k) => restDaysOn(rows, fallback, k);
  const end = addDays(to, 1);
  const atEnd = rows.find((r) => r.effectiveDate === end);
  const outside = rows.filter((r) => r.effectiveDate < from || r.effectiveDate > to);
  const fromPrevious = before(addDays(from, -1));
  // A row already on `from` saying just that stays (the same correction saved
  // again changes nothing).
  const sameFrom = rows.find(
    (r) => r.effectiveDate === from && sameRestDays(r.previousRestDay, fromPrevious) && sameRestDays(r.newRestDay, restDays)
  );
  const removed = rows.filter((r) => r.effectiveDate >= from && r.effectiveDate <= to && r !== sameFrom);
  const fromRow = sameFrom ?? { effectiveDate: from, previousRestDay: fromPrevious, newRestDay: restDays, isNew: true, createdAt: new Date(0) };
  const endRow = atEnd
    ? { ...atEnd, previousRestDay: restDays }
    : { effectiveDate: end, previousRestDay: restDays, newRestDay: before(end), isNew: true, createdAt: new Date(0) };
  const after = sortRows([...outside.filter((r) => r !== atEnd), fromRow, endRow]);
  // The rows outside the range stay as they are; the two at its ends only
  // when they change something.
  const kept = after.filter((r) => (r !== fromRow && r !== endRow) || !sameRestDays(r.previousRestDay, r.newRestDay));
  // Only one row a day: others on `from` (older duplicates) went with `removed`.
  const endKept = kept.includes(endRow);
  return {
    rows: kept,
    removed: [...removed, ...(atEnd && !endKept ? [atEnd] : [])],
    // The row already on the day after the range, kept but now changing FROM
    // `restDays` (relinked), and as it was (for undo).
    relinked: atEnd && endKept && !sameRestDays(atEnd.previousRestDay, restDays) ? endRow : null,
    relinkedOriginal: atEnd && endKept && !sameRestDays(atEnd.previousRestDay, restDays) ? atEnd : null,
    added: kept.filter((r) => r.isNew),
  };
}

const hasScan = (d) => !!(d && (d.firstIn || d.lastOut));

// What the correction would do, day by day — the preview, and what the save
// carries out. Only the days whose being a rest day changes are listed.
async function planCorrection(request, now = new Date()) {
  const { employeeId, from, to, restDays } = request;
  const employee = await Employee.findById(employeeId, 'employeeCode firstName lastName defaultRestDay hireDate status').lean();
  if (!employee) throw badRequest('ບໍ່ພົບພະນັກງານ');
  const hireKey = employee.hireDate ? toDateKey(employee.hireDate) : null;
  if (hireKey && to < hireKey) throw badRequest('ຊ່ວງນີ້ຢູ່ກ່ອນວັນເລີ່ມວຽກ');
  const start = hireKey && from < hireKey ? hireKey : from;

  const rows = await RestDayHistory.find({ employee: employeeId }).lean();
  const timeline = correctedTimeline(rows, employee.defaultRestDay, { from, to, restDays });
  const [dailies, overrides, leaves] = await Promise.all([
    AttendanceDaily.find({ employee: employeeId, date: { $gte: start, $lte: to } }).lean(),
    Shift.find({ employee: employeeId, date: { $gte: start, $lte: to }, status: { $in: ['scheduled', 'rest', 'swapped'] } }, 'date status').lean(),
    Leave.find(
      { employee: employeeId, status: 'approved', startDate: { $lte: new Date(`${to}T23:59:59.999`) }, endDate: { $gte: new Date(`${start}T00:00:00`) } },
      'startDate endDate'
    ).lean(),
  ]);
  const dailyOf = new Map(dailies.map((d) => [d.date, d]));
  const overrideOf = new Map(overrides.map((s) => [s.date, s.status]));
  const onLeave = (k) => leaves.some((l) => toDateKey(l.startDate) <= k && toDateKey(l.endDate) >= k);

  const days = [];
  const segments = [];
  for (let k = start; k <= to; k = addDays(k, 1)) {
    const dow = weekdayOf(k);
    const was = restDaysOn(rows, employee.defaultRestDay, k);
    const last = segments[segments.length - 1];
    if (last && sameRestDays(last.restDays, was)) last.to = k;
    else segments.push({ from: k, to: k, restDays: was });
    const wasRest = was.includes(dow);
    const isRest = restDaysOn(timeline.rows, employee.defaultRestDay, k).includes(dow);
    if (wasRest === isRest) continue;
    const daily = dailyOf.get(k);
    let action;
    if (overrideOf.has(k)) action = 'override';
    else if (onLeave(k)) action = 'leave';
    else if (isRest) {
      if (daily?.status === 'absent') action = daily.disciplinaryNote ? 'keepPunished' : 'removeAbsent';
      else if (hasScan(daily)) action = 'workedOnRest';
      else action = daily ? 'other' : 'rest';
    } else if (hasScan(daily)) action = 'workDay';
    else if (daily) action = daily.status === 'absent' ? 'alreadyAbsent' : 'other';
    else action = 'unscanned';
    days.push({ date: k, toRest: isRest, action, status: daily?.status ?? null, dailyId: daily?._id ?? null });
  }
  const count = (a) => days.filter((d) => d.action === a).length;
  const leavesAffected = await Leave.countDocuments({ employee: employeeId, status: { $in: ['pending', 'approved'] }, endDate: { $gte: new Date(`${from}T00:00:00`) } });
  return {
    employee: { _id: employee._id, employeeCode: employee.employeeCode, firstName: employee.firstName, lastName: employee.lastName },
    from: start,
    to,
    restDays,
    before: segments,
    replaced: timeline.removed
      .filter((r) => r.effectiveDate <= to)
      .map((r) => ({ _id: r._id, effectiveDate: r.effectiveDate, newRestDay: r.newRestDay, source: r.source })),
    days,
    counts: {
      toRest: days.filter((d) => d.toRest).length,
      toWork: days.filter((d) => !d.toRest).length,
      absencesRemoved: count('removeAbsent'),
      punishedKept: count('keepPunished'),
      workedOnRest: count('workedOnRest'),
      workDays: count('workDay'),
      unscanned: count('unscanned'),
      leaveDays: count('leave'),
      overrideDays: count('override'),
    },
    needsChoice: count('unscanned') > 0,
    leavesAffected,
    unchanged: days.length === 0 && !timeline.removed.length && !timeline.added.length && !timeline.relinked,
    timeline,
  };
}

async function previewCorrection(body, now = new Date()) {
  const plan = await planCorrection(readRequest(body, now), now);
  const { timeline, ...shown } = plan;
  shown.days = shown.days.map(({ dailyId, ...d }) => d);
  return shown;
}

// Carries out a plan's history and days (the save of a correction, and the
// past part of a back-dated move): the history rows, the sweep's ຂາດ off the
// days that became rest days, and the admin's choice on former rest days with
// no scan.
async function carryOut(plan, request, who, now) {
  const { employeeId } = request;
  const { timeline } = plan;
  const removedIds = timeline.removed.map((r) => r._id);
  if (removedIds.length) await RestDayHistory.deleteMany({ _id: { $in: removedIds } });
  if (timeline.relinked) await RestDayHistory.updateOne({ _id: timeline.relinked._id }, { previousRestDay: timeline.relinked.previousRestDay });
  const created = await RestDayHistory.insertMany(
    timeline.added.map((r) => ({
      employee: employeeId,
      previousRestDay: r.previousRestDay,
      newRestDay: r.newRestDay,
      effectiveDate: r.effectiveDate,
      source: SOURCE,
      appliedAt: now,
      ...who,
    }))
  );

  const absentIds = plan.days.filter((d) => d.action === 'removeAbsent').map((d) => d.dailyId);
  const removedAbsences = absentIds.length ? await AttendanceDaily.find({ _id: { $in: absentIds } }).lean() : [];
  if (absentIds.length) await AttendanceDaily.deleteMany({ _id: { $in: absentIds }, status: 'absent' });
  const markedAbsent = [];
  const restShifts = [];
  for (const d of plan.days.filter((x) => x.action === 'unscanned')) {
    if (request.unscannedChoice === 'absent') {
      // eslint-disable-next-line no-await-in-loop
      const doc = await markAbsent(employeeId, d.date);
      markedAbsent.push(doc._id);
    } else {
      // eslint-disable-next-line no-await-in-loop
      const doc = await Shift.create({ employee: employeeId, date: d.date, status: 'rest', note: CORRECTION_REST_NOTE });
      restShifts.push(doc._id);
    }
  }
  return { created, removedAbsences, markedAbsent, restShifts };
}

const whoOf = (user) => ({ changedBy: user?.employeeId?._id ?? user?.employeeId ?? undefined, changedByEmail: user?.email });

async function applyCorrection(body, user, now = new Date()) {
  const request = readRequest(body, now);
  const plan = await planCorrection(request, now);
  if (plan.unchanged) throw badRequest('ບໍ່ມີຫຍັງປ່ຽນ — ວັນພັກໃນຊ່ວງນີ້ເປັນແບບນີ້ຢູ່ແລ້ວ');
  if (plan.needsChoice && !request.unscannedChoice) throw badRequest('ເລືອກກ່ອນວ່າວັນພັກເກົ່າທີ່ບໍ່ໄດ້ມາ ຈະໃຫ້ເປັນ ຂາດ ຫຼື ມື້ພັກ');
  if (!request.reason) throw badRequest('ໃສ່ເຫດຜົນທີ່ແກ້');
  const who = whoOf(user);
  const { timeline } = plan;
  const { created, removedAbsences, markedAbsent, restShifts } = await carryOut(plan, request, who, now);
  const leavesRecalculated = await recomputeLeavesAfterRestChange(request.employeeId, plan.from, now);

  const correction = await RestDayCorrection.create({
    employee: request.employeeId,
    from: plan.from,
    to: plan.to,
    restDays: request.restDays,
    reason: request.reason,
    unscannedChoice: plan.needsChoice ? request.unscannedChoice : null,
    removedRows: timeline.removed.concat(timeline.relinkedOriginal ? [timeline.relinkedOriginal] : []),
    createdRows: created.map((r) => r._id),
    relinkedRow: timeline.relinked ? timeline.relinked._id : null,
    removedAbsences,
    markedAbsent,
    restShifts,
    summary: plan.counts,
    leavesRecalculated,
    ...who,
  });
  return { correction, counts: plan.counts, leavesRecalculated };
}

// ---- ຍ້າຍວັນພັກຍ້ອນຫຼັງ: the 📅 dialog with a start date already past.

// What the days from `from` to yesterday would become — the dialog's preview of
// a back-dated move (the change from today on is the dialog's usual preview).
async function previewBackdatedDays({ employeeId, from, restDays }, now = new Date()) {
  const today = toDateKey(now);
  const request = readRequest({ employee: employeeId, from, to: addDays(today, -1), restDays }, now);
  const { timeline, ...shown } = await planCorrection(request, now);
  shown.days = shown.days.map(({ dailyId, ...d }) => d);
  return shown;
}

// "From `from` (already past) on, rest on `restDays`": the days up to
// yesterday put right as a correction, then the change from today on as the
// 📅 dialog saves one starting today (recordRestDayChange, settleToday) — the
// row the correction put on today to take back the old rest day goes again, so
// what's left is one change dated `from`. A waiting change after today stays,
// now changing from `restDays`. Kept as one RestDayCorrection (onward), undone
// as a whole the same day.
async function applyBackdatedChange({ employeeId, from, restDays, unscannedChoice, reason, user, now = new Date() }) {
  const today = toDateKey(now);
  const request = readRequest(
    { employee: employeeId, from, to: addDays(today, -1), restDays, unscannedChoice, reason: reason || `ຍ້າຍວັນພັກຍ້ອນຫຼັງ ແຕ່ ${from}` },
    now
  );
  const employee = await Employee.findById(employeeId, 'defaultRestDay').lean();
  const before = await RestDayHistory.find({ employee: employeeId }).lean();
  // What today began on, before anything here changes it (as POST / reads it).
  const todayRows = before.filter((r) => r.effectiveDate === today).sort((a, b) => b.createdAt - a.createdAt);
  const restNow = restDaysOn(before, employee?.defaultRestDay, today);
  const morningRest = restDaysThisMorning(todayRows[0], restNow, today);

  const plan = await planCorrection(request, now);
  const changesToday = !sameRestDays(restNow, request.restDays) || todayRows.length > 0;
  if (plan.unchanged && !changesToday) throw badRequest('ບໍ່ມີຫຍັງປ່ຽນ — ວັນພັກເປັນແບບນີ້ຢູ່ແລ້ວ');
  if (plan.needsChoice && !request.unscannedChoice) throw badRequest('ເລືອກກ່ອນວ່າວັນພັກເກົ່າທີ່ບໍ່ໄດ້ມາ ຈະໃຫ້ເປັນ ຂາດ ຫຼື ມື້ພັກ');
  const who = whoOf(user);
  const { removedAbsences, markedAbsent, restShifts } = await carryOut(plan, request, who, now);
  await recordRestDayChange({ employeeId, newRestDay: request.restDays, effectiveDate: today, source: SOURCE, ...who, now });
  const keptOffToday = await settleToday({ employeeId, morningRest, now });
  const leavesRecalculated = await recomputeLeavesAfterRestChange(employeeId, plan.from, now);

  // What the history was and is now, for undo: rows gone or changed (as they
  // were), rows new, rows changed.
  const after = await RestDayHistory.find({ employee: employeeId }).lean();
  const beforeById = new Map(before.map((r) => [String(r._id), r]));
  const afterById = new Map(after.map((r) => [String(r._id), r]));
  const differs = (a, b) =>
    a.effectiveDate !== b.effectiveDate || !sameRestDays(a.previousRestDay, b.previousRestDay) || !sameRestDays(a.newRestDay, b.newRestDay) || a.source !== b.source;
  const touched = after.filter((r) => beforeById.has(String(r._id)) && differs(beforeById.get(String(r._id)), r));
  const correction = await RestDayCorrection.create({
    employee: employeeId,
    from: plan.from,
    to: request.to,
    restDays: request.restDays,
    reason: request.reason,
    unscannedChoice: plan.needsChoice ? request.unscannedChoice : null,
    onward: true,
    removedRows: before.filter((r) => !afterById.has(String(r._id)) || touched.some((x) => String(x._id) === String(r._id))),
    createdRows: after.filter((r) => !beforeById.has(String(r._id))).map((r) => r._id),
    touchedRows: touched.map((r) => r._id),
    morningRest,
    keptOffToday,
    removedAbsences,
    markedAbsent,
    restShifts,
    summary: plan.counts,
    leavesRecalculated,
    ...who,
  });
  return { correction, counts: plan.counts, leavesRecalculated, keptOffToday };
}

// `onlyOnward`: a manager takes back a back-dated move from 📅, not an
// admin's correction (🛠).
async function undoCorrection(id, user, now = new Date(), { onlyOnward = false } = {}) {
  const correction = await RestDayCorrection.findById(id);
  if (!correction) {
    const err = new Error('Not found');
    err.status = 404;
    throw err;
  }
  if (onlyOnward && !correction.onward) {
    const err = new Error('ການແກ້ຍ້ອນຫຼັງ (🛠) ຍົກເລີກໄດ້ສະເພາະແອດມິນ');
    err.status = 403;
    throw err;
  }
  if (correction.undoneAt) throw badRequest('ຍົກເລີກໄປແລ້ວ');
  const today = toDateKey(now);
  // A back-dated move reaches today and on: the days lived since under it
  // aren't put back, so it's taken back only the day it was made.
  if (correction.onward && toDateKey(correction.createdAt) !== today) {
    throw badRequest('ການຍ້າຍວັນພັກຍ້ອນຫຼັງ ຍົກເລີກໄດ້ສະເພາະມື້ທີ່ເຮັດ — ຕອນນີ້ໃຫ້ຍ້າຍວັນພັກໃໝ່ແທນ');
  }
  const changedSince = () => badRequest('ມີການປ່ຽນວັນພັກໃນຊ່ວງນີ້ຫຼັງຈາກແກ້ — ຍົກເລີກອັດຕະໂນມັດບໍ່ໄດ້');
  const later = await RestDayCorrection.exists({ employee: correction.employee, undoneAt: null, createdAt: { $gt: correction.createdAt } });
  if (later) throw badRequest('ມີການແກ້ຍ້ອນຫຼັງຂອງຄົນນີ້ທີ່ເຮັດຫຼັງຈາກນີ້ — ຍົກເລີກອັນຫຼ້າສຸດກ່ອນ');
  const end = correction.onward ? today : addDays(correction.to, 1);
  const wrote = [...correction.createdRows, ...(correction.relinkedRow ? [correction.relinkedRow] : []), ...(correction.touchedRows ?? [])].map(String);
  const ours = new Set([...wrote, ...correction.removedRows.map((r) => String(r._id))]);
  // Any other row in the range, or one it wrote changed or gone since (a change
  // from today saved over it), means someone has built on it — putting it back
  // would undo their change too.
  const inRange = await RestDayHistory.find({ employee: correction.employee, effectiveDate: { $gte: correction.from, $lte: end } }, '_id updatedAt').lean();
  if (inRange.some((r) => !ours.has(String(r._id)))) throw changedSince();
  const written = await RestDayHistory.find({ _id: { $in: wrote } }, '_id updatedAt').lean();
  if (written.length !== wrote.length || written.some((r) => r.updatedAt && r.updatedAt > correction.createdAt)) throw changedSince();

  // History back as it was.
  await RestDayHistory.deleteMany({ _id: { $in: [...ours] } });
  if (correction.removedRows.length) await RestDayHistory.collection.insertMany(correction.removedRows.map((r) => ({ ...r })));
  await refreshCurrentRestDay(correction.employee, today);

  // The days back: the sweep's ຂາດ it took off (unless the day has a record
  // again since), and what it marked on the former rest days.
  let notRestored = 0;
  for (const doc of correction.removedAbsences) {
    // eslint-disable-next-line no-await-in-loop
    if (await AttendanceDaily.exists({ employee: doc.employee, date: doc.date })) {
      notRestored += 1;
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await AttendanceDaily.collection.insertOne({ ...doc });
  }
  if (correction.markedAbsent.length) {
    await AttendanceDaily.deleteMany({ _id: { $in: correction.markedAbsent }, status: 'absent', firstIn: null, lastOut: null });
  }
  if (correction.restShifts.length) await Shift.deleteMany({ _id: { $in: correction.restShifts } });
  // Today settled again from the same morning, as taking back a change made
  // today does.
  if (correction.onward) await settleToday({ employeeId: correction.employee, morningRest: correction.morningRest ?? [], now });
  const leavesRecalculated = await recomputeLeavesAfterRestChange(correction.employee, correction.from, now);

  correction.undoneAt = now;
  correction.undoneByEmail = user?.email;
  await correction.save();
  return { correction, notRestored, leavesRecalculated };
}

module.exports = {
  previewCorrection,
  applyCorrection,
  undoCorrection,
  previewBackdatedDays,
  applyBackdatedChange,
  correctedTimeline,
  CORRECTION_REST_NOTE,
  SOURCE,
};

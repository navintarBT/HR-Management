const Leave = require('../models/Leave');
const Employee = require('../models/Employee');
const Shift = require('../models/Shift');
const { toDateKey, dayRange } = require('./attendanceProcessor');
const { loadRestDaySchedules, restDaysOn } = require('./restDaySchedule');
const { severityUnderRules, loadRuleEmployee, loadDateRules } = require('./absenceSeverity');

// ວັນພັກປະຈຳປີ when the employee's own is blank (asked for 2026-12-15: 176 of
// 246 had none set, and the rule is "more than 15 days").
const DEFAULT_ANNUAL_LEAVE_DAYS = 15;
const annualLeaveQuota = (employee) => employee?.annualLeaveDays ?? DEFAULT_ANNUAL_LEAVE_DAYS;

function getAnniversary(hireDate) {
  if (!hireDate) return null;
  const d = new Date(hireDate);
  d.setFullYear(d.getFullYear() + 1);
  return d;
}

// asOf defaults to "now" for any future caller that genuinely wants live
// status (there is none today), but computeDeductionFields always passes the
// leave's own startDate — see the comment there for why "today" is the wrong
// reference point for this check.
function hasCompletedOneYear(hireDate, asOf = new Date()) {
  const anniversary = getAnniversary(hireDate);
  return !!anniversary && asOf >= anniversary;
}

function dateKeysInRange(startDate, endDate) {
  const keys = [];
  for (let d = new Date(startDate); d <= new Date(endDate); d.setDate(d.getDate() + 1)) {
    keys.push(toDateKey(d));
  }
  return keys;
}

// Each leave day counts against the ວັນພັກປະຈຳປີ of the year it falls in —
// a leave over a year end (29/12 – 03/01) uses the old year's for its days in
// December and the new year's for its days in January (asked for 26/12/2026;
// before, the whole leave went to the year it starts in).
const yearOf = (dateKey) => dateKey.slice(0, 4);

// A leave's days that are leave days: not one of its rest days or closures
// (restDayOverlaps).
function billableKeysOf(leave) {
  const rest = new Set((leave.restDayOverlaps ?? []).map((o) => o.date));
  return dateKeysInRange(leave.startDate, leave.endDate).filter((k) => !rest.has(k));
}

// How many of a leave's days count against `year`'s ວັນພັກປະຈຳປີ. One that
// lies wholly in that year: its billableDays, as ever.
function quotaDaysIn(leave, year) {
  const keys = dateKeysInRange(leave.startDate, leave.endDate);
  if (!keys.length) return 0;
  if (yearOf(keys[0]) === year && yearOf(keys[keys.length - 1]) === year) return leave.billableDays ?? keys.length;
  return billableKeysOf(leave).filter((k) => yearOf(k) === year).length;
}

// Leave days already used before `startDate`, per year in `years`: the days
// in that year of the employee's approved leaves starting earlier — one from
// the year before reaching into it included. The same count ລາໄປແລ້ວປີນີ້ shows.
async function quotaDaysUsedBefore(employeeId, startDate, years, excludeIds = []) {
  const used = new Map(years.map((y) => [y, 0]));
  if (!years.length) return used;
  const startKey = toDateKey(startDate);
  const query = {
    employee: employeeId,
    status: 'approved',
    startDate: { $lt: new Date(`${startKey}T00:00:00`) },
    endDate: { $gte: new Date(`${[...years].sort()[0]}-01-01T00:00:00`) },
  };
  if (excludeIds.length) query._id = { $nin: excludeIds };
  const leaves = await Leave.find(query, 'startDate endDate billableDays restDayOverlaps').lean();
  for (const l of leaves) for (const y of years) used.set(y, used.get(y) + quotaDaysIn(l, y));
  return used;
}

// The days past the year's ວັນພັກປະຈຳປີ, each with the tier an absence on it
// costs (ວັນຫ້າມຂາດ / ມື້ທຳມະດາ, absenceSeverity.js) — locked the way an
// absence's is: a day already on the list keeps its tier, only a new one is
// read from today's rules.
async function overQuotaEntries(employeeId, keys, previous) {
  if (!keys.length) return [];
  const kept = new Map((previous ?? []).map((o) => [o.date, o]));
  const fresh = keys.filter((k) => !kept.has(k)).sort();
  const [rules, dateRules] = fresh.length ? await Promise.all([loadRuleEmployee(employeeId), loadDateRules(fresh[0], fresh[fresh.length - 1])]) : [null, null];
  return keys.map((k) =>
    kept.has(k) ? { date: k, severity: kept.get(k).severity ?? null } : { date: k, severity: rules ? severityUnderRules(rules, k, dateRules) : null }
  );
}

// ມື້ທີ່ຕ້ອງຕັດເງີນ x1 / ປ are computed ONCE — at creation, or again on an edit
// that changes the dates — and then stored on the Leave document, never
// recomputed on a later read. An employee's tenure status can change after
// the fact, but a leave already filed keeps the numbers it had the day it was
// filed/edited; it does not silently change value just because time passed or
// they crossed their 1-year mark since. The one exception is their rest day
// itself changing over the leave's dates (recomputeLeavesAfterRestChange
// below). A day that lands on the employee's own rest day — the one in force
// on THAT day (utils/restDaySchedule.js) — was never really "taken off work"
// so it doesn't count toward either field. Of what's left (billableDays):
// someone under 1 year of service gets no free days at all (x1 = full
// billableDays, ປ stays 0 since the grace rule doesn't apply to them yet);
// someone who's completed the year gets the first 3 days of THIS request free
// — ປ shows how many of those 3 free days this request actually used (capped
// at 3, never higher), x1 shows only the excess beyond those 3 (monotonic:
// max(0, billableDays − 3), never drops back down as billableDays grows).
// Leave past the year's ວັນພັກປະຈຳປີ (asked for 2026-12-15): billable days
// count against it in date order, and the ones beyond it (overQuotaDays) are
// absences, charged by the ວັນຫ້າມຂາດ / ມື້ທຳມະດາ rules like a real one, for
// everyone whatever their tenure — so x1 / ປ above only cover the days
// within it. Each day against its own year's (since 26/12/2026), so a leave
// over a year end may run past the old year's and still be within the new
// one's; its free days stay the first 3 of the whole request. `quota`:
// excludeIds (leaves not to count as used: this one, its split sibling, while
// they're being rewritten), alsoUsedKeys (the leave days of an earlier half
// not saved yet), previousOverQuota (the tiers to keep).
async function computeDeductionFields(employee, startDate, endDate, forceCompleted, currentDeductAmount, quota = {}) {
  const dateKeys = dateKeysInRange(startDate, endDate);
  const [overrides, schedules] = await Promise.all([
    Shift.find({ employee: employee._id, date: { $in: dateKeys } }, 'date status holiday').populate('holiday', 'name'),
    loadRestDaySchedules([employee._id], dateKeys[0], dateKeys[dateKeys.length - 1]),
  ]);
  const overrideMap = new Map(overrides.map((o) => [o.date, o]));
  const restRows = schedules.get(String(employee._id));

  // Two kinds of rest day a leave request can land on: the employee's own
  // recurring/one-off rest day (ວັນພັກປະຈຳ — a `holiday`-less 'rest' Shift, or
  // no override at all but the date matches the weekly rest day in force
  // then), or a company-wide closure (ວັນພັກຮ້ານ — a 'rest' Shift tagged with a
  // Holiday). Recorded per date so ຫມາຍເຫດ can spell out exactly which days
  // and which kind, rather than just a bare day count.
  const restDayOverlaps = [];
  for (const k of dateKeys) {
    const override = overrideMap.get(k);
    if (override) {
      if (override.status !== 'rest') continue; // a queued shift on what would be a rest day always wins — not a rest day at all
      if (override.holiday) {
        restDayOverlaps.push({ date: k, type: 'holiday', holidayName: override.holiday.name });
      } else {
        restDayOverlaps.push({ date: k, type: 'personal' });
      }
      continue;
    }
    const dow = new Date(`${k}T00:00:00`).getDay();
    if (restDaysOn(restRows, employee.defaultRestDay, k).includes(dow)) restDayOverlaps.push({ date: k, type: 'personal' });
  }
  const restKeys = new Set(restDayOverlaps.map((o) => o.date));
  const billableKeys = dateKeys.filter((k) => !restKeys.has(k));
  const billableDays = billableKeys.length;

  const years = [...new Set(billableKeys.map(yearOf))];
  const used = await quotaDaysUsedBefore(employee._id, startDate, years, quota.excludeIds ?? []);
  for (const k of quota.alsoUsedKeys ?? []) if (used.has(yearOf(k))) used.set(yearOf(k), used.get(yearOf(k)) + 1);
  const allowed = annualLeaveQuota(employee);
  const overKeys = years.flatMap((y) => billableKeys.filter((k) => yearOf(k) === y).slice(Math.max(0, allowed - used.get(y))));
  const overQuotaDays = await overQuotaEntries(employee._id, overKeys, quota.previousOverQuota);
  const withinQuota = billableDays - overKeys.length;

  // The tenure check is always based on the LEAVE'S OWN dates, never on
  // "today" (the moment this happens to be processed) — a future-dated leave
  // filed early should still get the treatment its own days actually earn,
  // not whatever the employee's status happens to be on the day someone
  // clicks submit. forceCompleted lets the split path (see
  // splitIfStraddling) pin each half explicitly since a single startDate
  // can't represent two different tenure statuses at once; every other call
  // site omits it, so this falls back to checking the request's own
  // startDate — safe because splitIfStraddling has already ruled out any
  // straddling range reaching this point, so startDate and endDate are
  // guaranteed to fall on the same side of the anniversary.
  const completed = forceCompleted ?? hasCompletedOneYear(employee.hireDate, new Date(startDate));
  let deductDaysX1;
  let deductDaysX2;
  if (!completed) {
    deductDaysX1 = withinQuota;
    deductDaysX2 = 0;
  } else {
    deductDaysX2 = Math.min(withinQuota, 3);
    deductDaysX1 = Math.max(0, withinQuota - 3);
  }

  const fields = { billableDays, deductDaysX1, deductDaysX2, restDayOverlaps, overQuotaDays };
  // x1 = 0 means there's nothing to deduct (still within the free days, or
  // not yet tenured long enough to owe anything either way) — the rate tier
  // is forced to X0 in that case, overriding whatever was picked, since any
  // of X1/X2/X3 would be multiplying zero days anyway. Otherwise, X1 (the
  // standard/no-extra-penalty rate) is the default whenever nothing has been
  // chosen yet — an admin who wants a harsher X2/X3 still picks that
  // explicitly. Only set the key when actually forcing/defaulting it —
  // leaving it out (rather than `undefined`) means the Object.assign at the
  // call sites won't clobber a real choice `currentDeductAmount` already
  // reflects.
  if (deductDaysX1 === 0) fields.deductAmount = 'X0';
  else if (!currentDeductAmount) fields.deductAmount = 'X1';
  return fields;
}

const sameOverlaps = (a, b) =>
  JSON.stringify((a ?? []).map((o) => [o.date, o.type])) === JSON.stringify((b ?? []).map((o) => [o.date, o.type]));
const sameOverQuota = (a, b) =>
  JSON.stringify((a ?? []).map((o) => [o.date, o.severity ?? null])) === JSON.stringify((b ?? []).map((o) => [o.date, o.severity ?? null]));

// The given pending/approved leaves are worked out again against the rest days
// on file now (which days are rest days, so billable, x1 and ປ), keeping each
// half's tenure branch as it was and the rate tier HR picked. One that had
// been forced to X0 (nothing to deduct) gets X1 back if it now has days to
// deduct, instead of staying at a zero rate. Each changed leave notes what
// moved and why (`reason`), for ໃບລາ to show.
async function recomputeLeaveDocs(leaves, reason, now) {
  if (!leaves.length) return 0;
  // Oldest first: each one's quota reads the leaves before it as saved.
  leaves.sort((a, b) => new Date(a.startDate) - new Date(b.startDate));
  const employees = await Employee.find({ _id: { $in: [...new Set(leaves.map((l) => String(l.employee)))] } });
  const employeeById = new Map(employees.map((e) => [String(e._id), e]));
  let changed = 0;
  for (const leave of leaves) {
    const employee = employeeById.get(String(leave.employee));
    if (!employee) continue;
    const forceCompleted = leave.splitPart === 'before' ? false : leave.splitPart === 'after' ? true : undefined;
    // eslint-disable-next-line no-await-in-loop
    const fields = await computeDeductionFields(
      employee,
      leave.startDate,
      leave.endDate,
      forceCompleted,
      leave.deductAmount === 'X0' ? undefined : leave.deductAmount,
      { excludeIds: [leave._id], previousOverQuota: leave.overQuotaDays }
    );
    const before = { billable: leave.billableDays, x1: leave.deductDaysX1, x2: leave.deductDaysX2, over: leave.overQuotaDays?.length ?? 0 };
    const same =
      before.billable === fields.billableDays &&
      before.x1 === fields.deductDaysX1 &&
      before.x2 === fields.deductDaysX2 &&
      sameOverlaps(leave.restDayOverlaps, fields.restDayOverlaps) &&
      sameOverQuota(leave.overQuotaDays, fields.overQuotaDays);
    if (same) continue;
    Object.assign(leave, fields);
    const overNote = before.over !== fields.overQuotaDays.length ? `, ເກີນສິດລາ ${before.over}→${fields.overQuotaDays.length}` : '';
    leave.recalcNote = `ຄິດໃໝ່ ${toDateKey(now)} ເພາະ${reason}: ມື້ທີ່ນັບ ${before.billable ?? '-'}→${fields.billableDays}, x1 ${before.x1 ?? '-'}→${fields.deductDaysX1}, ປ ${before.x2 ?? '-'}→${fields.deductDaysX2}${overNote}`;
    // eslint-disable-next-line no-await-in-loop
    await leave.save();
    changed += 1;
  }
  return changed;
}

const OPEN_LEAVE = { $in: ['pending', 'approved'] };

// An employee's rest day changed from `fromKey` on — their leaves reaching
// that day are worked out again (recomputeLeaveDocs).
async function recomputeLeavesAfterRestChange(employeeId, fromKey, now = new Date()) {
  const leaves = await Leave.find({
    employee: employeeId,
    status: OPEN_LEAVE,
    endDate: { $gte: new Date(`${fromKey}T00:00:00`) },
  });
  return recomputeLeaveDocs(leaves, 'ວັນພັກປ່ຽນ', now);
}

// A ວັນພັກຮ້ານ was set or taken away on `dateKey` for these employees (their
// holiday-tagged 'rest' Shift rows were written or deleted) — a leave filed
// before that still counted the day as one taken off work, or the other way
// round. Their leaves over that day are worked out again (asked for
// 2026-12-13: a closure inside a leave counts as a rest day, not a leave day),
// and so are their later ones that year, whose ວັນພັກປະຈຳປີ left may move.
async function recomputeLeavesAfterHolidayChange(employeeIds, dateKey, now = new Date()) {
  const ids = (Array.isArray(employeeIds) ? employeeIds : [employeeIds]).filter(Boolean);
  if (!ids.length) return 0;
  const { start } = dayRange(dateKey);
  const leaves = await Leave.find({
    employee: { $in: ids },
    status: OPEN_LEAVE,
    startDate: { $lte: new Date(`${dateKey.slice(0, 4)}-12-31T23:59:59.999`) },
    endDate: { $gte: start },
  });
  return recomputeLeaveDocs(leaves, 'ວັນພັກຮ້ານປ່ຽນ', now);
}

// Leave days count against the year's ວັນພັກປະຈຳປີ in date order, so a leave
// added, moved, approved, refused or removed — or the employee's ວັນພັກປະຈຳປີ
// changed — can move which of their leaves from `fromDate` on run past it:
// those with days from then on (one reaching over a year end into it too).
// Those are worked out again (recomputeLeaveDocs); `excludeIds` are the ones
// just worked out by the caller.
async function recomputeLeavesAfterQuotaChange(employeeId, fromDate, reason, { excludeIds = [], now = new Date() } = {}) {
  const query = { employee: employeeId, status: OPEN_LEAVE, endDate: { $gte: dayRange(toDateKey(fromDate)).start } };
  if (excludeIds.length) query._id = { $nin: excludeIds };
  const leaves = await Leave.find(query);
  return recomputeLeaveDocs(leaves, reason, now);
}

module.exports = {
  DEFAULT_ANNUAL_LEAVE_DAYS,
  getAnniversary,
  hasCompletedOneYear,
  billableKeysOf,
  computeDeductionFields,
  recomputeLeavesAfterRestChange,
  recomputeLeavesAfterHolidayChange,
  recomputeLeavesAfterQuotaChange,
};

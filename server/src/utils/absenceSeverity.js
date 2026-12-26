const Employee = require('../models/Employee');
const AttendanceDaily = require('../models/AttendanceDaily');
const NoAbsenceDate = require('../models/NoAbsenceDate');

const TIER_RANK = { X2: 2, X3: 3 };
const heavier = (a, b) => ((TIER_RANK[b] ?? 0) > (TIER_RANK[a] ?? 0) ? b : a);

// ວັນຫ້າມຂາດ by date (models/NoAbsenceDate.js) over [fromKey, toKey], by date —
// what severityUnderRules reads them from.
async function loadDateRules(fromKey, toKey) {
  const rows = await NoAbsenceDate.find({ date: { $gte: fromKey, $lte: toKey } }, 'date severity allPositions positions').lean();
  const byDate = new Map();
  for (const r of rows) (byDate.get(r.date) ?? byDate.set(r.date, []).get(r.date)).push(r);
  return byDate;
}

// The heaviest tier the date rules on dateKey put on this employee's position.
function dateRuleSeverity(employee, dateKey, dateRules) {
  const rules = dateRules?.get(dateKey);
  if (!rules?.length) return null;
  const position = employee.position;
  const positionId = position ? String(position._id ?? position) : '';
  let tier = null;
  for (const r of rules) {
    if (r.allPositions || (positionId && (r.positions ?? []).some((p) => String(p) === positionId))) tier = heavier(tier, r.severity);
  }
  return tier;
}

// The deduction tier an absence costs — ວັນຫ້າມຂາດ for its date
// (`dateRules`, from loadDateRules) or its weekday, the heavier of the two
// when both apply, else ມື້ທຳມະດາ; X2/X3, or null when none is configured.
// For the weekday rule the employee's own override replaces the position's
// entirely (same precedence as restDayRules.js's mergeRestDayRule); a date
// rule goes by position. This used to be worked out live in the
// browser on every page load, from the CURRENT rules and position — so a rule
// change or a move to another position quietly rewrote what every past
// absence had cost, months already paid included. It's now locked onto the
// absence when it's recorded (models/AttendanceDaily.js) and only changed on
// purpose (reapplyAbsenceSeverity below).
function severityUnderRules(employee, dateKey, dateRules) {
  const position = employee.position && typeof employee.position === 'object' ? employee.position : null;
  const dow = new Date(`${dateKey}T00:00:00`).getDay();
  const noAbsenceDays = employee.noAbsenceDays?.length ? employee.noAbsenceDays : position?.noAbsenceDays ?? [];
  const noAbsenceSeverity = employee.noAbsenceSeverity ?? position?.noAbsenceSeverity;
  const byWeekday = noAbsenceDays.includes(dow) && noAbsenceSeverity ? noAbsenceSeverity : null;
  const byDate = dateRuleSeverity(employee, dateKey, dateRules);
  if (byWeekday || byDate) return heavier(byWeekday, byDate);
  return employee.ordinaryAbsenceSeverity ?? position?.ordinaryAbsenceSeverity ?? null;
}

const RULE_FIELDS = 'position noAbsenceDays noAbsenceSeverity ordinaryAbsenceSeverity';
const POSITION_RULE_FIELDS = 'noAbsenceDays noAbsenceSeverity ordinaryAbsenceSeverity';

const CLEARED_SEVERITY = { absenceSeverity: null, absenceSeveritySetAt: null, absenceSeverityByEmail: null };

// The severity fields for an absence being written on (employeeId, dateKey):
// kept as they are if that day is already a locked absence (a re-mark, a
// manual time fix that still leaves it absent), otherwise locked now from
// today's rules.
async function severityFieldsForAbsence(employeeId, dateKey) {
  const existing = await AttendanceDaily.findOne(
    { employee: employeeId, date: dateKey },
    'status absenceSeverity absenceSeveritySetAt absenceSeverityByEmail'
  ).lean();
  if (existing?.status === 'absent' && existing.absenceSeveritySetAt) {
    return {
      absenceSeverity: existing.absenceSeverity ?? null,
      absenceSeveritySetAt: existing.absenceSeveritySetAt,
      absenceSeverityByEmail: existing.absenceSeverityByEmail ?? null,
    };
  }
  const [employee, dateRules] = await Promise.all([
    Employee.findById(employeeId, RULE_FIELDS).populate('position', POSITION_RULE_FIELDS).lean(),
    loadDateRules(dateKey, dateKey),
  ]);
  return { absenceSeverity: employee ? severityUnderRules(employee, dateKey, dateRules) : null, absenceSeveritySetAt: new Date(), absenceSeverityByEmail: null };
}

// One employee with the fields severityUnderRules reads (leaveDeduction.js
// uses it for leave days past the year's ວັນພັກປະຈຳປີ).
async function loadRuleEmployee(employeeId) {
  return Employee.findById(employeeId, RULE_FIELDS).populate('position', POSITION_RULE_FIELDS).lean();
}

async function loadEmployeesById(query, extraFields = '') {
  const employees = await Employee.find(query, `${RULE_FIELDS} ${extraFields}`).populate('position', POSITION_RULE_FIELDS).lean();
  return new Map(employees.map((e) => [String(e._id), e]));
}

// Absences recorded before tiers were stored get locked at the tier the
// pages were showing for them (today's rules), so the day this ships no
// number moves. Run once at startup; a no-op once everything is locked.
async function lockUnlockedAbsences() {
  const rows = await AttendanceDaily.find({ status: 'absent', absenceSeveritySetAt: null }, 'employee date').lean();
  if (!rows.length) return 0;
  const byId = await loadEmployeesById({ _id: { $in: [...new Set(rows.map((r) => String(r.employee)))] } });
  const dates = rows.map((r) => r.date).sort();
  const dateRules = await loadDateRules(dates[0], dates[dates.length - 1]);
  const now = new Date();
  await AttendanceDaily.bulkWrite(
    rows.map((r) => {
      const employee = byId.get(String(r.employee));
      return {
        updateOne: {
          filter: { _id: r._id },
          update: { $set: { absenceSeverity: employee ? severityUnderRules(employee, r.date, dateRules) : null, absenceSeveritySetAt: now } },
        },
      };
    })
  );
  return rows.length;
}

// The absences in [from, to] — of the given employees, or of everyone
// currently in the given positions, or of everyone — whose locked tier differs
// from what today's rules give them; with `apply`, rewritten to it. This is
// the one deliberate way a recorded absence's tier changes: the question
// asked after a rule change or position move, and ຄິດລະດັບໃໝ່.
async function reapplyAbsenceSeverity({ from, to, employeeIds, positionIds, apply, byEmail }) {
  const employeeQuery = {};
  if (employeeIds?.length) employeeQuery._id = { $in: employeeIds };
  if (positionIds?.length) employeeQuery.position = { $in: positionIds };
  const byId = await loadEmployeesById(employeeQuery, 'employeeCode firstName lastName');
  if (!byId.size) return [];
  const rows = await AttendanceDaily.find(
    { status: 'absent', date: { $gte: from, $lte: to }, employee: { $in: [...byId.keys()] } },
    'employee date absenceSeverity'
  ).lean();
  const dateRules = await loadDateRules(from, to);

  const changes = [];
  for (const r of rows) {
    const employee = byId.get(String(r.employee));
    const next = severityUnderRules(employee, r.date, dateRules);
    const current = r.absenceSeverity ?? null;
    if (next === current) continue;
    changes.push({
      _id: String(r._id),
      employee: String(r.employee),
      employeeCode: employee.employeeCode ?? '',
      employeeName: `${employee.firstName ?? ''} ${employee.lastName ?? ''}`.trim(),
      date: r.date,
      from: current,
      to: next,
    });
  }
  changes.sort((a, b) => a.date.localeCompare(b.date) || a.employeeCode.localeCompare(b.employeeCode));

  if (apply && changes.length) {
    const now = new Date();
    await AttendanceDaily.bulkWrite(
      changes.map((c) => ({
        updateOne: {
          filter: { _id: c._id, status: 'absent' },
          update: { $set: { absenceSeverity: c.to, absenceSeveritySetAt: now, absenceSeverityByEmail: byEmail ?? null } },
        },
      }))
    );
  }
  return changes;
}

module.exports = { severityUnderRules, severityFieldsForAbsence, loadRuleEmployee, loadDateRules, lockUnlockedAbsences, reapplyAbsenceSeverity, CLEARED_SEVERITY };

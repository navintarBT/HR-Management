export type Role = 'admin' | 'manager' | 'employee';

export interface Department {
  _id: string;
  name: string;
  head?: Employee | string;
}

export interface Position {
  _id: string;
  name: string;
  departments?: (Department | string)[];
  head?: Employee | string;
  allowsSubstituteStatus?: boolean;
  // No shift and works nights (the DJs): such a day runs noon to noon.
  worksNights?: boolean;
  restrictedRestDays?: number[];
  restDayFallback?: number | null;
  noAbsenceDays?: number[]; // 0 = Sunday .. 6 = Saturday — this position can never be absent on these days
  noAbsenceSeverity?: 'X2' | 'X3' | null; // deduction tier charged for an absence on a noAbsenceDays day
  ordinaryAbsenceSeverity?: 'X2' | 'X3' | null; // deduction tier for an absence on any OTHER day — independent of noAbsenceDays
}

export interface EmploymentType {
  _id: string;
  name: string;
}

export interface RestDayHistory {
  _id: string;
  employee: Employee | string;
  previousRestDay: number[]; // 0 = Sunday .. 6 = Saturday, [] = had none set before
  newRestDay: number[]; // [] = cleared to none
  effectiveDate?: string; // YYYY-MM-DD — first day newRestDay applies
  source?: string; // 'manual' | 'plan' | 'position-swap' | 'correction' (ແກ້ຍ້ອນຫຼັງ) | 'migration'
  appliedAt?: string | null; // null while still waiting for effectiveDate
  changedBy?: Employee | string;
  changedByEmail?: string; // fallback identity when changedBy has no linked Employee (e.g. a pure admin account)
  createdAt: string;
}

// The rest-day changes a page needs for a date range (GET /rest-day-history/schedule).
export interface RestDayScheduleRow {
  _id: string;
  employee: string;
  effectiveDate: string;
  previousRestDay: number[];
  newRestDay: number[];
  source?: string;
  createdAt: string;
}

// What today is so far, for a rest-day change starting today
// (server/src/utils/restDaySchedule.js settleToday; utils/restDays.ts todayOutcome).
export interface RestDayToday {
  restThisMorning: number[]; // what today started on, before any change made today
  restNow: number[]; // what's in force today right now
  recorded: boolean; // today already has an attendance record — a scan, mostly
}

// What saving a recurring rest day would do (POST /rest-day-history/preview) —
// and, from the save itself, what it did.
export interface RestDayChangePlan {
  restDays: number[];
  redirected: boolean;
  effectiveDate: string;
  // 'chosen': the day asked for (today or later); 'nextMonday': none asked;
  // 'past': a day already past (server/src/utils/restDaySchedule.js startOfChange).
  reason: 'chosen' | 'nextMonday' | 'past';
  defaultStart: string; // next Monday — where the date picker starts
  before: number[]; // what they rest on the day before effectiveDate
  unchanged: boolean;
  // The change already waiting on effectiveDate — or, starting on a day
  // already past, every change from it to today.
  replaces: { _id: string; effectiveDate: string; newRestDay: number[] }[];
  pending: { _id: string; effectiveDate: string; newRestDay: number[] }[]; // waiting changes on other days
  conflicts: { date: string; startTime?: string; endTime?: string }[];
  leavesAffected: number;
  leavesRecalculated?: number;
  startsToday?: RestDayToday | null; // set when effectiveDate is today or earlier
  // From the save of a change starting today: today was their rest day and
  // stays off (one-off ພັກ), since it hadn't been scanned (restDaySchedule.js settleToday).
  keptOffToday?: boolean;
  // ຍ້າຍວັນພັກຍ້ອນຫຼັງ (from 24/12/2026): a start date already past, and what
  // the days from it to yesterday become (server: restDayCorrection.js).
  backdated?: boolean;
  past?: RestDayCorrectionPreview | null;
  // From the save of one.
  counts?: RestDayCorrectionPreview['counts'];
}

// ວາງແຜນວັນພັກ (POST /rest-day-history/bulk/preview): what saving each
// person's row would do, or why it can't be saved. A plan starting on a day
// already past (from 24/12/2026): 'backdated', done as 📅 does one — `past` is
// what the days from it to yesterday become.
export interface RestDayPlanRow {
  employee: string;
  employeeCode?: string;
  name?: string;
  restDays?: number[];
  redirected?: boolean;
  before?: number[];
  planned?: number[];
  action: 'change' | 'replace' | 'cancel' | 'backdated' | 'none';
  conflicts?: { date: string; startTime?: string; endTime?: string }[];
  leavesAffected?: number;
  today?: RestDayToday; // set when the plan starts today or earlier
  past?: RestDayCorrectionPreview;
  error?: string;
}

export interface RestDayPlanPreview {
  effectiveDate: string;
  backdated?: boolean;
  rows: RestDayPlanRow[];
  errors: RestDayPlanRow[];
}

export interface RestDayPlanResult {
  effectiveDate: string;
  changed: number;
  cancelled: number;
  leavesRecalculated: number;
  // A plan starting today: how many people stay off today (see RestDayChangePlan.keptOffToday).
  keptOffToday?: number;
  // Back-dated: the sweep's ຂາດ taken off, and anyone it couldn't be done for
  // (the others are saved).
  backdated?: boolean;
  absencesRemoved?: number;
  failed?: { employee: string; employeeCode?: string; name?: string; error: string }[];
}

export interface Employee {
  _id: string;
  employeeCode?: string;
  firstName?: string;
  lastName?: string;
  nameEn?: string;
  // Scanners this person may be on (ສິດໃຊ້ເຄື່ອງສະແກນ) — unset means every scanner.
  allowedScanners?: string[] | null;
  // An admin of the scanners, who may open their menu (ສິດໃຊ້ເຄື່ອງສະແກນ). Not the same as `role` on this website.
  scannerAdmin?: boolean;
  department?: Department | string;
  position?: Position | string;
  supervisor?: Employee | string;
  positionHead?: Employee | string;
  hireDate?: string;
  terminationDate?: string | null;
  terminationReason?: string | null;
  employmentType?: EmploymentType | string;
  status: 'draft' | 'active' | 'inactive' | 'resigned' | 'suspended';
  deviceUserId?: string;
  email?: string;
  phone?: string;
  photoUrl?: string;
  defaultShiftCategory?: ShiftCategory | string | null;
  defaultShiftStart?: string; // HH:mm — fallback for a manual time with no matching category
  defaultShiftEnd?: string; // HH:mm
  defaultRestDay?: number[] | null; // 0 = Sunday .. 6 = Saturday, usually one day but a role can rest several
  salary?: number | null;
  annualLeaveDays?: number | null;
  allowsSubstituteStatus?: boolean | null; // overrides Position.allowsSubstituteStatus when set
  worksNights?: boolean | null; // overrides Position.worksNights when set
  // Individual overrides of the matching Position fields — empty/unset
  // inherits the position's rule; set non-empty to replace it for this one
  // person. See server/src/utils/restDayRules.js.
  restrictedRestDays?: number[];
  restDayFallback?: number | null;
  noAbsenceDays?: number[];
  noAbsenceSeverity?: 'X2' | 'X3' | null;
  ordinaryAbsenceSeverity?: 'X2' | 'X3' | null;
}

export interface Identity {
  id: string;
  email: string;
  role: Role;
  employee: Employee | null;
  mustChangePassword?: boolean;
}

export type AttendanceLogType = 'in' | 'out' | 'auto';

export interface AttendanceLog {
  _id: string;
  employee?: Employee | string;
  deviceUserId?: string;
  deviceId?: string;
  timestamp: string;
  type: AttendanceLogType;
}

export type AttendanceStatus = 'present' | 'late' | 'absent' | 'leave' | 'incomplete' | 'substituted';

export interface AttendanceDaily {
  _id: string;
  employee: Employee | string;
  date: string;
  firstIn?: string | null;
  lastOut?: string | null;
  workedHours: number;
  expectedHours: number;
  lateMinutes: number;
  graceMinutes?: number | null; // the shift category's late policy in effect when this was computed — sizes the "ຊ້າ"/"ຊ້າເກີນ" label tiers, not a threshold that suppresses "late" itself
  severeLateMinutes?: number | null; // top-tier boundary in effect when this was computed
  // What being late cost this day (ShiftCategory.lateDeductionSteps), locked when judged; null = nothing.
  lateDeduction?: 'X1' | 'X2' | 'X3' | null;
  lateDeductionOverMinutes?: number | null;
  // The shift (HH:mm) the day was judged against, kept as it was then; null =
  // judged with no shift; absent on days judged before 13/11/2026.
  shiftStart?: string | null;
  shiftEnd?: string | null;
  earlyLeaveMinutes: number;
  otHours: number;
  status: AttendanceStatus;
  disciplinaryNote?: string | null; // set only when an admin/manager forced status='absent' as discipline — the reason given
  autoFilledReason?: string | null; // set only when an admin bulk-filled this day as 'present' because the scanning system itself was down
  // An absence's ວັນຫ້າມຂາດ / ມື້ທຳມະດາ tier, locked when it was recorded
  // (server/src/utils/absenceSeverity.js) — read this, don't recompute it from
  // today's rules. absenceSeveritySetAt null = not locked yet.
  absenceSeverity?: 'X2' | 'X3' | null;
  absenceSeveritySetAt?: string | null;
}

// One absence whose locked tier would change under today's rules — from
// POST /attendance-daily/absence-severity.
export interface AbsenceSeverityChange {
  _id: string;
  employee: string;
  employeeCode: string;
  employeeName: string;
  date: string;
  from: 'X2' | 'X3' | null;
  to: 'X2' | 'X3' | null;
}

export type LeaveType = 'vacation' | 'sick' | 'personal';
export type LeaveStatus = 'pending' | 'approved' | 'rejected';

export interface Leave {
  _id: string;
  employee: Employee | string;
  type: LeaveType;
  startDate: string;
  endDate: string;
  reason?: string;
  status: LeaveStatus;
  approver?: Employee | string;
  decidedAt?: string;
  deductDaysX1?: number | null;
  deductDaysX2?: number | null;
  billableDays?: number;
  deductAmount?: 'X0' | 'X1' | 'X2' | 'X3' | null;
  deductAmountTotal?: number | null;
  deductNote?: string | null;
  // Set when a rest-day change made the server work the days out again
  // (server/src/utils/leaveDeduction.js) — what changed, and when.
  recalcNote?: string | null;
  restDayOverlaps?: { date: string; type: 'personal' | 'holiday'; holidayName?: string }[];
  // The days past the year's ວັນພັກປະຈຳປີ — absences, not leave: not in
  // deductDaysX1/X2, charged at `severity` (ວັນຫ້າມຂາດ / ມື້ທຳມະດາ tier,
  // locked by the server; utils/leaveQuota.ts).
  overQuotaDays?: { date: string; severity?: 'X2' | 'X3' | null }[];
  // Set only when this request's dates crossed the employee's own 1-year
  // tenure anniversary — the server splits it into two linked records
  // sharing the same splitGroupId (one 'before', one 'after' the
  // anniversary). null/unset for an ordinary, unsplit leave.
  splitGroupId?: string | null;
  splitPart?: 'before' | 'after' | null;
}

export type ScheduledPositionSwapStatus = 'pending' | 'applied' | 'cancelled' | 'reverted';

export interface ScheduledPositionSwap {
  _id: string;
  positionA: Position | string;
  positionB: Position | string;
  effectiveDate: string; // YYYY-MM-DD
  status: ScheduledPositionSwapStatus;
  createdBy?: Employee | string;
  createdByEmail?: string;
  appliedAt?: string;
  movedFromA?: number;
  movedFromB?: number;
  revertedAt?: string;
  revertedByEmail?: string;
  createdAt: string;
  updatedAt?: string;
}

// GET /position-swaps/:id/details (server: utils/positionSwap.js swapDetails).
export interface PositionSwapShift {
  category: string | null;
  categoryName?: string | null;
  startTime: string | null;
  endTime: string | null;
}
export interface PositionSwapPerson {
  employee: {
    _id: string;
    employeeCode?: string;
    firstName?: string;
    lastName?: string;
    nameEn?: string;
    status?: string;
    position?: { _id: string; name: string } | null;
  };
  from: 'A' | 'B';
  previous: PositionSwapShift | null;
  next: PositionSwapShift | null;
  // The swap date itself: worked the old shift, worked through both halves of
  // the day, had no shift, or kept a schedule set by hand that day.
  swapDay: { kind: 'kept' | 'extended' | 'off' | 'set' | 'rest'; status?: string; startTime?: string | null; endTime?: string | null } | null;
  restDay: { before: number[]; after: number[] } | null;
}
export interface PositionSwapDetails {
  // Pending: whoever is in each position right now.
  preview: boolean;
  people: PositionSwapPerson[];
}

// A PIN a scanner reports as enrolled (table=BIODATA) with no matching
// Employee.deviceUserId anywhere in our system — see
// server/src/routes/deviceUsers.js.
export interface OrphanedDeviceUser {
  id: string;
  serialNumber: string;
  pin: string;
  name?: string;
  lastSeenAt: string;
}

// What a scanner reports about itself (server: utils/zkProtocol.js parseDeviceOptions).
export interface ScannerDeviceInfo {
  deviceName?: string;
  firmware?: string;
  pushVersion?: string;
  platform?: string;
  ipAddress?: string;
  fpVersion?: number;
  faceVersion?: number;
  multiBioDataSupport?: string;
  userCount?: number;
  maxUsers?: number;
  fingerprintCount?: number;
  maxFingerprints?: number;
  faceCount?: number;
  maxFaces?: number;
  attLogCount?: number;
  maxAttLogs?: number;
}

export interface ScannerDevice {
  serialNumber: string;
  // A serial number seen for the first time isn't trusted until an admin
  // approves it — nothing it sends is taken before then.
  approved: boolean;
  blockedUploadAt?: string;
  info: ScannerDeviceInfo;
  infoUpdatedAt?: string;
  syncEnabled: boolean;
  lastSeenAt?: string;
  lastGetRequestAt?: string;
  lastUnknownRequest: { method: string; path: string; receivedAt: string } | null;
  commands: { pending: number; sent: number; acked: number; failed: number };
  storedTemplates: { fingerprint: number; face: number };
  enrolledPins: number;
}

export interface EmployeeScannerStatus {
  pin: string | null;
  devices: {
    serialNumber: string;
    deviceName?: string;
    syncEnabled: boolean;
    // ສິດໃຊ້ເຄື່ອງສະແກນ: whether this person may be on this scanner.
    allowed: boolean;
    enrolled: boolean;
    nameOnDevice?: string;
    reportedAt?: string;
  }[];
  templates: { type: number; no: number; majorVer?: number; sourceSerial?: string; updatedAt: string }[];
  pendingCommands: number;
}

export type ScheduledShiftChangeStatus = 'pending' | 'applied' | 'cancelled';

// A standing change to one employee's own default shift (ย้ายกะล่วงหน้า),
// scheduled ahead and applied automatically on effectiveDate — see
// server/src/utils/scheduledShiftChange.js.
export interface ScheduledShiftChange {
  _id: string;
  employee: Employee | string;
  newShiftCategory: ShiftCategory | string;
  effectiveDate: string; // YYYY-MM-DD
  status: ScheduledShiftChangeStatus;
  createdBy?: Employee | string;
  createdByEmail?: string;
  appliedAt?: string;
  createdAt: string;
}

// One change to an employee's regular shift and the day it took effect
// (server/src/models/ShiftChangeLog.js), as GET /shift-change-logs returns it.
export interface ShiftSnapshot {
  category?: string | null;
  startTime: string | null; // HH:mm
  endTime: string | null; // HH:mm
}

export interface ShiftChangeLogEntry {
  _id: string;
  employee: string;
  effectiveDate: string; // YYYY-MM-DD — first day of `next`
  previous?: ShiftSnapshot;
  next?: ShiftSnapshot;
}

// ປະຫວັດການແກ້ໄຂ of ແກ້ໄຂກະແບບກຸ່ມ (server/src/models/BulkEditRound.js):
// one press of ຍ້າຍ there, for one person or many.
// 'dayTime': ປັບເວລາສະເພາະມື້ — the working time for chosen days only.
export type BulkEditAction = 'department' | 'position' | 'shift' | 'dayTime';
export interface BulkEditSide {
  department: string | null;
  position: string | null;
  shift: string | null; // HH:mm-HH:mm
}
export interface BulkEditItem {
  employee: string;
  employeeCode: string | null;
  name: string | null;
  before: BulkEditSide;
  after?: BulkEditSide;
  status: 'pending' | 'ok' | 'failed' | 'skipped' | 'cancelled';
  message: string | null;
  // ປັບເວລາສະເພາະມື້ only: each day of the round for this person.
  days?: BulkEditDay[];
}
export interface BulkEditDay {
  date: string;
  status: 'ok' | 'skipped' | 'cancelled';
  before: string | null; // the time they had that day, HH:mm-HH:mm
  message: string | null;
  shift: string | null;
  asWorked?: boolean; // recorded as worked at the round's time, scans set aside
  manualLogs?: string[];
}
export interface BulkEditRound {
  _id: string;
  action: BulkEditAction;
  // Where it was done: ແກ້ໄຂກະແບບກຸ່ມ, the employee page, or ຕັ້ງຄ່າແຜນວຽກ.
  source?: 'bulk' | 'employee' | 'planner';
  // ປັບເວລາສະເພາະມື້: effectiveDate is the first day and toDate the last.
  target: { id: string | null; label: string | null; effectiveDate: string | null; toDate?: string | null };
  byEmail?: string;
  items: BulkEditItem[];
  finishedAt: string | null;
  asWorked?: boolean; // ປັບເວລາສະເພາະມື້ with ບັນທຶກເວລາເຂົ້າ-ອອກຕາມເວລານີ້
  cancelledAt?: string | null; // ປັບເວລາສະເພາະມື້ called off as a whole
  cancelledByEmail?: string | null;
  createdAt: string;
}

// What a ປັບເວລາສະເພາະມື້ would do (POST /bulk-edits/day-time/preview).
export interface DayTimePlan {
  from: string;
  to: string;
  dates: string[];
  startTime: string;
  endTime: string;
  time: string;
  category: { _id: string; name: string | null } | null;
  people: {
    employee: string;
    employeeCode: string | null;
    name: string | null;
    // rejudge: a day already past whose time is their shift — judged again by it, no row.
    // asWorked: recorded as worked at exactly the time (ບັນທຶກເວລາເຂົ້າ-ອອກຕາມເວລານີ້);
    // asWorkedNote: why a day done can't be (no scan, fixed by hand, not over yet).
    days: {
      date: string;
      set: boolean;
      rejudge: boolean;
      before: string | null;
      reason: string | null;
      asWorked?: boolean;
      asWorkedNote?: string | null;
    }[];
  }[];
  setCount: number;
  rejudgeCount: number;
  skipCount: number;
  pastCount: number; // days set that have already happened — judged again
  asWorked: boolean;
  asWorkedCount: number;
}

export type OvertimeStatus = 'pending' | 'approved' | 'rejected';

export interface Overtime {
  _id: string;
  employee: Employee | string;
  date: string;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  proposedBy?: Employee | string;
  reason?: string;
  status: OvertimeStatus;
  approver?: Employee | string;
  decidedAt?: string;
  note?: string;
}

export interface MedicineExpense {
  _id: string;
  employee: Employee | string;
  date: string;
  billDate?: string;
  items?: string;
  billAmount?: number;
  shopPayAmount?: number;
  note?: string;
}

export interface ShiftCategory {
  _id: string;
  name: string;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  color?: string;
  graceMinutes: number; // late by up to this many minutes shows the plain "ຊ້າ" label (no longer "present")
  autoAbsentMinutes?: number | null; // late beyond this many minutes is recorded as "absent" instead of "late"
  severeLateMinutes?: number; // late beyond this many minutes shows the most severe "ຊ້າເກີນ..." label
  // ມາຊ້າເກີນ … ນາທີ → ຕັດ X1/X2/X3 — the highest step passed is charged (empty = late costs nothing)
  lateDeductionSteps?: LateDeductionStep[];
}

export interface LateDeductionStep {
  overMinutes: number;
  tier: 'X1' | 'X2' | 'X3';
}

export type ShiftStatus = 'scheduled' | 'cancelled' | 'rest' | 'swapped';

export interface Shift {
  _id: string;
  employee: Employee | string;
  position?: Position | string; // not set for a 'rest'/'swapped' entry
  category?: ShiftCategory | string;
  date: string; // YYYY-MM-DD
  startTime?: string; // HH:mm — not set for a 'rest'/'swapped' entry
  endTime?: string; // HH:mm — not set for a 'rest'/'swapped' entry
  note?: string;
  status: ShiftStatus;
  holiday?: Holiday | string | null; // set when this 'rest' entry came from a company-wide holiday
  coveringFor?: Employee | string | null; // set on a scheduled entry that covers someone else's shift
}

export interface Holiday {
  _id: string;
  date: string; // YYYY-MM-DD
  name: string; // occasion, e.g. "ວັນປີໃໝ່"
}

// ວັນຫ້າມຂາດ by calendar date (server/src/models/NoAbsenceDate.js): an absence
// on `date` costs `severity` for everyone in `positions`, or everyone at all.
export interface NoAbsenceDate {
  _id: string;
  date: string; // YYYY-MM-DD
  severity: 'X2' | 'X3';
  allPositions?: boolean;
  positions?: (string | Position)[];
  note?: string;
}

export type ShiftSwapStatus = 'pending' | 'approved' | 'rejected';

export interface ShiftSwapRequest {
  _id: string;
  requestedBy: Employee | string;
  fromShift: Shift | string;
  toEmployee?: Employee | string;
  toShift?: Shift | string;
  reason?: string;
  status: ShiftSwapStatus;
  approver?: Employee | string;
  decidedAt?: string;
}

export interface DashboardTodayShift {
  _id: string;
  startTime: string;
  endTime: string;
  employeeName: string;
  employeeCode: string;
  positionName: string;
  attendanceStatus: AttendanceStatus | null;
}

export interface DashboardPendingApproval {
  _id: string;
  kind: 'leave' | 'swap';
  employeeName: string;
  createdAt: string;
  // leave
  leaveType?: LeaveType;
  startDate?: string;
  endDate?: string;
  // swap
  shiftDate?: string;
  shiftStart?: string;
  shiftEnd?: string;
  toEmployeeName?: string | null;
}

export interface PayrollComment {
  _id: string;
  employee: Employee | string;
  // A day-grid cell: `day:YYYY-MM-DD`. A summary column: `<columnName>:<rangeStartKey>_<rangeEndKey>`.
  column: string;
  text: string;
  author?: Employee | string;
  authorEmail?: string;
  createdAt: string;
  // Later messages on the same cell — one thread per cell.
  replies?: PayrollCommentReply[];
  // 'open' = ລໍຖ້າຢືນຢັນ (counted on the bell); 'resolved' = ຢືນຢັນແລ້ວ.
  status?: 'open' | 'resolved';
  resolvedAt?: string;
  resolvedBy?: Employee | string;
  resolvedByEmail?: string;
}

export interface PayrollCommentReply {
  _id: string;
  text: string;
  author?: Employee | string;
  authorEmail?: string;
  createdAt: string;
}

export interface DashboardSummary {
  totalEmployees: number;
  presentToday: number;
  lateToday: number;
  onLeaveToday: number;
  absentToday: number;
  pendingLeaves: number;
  trend: Array<{ date: string; present: number; late: number; absent: number; leave: number }>;
  todayShifts: DashboardTodayShift[];
  pendingApprovals: DashboardPendingApproval[];
}

export interface DashboardOrgComposition {
  byDepartment: Array<{ name: string; count: number }>;
  byStatus: Array<{ status: Employee['status']; count: number }>;
}

// GET /dashboard/department-day — one day, every department's people by what
// they did (server/src/routes/dashboard.js).
export type DepartmentDayBucket = 'came' | 'absent' | 'rest' | 'leave' | 'pending' | 'other';
export interface DepartmentDayPerson {
  _id: string;
  employeeCode: string;
  name: string;
  position: string | null;
  note?: string;
  firstIn?: string | null; // came
  late?: boolean; // came
  leaveType?: LeaveType; // leave
  shift?: string; // pending: "18:00-06:00"
  overdue?: boolean; // pending: the shift has started
}
export interface DepartmentDaySwap {
  _id: string;
  effectiveDate: string;
  positionA: string;
  positionB: string;
  peopleA: number;
  peopleB: number;
  departments: { _id: string; name: string }[];
}
export interface DepartmentDayGroup {
  _id: string;
  name: string;
  total: number;
  late: number;
  counts: Record<DepartmentDayBucket, number>;
  people: Record<DepartmentDayBucket, DepartmentDayPerson[]>;
  swaps: DepartmentDaySwap[];
}
export interface DepartmentDayReport {
  date: string;
  today: string;
  holiday: string | null;
  totals: Record<DepartmentDayBucket | 'total' | 'late', number>;
  departments: DepartmentDayGroup[];
  swaps: DepartmentDaySwap[];
}

export interface DashboardDataQuality {
  missingPosition: number;
  missingDepartment: number;
  missingHireDate: number;
  missingEmploymentType: number;
  missingEmail: number;
  missingReportingLine: number;
  missingRestDay: number;
  missingDeviceCode: number;
  stuckDrafts: number;
  resignedNoTerminationDate: number;
  missingSalary: number;
  missingAnnualLeaveDays: number;
}

// One person a ຄວາມຄົບຖ້ວນຂອງຂໍ້ມູນ check found (GET /dashboard/data-quality/:key).
export interface DataQualityPerson {
  _id: string;
  employeeCode?: string;
  firstName?: string;
  lastName?: string;
  status: Employee['status'];
  department?: { _id: string; name: string } | null;
  position?: { _id: string; name: string } | null;
}

// ວັນພັກອາດບໍ່ຖືກ on the dashboard (GET /dashboard/rest-day-alerts, the
// server's utils/restDayAlerts.js): a weekday (0 = Sunday) seen the last
// `weeks` weeks in a row, since `since`.
export interface RestDayAlertStreak {
  day: number;
  weeks: number;
  since: string;
}
export interface RestDayAlert {
  employee: Employee;
  // The rest days on file today.
  restNow: number[];
  // Came in on a rest day on file, the same weekday, week after week.
  workedOnRest: RestDayAlertStreak[];
  // Marked ຂາດ by the nightly sweep on the same weekday, week after week.
  absentSameDay: RestDayAlertStreak[];
  // The next rest-day change waiting to take effect, if HR has made one.
  planned: { effectiveDate: string; newRestDay: number[] } | null;
  // Both signs at once — the clearest.
  strong: boolean;
}

// ແກ້ວັນພັກຍ້ອນຫຼັງ (server: utils/restDayCorrection.js), admin only.
// What happens to one day whose being a rest day changes:
//  removeAbsent — becomes a rest day: the sweep's ຂາດ goes;
//  keepPunished — becomes a rest day, but a ຂາດ HR set as a punishment stays;
//  workedOnRest — becomes a rest day that was scanned: counts as a rest day worked;
//  rest         — becomes a rest day, nothing on file;
//  workDay      — stops being a rest day, scanned: a day worked;
//  unscanned    — stops being a rest day, not scanned: the admin picks ຂາດ or ພັກ;
//  alreadyAbsent / other — something already on file decides it;
//  override / leave — a one-off for the day, or a leave, decides it.
export type RestDayCorrectionAction =
  | 'removeAbsent'
  | 'keepPunished'
  | 'workedOnRest'
  | 'rest'
  | 'workDay'
  | 'unscanned'
  | 'alreadyAbsent'
  | 'other'
  | 'override'
  | 'leave';
export interface RestDayCorrectionPreview {
  employee: { _id: string; employeeCode: string; firstName: string; lastName: string };
  from: string; // clamped to the hire date
  to: string;
  restDays: number[];
  // What the history said for the range before, in runs.
  before: { from: string; to: string; restDays: number[] }[];
  // Changes on file inside the range that the correction replaces.
  replaced: { _id: string; effectiveDate: string; newRestDay: number[]; source?: string }[];
  days: { date: string; toRest: boolean; action: RestDayCorrectionAction; status: string | null }[];
  counts: {
    toRest: number;
    toWork: number;
    absencesRemoved: number;
    punishedKept: number;
    workedOnRest: number;
    workDays: number;
    unscanned: number;
    leaveDays: number;
    overrideDays: number;
  };
  needsChoice: boolean;
  leavesAffected: number;
  unchanged: boolean;
}
export interface RestDayCorrectionRecord {
  _id: string;
  employee: { _id: string; employeeCode: string; firstName: string; lastName: string } | string;
  from: string;
  to: string;
  restDays: number[];
  reason: string;
  unscannedChoice: 'absent' | 'rest' | null;
  summary?: RestDayCorrectionPreview['counts'];
  leavesRecalculated?: number;
  changedByEmail?: string;
  undoneAt?: string | null;
  undoneByEmail?: string;
  // A back-dated move from 📅 (from `from` on), not a 🛠 range.
  onward?: boolean;
  createdAt: string;
}

// An employee's photo evidence for one shift (their app at /me) — one for
// coming in, one for going out. Image links are signed and short-lived.
export interface ScanEvidence {
  _id: string;
  employee: string;
  date: string;
  kind: 'in' | 'out';
  takenAt?: string;
  uploadedAt: string;
  backdated: boolean;
  duplicate: boolean;
  note: string;
  editedAt?: string | null;
  thumbUrl: string;
  photoUrl: string;
  history: { takenAt?: string; uploadedAt?: string; replacedAt?: string; thumbUrl: string; photoUrl: string }[];
}

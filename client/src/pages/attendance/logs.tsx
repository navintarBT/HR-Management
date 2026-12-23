import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { List, useSelect } from '@refinedev/antd';
import { useList, useCustom, useGetIdentity, useNotification } from '@refinedev/core';
import { Table, DatePicker, Button, Space, Typography, Modal, Form, TimePicker, Input, Select, Divider, Popconfirm, message } from 'antd';
import { ArrowLeftOutlined, LeftOutlined, RightOutlined, SearchOutlined, DownloadOutlined, FileExcelOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import type {
  AttendanceDaily,
  Department,
  Employee,
  Identity,
  Leave,
  Position,
  Shift,
  ScheduledPositionSwap,
  ShiftChangeLogEntry,
  RestDayScheduleRow,
  ScanEvidence,
} from '../../types';
import { useTableStickyOffset } from '../../hooks/useTableStickyOffset';
import { API_URL, axiosInstance } from '../../providers/axios';
import { lateDeductionText, lateLabel } from '../../utils/lateSeverity';
import { groupLogsByEmployee, shiftOnDate } from '../../utils/shiftHistory';
import { groupRestRowsByEmployee, restDaysOn } from '../../utils/restDays';
import { ALL_EMPLOYEES_PAGE_SIZE } from '../../utils/listLimits';
import { leaveDayIndex, leaveDayLabel, leaveDayTitle } from '../../utils/leaveDays';
import { worksNights } from '../../utils/substituteRule';
import { ScanEvidenceView } from '../../components/ScanEvidenceView';
import { downloadCsv, downloadXlsx, type SheetSpec } from '../../utils/exportSheet';
import { PrintPickerModal, groupBySection, pickedScope, positionRows, sectionHeading, type PrintSection } from '../../components/PrintPicker';

function idOf(value: unknown) {
  return value && typeof value === 'object' ? (value as { _id: string })._id : (value as string | undefined);
}

// An unexcused absence (no leave covering the day) is charged a deduction
// tier only when one's actually configured — ວັນຫ້າມຂາດ (ຕັ້ງຄ່າກົດຂອງຕຳແໜ່ງ)
// for the specific days chosen there, ordinaryAbsenceSeverity for any other
// day. null (no tier at all) when neither is set for this employee/position —
// no hardcoded default, unlike before this was configurable. The tier locked
// onto the absence when it was recorded wins (server/src/utils/
// absenceSeverity.js) — today's rules are only a fallback for one not locked
// yet, so a rule change or position move can't rewrite a past absence here.
function absentSeverity(emp: Employee, day: Dayjs, row: AttendanceDaily): 'X2' | 'X3' | null {
  if (row.absenceSeveritySetAt) return row.absenceSeverity ?? null;
  const position = emp.position && typeof emp.position === 'object' ? emp.position : undefined;
  const dow = day.day();
  // The employee's own override (ຕັ້ງຄ່າສະເພາະລາຍບຸກຄົນ) fully replaces the
  // position's noAbsenceDays/noAbsenceSeverity when set — same precedence as
  // the server's mergeRestDayRule in restDayRules.js.
  const noAbsenceDays = emp.noAbsenceDays?.length ? emp.noAbsenceDays : position?.noAbsenceDays ?? [];
  const noAbsenceSeverity = emp.noAbsenceSeverity ?? position?.noAbsenceSeverity;
  // An explicit ວັນຫ້າມຂາດ severity wins when set — it's the more
  // deliberately configured value for this specific day.
  if (noAbsenceDays.includes(dow) && noAbsenceSeverity) return noAbsenceSeverity;
  return emp.ordinaryAbsenceSeverity ?? position?.ordinaryAbsenceSeverity ?? null;
}

const { RangePicker } = DatePicker;
// Two months of day columns is already wider than anyone scrolls — and the
// server serves at most 93 days of records per request.
const MAX_RANGE_DAYS = 62;

// Background/text pair per AttendanceDaily.status, plus a "rest day" look-alike
// for days with no record at all that match the employee's recurring day off
// (ຕັ້ງຄ່າແຜນວຽກ's defaultRestDay) — distinguishes "scheduled off" from a
// genuinely blank/unprocessed day, which otherwise both show as "-".
const CELL_STYLE: Record<string, { bg: string; text: string; label: string }> = {
  late: { bg: '#fff7e6', text: '#d46b08', label: 'ຊ້າ' },
  incomplete: { bg: '#f9f0ff', text: '#722ed1', label: 'ສະແກນຄັ້ງດຽວ' },
  absent: { bg: '#fff1f0', text: '#cf1322', label: 'ຂາດວຽກ' },
  leave: { bg: '#e6f4ff', text: '#1677ff', label: 'ລາ' },
  // Not a status: a ລາ day that is one of its leave's free days (leaveDayIndex).
  grace: { bg: '#e6f4ff', text: '#1677ff', label: 'ປ' },
  rest: { bg: '#f6ffed', text: '#389e0d', label: 'ພັກ' },
  substituted: { bg: '#e6fffb', text: '#08979c', label: 'ມາແທນ' },
  swapped: { bg: '#fff0f6', text: '#c41d7f', label: 'ສະຫຼັບກະ' },
};

// Photo evidence dot on a day's cell, by how many photos (in/out) the
// employee sent from their app: none, one, both. An orange ring marks a photo
// sent after the day or used for another shift too.
const EVIDENCE_DOT = ['#f5222d', '#722ed1', '#52c41a'] as const;
const EVIDENCE_FLAG_RING = '#fa8c16';
// Days someone worked or should have — no photo then shows the red dot. Not
// ມາແທນ (someone else worked it — they never scan), ລາ, or a rest/swap day.
const EVIDENCE_EXPECTED = new Set(['present', 'late', 'incomplete', 'absent']);

// Same fallback order as the server's resolveExpectedStart: a day-specific
// queued Shift wins when one exists, otherwise the employee's own recurring
// default (a linked category is a live reference; a manually-set fixed time
// is the fallback for an employee with no matching category).
function resolveDefaultTime(employee: Employee): { start: string; end: string } | null {
  const category = employee.defaultShiftCategory;
  if (category && typeof category === 'object') {
    return { start: category.startTime, end: category.endTime };
  }
  if (employee.defaultShiftStart && employee.defaultShiftEnd) {
    return { start: employee.defaultShiftStart, end: employee.defaultShiftEnd };
  }
  return null;
}

// Employee rows x day columns, each cell showing that day's first-to-last scan
// (AttendanceDaily.firstIn/lastOut already ARE the first/last raw scan of the
// day — see attendanceProcessor.recomputeDay — so no need to re-derive from
// AttendanceLog directly). Prev/this-month/next buttons jump a full calendar
// month at a time; the range picker next to them allows any custom span too
// (including one crossing a month boundary, e.g. the 23rd to the 3rd).
const AttendanceSummaryGrid: React.FC = () => {
  const { data: identity } = useGetIdentity<Identity>();
  const isManager = identity?.role === 'admin' || identity?.role === 'manager';
  const isAdmin = identity?.role === 'admin';

  // Sent here from ສະຫຼຸບມື້ເຮັດວຽກ  (a day's ໄປແກ້ໄຂ): that person's row and
  // that day, opened for editing — no month or name to look for by hand.
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const target = useMemo(() => {
    const employee = params.get('employee');
    const date = params.get('date');
    return employee && date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { employee, date } : null;
  }, [params]);
  const fromPayroll = params.get('from') === 'payroll';
  const backToPayroll = () => navigate('/payroll-summary');

  const [range, setRange] = useState<[Dayjs, Dayjs]>(() => {
    const month = target ? dayjs(target.date) : dayjs();
    return [month.startOf('month'), month.endOf('month')];
  });

  const days = useMemo(() => {
    const count = range[1].startOf('day').diff(range[0].startOf('day'), 'day') + 1;
    return Array.from({ length: Math.max(count, 0) }, (_, i) => range[0].add(i, 'day'));
  }, [range]);
  const rangeStartKey = range[0].format('YYYY-MM-DD');
  const rangeEndKey = range[1].format('YYYY-MM-DD');

  const goToMonth = (m: Dayjs) => setRange([m.startOf('month'), m.endOf('month')]);

  const { data: employeesData, isLoading: employeesLoading } = useList<Employee>({
    resource: 'employees',
    filters: [{ field: 'status_in', operator: 'eq', value: 'active,resigned' }],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE },
    sorters: [{ field: 'employeeCode', order: 'asc' }],
  });
  const allEmployees = employeesData?.data ?? [];

  const [search, setSearch] = useState('');
  // What the search box shows (set for HR when they arrive from ສະຫຼຸບມື້ເຮັດວຽກ ).
  const [searchInput, setSearchInput] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState<string>();
  const [positionFilter, setPositionFilter] = useState<string>();

  const { selectProps: departmentSelect, query: departmentQuery } = useSelect<Department>({
    resource: 'departments',
    optionLabel: 'name',
    optionValue: '_id',
    pagination: { pageSize: 200, mode: 'server' },
  });
  const { selectProps: positionSelect, query: positionQuery } = useSelect<Position>({
    resource: 'positions',
    optionLabel: 'name',
    optionValue: '_id',
    pagination: { pageSize: 200, mode: 'server' },
  });
  const allPositions = positionQuery?.data?.data ?? [];
  const positionOptionsForDepartment = useMemo(() => {
    if (!departmentFilter) return undefined;
    return allPositions
      .filter((p) => (p.departments ?? []).some((d) => idOf(d) === departmentFilter))
      .map((p) => ({ label: p.name, value: p._id }));
  }, [allPositions, departmentFilter]);

  const employees = useMemo(
    () =>
      allEmployees.filter((e) => {
        if (search) {
          const q = search.trim().toLowerCase();
          const name = `${e.firstName ?? ''} ${e.lastName ?? ''}`.toLowerCase();
          const code = (e.employeeCode ?? '').toLowerCase();
          if (!name.includes(q) && !code.includes(q)) return false;
        }
        if (departmentFilter && idOf(e.department) !== departmentFilter) return false;
        if (positionFilter && idOf(e.position) !== positionFilter) return false;
        return true;
      }),
    [allEmployees, search, departmentFilter, positionFilter]
  );

  // Every record in range — the generic list's page size (5000 here) had
  // been cutting off the newest rows once 250+ staff × a month passed it,
  // so the last days of the month showed up blank.
  const { data: dailyData, isLoading: dailyLoading, refetch: refetchDaily } = useCustom<AttendanceDaily[]>({
    url: `${API_URL}/attendance-daily/range`,
    method: 'get',
    config: { query: { from: rangeStartKey, to: rangeEndKey } },
  });
  const dailyRows = dailyData?.data ?? [];

  // Regular-shift changes from the start of the range on — a past day's
  // manual fix starts from the shift that applied THAT day, not today's.
  const { data: shiftLogsData } = useCustom<ShiftChangeLogEntry[]>({
    url: `${API_URL}/shift-change-logs`,
    method: 'get',
    config: { query: { after: rangeStartKey } },
  });
  const shiftLogsByEmployee = useMemo(() => groupLogsByEmployee(shiftLogsData?.data), [shiftLogsData?.data]);

  // Each person's recurring rest day as it stood on every day in range — a
  // changed rest day applies from its own date on (utils/restDays.ts).
  const { data: restScheduleData } = useCustom<RestDayScheduleRow[]>({
    url: `${API_URL}/rest-day-history/schedule`,
    method: 'get',
    config: { query: { from: rangeStartKey, to: rangeEndKey } },
  });
  const restRowsByEmployee = useMemo(() => groupRestRowsByEmployee(restScheduleData?.data), [restScheduleData?.data]);
  const isRecurringRestDay = (emp: Employee, dateKey: string, day: Dayjs) =>
    restDaysOn(restRowsByEmployee.get(emp._id), emp.defaultRestDay, dateKey).includes(day.day());

  // Employees' photo evidence (their app at /me), by employee + shift-day.
  const { data: evidenceData } = useCustom<ScanEvidence[]>({
    url: `${API_URL}/evidence`,
    method: 'get',
    config: { query: { from: rangeStartKey, to: rangeEndKey } },
  });
  const evidenceByEmpDate = useMemo(() => {
    const map: Record<string, Partial<Record<'in' | 'out', ScanEvidence>>> = {};
    for (const e of evidenceData?.data ?? []) {
      const key = `${e.employee}_${e.date}`;
      map[key] = { ...map[key], [e.kind]: e };
    }
    return map;
  }, [evidenceData?.data]);
  // A day with photos that can't be edited here (a rest day, a swap day) still
  // opens to show them.
  const [viewingEvidence, setViewingEvidence] = useState<{ employee: Employee; dateKey: string } | null>(null);
  // The dot on a day's cell: red — no photo, purple — one (in or out), green —
  // both. Shown on every day they worked or should have (a time, ຊ້າ, ສະແກນ
  // ຄັ້ງດຽວ, ຂາດວຽກ); any other day only when it has photos.
  const evidenceDotOf = (emp: Employee, dateKey: string) => {
    const slots = evidenceByEmpDate[`${emp._id}_${dateKey}`];
    const count = (slots?.in ? 1 : 0) + (slots?.out ? 1 : 0);
    if (!count) {
      const row = byEmpDate[`${emp._id}_${dateKey}`];
      return row && EVIDENCE_EXPECTED.has(row.status) ? { color: EVIDENCE_DOT[0], title: 'ບໍ່ມີຮູບຫຼັກຖານ', flagged: false, hasPhotos: false } : null;
    }
    const flagged = [slots?.in, slots?.out].some((e) => e && (e.backdated || e.duplicate));
    const which = count === 2 ? 'ຄົບ ເຂົ້າ-ອອກ' : slots?.in ? '1 ຮູບ (ເຂົ້າ)' : '1 ຮູບ (ອອກ)';
    return {
      color: EVIDENCE_DOT[count],
      title: `ມີຮູບຫຼັກຖານ ${which}${flagged ? ' — ມີຮູບຍ້ອນຫຼັງ ຫຼື ຮູບຊ້ຳ, ກວດເບິ່ງ' : ''} — ກົດເພື່ອເບິ່ງ`,
      flagged,
      hasPhotos: true,
    };
  };

  const byEmpDate = useMemo(() => {
    const map: Record<string, AttendanceDaily> = {};
    for (const d of dailyRows) {
      // A record whose employee was since deleted has nowhere to attribute it to — skip it.
      if (!d.employee) continue;
      const empId = typeof d.employee === 'object' ? d.employee._id : d.employee;
      map[`${empId}_${d.date}`] = d;
    }
    return map;
  }, [dailyRows]);

  // A ລາ day reads ປ when it's one of its leave's free days, ພັກ / ຮ້ານປິດ when
  // it's a rest day or holiday inside the leave (not a leave day), ໝົດສິດລາ
  // past the year's ວັນພັກປະຈຳປີ — the same split ສະຫຼຸບມື້ເຮັດວຽກ counts
  // (leaveDayIndex). Approved leaves touching the range, the whole leave each.
  const { data: approvedLeavesData } = useList<Leave>({
    resource: 'leaves',
    filters: [
      { field: 'status', operator: 'eq', value: 'approved' },
      { field: 'from', operator: 'eq', value: rangeStartKey },
      { field: 'to', operator: 'eq', value: rangeEndKey },
    ],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE * 31, mode: 'server' },
  });
  const leaveDays = useMemo(() => leaveDayIndex(approvedLeavesData?.data ?? []), [approvedLeavesData?.data]);

  // Real Shift overrides (a one-off personal rest day, or a company holiday)
  // don't create an AttendanceDaily row — nothing was scanned — so they need
  // their own lookup, checked before falling back to the weekly default.
  const { data: shiftsData } = useList<Shift>({
    resource: 'shifts',
    filters: [
      { field: 'date', operator: 'gte', value: rangeStartKey },
      { field: 'date', operator: 'lte', value: rangeEndKey },
      { field: 'status', operator: 'eq', value: 'rest' },
    ],
    pagination: { pageSize: 5000 },
  });
  const restByEmpDate = useMemo(() => {
    const map: Record<string, Shift> = {};
    for (const s of shiftsData?.data ?? []) {
      if (!s.employee) continue;
      const empId = typeof s.employee === 'object' ? s.employee._id : s.employee;
      map[`${empId}_${s.date}`] = s;
    }
    return map;
  }, [shiftsData?.data]);

  // Queued shifts (bulk-scheduled, or a swap standing someone in for a
  // different position/time) — looked up so the edit modal can suggest the
  // right expected time without HR needing to go check the schedule separately.
  const { data: scheduledShiftsData } = useList<Shift>({
    resource: 'shifts',
    filters: [
      { field: 'date', operator: 'gte', value: rangeStartKey },
      { field: 'date', operator: 'lte', value: rangeEndKey },
      { field: 'status', operator: 'eq', value: 'scheduled' },
    ],
    pagination: { pageSize: 5000 },
  });
  const scheduledByEmpDate = useMemo(() => {
    const map: Record<string, Shift> = {};
    for (const s of scheduledShiftsData?.data ?? []) {
      if (!s.employee) continue;
      const empId = typeof s.employee === 'object' ? s.employee._id : s.employee;
      map[`${empId}_${s.date}`] = s;
    }
    return map;
  }, [scheduledShiftsData?.data]);

  // Auto-created when a position swap leaves this employee with no shift at
  // all that one day (see positionSwap.js) — also produces no AttendanceDaily
  // row, so without this it would show as a bare "-" indistinguishable from
  // a genuinely blank/unprocessed day.
  const { data: swappedShiftsData } = useList<Shift>({
    resource: 'shifts',
    filters: [
      { field: 'date', operator: 'gte', value: rangeStartKey },
      { field: 'date', operator: 'lte', value: rangeEndKey },
      { field: 'status', operator: 'eq', value: 'swapped' },
    ],
    pagination: { pageSize: 5000 },
  });
  const swappedByEmpDate = useMemo(() => {
    const map: Record<string, Shift> = {};
    for (const s of swappedShiftsData?.data ?? []) {
      if (!s.employee) continue;
      const empId = typeof s.employee === 'object' ? s.employee._id : s.employee;
      map[`${empId}_${s.date}`] = s;
    }
    return map;
  }, [swappedShiftsData?.data]);

  // ສະຫຼັບຕຳແໜ່ງ — a pending ScheduledPositionSwap doesn't touch anyone's
  // position/shift until its own effectiveDate arrives (see positionSwap.js),
  // so there's nothing in the attendance data to reflect yet. This is purely
  // a heads-up overlay on the day it WILL happen — same marker as ຕັ້ງຄ່າແຜນວຽກ.
  const { data: positionSwapsData } = useCustom<ScheduledPositionSwap[]>({
    url: `${API_URL}/position-swaps`,
    method: 'get',
    queryOptions: { enabled: isManager },
  });
  const pendingSwapByPositionDate = useMemo(() => {
    const map: Record<string, string> = {};
    for (const s of positionSwapsData?.data ?? []) {
      if (s.status !== 'pending') continue;
      const nameA = typeof s.positionA === 'object' ? s.positionA?.name : undefined;
      const nameB = typeof s.positionB === 'object' ? s.positionB?.name : undefined;
      const idA = idOf(s.positionA);
      const idB = idOf(s.positionB);
      if (idA) map[`${idA}_${s.effectiveDate}`] = nameB ?? 'ຕຳແໜ່ງອື່ນ';
      if (idB) map[`${idB}_${s.effectiveDate}`] = nameA ?? 'ຕຳແໜ່ງອື່ນ';
    }
    return map;
  }, [positionSwapsData?.data]);

  // A day scheduled off has nothing to correct — "manual fix" is for a scan
  // that should have happened but didn't (or logged the wrong time). A real
  // queued shift always wins over the employee's recurring day off — that's
  // exactly what a swap/stand-in override means (being asked to come in on
  // what would otherwise be your day off), so it must never be treated as rest.
  const isRestDay = (emp: Employee, dateKey: string, day: Dayjs) => {
    if (scheduledByEmpDate[`${emp._id}_${dateKey}`]) return false;
    if (restByEmpDate[`${emp._id}_${dateKey}`]) return true;
    const row = byEmpDate[`${emp._id}_${dateKey}`];
    return !row && isRecurringRestDay(emp, dateKey, day);
  };

  // A night worker's day with no shift of its own: noon to noon.
  const nightDayOf = (emp: Employee, dateKey: string) => {
    if (!worksNights(emp) || scheduledByEmpDate[`${emp._id}_${dateKey}`]) return false;
    const historical = shiftOnDate(shiftLogsByEmployee.get(emp._id), dateKey);
    return historical ? !(historical.startTime && historical.endTime) : !resolveDefaultTime(emp);
  };

  // A day that has a scan to correct (see onCell below).
  const canEdit = (emp: Employee, dateKey: string, day: Dayjs) =>
    isManager && !isRestDay(emp, dateKey, day) && !swappedByEmpDate[`${emp._id}_${dateKey}`];

  const [editing, setEditing] = useState<{ employee: Employee; dateKey: string } | null>(null);
  // ບັນທຶກ ແລະ ກັບໄປ: back to ສະຫຼຸບມື້ເຮັດວຽກ  once the fix is saved.
  const backAfterSave = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm();
  const { open: notify } = useNotification();

  const openEdit = (emp: Employee, dateKey: string) => {
    const row = byEmpDate[`${emp._id}_${dateKey}`];
    const queued = scheduledByEmpDate[`${emp._id}_${dateKey}`];
    const historical = shiftOnDate(shiftLogsByEmployee.get(emp._id), dateKey);
    const regular = historical
      ? historical.startTime && historical.endTime
        ? { start: historical.startTime, end: historical.endTime }
        : null
      : resolveDefaultTime(emp);
    const expected = queued ? { start: queued.startTime, end: queued.endTime } : regular;

    form.setFieldsValue({
      checkIn: row?.firstIn ? dayjs(row.firstIn) : expected ? dayjs(`${dateKey}T${expected.start}`) : undefined,
      checkOut: row?.lastOut ? dayjs(row.lastOut) : expected ? dayjs(`${dateKey}T${expected.end}`) : undefined,
      note: undefined,
    });
    setDisciplineReason('');
    backAfterSave.current = false;
    setEditing({ employee: emp, dateKey });
  };

  // The day asked for in the address, once the table has loaded: only that
  // person shown, and that day's cell scrolled to and marked — HR opens it
  // themselves (asked for 26/11/2026: a mark, not the edit popping up).
  const handled = useRef<string | null>(null);
  const [marked, setMarked] = useState<string | null>(null);
  const targetReady = !employeesLoading && !dailyLoading;
  useEffect(() => {
    if (!target || !targetReady) return;
    const id = `${target.employee}_${target.date}`;
    if (handled.current === id) return;
    const emp = allEmployees.find((e) => e._id === target.employee);
    if (!emp) return;
    handled.current = id;
    const query = emp.employeeCode || `${emp.firstName ?? ''}`.trim();
    setSearch(query);
    setSearchInput(query);
    setDepartmentFilter(undefined);
    setPositionFilter(undefined);
    setMarked(id);
    setTimeout(() => document.getElementById(`scan-cell-${id}`)?.scrollIntoView({ block: 'center', inline: 'center' }), 400);
  });

  // Deliberately forcing status='absent' as discipline — separate from the
  // manual-fix form above (that one corrects what a scan actually recorded;
  // this one overrides it on purpose, with a required reason so it's clear
  // later why an otherwise-normal day reads "ຂາດວຽກ").
  const [disciplineReason, setDisciplineReason] = useState('');
  const [markingAbsent, setMarkingAbsent] = useState(false);
  const editingRow = editing ? byEmpDate[`${editing.employee._id}_${editing.dateKey}`] : undefined;
  const isDisciplinaryAbsent = !!editingRow?.disciplinaryNote;

  const submitMarkAbsent = async () => {
    if (!editing || !disciplineReason.trim()) return;
    setMarkingAbsent(true);
    try {
      await axiosInstance.post(`${API_URL}/attendance/mark-absent`, {
        employeeId: editing.employee._id,
        date: editing.dateKey,
        note: disciplineReason.trim(),
      });
      notify?.({ type: 'success', message: 'ບັນທຶກເປັນຂາດວຽກແລ້ວ' });
      setEditing(null);
      refetchDaily();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ບັນທຶກບໍ່ສຳເລັດ' });
    } finally {
      setMarkingAbsent(false);
    }
  };

  const cancelMarkAbsent = async () => {
    if (!editing) return;
    setMarkingAbsent(true);
    try {
      await axiosInstance.post(`${API_URL}/attendance/cancel-absent-override`, {
        employeeId: editing.employee._id,
        date: editing.dateKey,
      });
      notify?.({ type: 'success', message: 'ຍົກເລີກການລົງໂທດແລ້ວ' });
      setEditing(null);
      refetchDaily();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ຍົກເລີກບໍ່ສຳເລັດ' });
    } finally {
      setMarkingAbsent(false);
    }
  };

  const submitFix = async (values: any) => {
    if (!editing) return;
    setSubmitting(true);
    try {
      await axiosInstance.post(`${API_URL}/attendance/manual-fix`, {
        employeeId: editing.employee._id,
        date: editing.dateKey,
        checkIn: values.checkIn.format('HH:mm'),
        checkOut: values.checkOut ? values.checkOut.format('HH:mm') : undefined,
        // An out no later than the in is the next morning (shown as ອອກມື້ຖັດໄປ).
        outNextDay: !!values.checkOut && values.checkOut.format('HH:mm') <= values.checkIn.format('HH:mm'),
        note: values.note,
      });
      notify?.({ type: 'success', message: 'ບັນທຶກສຳເລັດ' });
      setEditing(null);
      refetchDaily();
      if (backAfterSave.current) backToPayroll();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ບັນທຶກບໍ່ສຳເລັດ' });
    } finally {
      backAfterSave.current = false;
      setSubmitting(false);
    }
  };

  // Bulk backfill for when the scanning system itself was down (power outage,
  // server down for days) — fills everyone in as if they worked their normal
  // shift across the whole range, so the absence sweep doesn't later read an
  // infrastructure failure as a wave of no-shows. Admin-only, separate from
  // the per-person/per-day "mark as absent" override above.
  const [outageOpen, setOutageOpen] = useState(false);
  const [outageRange, setOutageRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [outageReason, setOutageReason] = useState('');
  const [outageSubmitting, setOutageSubmitting] = useState(false);

  const submitOutageFill = async () => {
    if (!outageRange || !outageReason.trim()) return;
    setOutageSubmitting(true);
    try {
      const res = await axiosInstance.post(`${API_URL}/attendance/bulk-mark-present`, {
        startDate: outageRange[0].format('YYYY-MM-DD'),
        endDate: outageRange[1].format('YYYY-MM-DD'),
        note: outageReason.trim(),
      });
      notify?.({
        type: 'success',
        message: `ລົງເວລາແລ້ວ ${res.data.filledCount} ລາຍການ (ຂ້າມ ${res.data.skippedCount} ລາຍການ)`,
      });
      setOutageOpen(false);
      setOutageRange(null);
      setOutageReason('');
      refetchDaily();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ລົງເວລາບໍ່ສຳເລັດ' });
    } finally {
      setOutageSubmitting(false);
    }
  };

  // The shift a day was judged against, when it isn't the person's shift now —
  // a ຊ້າ judged by an earlier shift (a move, a swap, a cover) otherwise reads
  // wrong. Kept on the day since 13/11/2026; for a day judged before that, the
  // shift in force then: the day's own time, else the shift history, else
  // their shift now (the same order the server judges by).
  // A time set for that one day by hand (ແກ້ໄຂການສະແກນ, ປັບເວລາສະເພາະມື້,
  // ຕັ້ງຄ່າແຜນວຽກ's ກຳນົດເວລາພິເສດ) gets no "ກະ X" under the time — the label is for
  // a day that belongs to another shift (a move, a swap, a cover); hovering
  // still tells which time the day was judged by.
  const judgedShiftOf = (
    emp: Employee,
    dateKey: string,
    row: AttendanceDaily
  ): { shift: string; now: string | null; perDay: boolean } | undefined => {
    const label = (t: { start: string; end: string } | null) => (t ? `${t.start}-${t.end}` : null);
    const queued = scheduledByEmpDate[`${emp._id}_${dateKey}`];
    let judged: string | null;
    if (row.shiftStart !== undefined) {
      judged = row.shiftStart && row.shiftEnd ? `${row.shiftStart}-${row.shiftEnd}` : null;
    } else {
      if (queued) judged = `${queued.startTime}-${queued.endTime}`;
      else if (swappedByEmpDate[`${emp._id}_${dateKey}`]) judged = null;
      else {
        const historical = shiftOnDate(shiftLogsByEmployee.get(emp._id), dateKey);
        judged = historical
          ? historical.startTime && historical.endTime
            ? `${historical.startTime}-${historical.endTime}`
            : null
          : label(resolveDefaultTime(emp));
      }
    }
    const now = label(resolveDefaultTime(emp));
    if (!judged || judged === now) return undefined;
    const perDay =
      !!queued &&
      `${queued.startTime}-${queued.endTime}` === judged &&
      !queued.coveringFor &&
      !(queued.note ?? '').startsWith('ສ້າງອັດຕະໂນມັດ');
    return { shift: judged, now, perDay };
  };
  const judgedShiftTitle = (j: { shift: string; now: string | null; perDay: boolean }) =>
    `${j.perDay ? 'ເວລາສະເພາະມື້' : 'ຕັດສິນຕາມກະ'} ${j.shift} · ກະປັດຈຸບັນ ${j.now ?? '-'}`;

  // What one person's day shows, for the table and the exported files alike.
  type DayCell =
    | { kind: 'status'; label: string; time?: string; bg: string; text: string; title?: string; shift?: string }
    | { kind: 'time'; time: string; shift?: string; title?: string }
    | { kind: 'queued'; time: string }
    | { kind: 'badge'; label: string; bg: string; text: string; title?: string }
    | { kind: 'none' };
  const dayCellOf = (emp: Employee, dateKey: string, day: Dayjs): DayCell => {
    const row = byEmpDate[`${emp._id}_${dateKey}`];
    // A lone late-arriving scan can land as lastOut with no
    // firstIn at all now (see attendanceProcessor.js's
    // shift-midpoint check) — show that one time too instead of
    // silently dropping it just because it's not firstIn.
    const timeText = (r: AttendanceDaily) =>
      r.firstIn
        ? `${dayjs(r.firstIn).format('HH:mm')}${r.lastOut ? `-${dayjs(r.lastOut).format('HH:mm')}` : ''}`
        : r.lastOut
          ? dayjs(r.lastOut).format('HH:mm')
          : '';

    const leaveDay = row?.status === 'leave' ? leaveDays.get(`${emp._id}_${dateKey}`) : undefined;
    const style = leaveDay
      ? leaveDay.look === 'free'
        ? CELL_STYLE.grace
        : leaveDay.look === 'rest'
          ? CELL_STYLE.rest
          : leaveDay.look === 'overQuota'
            ? CELL_STYLE.absent
            : CELL_STYLE.leave
      : row
        ? CELL_STYLE[row.status]
        : undefined;
    if (style) {
      const severity = row!.status === 'absent' ? absentSeverity(emp, day, row!) : null;
      // Still ລາ — the leave decides — but scanned anyway, so HR
      // checks it and corrects the leave if they really came in.
      const scannedOnLeave = row!.status === 'leave' && !!(row!.firstIn || row!.lastOut);
      const lateCost = lateDeductionText(row!);
      const label =
        row!.status === 'late'
          ? `${lateLabel(row!.lateMinutes, row!.graceMinutes, row!.severeLateMinutes)}${lateCost ? ` (${lateCost})` : ''}`
          : row!.status === 'incomplete' && lateCost
            ? `${style.label} · ຊ້າ (${lateCost})`
            : row!.status === 'absent'
            ? `${style.label}${severity ? ` (${severity})` : ''}${row!.disciplinaryNote ? ' ⚠' : ''}`
            : `${leaveDay ? leaveDayLabel(leaveDay) : style.label}${leaveDay?.look === 'overQuota' && leaveDay.severity ? ` (${leaveDay.severity})` : ''}${scannedOnLeave ? ' ⚠' : ''}${row!.autoFilledReason ? ' ↺' : ''}`;
      const note = row!.disciplinaryNote
        ? `ລົງໂທດ: ${row!.disciplinaryNote}`
        : scannedOnLeave
          ? 'ມີການສະແກນໃນມື້ລາ — ຍັງນັບເປັນ ລາ; ຖ້າມາເຮັດວຽກແທ້ ໃຫ້ແກ້ໃບລາ'
          : row!.autoFilledReason
            ? `ລົງເວລາຍ້ອນຫຼັງ: ${row!.autoFilledReason}`
            : undefined;
      const judged = judgedShiftOf(emp, dateKey, row!);
      const title = [leaveDay ? leaveDayTitle(leaveDay) : undefined, note, judged ? judgedShiftTitle(judged) : undefined].filter(Boolean).join('\n') || undefined;
      return { kind: 'status', label, time: timeText(row!) || undefined, bg: style.bg, text: style.text, title, shift: judged && !judged.perDay ? judged.shift : undefined };
    }
    if (row?.firstIn) {
      const judged = judgedShiftOf(emp, dateKey, row);
      return { kind: 'time', time: timeText(row), shift: judged && !judged.perDay ? judged.shift : undefined, title: judged ? judgedShiftTitle(judged) : undefined };
    }
    // No AttendanceDaily row at all — a real queued shift always
    // wins first (that's what a swap/stand-in override means, even
    // on what's otherwise this employee's day off), shown plain
    // since nothing has actually been scanned against it yet.
    // Otherwise check for a real "rest" Shift override (a company
    // holiday shows its occasion name; a personal one-off rest day
    // just shows "ພັກ"), then finally the recurring weekly day off.
    const queuedShift = scheduledByEmpDate[`${emp._id}_${dateKey}`];
    if (queuedShift) return { kind: 'queued', time: `${queuedShift.startTime}-${queuedShift.endTime}` };
    if (swappedByEmpDate[`${emp._id}_${dateKey}`]) {
      const swapped = CELL_STYLE.swapped;
      return { kind: 'badge', label: swapped.label, bg: swapped.bg, text: swapped.text };
    }
    const restShift = restByEmpDate[`${emp._id}_${dateKey}`];
    const rest = CELL_STYLE.rest;
    if (restShift) {
      const holiday = restShift.holiday;
      const isHoliday = !!holiday && typeof holiday === 'object';
      return { kind: 'badge', label: isHoliday ? 'ຮ້ານປິດ' : rest.label, bg: rest.bg, text: rest.text, title: isHoliday ? holiday.name : undefined };
    }
    if (isRecurringRestDay(emp, dateKey, day)) return { kind: 'badge', label: rest.label, bg: rest.bg, text: rest.text };
    return { kind: 'none' };
  };

  // ສົ່ງອອກ: the table as shown — the people filtered, the dates picked — or
  // the departments picked (PrintPicker), each under its own dividing row; as
  // Excel in the page's colours, or as plain CSV.
  const exportSpec = (scope?: { sections: PrintSection[]; all: boolean }): SheetSpec => {
    const department = (departmentQuery?.data?.data ?? []).find((d) => d._id === departmentFilter);
    const position = allPositions.find((p) => p._id === positionFilter);
    const filters = scope
      ? pickedScope(scope.sections, scope.all)
      : [department?.name, position?.name, search && `ຄົ້ນຫາ "${search}"`].filter(Boolean).join(' · ');
    const range0 = range[0].format('DD/MM/YYYY');
    const range1 = range[1].format('DD/MM/YYYY');
    return {
      fileName: `scan-history_${range[0].format('YYYY-MM-DD')}_${range[1].format('YYYY-MM-DD')}`,
      sheetName: 'ປະຫວັດການສະແກນ',
      title: `ປະຫວັດການສະແກນເຂົ້າ-ອອກວຽກ${filters ? ` ${filters}` : ' ທັງໝົດ'} ວັນທີ ${range0} - ${range1}`,
      printedAt: dayjs().format('DD/MM/YYYY HH:mm'),
      frozenColumns: 4,
      legend: (['late', 'incomplete', 'absent', 'leave', 'grace', 'rest', 'substituted', 'swapped'] as const).map((k) => ({
        label: CELL_STYLE[k].label,
        text: k === 'grace' ? 'ລາມື້ຟຣີ' : '',
        color: CELL_STYLE[k].text,
      })),
      columns: [
        { header: 'ລະຫັດ', width: 9 },
        { header: 'ຊື່ພະນັກງານ', width: 24 },
        { header: 'ພະແນກ', width: 14 },
        { header: 'ຕຳແໜ່ງ', width: 16 },
        ...days.map((day) => ({ header: `${day.format('DD/MM')}\n${day.format('ddd')}`, width: 13 })),
      ],
      rows: (scope
        ? groupBySection(scope.sections, allEmployees, (e) => e._id).flatMap(({ section, items }) => [
            { section: sectionHeading(section, items.length) },
            ...positionRows(items, (e) => e, (e) => rowCells(e)),
          ])
        : positionRows(employees, (e) => e, (e) => rowCells(e))),
    };
  };
  const rowCells = (emp: Employee) => [
        { value: emp.employeeCode ?? '', align: 'center' as const },
        { value: `${emp.firstName ?? ''} ${emp.lastName ?? ''}`.trim(), align: 'left' as const },
        { value: (typeof emp.department === 'object' ? emp.department?.name : undefined) ?? '-', align: 'left' as const },
        { value: (typeof emp.position === 'object' ? emp.position?.name : undefined) ?? '-', align: 'left' as const },
        ...days.map((day) => {
          const cell = dayCellOf(emp, day.format('YYYY-MM-DD'), day);
          if (cell.kind === 'status') {
            const lines = [cell.label, cell.time, cell.shift ? `ກະ ${cell.shift}` : undefined].filter(Boolean);
            return { value: lines.join('\n'), fill: cell.bg, color: cell.text, bold: true };
          }
          if (cell.kind === 'badge') return { value: cell.label, fill: cell.bg, color: cell.text, bold: true };
          if (cell.kind === 'time') return { value: cell.shift ? `${cell.time}\nກະ ${cell.shift}` : cell.time };
          if (cell.kind === 'queued') return { value: cell.time, color: '#8c8c8c' };
          return { value: '-', color: '#bfbfbf' };
        }),
  ];
  // ສົ່ງອອກ Excel / CSV ask what to export first (PrintPicker).
  const [exportFormat, setExportFormat] = useState<'excel' | 'csv' | null>(null);
  const [exporting, setExporting] = useState(false);
  const runExport = async (format: 'excel' | 'csv', spec: SheetSpec) => {
    if (format === 'csv') {
      downloadCsv(spec);
      return;
    }
    setExporting(true);
    try {
      await downloadXlsx(spec);
    } catch {
      message.error('ສົ່ງອອກ Excel ບໍ່ສຳເລັດ');
    } finally {
      setExporting(false);
    }
  };

  const { ref: toolbarRef, stackTop, offsetHeader } = useTableStickyOffset();

  return (
    <div>
      <div ref={toolbarRef} style={{ position: 'sticky', top: stackTop, zIndex: 9, background: 'var(--app-surface-bg)', paddingBottom: 16 }}>
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space wrap>
            {fromPayroll && (
              <Button type="primary" ghost icon={<ArrowLeftOutlined />} onClick={backToPayroll} className="back-to-payroll">
                ກັບໄປ ສະຫຼຸບມື້ເຮັດວຽກ 
              </Button>
            )}
            <Button icon={<LeftOutlined />} onClick={() => goToMonth(range[0].subtract(1, 'month'))} />
            <Button onClick={() => goToMonth(dayjs())}>ເດືອນນີ້</Button>
            <Button icon={<RightOutlined />} onClick={() => goToMonth(range[0].add(1, 'month'))} />
            <Typography.Text type="secondary">ຫຼືເລືອກຊ່ວງເອງ:</Typography.Text>
            <RangePicker
              value={range}
              onChange={(v) => {
                if (!v || !v[0] || !v[1]) return;
                let [start, end] = v;
                const spanDays = end.startOf('day').diff(start.startOf('day'), 'day') + 1;
                if (spanDays > MAX_RANGE_DAYS) {
                  end = start.add(MAX_RANGE_DAYS - 1, 'day');
                  message.warning(`ເລືອກຊ່ວງວັນທີໄດ້ສູງສຸດ ${MAX_RANGE_DAYS} ວັນ`);
                }
                setRange([start, end]);
              }}
              format="DD/MM/YYYY"
              allowClear={false}
            />
            {isAdmin && (
              <Button danger onClick={() => setOutageOpen(true)}>
                ລົງເວລາຍ້ອນຫຼັງ (ລະບົບສະແກນເສຍ)
              </Button>
            )}
          </Space>
          <Space wrap>
            <Input.Search
              placeholder="ຄົ້ນຫາລະຫັດ ຫຼື ຊື່ພະນັກງານ"
              allowClear
              style={{ width: 220 }}
              prefix={<SearchOutlined />}
              value={searchInput}
              onSearch={(v) => setSearch(v)}
              onChange={(e) => {
                setSearchInput(e.target.value);
                if (!e.target.value) setSearch('');
              }}
            />
            <Select
              {...departmentSelect}
              placeholder="ກອງຕາມພະແນກ"
              allowClear
              style={{ width: 180 }}
              value={departmentFilter}
              onChange={(v: any) => {
                setDepartmentFilter(v);
                const stillValid = !v || !positionFilter || allPositions.find((p) => p._id === positionFilter)?.departments?.some((d) => idOf(d) === v);
                if (!stillValid) setPositionFilter(undefined);
              }}
            />
            <Select
              {...positionSelect}
              options={positionOptionsForDepartment}
              placeholder="ກອງຕາມຕຳແໜ່ງ"
              allowClear
              style={{ width: 180 }}
              value={positionFilter}
              onChange={(v: any) => setPositionFilter(v)}
            />
            <Button icon={<FileExcelOutlined />} loading={exporting} disabled={!allEmployees.length} onClick={() => setExportFormat('excel')}>
              ສົ່ງອອກ Excel
            </Button>
            <Button icon={<DownloadOutlined />} disabled={!allEmployees.length} onClick={() => setExportFormat('csv')}>
              ສົ່ງອອກ CSV
            </Button>
            <PrintPickerModal
              open={!!exportFormat}
              verb="ສົ່ງອອກ"
              okText={exportFormat === 'csv' ? 'ສົ່ງອອກ CSV' : 'ສົ່ງອອກ Excel'}
              allNote="ມີແຖວແບ່ງແຕ່ລະພະແນກ"
              className="export-picker"
              onCancel={() => setExportFormat(null)}
              employees={allEmployees}
              initialDepartment={departmentFilter}
              initialPosition={positionFilter}
              currentLabel={search ? `ຄົ້ນຫາ "${search}" (${employees.length} ຄົນ)` : undefined}
              onPrintCurrent={() => {
                const format = exportFormat ?? 'excel';
                setExportFormat(null);
                runExport(format, exportSpec());
              }}
              onPrint={(sections, { all }) => {
                const format = exportFormat ?? 'excel';
                setExportFormat(null);
                runExport(format, exportSpec({ sections, all }));
              }}
            />
          </Space>
          <Space wrap size={[14, 6]}>
            {[
              { color: '#8c8c8c', outline: true, label: 'ມາເຮັດວຽກ (ບໍ່ມີສີ)' },
              { color: CELL_STYLE.late.text, label: 'ຊ້າ / ຊ້າເກີນ X ນາທີ / ຊ້າເກີນ Y (3 ລະດັບ, ສີດຽວກັນ)' },
              { color: CELL_STYLE.incomplete.text, label: 'ສະແກນຄັ້ງດຽວ' },
              { color: CELL_STYLE.absent.text, label: 'ຂາດວຽກ (X2) = ວັນທຳມະດາ, (X3) = ວັນຫ້າມພັກຂອງຕຳແໜ່ງ, (X1-X3) = ວັນຫ້າມຂາດທີ່ຕັ້ງໄວ້ສະເພາະ' },
              { color: CELL_STYLE.leave.text, label: 'ລາ (ລາ ⚠ = ມີການສະແກນໃນມື້ລາ, ກວດເບິ່ງ)' },
              { color: CELL_STYLE.grace.text, label: 'ປ = ລາມື້ຟຣີ (ຄົບ 1 ປີ: 3 ມື້ທຳອິດຂອງໃບລາບໍ່ຕັດ)' },
              { color: CELL_STYLE.rest.text, label: 'ພັກ / ຮ້ານປິດ' },
              { color: CELL_STYLE.substituted.text, label: 'ມາແທນ' },
              { color: CELL_STYLE.swapped.text, label: 'ສະຫຼັບກະ (ບໍ່ມີກະຍ້ອນມື້ສະຫຼັບຕຳແໜ່ງ)' },
              { color: '#8c8c8c', outline: true, label: '"ກະ 06:00-18:00" ໃຕ້ເວລາ = ມື້ນັ້ນຕັດສິນຕາມກະນີ້ (ບໍ່ແມ່ນກະປັດຈຸບັນ — ຍ້າຍ/ສະຫຼັບ/ໄປແທນ)' },
              { color: EVIDENCE_DOT[0], dot: true, label: 'ບໍ່ມີຮູບຫຼັກຖານ' },
              { color: EVIDENCE_DOT[1], dot: true, label: 'ມີຮູບຫຼັກຖານ 1 ຮູບ (ເຂົ້າ ຫຼື ອອກ)' },
              { color: EVIDENCE_DOT[2], dot: true, label: 'ມີຮູບຫຼັກຖານຄົບ ເຂົ້າ-ອອກ' },
              { color: EVIDENCE_FLAG_RING, dot: true, ring: true, label: 'ຂອບສົ້ມ = ມີຮູບສົ່ງຍ້ອນຫຼັງ ຫຼື ຮູບຊ້ຳ' },
            ].map((item) => (
              <Space key={item.label} size={6}>
                <span
                  style={{
                    display: 'inline-block',
                    width: item.dot ? 10 : 14,
                    height: item.dot ? 10 : 14,
                    borderRadius: item.dot ? '50%' : 3,
                    background: item.outline || item.ring ? 'transparent' : item.color,
                    border: item.outline || item.ring ? `2px solid ${item.color}` : 'none',
                  }}
                />
                <Typography.Text strong style={{ fontSize: 13, color: item.color }}>
                  {item.label}
                </Typography.Text>
              </Space>
            ))}
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              ກົດທີ່ຈຸດສີ = ເບິ່ງຮູບຫຼັກຖານ · ກົດທີ່ຊ່ອງ = ແກ້ໄຂການສະແກນ
            </Typography.Text>
          </Space>
        </Space>
      </div>

      <Table
        dataSource={employees}
        rowKey="_id"
        loading={employeesLoading || dailyLoading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        sticky={{ offsetHeader }}
        size="small"
      >
        <Table.Column title="ລະຫັດພະນັກງານ" fixed="left" width={100} dataIndex="employeeCode" />
        <Table.Column
          title="ຊື່ພະນັກງານ"
          fixed="left"
          width={160}
          render={(_, emp: Employee) => {
            const time = resolveDefaultTime(emp);
            return (
              <div>
                <div>{`${emp.firstName ?? ''} ${emp.lastName ?? ''}`}</div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {time ? `${time.start}-${time.end}` : '-'}
                </Typography.Text>
              </div>
            );
          }}
        />
        <Table.Column
          title="ພະແນກ"
          fixed="left"
          width={120}
          render={(_, emp: Employee) => (typeof emp.department === 'object' ? emp.department?.name : undefined) || '-'}
        />
        <Table.Column
          title="ຕຳແໜ່ງ"
          fixed="left"
          width={140}
          render={(_, emp: Employee) => (typeof emp.position === 'object' ? emp.position?.name : undefined) || '-'}
        />
        {days.map((day) => {
          const dateKey = day.format('YYYY-MM-DD');
          return (
            <Table.Column
              key={dateKey}
              title={
                <div style={{ textAlign: 'center' }}>
                  <div>{day.format('DD')}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {day.format('ddd')}
                  </Typography.Text>
                  <div style={{ fontSize: 10, color: '#8c8c8c', fontWeight: 'normal' }}>ເຂົ້າ | ອອກ</div>
                </div>
              }
              width={100}
              onCell={(emp: Employee) => {
                // A swapped-blank day has no expected shift either (see
                // positionSwap.js) — nothing for manual-fix to correct, same
                // reasoning as a rest day.
                const editable = canEdit(emp, dateKey, day);
                const hasEvidence = !!evidenceByEmpDate[`${emp._id}_${dateKey}`];
                const clickable = editable || hasEvidence;
                const pendingSwapWith = pendingSwapByPositionDate[`${idOf(emp.position)}_${dateKey}`];
                const style: React.CSSProperties = {};
                if (clickable) style.cursor = 'pointer';
                if (pendingSwapWith) {
                  style.outline = '2px dashed #9254de';
                  style.outlineOffset = -2;
                }
                // The day picked on ສະຫຼຸບມື້ເຮັດວຽກ  (see `marked`), until HR leaves.
                const isMarked = marked === `${emp._id}_${dateKey}`;
                if (isMarked) {
                  style.outline = '3px solid #fa541c';
                  style.outlineOffset = -3;
                  style.background = 'rgba(250, 84, 28, 0.08)';
                }
                return {
                  ...(clickable
                    ? { onClick: () => (editable ? openEdit(emp, dateKey) : setViewingEvidence({ employee: emp, dateKey })) }
                    : {}),
                  id: `scan-cell-${emp._id}_${dateKey}`,
                  ...(isMarked ? { 'data-marked': 'from-payroll' } : {}),
                  style,
                  title: isMarked
                    ? 'ມື້ທີ່ເລືອກມາຈາກ ສະຫຼຸບມື້ເຮັດວຽກ '
                    : pendingSwapWith
                      ? `ມື້ສະຫຼັບຕຳແໜ່ງ — ຈະສະຫຼັບກັບ "${pendingSwapWith}" ມື້ນີ້`
                      : undefined,
                };
              }}
              render={(_, emp: Employee) => {
                const renderDay = () => {
                  const cell = dayCellOf(emp, dateKey, day);
                  if (cell.kind === 'status') {
                    return (
                      <div
                        title={cell.title}
                        style={{ background: cell.bg, color: cell.text, borderRadius: 4, padding: '2px 4px', textAlign: 'center', lineHeight: 1.3 }}
                      >
                        <div style={{ fontSize: 11, fontWeight: 500 }}>{cell.label}</div>
                        {cell.time && <div style={{ fontSize: 11 }}>{cell.time}</div>}
                        {cell.shift && (
                          <div className="judged-shift" style={{ fontSize: 10, opacity: 0.75, whiteSpace: 'nowrap' }}>
                            ກະ {cell.shift}
                          </div>
                        )}
                      </div>
                    );
                  }
                  if (cell.kind === 'time') {
                    return (
                      <div title={cell.title} style={{ textAlign: 'center', lineHeight: 1.3 }}>
                        <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{cell.time}</span>
                        {cell.shift && (
                          <div className="judged-shift" style={{ fontSize: 10, color: '#8c8c8c', whiteSpace: 'nowrap' }}>
                            ກະ {cell.shift}
                          </div>
                        )}
                      </div>
                    );
                  }
                  if (cell.kind === 'queued') return <span style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}>{cell.time}</span>;
                  if (cell.kind === 'badge') {
                    return (
                      <div
                        title={cell.title}
                        style={{ background: cell.bg, color: cell.text, borderRadius: 4, padding: '2px 4px', textAlign: 'center', fontSize: 11, fontWeight: 500 }}
                      >
                        {cell.label}
                      </div>
                    );
                  }
                  return <span style={{ color: '#bfbfbf' }}>-</span>;
                };
                const content = renderDay();
                const dot = evidenceDotOf(emp, dateKey);
                if (!dot) return content;
                // A dot with photos opens them on their own (ຮູບຫຼັກຖານ), apart
                // from ແກ້ໄຂການສະແກນ, which the rest of the cell opens. A wider
                // spot than the dot itself, so it's easy to hit.
                return (
                  <div style={{ position: 'relative' }}>
                    {content}
                    <span
                      className="evidence-dot-hit"
                      title={dot.title}
                      onClick={
                        dot.hasPhotos
                          ? (e) => {
                              e.stopPropagation();
                              setViewingEvidence({ employee: emp, dateKey });
                            }
                          : undefined
                      }
                      style={{
                        position: 'absolute',
                        top: -10,
                        right: -10,
                        width: 21,
                        height: 21,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: dot.hasPhotos ? 'zoom-in' : undefined,
                        pointerEvents: dot.hasPhotos ? 'auto' : 'none',
                      }}
                    >
                      <span
                        className="evidence-dot"
                        style={{
                          width: 9,
                          height: 9,
                          borderRadius: '50%',
                          background: dot.color,
                          boxShadow: dot.flagged ? `0 0 0 2px ${EVIDENCE_FLAG_RING}` : '0 0 0 1.5px #fff',
                        }}
                      />
                    </span>
                  </div>
                );
              }}
            />
          );
        })}
      </Table>

      <Modal
        title={
          editing
            ? `ແກ້ໄຂການສະແກນ - ${editing.employee.firstName ?? ''} ${editing.employee.lastName ?? ''} (${dayjs(editing.dateKey).format('DD/MM/YYYY')})`
            : ''
        }
        open={!!editing}
        onCancel={() => setEditing(null)}
        onOk={() => form.submit()}
        confirmLoading={submitting}
        destroyOnClose
        footer={
          fromPayroll
            ? (_, { OkBtn, CancelBtn }) => (
                <>
                  <CancelBtn />
                  <Button
                    loading={submitting}
                    className="save-and-back"
                    onClick={() => {
                      backAfterSave.current = true;
                      form.submit();
                    }}
                  >
                    ບັນທຶກ ແລະ ກັບໄປ ສະຫຼຸບມື້ເຮັດວຽກ 
                  </Button>
                  <OkBtn />
                </>
              )
            : undefined
        }
      >
        {/* The photos have their own window (ຮູບຫຼັກຖານ: the dot on the cell,
            or ເບິ່ງຮູບ here) — this only says whether there are any. */}
        {editing &&
          (() => {
            const slots = evidenceByEmpDate[`${editing.employee._id}_${editing.dateKey}`] ?? {};
            const count = (slots.in ? 1 : 0) + (slots.out ? 1 : 0);
            const flagged = [slots.in, slots.out].some((e) => e && (e.backdated || e.duplicate));
            const which = count === 2 ? 'ຄົບ ເຂົ້າ-ອອກ' : count === 1 ? (slots.in ? 'ມີແຕ່ຮູບເຂົ້າ' : 'ມີແຕ່ຮູບອອກ') : 'ບໍ່ມີ';
            return (
              <div
                className="edit-evidence-line"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '4px 12px',
                  marginBottom: 16,
                  border: '1px solid rgba(140, 140, 140, 0.25)',
                  borderRadius: 8,
                }}
              >
                <Space size={8}>
                  <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: '50%', background: EVIDENCE_DOT[count] }} />
                  <span>
                    ຮູບຫຼັກຖານ: {which}
                    {flagged && <Typography.Text type="warning"> · ມີຮູບຍ້ອນຫຼັງ ຫຼື ຮູບຊ້ຳ</Typography.Text>}
                  </span>
                </Space>
                {count > 0 && (
                  <Button size="small" type="link" onClick={() => setViewingEvidence({ employee: editing.employee, dateKey: editing.dateKey })}>
                    ເບິ່ງຮູບ
                  </Button>
                )}
              </div>
            );
          })()}
        <Form form={form} layout="vertical" onFinish={submitFix}>
          <Form.Item label="ເວລາເຂົ້າ" name="checkIn" rules={[{ required: true, message: 'ກະລຸນາເລືອກເວລາເຂົ້າ' }]}>
            <TimePicker style={{ width: '100%' }} format="HH:mm" minuteStep={5} />
          </Form.Item>
          <Form.Item
            label="ເວລາອອກ (ຖ້າມີ)"
            name="checkOut"
            extra={
              <Form.Item noStyle shouldUpdate>
                {() => {
                  const inAt = form.getFieldValue('checkIn');
                  const outAt = form.getFieldValue('checkOut');
                  // A night worker's day with no shift runs noon to noon (the
                  // server's resolveShiftWindow): before noon is the next morning.
                  if (editing && nightDayOf(editing.employee, editing.dateKey)) {
                    const next = dayjs(editing.dateKey).add(1, 'day').format('DD/MM');
                    return (
                      <Typography.Text type="secondary" className="fix-night-day">
                        ນັບແບບກາງຄືນ (12:00 → 11:59): ເວລາກ່ອນ 12:00 = ເຊົ້າມື້ຖັດໄປ ({next})
                      </Typography.Text>
                    );
                  }
                  return inAt && outAt && outAt.format('HH:mm') <= inAt.format('HH:mm') && editing ? (
                    <Typography.Text type="warning" className="fix-out-next-day">
                      ອອກມື້ຖັດໄປ ({dayjs(editing.dateKey).add(1, 'day').format('DD/MM')}) — ເຂົ້າ-ອອກຂ້າມຄືນ
                    </Typography.Text>
                  ) : null;
                }}
              </Form.Item>
            }
          >
            <TimePicker style={{ width: '100%' }} format="HH:mm" minuteStep={5} />
          </Form.Item>
          <Form.Item label="ໝາຍເຫດ / ຫຼັກຖານ" name="note">
            <Input.TextArea rows={2} placeholder="ເຫດຜົນ ຫຼື ຫຼັກຖານທີ່ພະນັກງານມີ" />
          </Form.Item>
        </Form>

        <Divider />

        {isDisciplinaryAbsent ? (
          <div>
            <Typography.Paragraph type="danger" strong style={{ marginBottom: 4 }}>
              ມື້ນີ້ຖືກບັນທຶກເປັນຂາດວຽກແບບລົງໂທດ
            </Typography.Paragraph>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
              ເຫດຜົນ: {editingRow?.disciplinaryNote}
            </Typography.Paragraph>
            <Popconfirm
              title="ຍົກເລີກການລົງໂທດນີ້?"
              description="ມື້ນີ້ຈະກັບໄປວ່າງເປົ່າ — ບໍ່ແມ່ນການສະແກນເດີມ ເພາະຖືກລຶບໄປຕອນລົງໂທດແລ້ວ"
              okText="ຍົກເລີກການລົງໂທດ"
              cancelText="ບໍ່"
              onConfirm={cancelMarkAbsent}
            >
              <Button danger loading={markingAbsent}>
                ຍົກເລີກການລົງໂທດ
              </Button>
            </Popconfirm>
          </div>
        ) : (
          <div>
            <Typography.Paragraph strong style={{ marginBottom: 4 }}>
              ລົງໂທດໃຫ້ເປັນຂາດວຽກ
            </Typography.Paragraph>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8, fontSize: 12 }}>
              ໃຊ້ເມື່ອພະນັກງານມາເຮັດວຽກຕາມປົກກະຕິ ແຕ່ຖືກລົງໂທດໃຫ້ນັບເປັນຂາດວຽກ — ຈະລຶບການສະແກນເດີມຂອງມື້ນີ້ອອກ
            </Typography.Paragraph>
            <Input.TextArea
              rows={2}
              placeholder="ເຫດຜົນທີ່ລົງໂທດ (ບັງຄັບ)"
              value={disciplineReason}
              onChange={(e) => setDisciplineReason(e.target.value)}
              style={{ marginBottom: 8 }}
            />
            <Popconfirm
              title="ບັນທຶກເປັນຂາດວຽກ?"
              description="ການສະແກນເດີມຂອງມື້ນີ້ຈະຖືກລຶບ ແລະ ນັບເປັນຂາດວຽກແທນ"
              okText="ຢືນຢັນ"
              cancelText="ບໍ່"
              onConfirm={submitMarkAbsent}
              disabled={!disciplineReason.trim()}
            >
              <Button danger loading={markingAbsent} disabled={!disciplineReason.trim()}>
                ບັນທຶກເປັນຂາດວຽກ (ລົງໂທດ)
              </Button>
            </Popconfirm>
          </div>
        )}
      </Modal>

      <Modal
        title={
          viewingEvidence
            ? `ຮູບຫຼັກຖານ - ${viewingEvidence.employee.firstName ?? ''} ${viewingEvidence.employee.lastName ?? ''} (${dayjs(viewingEvidence.dateKey).format('DD/MM/YYYY')})`
            : ''
        }
        open={!!viewingEvidence}
        onCancel={() => setViewingEvidence(null)}
        footer={null}
        destroyOnClose
      >
        {viewingEvidence && <ScanEvidenceView slots={evidenceByEmpDate[`${viewingEvidence.employee._id}_${viewingEvidence.dateKey}`] ?? {}} />}
      </Modal>

      <Modal
        title="ລົງເວລາຍ້ອນຫຼັງ (ລະບົບສະແກນເສຍ)"
        open={outageOpen}
        onCancel={() => setOutageOpen(false)}
        footer={
          <Popconfirm
            title="ລົງເວລາໃຫ້ທຸກຄົນໃນຊ່ວງນີ້?"
            description="ຈະລົງເວລາຕາມກະປົກກະຕິໃຫ້ທຸກຄົນທີ່ຍັງບໍ່ມີຂໍ້ມູນມື້ນັ້ນ — ຂ້າມຄົນທີ່ລາອະນຸມັດແລ້ວ ຫຼື ເປັນວັນພັກຂອງເຂົາຢູ່ແລ້ວ"
            okText="ຢືນຢັນ"
            cancelText="ບໍ່"
            onConfirm={submitOutageFill}
            disabled={!outageRange || !outageReason.trim()}
          >
            <Button type="primary" danger loading={outageSubmitting} disabled={!outageRange || !outageReason.trim()}>
              ລົງເວລາໃຫ້ທຸກຄົນ
            </Button>
          </Popconfirm>
        }
        destroyOnClose
      >
        <Typography.Paragraph type="secondary">
          ໃຊ້ເມື່ອເຄື່ອງສະແກນ ຫຼື ລະບົບໃຊ້ບໍ່ໄດ້ຊົ່ວໄລຍະໜຶ່ງ (ໄຟດັບ, server ພັງ ...) — ຈະດຶງກະປະຈຳຂອງແຕ່ລະຄົນມາລົງເປັນເວລາເຂົ້າ-ອອກໃຫ້ອັດຕະໂນມັດ
          ນັບເປັນມາເຮັດວຽກປົກກະຕິ ບໍ່ແມ່ນຂາດວຽກ. ຄົນທີ່ມີຂໍ້ມູນມື້ນັ້ນຢູ່ແລ້ວ, ລາອະນຸມັດແລ້ວ, ຫຼື ເປັນວັນພັກຂອງເຂົາ ຈະຖືກຂ້າມໄປ ບໍ່ແຕະຕ້ອງ.
        </Typography.Paragraph>
        <Form layout="vertical">
          <Form.Item label="ຊ່ວງວັນທີ່" required>
            <RangePicker
              style={{ width: '100%' }}
              value={outageRange}
              onChange={(v) => v && v[0] && v[1] && setOutageRange([v[0], v[1]])}
              format="DD/MM/YYYY"
            />
          </Form.Item>
          <Form.Item label="ເຫດຜົນ" required>
            <Input.TextArea
              rows={2}
              placeholder="ຕົວຢ່າງ: Server ພັງ 12-14 ຕຸລາ 2026, ເຄື່ອງສະແກນໃຊ້ບໍ່ໄດ້"
              value={outageReason}
              onChange={(e) => setOutageReason(e.target.value)}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
};

export const AttendanceLogsPage: React.FC = () => {
  return (
    <List title="ປະຫວັດການສະແກນເຂົ້າ-ອອກວຽກ" breadcrumb={false}>
      <AttendanceSummaryGrid />
    </List>
  );
};

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { List, useSelect } from '@refinedev/antd';
import {
  useList,
  useCustom,
  useGetIdentity,
  useCreate,
  useUpdate,
  useDelete,
  useInvalidate,
  useNotification,
  useNavigation,
  useWarnAboutChange,
} from '@refinedev/core';
import { Table, Typography, Space, Button, Modal, Form, TimePicker, Select, Input, Popconfirm, Tooltip, Alert, Radio } from 'antd';
import { LeftOutlined, RightOutlined, CalendarOutlined, ScheduleOutlined, SearchOutlined, UserSwitchOutlined } from '@ant-design/icons';
import dayjs, { Dayjs } from 'dayjs';
import type {
  AttendanceDaily,
  Employee,
  Shift,
  Identity,
  Department,
  Position,
  ShiftCategory,
  Leave,
  ScheduledShiftChange,
  ScheduledPositionSwap,
  ShiftChangeLogEntry,
  RestDayChangePlan,
  RestDayScheduleRow,
} from '../../types';
import { useTableStickyOffset } from '../../hooks/useTableStickyOffset';
import { WEEKDAY_OPTIONS } from '../../utils/weekdays';
import { API_URL, axiosInstance } from '../../providers/axios';
import { ScheduleCoversGrid } from './covers';
import { ALL_EMPLOYEES_PAGE_SIZE } from '../../utils/listLimits';
import { ShiftChangeFields, scheduleShiftChange, cancelScheduledShiftChange } from '../../components/ShiftChangeAhead';
import { preferredOverride } from '../../utils/dayOverride';
import { groupLogsByEmployee, shiftOnDate } from '../../utils/shiftHistory';
import {
  groupRestRowsByEmployee,
  restDaysOn,
  effectiveRestrictedRestDays,
} from '../../utils/restDays';
import { followsIrregularRule } from '../../utils/substituteRule';
import { leaveDayIndex, leaveDayLabel, leaveDayTitle, type LeaveDayInfo } from '../../utils/leaveDays';

// One action in the cell menu — a full-width button with a title and a one-line hint.
const ChoiceButton: React.FC<{ title: string; description: string; onClick: () => void; disabled?: boolean }> = ({
  title,
  description,
  onClick,
  disabled,
}) => (
  <Button block disabled={disabled} onClick={onClick} style={{ height: 'auto', padding: '10px 12px', textAlign: 'left' }}>
    <div>
      <div style={{ fontWeight: 600 }}>{title}</div>
      <div style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'normal' }}>{description}</div>
    </div>
  </Button>
);

type Cell =
  | { kind: 'unset' }
  | { kind: 'rest'; isOverride: boolean; overrideId?: string; isHoliday?: boolean; holidayName?: string }
  | { kind: 'work'; start: string; end: string; isOverride: boolean; overrideId?: string; coveringFor?: Employee }
  | { kind: 'substituted' }
  | { kind: 'leave'; info?: LeaveDayInfo }
  | { kind: 'swapped' };

function idOf(value: { _id: string } | string | null | undefined) {
  return value && typeof value === 'object' ? value._id : value;
}

function categoryLabel(category: ShiftCategory | string | undefined | null): string {
  if (!category || typeof category === 'string') return '-';
  return category.name ? `${category.name} (${category.startTime}-${category.endTime})` : `${category.startTime}-${category.endTime}`;
}


const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every((d) => b.includes(d));

// Monday first, the way the week is counted for rest days.
const restDaysLabel = (days: number[]) =>
  days.length
    ? [...days]
        .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
        .map((d) => WEEKDAY_OPTIONS[d].label)
        .join(', ')
    : 'ບໍ່ມີວັນພັກປະຈຳ';

// ພັກສະເພາະອາທິດ (asked for 26/12/2026): a day set as ພັກ may stand in for
// that week's recurring rest day, which is then worked that week only — the
// recurring rest day itself stays as it is. The two rows say so in their notes,
// each naming the other's date (DD/MM/YYYY), so ຄືນຄ່າປົກກະຕິ on either puts
// both back.
const WEEK_SWAP_REST_NOTE = 'ພັກແທນວັນພັກປະຈຳ';
const WEEK_SWAP_WORK_NOTE = 'ຍົກເລີກວັນພັກປະຈຳສະເພາະອາທິດນີ້';
const isWeekSwapNote = (note?: string) => !!note && (note.startsWith(WEEK_SWAP_REST_NOTE) || note.startsWith(WEEK_SWAP_WORK_NOTE));
const weekSwapOtherDay = (note?: string) => {
  const m = note?.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : undefined;
};
// The Monday of dateKey's week — rest days are counted Monday first.
const mondayOf = (dateKey: string) => {
  const d = dayjs(dateKey);
  return d.subtract((d.day() + 6) % 7, 'day').format('YYYY-MM-DD');
};

// A linked category is a live reference (unlike Shift.category, a one-time
// prefill) — editing the category's time later shows up here immediately for
// every employee that references it. Falls back to a manually-set fixed time
// for an employee with no matching category.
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

// isSubstituted (AttendanceDaily.status === 'substituted') always wins — once
// marked, the queued Shift is deleted as part of that action (see
// attendanceActions.js's mark-substituted), so there's nothing left in
// `override` to check by that point anyway. An approved leave comes next,
// ahead of any Shift override — it's this table's ultimate source of truth
// for "is this person actually coming in," so it should show even if a
// stale/conflicting Shift row says otherwise underneath.
// `regularTime` is the regular shift in force on dateKey (see regularTimeOn in
// the grid below) — a past day keeps the shift it really had, not today's —
// and `restDays` the recurring rest days in force that day (restDaysFor).
function computeCell(
  restDays: number[],
  dateKey: string,
  override: Shift | undefined,
  isSubstituted: boolean,
  leaveDay: LeaveDayInfo | undefined,
  regularTime: { start: string; end: string } | null
): Cell {
  if (isSubstituted) return { kind: 'substituted' };
  if (leaveDay) return { kind: 'leave', info: leaveDay };
  if (override) {
    if (override.status === 'rest') {
      const holiday = override.holiday;
      const isHoliday = !!(holiday && typeof holiday === 'object');
      return { kind: 'rest', isOverride: true, overrideId: override._id, isHoliday, holidayName: isHoliday ? holiday.name : undefined };
    }
    // Auto-created when a position swap leaves this employee with no shift at
    // all on the transition day itself (see positionSwap.js) — distinct from
    // 'rest' so it doesn't count as a personal day off for leave purposes.
    if (override.status === 'swapped') return { kind: 'swapped' };
    const coveringFor = override.coveringFor && typeof override.coveringFor === 'object' ? override.coveringFor : undefined;
    return { kind: 'work', start: override.startTime!, end: override.endTime!, isOverride: true, overrideId: override._id, coveringFor };
  }
  const dow = dayjs(dateKey).day();
  if (restDays.includes(dow)) return { kind: 'rest', isOverride: false };
  if (regularTime) return { kind: 'work', start: regularTime.start, end: regularTime.end, isOverride: false };
  return { kind: 'unset' };
}

// One day inside an approved leave: ປ (a free day), ລາ, ພັກ / ຮ້ານປິດ (a rest
// day or holiday inside it — not a leave day), or ໝົດສິດລາ — see leaveDayIndex.
const LEAVE_DAY_COLOR: Record<LeaveDayInfo['look'], string> = {
  free: '#1677ff',
  leave: '#d48806',
  rest: '#722ed1',
  overQuota: '#cf1322',
};
function LeaveDayText({ info }: { info?: LeaveDayInfo }) {
  if (!info) return <span style={{ color: LEAVE_DAY_COLOR.leave }}>ລາ</span>;
  return (
    <span style={{ color: LEAVE_DAY_COLOR[info.look], fontWeight: info.look === 'free' ? 600 : undefined }} title={leaveDayTitle(info)}>
      {leaveDayLabel(info)}
    </span>
  );
}

const CELL_STYLE: Record<Cell['kind'], React.CSSProperties> = {
  unset: { background: 'var(--app-surface-bg)', border: '1px dashed var(--app-border-color, #d9d9d9)' },
  rest: { background: '#f9f0ff' },
  work: { background: 'transparent' },
  substituted: { background: '#e6fffb' },
  leave: { background: '#fffbe6' },
  swapped: { background: '#fff0f6' },
};

// Just the calendar grid itself, no page chrome — MonthlySchedulePage below
// wraps this (and ScheduleCoversGrid) in one List with a dropdown to switch
// between them, so this needs to stay a bare fragment rather than its own List.
export const MonthlyScheduleGrid: React.FC = () => {
  const { data: identity } = useGetIdentity<Identity>();
  const isManager = identity?.role === 'admin' || identity?.role === 'manager';

  const [monthStart, setMonthStart] = useState(() => dayjs().startOf('month'));
  const daysInMonth = monthStart.daysInMonth();
  const days = useMemo(() => Array.from({ length: daysInMonth }, (_, i) => monthStart.add(i, 'day')), [monthStart, daysInMonth]);
  const monthStartKey = monthStart.format('YYYY-MM-DD');
  const monthEndKey = monthStart.endOf('month').format('YYYY-MM-DD');
  const todayKey = dayjs().format('YYYY-MM-DD');

  const { data: employeesData, isLoading: employeesLoading } = useList<Employee>({
    resource: 'employees',
    filters: [{ field: 'status_in', operator: 'eq', value: 'active,resigned' }],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE },
    sorters: [{ field: 'employeeCode', order: 'asc' }],
  });
  const allEmployees = employeesData?.data ?? [];

  const [search, setSearch] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState<string>();
  const [positionFilter, setPositionFilter] = useState<string>();
  const [shiftCategoryFilter, setShiftCategoryFilter] = useState<string>();

  const { selectProps: departmentSelect } = useSelect<Department>({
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
  const { selectProps: shiftCategorySelect } = useSelect<ShiftCategory>({
    resource: 'shift-categories',
    optionLabel: (item) => (item.name ? `${item.name} (${item.startTime}-${item.endTime})` : `${item.startTime}-${item.endTime}`),
    optionValue: '_id',
    pagination: { pageSize: 100, mode: 'server' },
  });

  const employees = useMemo(() => {
    const filtered = allEmployees.filter((e) => {
      if (search) {
        const q = search.trim().toLowerCase();
        const name = `${e.firstName ?? ''} ${e.lastName ?? ''}`.toLowerCase();
        const code = (e.employeeCode ?? '').toLowerCase();
        if (!name.includes(q) && !code.includes(q)) return false;
      }
      if (departmentFilter && idOf(e.department) !== departmentFilter) return false;
      if (positionFilter && idOf(e.position) !== positionFilter) return false;
      if (shiftCategoryFilter && idOf(e.defaultShiftCategory) !== shiftCategoryFilter) return false;
      return true;
    });
    // Only while filtering by department — a department usually spans
    // several positions, so grouping by position here keeps everyone in the
    // same one together instead of staying interleaved in plain employeeCode
    // order. No filter active still sorts by employeeCode only, as before.
    if (!departmentFilter) return filtered;
    const positionNameById = new Map(allPositions.map((p) => [p._id, p.name]));
    return [...filtered].sort((a, b) => {
      const posA = positionNameById.get(idOf(a.position) ?? '') ?? '';
      const posB = positionNameById.get(idOf(b.position) ?? '') ?? '';
      return posA.localeCompare(posB) || (a.employeeCode ?? '').localeCompare(b.employeeCode ?? '');
    });
  }, [allEmployees, allPositions, search, departmentFilter, positionFilter, shiftCategoryFilter]);

  // Sized off the employee ceiling: each company holiday day alone adds a
  // ພັກ row for everyone, so a fixed 3000 ran out in a month with many.
  const { data: shiftsData, isLoading: shiftsLoading } = useList<Shift>({
    resource: 'shifts',
    filters: [
      { field: 'date', operator: 'gte', value: monthStartKey },
      { field: 'date', operator: 'lte', value: monthEndKey },
    ],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE * 31 },
  });
  const shifts = shiftsData?.data ?? [];

  // A 'cancelled' row isn't a rest-day decision, so it never counts here.
  // When someone has more than one row on a date, the same one wins as on
  // every other page and in the absence sweep (utils/dayOverride.ts) — this
  // used to be whichever row happened to come last.
  const overrideByEmpDate = useMemo(() => {
    const map: Record<string, Shift> = {};
    for (const s of shifts) {
      const key = `${idOf(s.employee)}_${s.date}`;
      const preferred = preferredOverride(map[key], s);
      if (preferred) map[key] = preferred;
    }
    return map;
  }, [shifts]);

  // Who covers each person on each day (ການເຮັດແທນ), for the mark on their cell.
  const coveredByEmpDate = useMemo(() => {
    const map: Record<string, Shift[]> = {};
    for (const s of shifts) {
      const coveredId = idOf(s.coveringFor as Employee | string | null | undefined);
      if (s.status !== 'scheduled' || !coveredId) continue;
      const key = `${coveredId}_${s.date}`;
      map[key] = [...(map[key] ?? []), s];
    }
    return map;
  }, [shifts]);

  // Regular-shift changes from the start of this month on — a past day keeps
  // the regular shift it really had (models/ShiftChangeLog.js), not today's.
  const { data: shiftLogsData } = useCustom<ShiftChangeLogEntry[]>({
    url: `${API_URL}/shift-change-logs`,
    method: 'get',
    config: { query: { after: monthStartKey } },
  });
  const shiftLogsByEmployee = useMemo(() => groupLogsByEmployee(shiftLogsData?.data), [shiftLogsData?.data]);
  const regularTimeOn = (emp: Employee, dateKey: string) => {
    const historical = shiftOnDate(shiftLogsByEmployee.get(emp._id), dateKey);
    if (!historical) return resolveDefaultTime(emp);
    return historical.startTime && historical.endTime ? { start: historical.startTime, end: historical.endTime } : null;
  };

  // Recurring rest days as they stood on each day of this month — a change
  // applies only from the day it takes effect (utils/restDays.ts).
  const { data: restScheduleData, refetch: refetchRestSchedule } = useCustom<RestDayScheduleRow[]>({
    url: `${API_URL}/rest-day-history/schedule`,
    method: 'get',
    config: { query: { from: monthStartKey, to: monthEndKey } },
  });
  const restRowsByEmployee = useMemo(() => groupRestRowsByEmployee(restScheduleData?.data), [restScheduleData?.data]);
  const restDaysFor = (emp: Employee, dateKey: string) => restDaysOn(restRowsByEmployee.get(emp._id), emp.defaultRestDay, dateKey);
  // The day a change takes effect this month, marked on that cell.
  const restChangeByEmpDate = useMemo(() => {
    const map: Record<string, RestDayScheduleRow> = {};
    for (const row of restScheduleData?.data ?? []) {
      if (row.effectiveDate < monthStartKey || row.effectiveDate > monthEndKey) continue;
      const key = `${row.employee}_${row.effectiveDate}`;
      if (!map[key] || map[key].createdAt < row.createdAt) map[key] = row;
    }
    return map;
  }, [restScheduleData?.data, monthStartKey, monthEndKey]);

  // So a day marked "ມາແທນ" from ປະຫວັດການສະແກນ (or from this page's own modal)
  // shows up here too, instead of just reverting to blank once its queued
  // Shift is gone. Only those rows — the whole month's records used to be
  // fetched for this and were cut off at 5000.
  const { data: attendanceDailyData } = useList<AttendanceDaily>({
    resource: 'attendance-daily',
    filters: [
      { field: 'date', operator: 'gte', value: monthStartKey },
      { field: 'date', operator: 'lte', value: monthEndKey },
      { field: 'status', operator: 'eq', value: 'substituted' },
    ],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE * 31 },
  });
  const substitutedByEmpDate = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const d of attendanceDailyData?.data ?? []) {
      if (!d.employee || d.status !== 'substituted') continue;
      map[`${idOf(typeof d.employee === 'object' ? d.employee._id : d.employee)}_${d.date}`] = true;
    }
    return map;
  }, [attendanceDailyData?.data]);

  // A position's restrictedRestDays exists to stop a discretionary rest-day
  // swap away from a day that needs staffing — it isn't meant to also block
  // marking a date "rest" when the employee is already out on approved leave
  // that day regardless (nothing about the restriction changes the fact that
  // they're not coming in). Only leaves overlapping this month — fetching
  // every leave ever filed would silently lose the newest ones once there
  // were more than the page size.
  const { data: approvedLeavesData } = useList<Leave>({
    resource: 'leaves',
    filters: [
      { field: 'status', operator: 'eq', value: 'approved' },
      { field: 'from', operator: 'eq', value: monthStartKey },
      { field: 'to', operator: 'eq', value: monthEndKey },
    ],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE * 31, mode: 'server' },
  });
  // Each leave day as ປ / ລາ / ພັກ (leaveDayIndex) — a leave's free days
  // read ປ here, as on ສະຫຼຸບມື້ເຮັດວຽກ.
  const leaveDays = useMemo(() => leaveDayIndex(approvedLeavesData?.data ?? []), [approvedLeavesData?.data]);
  const leaveDayOf = (employeeId: string, dateKey: string) => leaveDays.get(`${employeeId}_${dateKey}`);
  const hasApprovedLeaveOn = (employeeId: string, dateKey: string) => leaveDays.has(`${employeeId}_${dateKey}`);

  // ຍ້າຍກະລ່ວງໜ້າ — a standing change to one employee's own default shift,
  // scheduled ahead (see ScheduledShiftChange/scheduledShiftChange.js). Fetched
  // unfiltered like the position-swap schedule list (useCustom, not useList —
  // this route returns a plain array, not a paginated X-Total-Count response).
  const { data: shiftChangesData, refetch: refetchShiftChanges } = useCustom<ScheduledShiftChange[]>({
    url: `${API_URL}/scheduled-shift-changes`,
    method: 'get',
    queryOptions: { enabled: isManager },
  });
  const pendingShiftChangeByEmpDate = useMemo(() => {
    const map: Record<string, ScheduledShiftChange> = {};
    for (const c of shiftChangesData?.data ?? []) {
      if (c.status !== 'pending') continue;
      map[`${idOf(c.employee)}_${c.effectiveDate}`] = c;
    }
    return map;
  }, [shiftChangesData?.data]);

  // ສະຫຼັບຕຳແໜ່ງ — a pending ScheduledPositionSwap doesn't touch anyone's
  // position/shift until its own effectiveDate arrives (see positionSwap.js),
  // so there's nothing in Employee/Shift data to reflect yet. This is purely
  // a heads-up overlay on the day it WILL happen, not a preview of the result
  // — the cell underneath keeps showing today's real, unchanged schedule.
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

  const [editing, setEditing] = useState<{ employee: Employee; dateKey: string } | null>(null);
  const editingOverride = editing ? overrideByEmpDate[`${editing.employee._id}_${editing.dateKey}`] : undefined;
  const editingIsSubstituted = editing ? !!substitutedByEmpDate[`${editing.employee._id}_${editing.dateKey}`] : false;
  const editingLeaveDay = editing ? leaveDayOf(editing.employee._id, editing.dateKey) : undefined;
  const editingCell = editing
    ? computeCell(
        restDaysFor(editing.employee, editing.dateKey),
        editing.dateKey,
        editingOverride,
        editingIsSubstituted,
        editingLeaveDay,
        regularTimeOn(editing.employee, editing.dateKey)
      )
    : null;
  const editingPendingShiftChange = editing ? pendingShiftChangeByEmpDate[`${editing.employee._id}_${editing.dateKey}`] : undefined;

  const [timeForm] = Form.useForm();
  useEffect(() => {
    if (!editing || !editingCell) return;
    timeForm.setFieldsValue({
      time: editingCell.kind === 'work' ? [dayjs(editingCell.start, 'HH:mm'), dayjs(editingCell.end, 'HH:mm')] : undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const { mutate: createShift, mutateAsync: createShiftAsync, isLoading: creating } = useCreate();
  const { mutate: updateShift, mutateAsync: updateShiftAsync, isLoading: updating } = useUpdate();
  const { mutate: deleteShift, mutateAsync: deleteShiftAsync, isLoading: deleting } = useDelete();
  const invalidate = useInvalidate();
  const { open: notify } = useNotification();

  const [choice, setChoice] = useState<'rest' | 'time' | 'cover' | 'editCover' | 'substitute' | 'shiftChange' | null>(null);
  // ພັກສະເພາະອາທິດ: the recurring rest day picked to be worked instead, or
  // 'none' (rest on both).
  const [weekSwapPick, setWeekSwapPick] = useState<string>();
  const [weekSwapSaving, setWeekSwapSaving] = useState(false);
  const saving = creating || updating || deleting || weekSwapSaving;
  useEffect(() => {
    setChoice(null);
    setWeekSwapPick(undefined);
  }, [editing?.employee._id, editing?.dateKey]);

  const closeModal = () => {
    setEditing(null);
    setChoice(null);
  };
  const onSaved = (message = 'ບັນທຶກສຳເລັດ') => {
    notify?.({ type: 'success', message });
    closeModal();
  };

  const personLabel = (emp?: Employee) => `${emp?.employeeCode ?? ''} ${emp?.firstName ?? ''} ${emp?.lastName ?? ''}`.trim();
  const shortDate = (dateKey: string) => dayjs(dateKey).format('DD/MM/YYYY');

  // ຍ້າຍກະລ່ວງໜ້າ — opened from the 4th cell-menu option. The clicked cell's
  // own date doubles as the effective date by default (editable, in case the
  // wrong day was clicked), so there's no separate "which day" step.
  const [shiftChangeDate, setShiftChangeDate] = useState<Dayjs | null>(null);
  const [shiftChangeCategory, setShiftChangeCategory] = useState<string | undefined>(undefined);
  const [creatingNewCategory, setCreatingNewCategory] = useState(false);
  const [schedulingShiftChange, setSchedulingShiftChange] = useState(false);

  const openShiftChange = () => {
    if (!editing) return;
    setChoice('shiftChange');
    setShiftChangeDate(dayjs(editing.dateKey));
    setShiftChangeCategory(undefined);
    setCreatingNewCategory(false);
  };

  const submitShiftChange = async () => {
    if (!editing || !shiftChangeCategory || !shiftChangeDate) return;
    setSchedulingShiftChange(true);
    try {
      await scheduleShiftChange(editing.employee._id, shiftChangeCategory, shiftChangeDate.format('YYYY-MM-DD'));
      notify?.({ type: 'success', message: `ຕັ້ງການຍ້າຍກະລ່ວງໜ້າແລ້ວ — ມີຜົນວັນທີ ${shiftChangeDate.format('DD/MM/YYYY')}` });
      closeModal();
      invalidate({ resource: 'shifts', invalidates: ['list'] });
      refetchShiftChanges();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ດໍາເນີນການບໍ່ສຳເລັດ' });
    } finally {
      setSchedulingShiftChange(false);
    }
  };

  const cancelShiftChange = async (id: string) => {
    try {
      await cancelScheduledShiftChange(id);
      notify?.({ type: 'success', message: 'ຍົກເລີກການຍ້າຍກະລ່ວງໜ້າແລ້ວ' });
      closeModal();
      invalidate({ resource: 'shifts', invalidates: ['list'] });
      refetchShiftChanges();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ຍົກເລີກບໍ່ສຳເລັດ' });
    }
  };

  // A rest day can be silently moved to a fallback weekday by the server when
  // the position forbids the picked one — say so, instead of reporting the
  // original date as if it were saved as-is.
  const upsertOverride = (values: Record<string, unknown>, successMessage: string) => {
    const onDone = (res: { data?: unknown }) => {
      const savedDate = (res?.data as { date?: string } | undefined)?.date;
      const requestedDate = values.date as string | undefined;
      const moved = !!savedDate && !!requestedDate && savedDate !== requestedDate;
      onSaved(moved ? `${successMessage} — ລະບົບເລື່ອນໄປວັນ ${shortDate(savedDate!)} ເນື່ອງຈາກຂໍ້ຈຳກັດວັນພັກຂອງຕຳແໜ່ງ` : successMessage);
    };
    if (editingOverride) {
      updateShift({ resource: 'shifts', id: editingOverride._id, values }, { onSuccess: onDone });
    } else {
      createShift({ resource: 'shifts', values }, { onSuccess: onDone });
    }
  };

  const editingCovered =
    editingOverride && typeof editingOverride.coveringFor === 'object' && editingOverride.coveringFor ? editingOverride.coveringFor : undefined;

  const restrictedDaysForEditing = effectiveRestrictedRestDays(editing?.employee);
  const isEditingDateRestDayBlocked =
    !!editing &&
    restrictedDaysForEditing.includes(dayjs(editing.dateKey).day()) &&
    !hasApprovedLeaveOn(editing.employee._id, editing.dateKey);

  // ພັກສະເພາະອາທິດ — asked when a work day is set as ພັກ: that week's
  // recurring rest days still to be had (no row of their own that day, no leave,
  // employed, a regular time to work) may be worked instead. The week is read
  // for this one person on its own: it may reach into the month before or after.
  const dayLabel = (dateKey: string) => `${WEEKDAY_OPTIONS[dayjs(dateKey).day()].label} ${shortDate(dateKey)}`;
  const weekSwapAsked = !!editing && choice === 'rest' && editingCell?.kind === 'work' && !editingCovered;
  const weekStartKey = editing ? mondayOf(editing.dateKey) : undefined;
  const weekEndKey = weekStartKey ? dayjs(weekStartKey).add(6, 'day').format('YYYY-MM-DD') : undefined;
  // Also read for ຄືນຄ່າປົກກະຕິ on a row of a swap, to find its other day.
  const weekShiftsWanted = weekSwapAsked || isWeekSwapNote(editingOverride?.note);
  const { data: weekShiftsData, isFetching: weekShiftsLoading } = useList<Shift>({
    resource: 'shifts',
    filters: [
      { field: 'employee', operator: 'eq', value: editing?.employee._id },
      { field: 'date', operator: 'gte', value: weekStartKey },
      { field: 'date', operator: 'lte', value: weekEndKey },
    ],
    pagination: { pageSize: 100 },
    queryOptions: { enabled: weekShiftsWanted },
  });
  const { data: weekRestData, isFetching: weekRestLoading } = useCustom<RestDayScheduleRow[]>({
    url: `${API_URL}/rest-day-history/schedule`,
    method: 'get',
    config: { query: { from: weekStartKey, to: weekEndKey } },
    queryOptions: { enabled: weekSwapAsked },
  });
  const { data: weekLeavesData, isFetching: weekLeavesLoading } = useList<Leave>({
    resource: 'leaves',
    filters: [
      { field: 'status', operator: 'eq', value: 'approved' },
      { field: 'employee', operator: 'eq', value: editing?.employee._id },
      { field: 'from', operator: 'eq', value: weekStartKey },
      { field: 'to', operator: 'eq', value: weekEndKey },
    ],
    pagination: { pageSize: 50, mode: 'server' },
    queryOptions: { enabled: weekSwapAsked },
  });
  const weekSwapLoading = weekSwapAsked && (weekShiftsLoading || weekRestLoading || weekLeavesLoading);
  const weekSwapCandidates: { dateKey: string; start: string; end: string }[] = [];
  if (weekSwapAsked && editing && weekStartKey) {
    const emp = editing.employee;
    const restRows = groupRestRowsByEmployee(weekRestData?.data).get(emp._id);
    const weekLeaves = leaveDayIndex(weekLeavesData?.data ?? []);
    const hiredOn = emp.hireDate ? dayjs(emp.hireDate).format('YYYY-MM-DD') : undefined;
    const leftOn = emp.terminationDate ? dayjs(emp.terminationDate).format('YYYY-MM-DD') : undefined;
    for (let i = 0; i < 7; i++) {
      const dateKey = dayjs(weekStartKey).add(i, 'day').format('YYYY-MM-DD');
      if (dateKey === editing.dateKey) continue;
      if ((hiredOn && dateKey < hiredOn) || (leftOn && dateKey > leftOn)) continue;
      if (!restDaysOn(restRows, emp.defaultRestDay, dateKey).includes(dayjs(dateKey).day())) continue;
      if ((weekShiftsData?.data ?? []).some((sh) => sh.date === dateKey && sh.status !== 'cancelled')) continue;
      if (weekLeaves.has(`${emp._id}_${dateKey}`) || substitutedByEmpDate[`${emp._id}_${dateKey}`]) continue;
      const time = regularTimeOn(emp, dateKey);
      if (!time) continue;
      weekSwapCandidates.push({ dateKey, start: time.start, end: time.end });
    }
  }
  const weekSwapAnswered = weekSwapPick === 'none' || weekSwapCandidates.some((c) => c.dateKey === weekSwapPick);
  // The other day of the swap the row being edited belongs to, if it's one.
  const weekSwapPair =
    editing && editingOverride && isWeekSwapNote(editingOverride.note)
      ? (weekShiftsData?.data ?? []).find(
          (sh) =>
            sh._id !== editingOverride._id &&
            sh.date === weekSwapOtherDay(editingOverride.note) &&
            weekSwapOtherDay(sh.note) === editingOverride.date &&
            (editingOverride.status === 'rest' ? sh.status === 'scheduled' && sh.note?.startsWith(WEEK_SWAP_WORK_NOTE) : sh.status === 'rest' && sh.note?.startsWith(WEEK_SWAP_REST_NOTE))
        )
      : undefined;

  const handleSetRest = async () => {
    if (!editing) return;
    const emp = editing.employee;
    const restMessage = `ຕັ້ງ ${personLabel(emp)} ເປັນວັນພັກ ວັນທີ ${shortDate(editing.dateKey)}`;
    const cancelDay = weekSwapCandidates.find((c) => c.dateKey === weekSwapPick);
    if (!cancelDay) {
      // A row that was one side of a swap stops saying so.
      upsertOverride(
        { employee: emp._id, date: editing.dateKey, status: 'rest', ...(isWeekSwapNote(editingOverride?.note) ? { note: '' } : {}) },
        restMessage
      );
      return;
    }
    setWeekSwapSaving(true);
    let restDate: string | undefined;
    try {
      const restValues = { employee: emp._id, date: editing.dateKey, status: 'rest', note: `${WEEK_SWAP_REST_NOTE} ${dayLabel(cancelDay.dateKey)}` };
      // Two saves in a row: only the second reloads the grid — a reload after
      // the first would still be on its way when the second is done, and the
      // second's would wait for it, showing the grid without the second.
      const res = editingOverride
        ? await updateShiftAsync({ resource: 'shifts', id: editingOverride._id, values: restValues, successNotification: false, invalidates: [] })
        : await createShiftAsync({ resource: 'shifts', values: restValues, successNotification: false, invalidates: [] });
      restDate = (res?.data as { date?: string } | undefined)?.date ?? editing.dateKey;
      await createShiftAsync({
        resource: 'shifts',
        values: {
          employee: emp._id,
          position: idOf(emp.position),
          date: cancelDay.dateKey,
          status: 'scheduled',
          startTime: cancelDay.start,
          endTime: cancelDay.end,
          note: `${WEEK_SWAP_WORK_NOTE} — ພັກ ${dayLabel(restDate)} ແທນ`,
        },
        successNotification: false,
      });
      onSaved(
        `${restMessage}${restDate !== editing.dateKey ? ` (ລະບົບເລື່ອນໄປ ${shortDate(restDate)} ເນື່ອງຈາກຂໍ້ຈຳກັດວັນພັກຂອງຕຳແໜ່ງ)` : ''} — ` +
          `ຍົກເລີກວັນພັກປະຈຳ ${dayLabel(cancelDay.dateKey)} (ມາເຮັດວຽກ ${cancelDay.start}-${cancelDay.end}) · ວັນພັກປະຈຳຍັງເປັນ ${restDaysLabel(restDaysFor(emp, editing.dateKey))} ຄືເກົ່າ`
      );
    } catch {
      // The failed save has shown its own error. The ພັກ in, its other day not:
      // say what's left to do.
      if (restDate) {
        invalidate({ resource: 'shifts', invalidates: ['list'] });
        notify?.({
          type: 'error',
          message: `ຕັ້ງວັນພັກ ${shortDate(restDate)} ແລ້ວ ແຕ່ຍົກເລີກວັນພັກປະຈຳ ${dayLabel(cancelDay.dateKey)} ບໍ່ສຳເລັດ — ກະລຸນາກຳນົດເວລາພິເສດໃຫ້ມື້ນັ້ນເອງ`,
        });
        closeModal();
      }
    } finally {
      setWeekSwapSaving(false);
    }
  };

  const handleSaveTime = () => {
    if (!editing) return;
    const time = timeForm.getFieldValue('time') as [Dayjs, Dayjs] | undefined;
    if (!time) return;
    const startTime = time[0].format('HH:mm');
    const endTime = time[1].format('HH:mm');
    upsertOverride(
      {
        employee: editing.employee._id,
        position: idOf(editing.employee.position),
        date: editing.dateKey,
        status: 'scheduled',
        startTime,
        endTime,
      },
      `ກຳນົດເວລາພິເສດ ${startTime}-${endTime} ໃຫ້ ${personLabel(editing.employee)} ວັນທີ ${shortDate(editing.dateKey)}`
    );
  };

  // ເຮັດແທນຄົນອື່ນ — the editing employee is the one actually working; the picked
  // person is the one being covered. Position comes from the covered person,
  // since that's the job being done.
  const [coverForm] = Form.useForm();
  const [coverDept, setCoverDept] = useState<string>();
  const [coverPos, setCoverPos] = useState<string>();
  const coverDeptOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of allEmployees) {
      if (e.department && typeof e.department === 'object') map.set(e.department._id, e.department.name);
    }
    return Array.from(map, ([value, label]) => ({ value, label }));
  }, [allEmployees]);
  const coverPosOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of allEmployees) {
      if (coverDept && idOf(e.department) !== coverDept) continue;
      if (e.position && typeof e.position === 'object') map.set(e.position._id, e.position.name);
    }
    return Array.from(map, ([value, label]) => ({ value, label }));
  }, [allEmployees, coverDept]);
  const coverTargetOptions = useMemo(
    () =>
      allEmployees
        .filter((e) => e._id !== editing?.employee._id)
        .filter((e) => (!coverDept || idOf(e.department) === coverDept) && (!coverPos || idOf(e.position) === coverPos))
        .map((e) => ({ value: e._id, label: `${e.employeeCode ?? ''} ${e.firstName ?? ''} ${e.lastName ?? ''}`.trim() })),
    [allEmployees, coverDept, coverPos, editing]
  );

  const handleCover = (values: { coveredEmployee: string; time: [Dayjs, Dayjs] }) => {
    if (!editing) return;
    const covered = allEmployees.find((e) => e._id === values.coveredEmployee);
    const coveredPositionId = idOf(covered?.position);
    if (!coveredPositionId) {
      notify?.({ type: 'error', message: 'ຜູ້ຖືກແທນຍັງບໍ່ມີຕຳແໜ່ງ ກະລຸນາຕັ້ງຕຳແໜ່ງໃຫ້ກ່ອນ' });
      return;
    }
    createShift(
      {
        resource: 'shifts',
        values: {
          employee: editing.employee._id,
          coveringFor: values.coveredEmployee,
          position: coveredPositionId,
          date: editing.dateKey,
          startTime: values.time[0].format('HH:mm'),
          endTime: values.time[1].format('HH:mm'),
          status: 'scheduled',
        },
      },
      {
        onSuccess: () => {
          coverForm.resetFields();
          setCoverDept(undefined);
          setCoverPos(undefined);
          onSaved(
            `ບັນທຶກແລ້ວ: ${personLabel(editing.employee)} ໄປເຮັດແທນ ${personLabel(covered)} ວັນ${shortDate(editing.dateKey)} ເວລາ ${values.time[0].format('HH:mm')}-${values.time[1].format('HH:mm')}`
          );
        },
      }
    );
  };

  // The covered person's own time for that day — their queued time if they have
  // one, otherwise their default shift — so the cover form starts from a real
  // schedule instead of an empty picker. A cover they're doing themselves isn't
  // their own time: whoever covers them takes the shift they left behind.
  const defaultTimeFor = (emp: Employee, dateKey: string): [Dayjs, Dayjs] | undefined => {
    const queued = overrideByEmpDate[`${emp._id}_${dateKey}`];
    if (queued?.status === 'scheduled' && !queued.coveringFor && queued.startTime && queued.endTime) {
      return [dayjs(`${dateKey}T${queued.startTime}`), dayjs(`${dateKey}T${queued.endTime}`)];
    }
    const regular = regularTimeOn(emp, dateKey);
    return regular ? [dayjs(`${dateKey}T${regular.start}`), dayjs(`${dateKey}T${regular.end}`)] : undefined;
  };

  const fillCoverTime = (coveredId: string) => {
    if (!editing) return;
    const covered = allEmployees.find((e) => e._id === coveredId);
    const time = covered ? defaultTimeFor(covered, editing.dateKey) : undefined;
    if (time) coverForm.setFieldValue('time', time);
  };

  const [editCoverForm] = Form.useForm();
  useEffect(() => {
    if (choice === 'editCover' && editingOverride?.startTime && editingOverride?.endTime && editing) {
      editCoverForm.setFieldsValue({
        time: [dayjs(`${editing.dateKey}T${editingOverride.startTime}`), dayjs(`${editing.dateKey}T${editingOverride.endTime}`)],
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice]);

  const handleEditCover = (values: { time: [Dayjs, Dayjs] }) => {
    if (!editingOverride || !editing) return;
    const startTime = values.time[0].format('HH:mm');
    const endTime = values.time[1].format('HH:mm');
    updateShift(
      { resource: 'shifts', id: editingOverride._id, values: { startTime, endTime } },
      {
        onSuccess: () =>
          onSaved(`ແກ້ໄຂເວລາໄປເຮັດແທນ ${startTime}-${endTime} ໃຫ້ ${personLabel(editing.employee)} ວັນທີ ${shortDate(editing.dateKey)} ແລ້ວ`),
      }
    );
  };

  const handleRevert = async () => {
    if (!editingOverride || !editing) return;
    const pair = weekSwapPair;
    if (!pair) {
      deleteShift(
        { resource: 'shifts', id: editingOverride._id },
        { onSuccess: () => onSaved(`ຄືນຄ່າປົກກະຕິແລ້ວ ${personLabel(editing.employee)} ວັນທີ ${shortDate(editing.dateKey)}`) }
      );
      return;
    }
    // ພັກສະເພາະອາທິດ: both days go back — the ພັກ and the recurring rest day
    // that was worked for it.
    setWeekSwapSaving(true);
    try {
      // Only the second reloads the grid (as in handleSetRest).
      await deleteShiftAsync({ resource: 'shifts', id: editingOverride._id, successNotification: false, invalidates: [] });
      await deleteShiftAsync({ resource: 'shifts', id: pair._id, successNotification: false });
      onSaved(
        `ຄືນຄ່າປົກກະຕິແລ້ວ ${personLabel(editing.employee)} ວັນທີ ${shortDate(editing.dateKey)} ແລະ ${shortDate(pair.date)} — ` +
          `${dayLabel(editingOverride.status === 'rest' ? pair.date : editing.dateKey)} ກັບເປັນວັນພັກປະຈຳຄືເກົ່າ`
      );
    } catch {
      // The failed delete has shown its own error; the first may be gone.
      invalidate({ resource: 'shifts', invalidates: ['list'] });
    } finally {
      setWeekSwapSaving(false);
    }
  };

  // Only offered to people under the ມາບໍ່ປົກກະຕິ rule (see ຕັ້ງຄ່າມາບໍ່ປົກກະຕິ —
  // flagged employees/positions, and anyone with no regular shift) — someone
  // else covers the shift instead, so this employee never scans. Triggered
  // here on the schedule since that's where a queued shift already is; the
  // result then just shows up on ປະຫວັດການສະແກນ (attendance) as usual.
  const canSubstitute = !!editing && followsIrregularRule(editing.employee);
  const [submittingSubstitute, setSubmittingSubstitute] = useState(false);

  const handleSubstitute = async () => {
    if (!editing) return;
    setSubmittingSubstitute(true);
    try {
      await axiosInstance.post(`${API_URL}/attendance/mark-substituted`, {
        employeeId: editing.employee._id,
        date: editing.dateKey,
      });
      invalidate({ resource: 'shifts', invalidates: ['list'] });
      invalidate({ resource: 'attendance-daily', invalidates: ['list'] });
      onSaved(`ໝາຍວ່າມີຄົນມາແທນ ${personLabel(editing.employee)} ວັນທີ ${shortDate(editing.dateKey)} ແລ້ວ`);
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ບັນທຶກບໍ່ສຳເລັດ' });
    } finally {
      setSubmittingSubstitute(false);
    }
  };

  // Reverts back to blank — there's no raw scan to recompute from, unlike a
  // manual-fix correction, so this is a straight delete rather than a re-derive.
  const handleCancelSubstitute = async () => {
    if (!editing) return;
    setSubmittingSubstitute(true);
    try {
      await axiosInstance.post(`${API_URL}/attendance/cancel-substituted`, {
        employeeId: editing.employee._id,
        date: editing.dateKey,
      });
      invalidate({ resource: 'attendance-daily', invalidates: ['list'] });
      onSaved();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ຍົກເລີກບໍ່ສຳເລັດ' });
    } finally {
      setSubmittingSubstitute(false);
    }
  };

  const dayCell = (emp: Employee, dateKey: string) => {
    const override = overrideByEmpDate[`${emp._id}_${dateKey}`];
    const isSubstituted = !!substitutedByEmpDate[`${emp._id}_${dateKey}`];
    const cell = computeCell(restDaysFor(emp, dateKey), dateKey, override, isSubstituted, leaveDayOf(emp._id, dateKey), regularTimeOn(emp, dateKey));
    const isOverride = (cell.kind === 'rest' || cell.kind === 'work') && cell.isOverride;
    // Auto-created by a position swap (see positionSwap.js) — an
    // admin editing this by hand could put the employee back on a
    // shift the swap-day logic deliberately left them without,
    // undermining the whole reason it exists. Locked, same as a
    // read-only cell for a non-manager.
    const isLocked = cell.kind === 'swapped';
    const clickable = isManager && !isLocked;
    // Heads-up only — the cell's own content above is untouched,
    // since nothing actually changes until effectiveDate arrives.
    const pendingSwapWith = pendingSwapByPositionDate[`${idOf(emp.position)}_${dateKey}`];
    const restChange = restChangeByEmpDate[`${emp._id}_${dateKey}`];
    const coveringFor = cell.kind === 'work' ? cell.coveringFor : undefined;
    const coverDetail =
      cell.kind === 'work' && cell.coveringFor
        ? `ໄປເຮັດແທນ ${personLabel(cell.coveringFor)} (${typeof cell.coveringFor.department === 'object' ? cell.coveringFor.department?.name ?? '-' : '-'} / ${typeof cell.coveringFor.position === 'object' ? cell.coveringFor.position?.name ?? '-' : '-'}) — ${cell.start}-${cell.end}`
        : undefined;
    const coveredBy = coveredByEmpDate[`${emp._id}_${dateKey}`] ?? [];
    // Both at once when someone's covering a person and being covered themselves.
    const coverLines = [
      ...(coverDetail ? [coverDetail] : []),
      ...coveredBy.map((s) => `ມີຄົນມາແທນ: ${personLabel(s.employee as Employee)} — ${s.startTime}-${s.endTime}`),
    ];
    const body = (
      <div
        onClick={() => {
          if (clickable) setEditing({ employee: emp, dateKey });
        }}
        title={
          isLocked
            ? 'ສ້າງໂດຍລະບົບຕອນສະຫຼັບຕຳແໜ່ງ — ແກ້ໄຂຢູ່ນີ້ບໍ່ໄດ້'
            : coverLines.length
              ? undefined
              : pendingSwapWith
                ? `ມື້ສະຫຼັບຕຳແໜ່ງ — ຈະສະຫຼັບກັບ "${pendingSwapWith}" ມື້ນີ້`
                : restChange
                  ? `ວັນພັກປະຈຳເປັນ ${restDaysLabel(restChange.newRestDay)} ແຕ່ມື້ນີ້${restChange.effectiveDate > todayKey ? ' (ລໍຖ້າມີຜົນ)' : ''}`
                  : undefined
        }
        style={{
          ...CELL_STYLE[cell.kind],
          // A rest day / holiday inside a leave isn't a leave day — it looks like one.
          ...(cell.kind === 'leave' && cell.info?.look === 'rest' ? CELL_STYLE.rest : undefined),
          borderLeft: isOverride ? '3px solid #d46b08' : CELL_STYLE[cell.kind].borderLeft,
          outline: pendingSwapWith ? '2px dashed #9254de' : undefined,
          outlineOffset: pendingSwapWith ? -2 : undefined,
          cursor: clickable ? 'pointer' : 'default',
          minHeight: 40,
          padding: '4px 6px',
          textAlign: 'center',
          fontSize: 11,
          lineHeight: 1.3,
          borderRadius: 2,
        }}
      >
        {cell.kind === 'unset' && <span style={{ color: '#bfbfbf' }}>-</span>}
        {cell.kind === 'rest' && (
          <span style={{ color: '#722ed1' }} title={cell.holidayName}>
            {cell.isHoliday ? 'ຮ້ານປິດ' : 'ພັກ'}
          </span>
        )}
        {cell.kind === 'work' && (
          <>
            {cell.start}
            <br />
            {cell.end}
            {coveringFor && <div style={{ fontSize: 9, color: '#08979c', fontWeight: 600 }}>ໄປແທນ</div>}
          </>
        )}
        {cell.kind === 'substituted' && <span style={{ color: '#08979c' }}>ມາແທນ</span>}
        {cell.kind === 'leave' && <LeaveDayText info={cell.info} />}
        {cell.kind === 'swapped' && <span style={{ color: '#c41d7f' }}>ສະຫຼັບກະ</span>}
        {pendingSwapWith && (
          <div style={{ fontSize: 9, color: '#9254de', fontWeight: 600 }}>ສະຫຼັບ</div>
        )}
        {restChange && <div style={{ fontSize: 9, color: '#722ed1', fontWeight: 600 }}>ປ່ຽນວັນພັກ</div>}
        {coveredBy.length > 0 && (
          <div style={{ fontSize: 12, color: '#08979c', lineHeight: 1 }}>
            <UserSwitchOutlined aria-label="ມີຄົນມາແທນ" />
          </div>
        )}
      </div>
    );
    return coverLines.length && !isLocked ? (
      <Tooltip
        title={coverLines.map((line) => (
          <div key={line}>{line}</div>
        ))}
      >
        {body}
      </Tooltip>
    ) : (
      body
    );
  };

  const { ref: toolbarRef, stackTop, offsetHeader } = useTableStickyOffset();


  // Thousands of cells, and this page's dialogs keep their state here: without
  // this, opening one or picking in it draws them all again. Lists what the
  // cells show; what they call on a click reads nothing else from the page.
  // (Moving rest days lives on ການເຮັດແທນ — ລາຍລະອຽດ, weekly, since 15/11/2026.)
  const scheduleTable = useMemo(
    () => (
      <Table
        dataSource={employees}
        rowKey="_id"
        loading={employeesLoading || shiftsLoading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        sticky={{ offsetHeader }}
        size="small"
      >
        <Table.Column title="ລະຫັດ" fixed="left" width={90} dataIndex="employeeCode" />
        <Table.Column
          title="ໂມງວຽກ"
          fixed="left"
          width={110}
          render={(_, emp: Employee) => {
            const defaultTime = resolveDefaultTime(emp);
            return (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {defaultTime ? `${defaultTime.start}-${defaultTime.end}` : 'ຍັງບໍ່ຕັ້ງ'}
              </Typography.Text>
            );
          }}
        />
        <Table.Column
          title="ພະແນກ"
          fixed="left"
          width={110}
          render={(_, emp: Employee) => (typeof emp.department === 'object' ? emp.department?.name : undefined) || '-'}
        />
        <Table.Column
          title="ຕຳແໜ່ງ"
          fixed="left"
          width={130}
          render={(_, emp: Employee) => (typeof emp.position === 'object' ? emp.position?.name : undefined) || '-'}
        />
        <Table.Column
          title="ຊື່ພະນັກງານ"
          fixed="left"
          width={165}
          render={(_, emp: Employee) => (
            <Space size={4}>
              <span>
                {emp.firstName} {emp.lastName}
              </span>
            </Space>
          )}
        />
        {days.map((day) => {
          const dateKey = day.format('YYYY-MM-DD');
          return (
            <Table.Column
              key={dateKey}
              title={
                <div style={{ textAlign: 'center' }}>
                  <div>{day.format('D')}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {day.format('ddd')}
                  </Typography.Text>
                </div>
              }
              width={72}
              render={(_, emp: Employee) => dayCell(emp, dateKey)}
            />
          );
        })}
      </Table>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      employees,
      employeesLoading,
      shiftsLoading,
      offsetHeader,
      days,
      isManager,
      todayKey,
      overrideByEmpDate,
      substitutedByEmpDate,
      leaveDays,
      shiftLogsByEmployee,
      restRowsByEmployee,
      restChangeByEmpDate,
      pendingSwapByPositionDate,
      coveredByEmpDate,
    ]
  );

  return (
    <>
      <div ref={toolbarRef} style={{ position: 'sticky', top: stackTop, zIndex: 9, background: 'var(--app-surface-bg)', paddingBottom: 16 }}>
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space>
            <Button icon={<LeftOutlined />} onClick={() => setMonthStart(monthStart.subtract(1, 'month'))} />
            <Typography.Text strong>{monthStart.format('MMMM YYYY')}</Typography.Text>
            <Button icon={<RightOutlined />} onClick={() => setMonthStart(dayjs().startOf('month'))}>
              ເດືອນນີ້
            </Button>
            <Button icon={<RightOutlined />} onClick={() => setMonthStart(monthStart.add(1, 'month'))} />
          </Space>
          <Space wrap>
            <Input.Search
              placeholder="ຄົ້ນຫາລະຫັດ ຫຼື ຊື່ພະນັກງານ"
              allowClear
              style={{ width: 220 }}
              prefix={<SearchOutlined />}
              onSearch={(v) => setSearch(v)}
              onChange={(e) => !e.target.value && setSearch('')}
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
            <Select
              {...shiftCategorySelect}
              placeholder="ກອງຕາມໝວດໝູ່ກະ"
              allowClear
              style={{ width: 200 }}
              value={shiftCategoryFilter}
              onChange={(v: any) => setShiftCategoryFilter(v)}
            />
          </Space>
          <Space size={16} wrap>
            <Space size={6}>
              <span style={{ width: 14, height: 14, background: '#f9f0ff', display: 'inline-block', borderRadius: 2 }} />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                ວັນພັກ
              </Typography.Text>
            </Space>
            <Space size={6}>
              <span style={{ width: 14, height: 14, borderLeft: '3px solid #d46b08', display: 'inline-block' }} />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                ແກ້ໄຂພິເສດ (ບໍ່ຄືປົກກະຕິ)
              </Typography.Text>
            </Space>
            <Space size={6}>
              <span
                style={{ width: 14, height: 14, background: 'var(--app-surface-bg)', border: '1px dashed #d9d9d9', display: 'inline-block' }}
              />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                ຍັງບໍ່ຕັ້ງຄ່າປົກກະຕິ
              </Typography.Text>
            </Space>
            <Space size={6}>
              <span style={{ width: 14, height: 14, background: '#e6fffb', display: 'inline-block', borderRadius: 2 }} />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                ມາແທນ
              </Typography.Text>
            </Space>
            <Space size={6}>
              <UserSwitchOutlined style={{ fontSize: 14, color: '#08979c' }} />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                ມີຄົນມາແທນ (ຊີ້ເພື່ອເບິ່ງວ່າແມ່ນໃຜ)
              </Typography.Text>
            </Space>
          </Space>
        </Space>
      </div>

      {scheduleTable}

      <Modal
        title={editing ? `${editing.employee.firstName} ${editing.employee.lastName} — ${dayjs(editing.dateKey).format('DD MMMM YYYY')}` : ''}
        open={!!editing}
        onCancel={closeModal}
        footer={null}
        destroyOnClose
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            {editingCell?.kind === 'rest' &&
              `ປັດຈຸບັນ: ${editingCell.isHoliday ? `ຮ້ານປິດ (${editingCell.holidayName})` : 'ພັກ'}${editingCell.isOverride ? ' (ແກ້ໄຂພິເສດ)' : ' (ຄ່າປົກກະຕິ)'}`}
            {editingCell?.kind === 'work' &&
              `ປັດຈຸບັນ: ${editingCell.start}-${editingCell.end}${editingCell.isOverride ? ' (ແກ້ໄຂພິເສດ)' : ' (ຄ່າປົກກະຕິ)'}`}
            {editingCell?.kind === 'unset' && 'ປັດຈຸບັນ: ຍັງບໍ່ໄດ້ຕັ້ງຄ່າ'}
            {editingCell?.kind === 'substituted' && 'ປັດຈຸບັນ: ມີຄົນອື່ນມາແທນ'}
            {editingCell?.kind === 'leave' &&
              `ປັດຈຸບັນ: ${editingCell.info ? `${leaveDayLabel(editingCell.info)} — ${leaveDayTitle(editingCell.info)}` : 'ລາ'} (ມີໃບລາອະນຸມັດແລ້ວຄຸມມື້ນີ້)`}
            {editingCovered && `ປັດຈຸບັນ: ໄປເຮັດແທນ ${personLabel(editingCovered)} (${editingOverride?.startTime}-${editingOverride?.endTime})`}
          </Typography.Text>
          {isWeekSwapNote(editingOverride?.note) && (
            <Typography.Text className="week-rest-swap-note" style={{ color: '#722ed1' }}>
              {editingOverride?.note}
            </Typography.Text>
          )}

          {choice === null ? (
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              <ChoiceButton
                title="ຕັ້ງເປັນວັນພັກ"
                description={
                  editingCovered
                    ? 'ມື້ນີ້ມີການໄປເຮັດແທນຢູ່ ຕ້ອງຄືນຄ່າປົກກະຕິກ່ອນ'
                    : isEditingDateRestDayBlocked
                      ? 'ຕຳແໜ່ງນີ້ຫ້າມພັກມື້ນີ້'
                      : 'ຕັ້ງມື້ນີ້ເປັນວັນພັກຂອງຄົນນີ້'
                }
                disabled={!!editingCovered || isEditingDateRestDayBlocked}
                onClick={() => setChoice('rest')}
              />
              <ChoiceButton
                title="ກຳນົດເວລາພິເສດໃຫ້ຕົວເອງ"
                description={
                  editingCovered
                    ? 'ມື້ນີ້ກຳລັງໄປເຮັດແທນຄົນອື່ນຢູ່ ຕ້ອງລຶບການເຮັດແທນກ່ອນ ຈຶ່ງຈະກຳນົດເວລາເອງໄດ້'
                    : 'ຕັ້ງເວລາເຂົ້າ-ອອກສະເພາະມື້ນີ້ ແທນເວລາປົກກະຕິ'
                }
                disabled={!!editingCovered}
                onClick={() => setChoice('time')}
              />
              <ChoiceButton
                title="ຍ້າຍກະລ່ວງໜ້າ"
                description={
                  editingCovered
                    ? 'ມື້ນີ້ກຳລັງໄປເຮັດແທນຄົນອື່ນຢູ່ ຕ້ອງລຶບການເຮັດແທນກ່ອນ'
                    : editingCell?.kind === 'leave'
                      ? 'ມື້ນີ້ລາ ບໍ່ສາມາດຕັ້ງຈຸດເລີ່ມຕົ້ນກະໃໝ່ທີ່ມື້ນີ້ໄດ້'
                      : editingCell?.kind === 'substituted'
                        ? 'ມື້ນີ້ມີຄົນມາແທນ ບໍ່ສາມາດຕັ້ງຈຸດເລີ່ມຕົ້ນກະໃໝ່ທີ່ມື້ນີ້ໄດ້'
                        : editingOverride
                          ? 'ມື້ນີ້ມີຕາຕະລາງພິເສດຢູ່ແລ້ວ ຕ້ອງຄືນຄ່າປົກກະຕິກ່ອນ'
                          : 'ປ່ຽນກະປະຈຳຂອງຄົນນີ້ ໂດຍເລີ່ມນັບຈາກວັນທີ່ເລືອກເປັນຕົ້ນໄປ'
                }
                disabled={!!editingCovered || editingCell?.kind === 'leave' || editingCell?.kind === 'substituted' || !!editingOverride}
                onClick={openShiftChange}
              />
              {editingCovered ? (
                <ChoiceButton
                  title="ແກ້ໄຂເວລາໄປເຮັດແທນ"
                  description={`ປັດຈຸບັນ ${editingOverride?.startTime}-${editingOverride?.endTime} ແທນ ${personLabel(editingCovered)}`}
                  onClick={() => setChoice('editCover')}
                />
              ) : canSubstitute ? (
                <ChoiceButton
                  title={editingCell?.kind === 'substituted' ? 'ຍົກເລີກການມີຄົນມາແທນ' : 'ມີຄົນມາເຮັດແທນໃຫ້'}
                  description="ຄົນນີ້ບໍ່ໄດ້ມາເອງ ມື້ນີ້ຈະບໍ່ຖືກນັບເປັນຂາດວຽກ"
                  onClick={() => setChoice('substitute')}
                />
              ) : (
                <ChoiceButton
                  title="ໄປເຮັດແທນຄົນອື່ນ"
                  description={
                    editingOverride && !editingCovered
                      ? 'ມື້ນີ້ມີການຕັ້ງຄ່າພິເສດຢູ່ແລ້ວ ຕ້ອງຄືນຄ່າປົກກະຕິກ່ອນ ຈຶ່ງຈະໄປເຮັດແທນໄດ້'
                      : editingCovered
                        ? 'ມື້ນີ້ກຳລັງໄປເຮັດແທນຄົນອື່ນຢູ່ແລ້ວ'
                        : 'ຄົນນີ້ຈະໄປເຮັດວຽກແທນຄົນທີ່ເລືອກໃນມື້ນີ້'
                  }
                  disabled={!!editingCovered || (!!editingOverride && !editingCovered)}
                  onClick={() => setChoice('cover')}
                />
              )}
              {editingOverride && (
                <Button type="link" className="schedule-revert" onClick={handleRevert} loading={saving} style={{ paddingLeft: 0 }}>
                  {weekSwapPair ? `ຄືນຄ່າປົກກະຕິ (ທັງ ${shortDate(editing!.dateKey)} ແລະ ${shortDate(weekSwapPair.date)})` : 'ຄືນຄ່າປົກກະຕິ'}
                </Button>
              )}
              {editingPendingShiftChange && (
                <Popconfirm
                  title="ຍົກເລີກການຍ້າຍກະລ່ວງໜ້ານີ້?"
                  description="ວັນທີ່ນີ້ຈະເລີກເປັນຈຸດເລີ່ມຕົ້ນຂອງກະໃໝ່ ແລະ ກະເກົ່າຈະກັບມາເໝືອນເດີມ"
                  okText="ຍົກເລີກ"
                  cancelText="ບໍ່"
                  onConfirm={() => cancelShiftChange(editingPendingShiftChange._id)}
                >
                  <Button type="link" danger style={{ paddingLeft: 0 }}>
                    ຍົກເລີກການຍ້າຍກະລ່ວງໜ້ານີ້ (ໄປ {categoryLabel(editingPendingShiftChange.newShiftCategory)})
                  </Button>
                </Popconfirm>
              )}
            </Space>
          ) : (
            <div>
              <Button type="link" icon={<LeftOutlined />} onClick={() => setChoice(null)} style={{ paddingLeft: 0, marginBottom: 8 }}>
                ກັບໄປເມນູ
              </Button>

              {choice === 'rest' && editing && (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <Typography.Text>
                    ຕັ້ງ {personLabel(editing.employee)} ເປັນວັນພັກ ວັນທີ {shortDate(editing.dateKey)}
                  </Typography.Text>
                  {weekSwapCandidates.length > 0 && (
                    <Alert
                      type="info"
                      showIcon
                      className="week-rest-swap"
                      message={`ອາທິດດຽວກັນ (${dayjs(weekStartKey).format('DD/MM')} – ${dayjs(weekEndKey).format('DD/MM')}) ມີວັນພັກປະຈຳ ${weekSwapCandidates.map((c) => dayLabel(c.dateKey)).join(', ')} — ຍົກເລີກວັນພັກປະຈຳມື້ນັ້ນບໍ່?`}
                      description={
                        <Space direction="vertical" size={6}>
                          <Radio.Group value={weekSwapPick} onChange={(e) => setWeekSwapPick(e.target.value)}>
                            <Space direction="vertical" size={4}>
                              {weekSwapCandidates.map((c) => (
                                <Radio key={c.dateKey} value={c.dateKey}>
                                  ຍົກເລີກ {dayLabel(c.dateKey)} — ໃຫ້ມາເຮັດວຽກ {c.start}-{c.end}
                                  {c.dateKey < todayKey && (
                                    <Typography.Text type="warning"> (ຜ່ານມາແລ້ວ — ຖ້າມື້ນັ້ນບໍ່ໄດ້ມາວຽກ ຈະເປັນ ຂາດ)</Typography.Text>
                                  )}
                                </Radio>
                              ))}
                              <Radio value="none">ບໍ່ຍົກເລີກ — ພັກທັງສອງມື້</Radio>
                            </Space>
                          </Radio.Group>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            ປ່ຽນສະເພາະອາທິດນີ້ — ວັນພັກປະຈຳຍັງເປັນ {restDaysLabel(restDaysFor(editing.employee, editing.dateKey))} ຄືເກົ່າ
                          </Typography.Text>
                        </Space>
                      }
                    />
                  )}
                  <Button
                    type="primary"
                    className="week-rest-confirm"
                    onClick={handleSetRest}
                    loading={saving || weekSwapLoading}
                    disabled={isEditingDateRestDayBlocked || weekSwapLoading || (weekSwapCandidates.length > 0 && !weekSwapAnswered)}
                  >
                    ຢືນຢັນວັນພັກ
                  </Button>
                </Space>
              )}

              {choice === 'time' && (
                <Form form={timeForm} layout="inline">
                  <Form.Item name="time">
                    <TimePicker.RangePicker format="HH:mm" minuteStep={15} order={false} />
                  </Form.Item>
                  <Button type="primary" onClick={handleSaveTime} loading={saving}>
                    ບັນທຶກເວລາພິເສດ
                  </Button>
                </Form>
              )}

              {choice === 'shiftChange' && editing && (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <Typography.Text>
                    ຍ້າຍກະລ່ວງໜ້າໃຫ້ {personLabel(editing.employee)} — ມີຜົນນັບແຕ່ວັນທີ່ເລືອກລຸ່ມນີ້ເປັນຕົ້ນໄປ
                  </Typography.Text>
                  <ShiftChangeFields
                    date={shiftChangeDate}
                    onDateChange={setShiftChangeDate}
                    category={shiftChangeCategory}
                    onCategoryChange={setShiftChangeCategory}
                    onCreatingChange={setCreatingNewCategory}
                  />
                  <Button
                    type="primary"
                    onClick={submitShiftChange}
                    loading={schedulingShiftChange}
                    disabled={creatingNewCategory || !shiftChangeCategory || !shiftChangeDate}
                  >
                    ຢືນຢັນຍ້າຍກະລ່ວງໜ້າ
                  </Button>
                </Space>
              )}

              {choice === 'cover' && (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <Space wrap>
                    <Select
                      allowClear
                      placeholder="ພະແນກ (ຜູ້ຖືກແທນ)"
                      style={{ width: 170 }}
                      value={coverDept}
                      options={coverDeptOptions}
                      onChange={(v) => {
                        setCoverDept(v);
                        setCoverPos(undefined);
                        coverForm.setFieldValue('coveredEmployee', undefined);
                      }}
                    />
                    <Select
                      allowClear
                      placeholder="ຕຳແໜ່ງ (ຜູ້ຖືກແທນ)"
                      style={{ width: 190 }}
                      value={coverPos}
                      options={coverPosOptions}
                      onChange={(v) => {
                        setCoverPos(v);
                        coverForm.setFieldValue('coveredEmployee', undefined);
                      }}
                    />
                  </Space>
                  <Form form={coverForm} layout="inline" onFinish={handleCover}>
                    <Form.Item name="coveredEmployee" rules={[{ required: true, message: 'ເລືອກຜູ້ຖືກແທນ' }]}>
                      <Select
                        showSearch
                        optionFilterProp="label"
                        placeholder="ຜູ້ຖືກແທນ"
                        style={{ width: 260 }}
                        options={coverTargetOptions}
                        onChange={fillCoverTime}
                      />
                    </Form.Item>
                    <Form.Item name="time" rules={[{ required: true, message: 'ເລືອກເວລາ' }]}>
                      <TimePicker.RangePicker format="HH:mm" minuteStep={15} order={false} />
                    </Form.Item>
                    <Button type="primary" htmlType="submit" loading={creating}>
                      ບັນທຶກການໄປເຮັດແທນ
                    </Button>
                  </Form>
                </Space>
              )}

              {choice === 'editCover' && editingOverride && (
                <Form form={editCoverForm} layout="inline" onFinish={handleEditCover}>
                  <Form.Item name="time" rules={[{ required: true, message: 'ເລືອກເວລາ' }]}>
                    <TimePicker.RangePicker format="HH:mm" minuteStep={15} order={false} />
                  </Form.Item>
                  <Button type="primary" htmlType="submit" loading={updating}>
                    ບັນທຶກເວລາໃໝ່
                  </Button>
                </Form>
              )}

              {choice === 'substitute' &&
                (editingCell?.kind === 'substituted' ? (
                  <Popconfirm
                    title="ຍົກເລີກການມີຄົນມາແທນ?"
                    description="ຈະກັບໄປວ່າງເປົ່າຄືເດີມ — ຕ້ອງໄປຈັດຄິວ ຫຼື ຕັ້ງວັນພັກໃຫ້ໃໝ່ຖ້າຕ້ອງການ"
                    okText="ຍົກເລີກ"
                    cancelText="ບໍ່"
                    onConfirm={handleCancelSubstitute}
                  >
                    <Button danger loading={submittingSubstitute}>
                      ຍົກເລີກການມີຄົນມາແທນ
                    </Button>
                  </Popconfirm>
                ) : (
                  <Popconfirm
                    title="ໝາຍວ່າມີຄົນມາແທນ?"
                    description="ຈະບໍ່ຖືກຄິດເປັນວັນຂາດວຽກ, ແລະຄິວທີ່ຈັດໄວ້ໃນມື້ນີ້ (ຖ້າມີ) ຈະຖືກລຶບອອກໃຫ້ອັດຕະໂນມັດ"
                    okText="ຢືນຢັນ"
                    cancelText="ບໍ່"
                    onConfirm={handleSubstitute}
                  >
                    <Button type="primary" loading={submittingSubstitute}>
                      ຢືນຢັນວ່າມີຄົນມາແທນ
                    </Button>
                  </Popconfirm>
                ))}
            </div>
          )}
        </Space>
      </Modal>

    </>
  );
};

const SCHEDULE_VIEW_OPTIONS = [
  { value: 'monthly', label: 'ຕັ້ງຄ່າແຜນວຽກ' },
  { value: 'covers', label: 'ການເຮັດແທນ — ລາຍລະອຽດ' },
];

// Combines ຕັ້ງຄ່າແຜນວຽກ and ການເຮັດແທນ (previously two separate sidebar pages)
// behind one dropdown. Switching toggles visibility only (display:none), never
// unmounts either grid — swapping which one renders would tear the hidden one
// down and remount the other from scratch every time (refetching everything
// and rebuilding its whole table), which is exactly what made switching feel
// slow/stuck. ScheduleCoversGrid only mounts the first time it's actually
// selected (no point paying its fetch cost if nobody ever opens it), then
// stays mounted so every switch after that first one is instant either way.
export const MonthlySchedulePage: React.FC = () => {
  const [view, setView] = useState<'monthly' | 'covers'>('monthly');
  const [coversMounted, setCoversMounted] = useState(false);

  const handleViewChange = (v: 'monthly' | 'covers') => {
    setView(v);
    if (v === 'covers') setCoversMounted(true);
  };
  const { data: identity } = useGetIdentity<Identity>();
  const canPlanRestDays = identity?.role === 'admin' || identity?.role === 'manager';
  const { list: goToList } = useNavigation();

  return (
    <List
      title={view === 'monthly' ? 'ຕັ້ງຄ່າແຜນວຽກ' : 'ການເຮັດແທນ — ລາຍລະອຽດ'}
      breadcrumb={false}
      headerButtons={
        <Space>
          <Select value={view} onChange={handleViewChange} options={SCHEDULE_VIEW_OPTIONS} style={{ minWidth: 220 }} />
        </Space>
      }
    >
      <div style={{ display: view === 'monthly' ? 'block' : 'none' }}>
        <MonthlyScheduleGrid />
      </div>
      {coversMounted && (
        <div style={{ display: view === 'covers' ? 'block' : 'none' }}>
          <ScheduleCoversGrid />
        </div>
      )}
    </List>
  );
};

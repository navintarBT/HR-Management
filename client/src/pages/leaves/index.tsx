import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useModalForm, useSelect } from '@refinedev/antd';
import { useGetIdentity, useDelete, useInvalidate, useNotification, useList } from '@refinedev/core';
import { Table, Button, Modal, Form, DatePicker, Input, Select, Space, Typography, Tag, Tooltip, Popconfirm } from 'antd';
import { PlusOutlined, EditOutlined, DeleteOutlined, LeftOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import type { Employee, Identity, Leave, Department, Position } from '../../types';
import { LeaveStatusTag, requestStatusText } from '../../components/StatusTags';
import { useTableStickyOffset } from '../../hooks/useTableStickyOffset';
import { withLocalTextFilter } from '../../utils/selectFilters';
import { ALL_EMPLOYEES_PAGE_SIZE } from '../../utils/listLimits';
import { DAYS_FORMAT, MONEY_FORMAT, periodLabelOf, useSummaryOutput, type SummaryColumn } from './summaryOutput';
import { OUT_OF_LEAVE_COLOR, OUT_OF_LEAVE_TEXT, annualLeaveQuota, formatOverQuotaDays, leaveDaysInYear } from '../../utils/leaveQuota';
import { leaveDayKinds } from '../../utils/leaveDays';

const { RangePicker } = DatePicker;

// Both lists below fetch about a year of leaves (the annual balance is
// per calendar year) — sized well past a year's worth for the whole staff.
// They used to fetch every leave ever filed, which past the old 2000 cap
// would have silently dropped the newest ones (and the balance with them).
const LEAVE_LIST_LIMIT = ALL_EMPLOYEES_PAGE_SIZE * 31;

function idOf(value: unknown) {
  return value && typeof value === 'object' ? (value as { _id: string })._id : (value as string | undefined);
}

function hasCompletedOneYear(hireDate?: string) {
  return !!hireDate && dayjs().diff(dayjs(hireDate), 'year') >= 1;
}

// Which tenure branch was actually FROZEN into this specific record's own
// ປ/x1 — not today's live status. A straddling leave is split into 2 records
// (see splitGroupId), each computed against a different tenure status for
// its own dates, so a live "today vs hireDate" check would (wrongly) show
// the same answer for both halves even though their numbers came from
// opposite branches. The two branches are distinguishable from the stored
// fields alone: the "completed" branch always sets deductDaysX2 to the full
// billableDays (so it's > 0 whenever billableDays is), while the "not yet"
// branch always sets it to exactly 0. When billableDays itself is 0, both
// branches produce the same (0, 0) pair — indistinguishable, but harmless
// since the deduction is 0 either way — so that one edge case falls back to
// today's live status just to show *something* plausible. Days past the
// year's ວັນພັກປະຈຳປີ (overQuotaDays) are in neither field, so only the days
// within it count here.
function wasCompletedOneYearForRecord(record: Leave, hireDate?: string) {
  const withinQuota = (record.billableDays ?? 0) - (record.overQuotaDays?.length ?? 0);
  if (withinQuota <= 0) return hasCompletedOneYear(hireDate);
  return (record.deductDaysX2 ?? 0) > 0;
}

// Spells out exactly which days of the request landed on a rest day and
// which kind — ວັນພັກປະຈຳ (the employee's own recurring/one-off rest day) or
// ວັນພັກຮ້ານ (a company-wide closure, named). Server-computed and frozen
// alongside billableDays, not derived here.
function formatRestDayOverlaps(overlaps?: Leave['restDayOverlaps']): string {
  if (!overlaps || overlaps.length === 0) return '';
  return overlaps
    .map((o) => {
      const label = o.type === 'holiday' ? `ວັນພັກຮ້ານ${o.holidayName ? ` (${o.holidayName})` : ''}` : 'ວັນພັກປະຈຳ';
      return `${dayjs(o.date).format('DD/MM')}: ${label}`;
    })
    .join(', ');
}

// ລາຍລະອຽດ: what the system itself says about a leave — days past the year's
// ວັນພັກປະຈຳປີ, days on a rest day, a recalculation — kept apart from ຫມາຍເຫດ,
// which is HR's own note (deductNote) since 2026-12-17.
function leaveDetailParts(record: Leave): { over: string; rest: string[] } {
  return {
    over: formatOverQuotaDays(record.overQuotaDays),
    rest: [formatRestDayOverlaps(record.restDayOverlaps), record.recalcNote ?? ''].filter(Boolean),
  };
}

// Shared by both pages below: month nav + a code/name search — same shape as
// the OT summary/manage pages, so the two "ລາຍການ" pages behave the same way.
function useLeaveFilters() {
  const [monthStart, setMonthStart] = useState(() => dayjs().startOf('month'));
  const [search, setSearch] = useState('');
  const monthKey = monthStart.format('YYYY-MM');

  const matchesEmployee = (emp?: Employee) => {
    if (!emp) return false;
    if (search) {
      const q = search.trim().toLowerCase();
      const name = `${emp.firstName ?? ''} ${emp.lastName ?? ''}`.toLowerCase();
      const code = (emp.employeeCode ?? '').toLowerCase();
      if (!name.includes(q) && !code.includes(q)) return false;
    }
    return true;
  };

  // `extra` (ສະຫຼຸບລາ's ພິມ / ສົ່ງອອກ) goes at the end of the row.
  const renderToolbar = (extra?: ReactNode) => (
    <Space wrap>
      <Button icon={<LeftOutlined />} onClick={() => setMonthStart(monthStart.subtract(1, 'month'))} />
      <Button onClick={() => setMonthStart(dayjs().startOf('month'))}>ເດືອນນີ້</Button>
      <Button icon={<RightOutlined />} onClick={() => setMonthStart(monthStart.add(1, 'month'))} />
      <Typography.Text strong>{monthStart.format('MMMM YYYY')}</Typography.Text>
      <Input.Search
        placeholder="ຄົ້ນຫາລະຫັດ ຫຼື ຊື່ພະນັກງານ"
        allowClear
        style={{ width: 220 }}
        prefix={<SearchOutlined />}
        onSearch={(v) => setSearch(v)}
        onChange={(e) => !e.target.value && setSearch('')}
      />
      {extra}
    </Space>
  );

  return { monthStart, monthKey, toolbar: renderToolbar(), renderToolbar, matchesEmployee, search: search.trim() };
}

// One row per employee — with someone sometimes filing 2-3 leaves in the same
// month, the flat per-request list (ຈັດການ ຄໍາຂໍລາ page) gets long fast. This
// rolls each employee's requests for the selected month into one line, plus
// their running annual balance (which isn't month-scoped — it never resets
// just because the list above is filtered to one month).
export const LeaveSummaryGrid: React.FC = () => {
  const { monthStart, renderToolbar, matchesEmployee, search } = useLeaveFilters();

  const { data: employeesData, isLoading: employeesLoading } = useList<Employee>({
    resource: 'employees',
    filters: [{ field: 'status', operator: 'eq', value: 'active' }],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE },
    sorters: [{ field: 'employeeCode', order: 'asc' }],
  });
  const allEmployees = employeesData?.data ?? [];

  // The viewed month's year — what both the month rows and the annual
  // balance read (leaves.js's from/to: overlapping the range).
  const { data: leavesData, isLoading: leavesLoading } = useList<Leave>({
    resource: 'leaves',
    filters: [
      { field: 'from', operator: 'eq', value: monthStart.startOf('year').format('YYYY-MM-DD') },
      { field: 'to', operator: 'eq', value: monthStart.endOf('year').format('YYYY-MM-DD') },
    ],
    pagination: { pageSize: LEAVE_LIST_LIMIT, mode: 'server' },
  });
  const allLeaves = leavesData?.data ?? [];

  // Each leave by its own days in this month (since 26/12/2026 — one over a
  // month or year end used to land whole in the month it starts): ລວມມື້ທີ່ລາ
  // its days here, x1 / ປ its charged / free days here (leaveDayKinds, as
  // ສະຫຼຸບມື້ເຮັດວຽກ counts them), the money its x1 days here's share — whole
  // kip per month that still add up to the leave's total.
  const monthSummaryByEmployee = useMemo(() => {
    const map: Record<string, { count: number; rawDays: number; x1: number; x2: number; money: number }> = {};
    const first = monthStart.startOf('month');
    const last = monthStart.endOf('month');
    for (const l of allLeaves) {
      const start = dayjs(dayjs(l.startDate).format('YYYY-MM-DD'));
      const end = dayjs(dayjs(l.endDate).format('YYYY-MM-DD'));
      if (end.isBefore(first, 'day') || start.isAfter(last, 'day')) continue;
      const empId = idOf(l.employee);
      if (!empId) continue;
      const kinds = leaveDayKinds(l);
      let rawDays = 0;
      let x1 = 0;
      let x2 = 0;
      let chargedBefore = 0;
      for (let d = start; !d.isAfter(end, 'day') && !d.isAfter(last, 'day'); d = d.add(1, 'day')) {
        const kind = kinds.get(d.format('YYYY-MM-DD'));
        if (d.isBefore(first, 'day')) {
          if (kind === 'charged') chargedBefore += 1;
          continue;
        }
        rawDays += 1;
        if (kind === 'charged') x1 += 1;
        else if (kind === 'grace') x2 += 1;
      }
      const total = l.deductAmountTotal ?? 0;
      const allCharged = l.deductDaysX1 ?? 0;
      const money = allCharged > 0 ? Math.round((total * (chargedBefore + x1)) / allCharged) - Math.round((total * chargedBefore) / allCharged) : 0;
      if (!map[empId]) map[empId] = { count: 0, rawDays: 0, x1: 0, x2: 0, money: 0 };
      map[empId].count += 1;
      map[empId].rawDays += rawDays;
      map[empId].x1 += x1;
      map[empId].x2 += x2;
      map[empId].money += money;
    }
    return map;
  }, [allLeaves, monthStart]);

  // Same annual-balance calculation as the detail list — approved leaves'
  // days in this YEAR (leaveDaysInYear: rest days don't eat into the quota,
  // and a leave over a year end counts each day in its own year).
  const usedDaysByEmployee = useMemo(() => {
    const map: Record<string, number> = {};
    for (const l of allLeaves) {
      if (l.status !== 'approved') continue;
      const empId = idOf(l.employee);
      if (!empId) continue;
      const days = leaveDaysInYear(l, monthStart.year());
      if (days) map[empId] = (map[empId] ?? 0) + days;
    }
    return map;
  }, [allLeaves, monthStart]);

  // Only list employees who actually filed a leave this month — with 190+
  // staff, a summary meant to answer "who's been on leave" shouldn't be
  // buried under everyone who wasn't.
  const employees = useMemo(
    () => allEmployees.filter(matchesEmployee).filter((emp) => !!monthSummaryByEmployee[emp._id]),
    [allEmployees, matchesEmployee, monthSummaryByEmployee]
  );
  // Everyone who filed a leave this month, whatever the search — what ພິມ /
  // ສົ່ງອອກ ທັງໝົດ and the chosen departments take.
  const everyone = useMemo(() => allEmployees.filter((emp) => !!monthSummaryByEmployee[emp._id]), [allEmployees, monthSummaryByEmployee]);

  // Whether someone has a year's service, as of the end of the month shown —
  // today, for this month (a past month by its own end, so it matches the
  // ປ / x1 its leaves were worked out with).
  const monthEnd = monthStart.endOf('month');
  const tenureAsOf = monthEnd.isAfter(dayjs()) ? dayjs() : monthEnd;
  const completedYear = (emp: Employee) => !!emp.hireDate && !dayjs(emp.hireDate).add(1, 'year').isAfter(tenureAsOf, 'day');
  const tenureRankOf = (emp: Employee) => (!emp.hireDate ? 2 : completedYear(emp) ? 0 : 1);
  // ພິມ: one table, those with a year's service together first, then those
  // without (asked for 2026-12-06, as on ຈັດການຄໍາຂໍລາ) — each by department,
  // position and code.
  const summaryPrintOrder = (a: Employee, b: Employee) =>
    tenureRankOf(a) - tenureRankOf(b) ||
    nameOf(a.department).localeCompare(nameOf(b.department)) ||
    nameOf(a.position).localeCompare(nameOf(b.position)) ||
    (a.employeeCode ?? '').localeCompare(b.employeeCode ?? '', undefined, { numeric: true });

  // The table's figures for ພິມ / ສົ່ງອອກ: each as the page shows it, a
  // number (that still adds up) in Excel.
  const days = (n: number) => ({ text: `${n} ມື້`, cell: { value: n, numFmt: DAYS_FORMAT } });
  const outputColumns: SummaryColumn[] = [
    // No ຕຳແໜ່ງ rows in this print (one table): who's where goes in a column.
    {
      header: 'ພະແນກ / ຕຳແໜ່ງ',
      printWidth: 110,
      sheetWidth: 26,
      text: true,
      value: (emp) => ({ text: [nameOf(emp.department), nameOf(emp.position)].filter(Boolean).join(' / ') || '-' }),
    },
    {
      header: 'ອາຍຸການເຮັດວຽກ',
      printWidth: 75,
      sheetWidth: 15,
      text: true,
      value: (emp) => (!emp.hireDate ? { text: '-' } : completedYear(emp) ? { text: 'ຄົບ 1 ປີ', color: '#389E0D' } : { text: 'ຍັງບໍ່ຮອດ 1 ປີ', color: '#D48806' }),
    },
    { header: 'ຈຳນວນຄັ້ງ', printWidth: 70, sheetWidth: 10, value: (emp) => { const n = monthSummaryByEmployee[emp._id]?.count ?? 0; return { text: String(n), cell: { value: n } }; } },
    { header: 'ລວມມື້ທີ່ລາ', printWidth: 80, sheetWidth: 12, value: (emp) => days(monthSummaryByEmployee[emp._id]?.rawDays ?? 0) },
    {
      header: 'ລວມມື້ທີ່ຕ້ອງຕັດເງີນ x1',
      printWidth: 80,
      sheetWidth: 16,
      value: (emp) => {
        const x1 = monthSummaryByEmployee[emp._id]?.x1 ?? 0;
        return { ...days(x1), bold: x1 > 0 };
      },
    },
    { header: 'ລວມ ປ', printWidth: 70, sheetWidth: 10, value: (emp) => days(monthSummaryByEmployee[emp._id]?.x2 ?? 0) },
    {
      header: 'ລວມຈຳນວນເງິນທີ່ຕັດ',
      printWidth: 90,
      sheetWidth: 16,
      value: (emp) => {
        const money = monthSummaryByEmployee[emp._id]?.money ?? 0;
        return { text: money > 0 ? money.toLocaleString() : '-', cell: { value: money, numFmt: MONEY_FORMAT }, bold: money > 0 };
      },
    },
    { header: 'ວັນພັກປະຈຳປີ', printWidth: 85, sheetWidth: 12, value: (emp) => days(annualLeaveQuota(emp)) },
    { header: 'ລາໄປແລ້ວປີນີ້', printWidth: 85, sheetWidth: 12, value: (emp) => days(usedDaysByEmployee[emp._id] ?? 0) },
    {
      header: 'ຍັງເຫຼືອ',
      printWidth: 75,
      sheetWidth: 10,
      value: (emp) => {
        const remaining = annualLeaveQuota(emp) - (usedDaysByEmployee[emp._id] ?? 0);
        return remaining < 0 ? { text: OUT_OF_LEAVE_TEXT, color: OUT_OF_LEAVE_COLOR } : days(remaining);
      },
    },
  ];
  const output = useSummaryOutput({
    prefix: 'leave-summary',
    name: 'ສະຫຼຸບການລາ',
    fileName: `leave-summary_${monthStart.startOf('month').format('YYYY-MM-DD')}_${monthStart.endOf('month').format('YYYY-MM-DD')}`,
    periodLabel: periodLabelOf(monthStart.startOf('month'), monthStart.endOf('month')),
    everyone,
    shown: employees,
    columns: outputColumns,
    combinedPrint: summaryPrintOrder,
    nameWidth: 150,
    filterLabel: search ? `ຄົ້ນຫາ "${search}"` : undefined,
    narrowed: !!search,
  });

  const { ref: toolbarRef, stackTop, offsetHeader } = useTableStickyOffset();

  return (
    <div>
      <div className={output.noPrintClass}>
      <div ref={toolbarRef} style={{ position: 'sticky', top: stackTop, zIndex: 9, background: 'var(--app-surface-bg)', paddingBottom: 16 }}>
        {renderToolbar(output.buttons)}
      </div>

      <Table
        dataSource={employees}
        rowKey="_id"
        loading={employeesLoading || leavesLoading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        sticky={{ offsetHeader }}
        locale={{ emptyText: 'ບໍ່ມີໃຜລາໃນຊ່ວງນີ້' }}
      >
        <Table.Column title="ລະຫັດ" width={90} dataIndex="employeeCode" />
        <Table.Column title="ຊື່" width={180} render={(_, emp: Employee) => `${emp.firstName ?? ''} ${emp.lastName ?? ''}`} />
        <Table.Column
          title="ພະແນກ"
          width={130}
          render={(_, emp: Employee) => (typeof emp.department === 'object' ? emp.department?.name : undefined) || '-'}
        />
        <Table.Column
          title="ຕຳແໜ່ງ"
          width={150}
          render={(_, emp: Employee) => (typeof emp.position === 'object' ? emp.position?.name : undefined) || '-'}
        />
        <Table.Column title="ຈຳນວນຄັ້ງ" width={100} render={(_, emp: Employee) => monthSummaryByEmployee[emp._id]?.count ?? 0} />
        <Table.Column
          title="ລວມມື້ທີ່ລາ"
          width={110}
          render={(_, emp: Employee) => `${monthSummaryByEmployee[emp._id]?.rawDays ?? 0} ມື້`}
        />
        <Table.Column
          title="ລວມມື້ທີ່ຕ້ອງຕັດເງີນ x1"
          width={170}
          render={(_, emp: Employee) => {
            const x1 = monthSummaryByEmployee[emp._id]?.x1 ?? 0;
            return x1 > 0 ? <Typography.Text strong>{x1} ມື້</Typography.Text> : `${x1} ມື້`;
          }}
        />
        <Table.Column title="ລວມ ປ" width={100} render={(_, emp: Employee) => `${monthSummaryByEmployee[emp._id]?.x2 ?? 0} ມື້`} />
        <Table.Column
          title="ລວມຈຳນວນເງິນທີ່ຕັດ"
          width={150}
          render={(_, emp: Employee) => {
            const money = monthSummaryByEmployee[emp._id]?.money ?? 0;
            return money > 0 ? <Typography.Text strong>{money.toLocaleString()}</Typography.Text> : '-';
          }}
        />
        <Table.Column
          title="ວັນພັກປະຈຳປີ"
          width={110}
          render={(_, emp: Employee) => `${annualLeaveQuota(emp)} ມື້`}
        />
        <Table.Column title="ລາໄປແລ້ວປີນີ້" width={110} render={(_, emp: Employee) => `${usedDaysByEmployee[emp._id] ?? 0} ມື້`} />
        <Table.Column
          title="ຍັງເຫຼືອ"
          width={100}
          render={(_, emp: Employee) => {
            const remaining = annualLeaveQuota(emp) - (usedDaysByEmployee[emp._id] ?? 0);
            return remaining < 0 ? <Typography.Text type="danger">{OUT_OF_LEAVE_TEXT}</Typography.Text> : `${remaining} ມື້`;
          }}
        />
      </Table>
      </div>
      {output.printArea}
    </div>
  );
};

// A request whose employee came with it (the list populates it).
type LeaveRow = Leave & { employee: Employee };
const hasLeaveEmployee = (l: Leave): l is LeaveRow => !!l.employee && typeof l.employee === 'object';
const daysValue = (n: number | null | undefined) => (n != null ? { text: `${n} ມື້`, cell: { value: n, numFmt: DAYS_FORMAT } } : { text: '-' });
const leaveDays = (l: Leave) => dayjs(l.endDate).diff(dayjs(l.startDate), 'day') + 1;
const nameOf = (v: unknown) => (v && typeof v === 'object' ? (v as { name?: string }).name ?? '' : '');
// ຄົບ 1 ປີ (for this request's own dates, as its ປ / x1 were worked out) first,
// then ຍັງບໍ່ຮອດ 1 ປີ, then anyone with no start date on file.
const tenureRank = (l: LeaveRow) => (!l.employee.hireDate ? 2 : wasCompletedOneYearForRecord(l, l.employee.hireDate) ? 0 : 1);
// ພິມ on ຈັດການຄໍາຂໍລາ: one table, those with a year's service together, then
// those without — no headings between them (asked for 2026-12-06) — each by
// department, position and the day the leave starts.
const leavePrintOrder = (a: LeaveRow, b: LeaveRow) =>
  tenureRank(a) - tenureRank(b) ||
  nameOf(a.employee.department).localeCompare(nameOf(b.employee.department)) ||
  nameOf(a.employee.position).localeCompare(nameOf(b.employee.position)) ||
  dayjs(a.startDate).valueOf() - dayjs(b.startDate).valueOf();

export const LeaveDetailList: React.FC = () => {
  const { data: identity } = useGetIdentity<Identity>();
  const canApprove = identity?.role === 'admin' || identity?.role === 'manager';
  const isAdmin = identity?.role === 'admin';

  const { monthStart, monthKey, toolbar, matchesEmployee, search } = useLeaveFilters();

  const [departmentFilter, setDepartmentFilter] = useState<string>();
  const [positionFilter, setPositionFilter] = useState<string>();
  // null = follow the month stepper from useLeaveFilters above; once set, a
  // custom range takes over from the month view until cleared.
  const [customRange, setCustomRange] = useState<[Dayjs, Dayjs] | null>(null);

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

  // Fetched for the viewed year plus a month either side (and the custom
  // range, if any) so the month view, the code/name search, the annual
  // balance, a split pair's other half across New Year and the date pickers'
  // "already on leave" days can all filter client-side.
  const leaveFetchFrom = [monthStart.startOf('year').subtract(1, 'month'), ...(customRange ? [customRange[0]] : [])]
    .reduce((a, b) => (b.isBefore(a) ? b : a))
    .format('YYYY-MM-DD');
  const leaveFetchTo = [monthStart.endOf('year').add(1, 'month'), ...(customRange ? [customRange[1]] : [])]
    .reduce((a, b) => (b.isAfter(a) ? b : a))
    .format('YYYY-MM-DD');
  const { data: leavesData, isLoading } = useList<Leave>({
    resource: 'leaves',
    filters: [
      { field: 'from', operator: 'eq', value: leaveFetchFrom },
      { field: 'to', operator: 'eq', value: leaveFetchTo },
    ],
    pagination: { pageSize: LEAVE_LIST_LIMIT, mode: 'server' },
    sorters: [{ field: 'startDate', order: 'desc' }],
  });
  const allLeaves = leavesData?.data ?? [];

  const leaves = useMemo(
    () =>
      allLeaves.filter((l) => {
        if (customRange) {
          const overlaps = !dayjs(l.startDate).isAfter(customRange[1], 'day') && !dayjs(l.endDate).isBefore(customRange[0], 'day');
          if (!overlaps) return false;
        } else if (dayjs(l.startDate).format('YYYY-MM') !== monthKey) {
          return false;
        }
        const emp = typeof l.employee === 'object' ? l.employee : undefined;
        if (!matchesEmployee(emp)) return false;
        if (departmentFilter && idOf(emp?.department) !== departmentFilter) return false;
        if (positionFilter && idOf(emp?.position) !== positionFilter) return false;
        return true;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allLeaves, monthKey, customRange, departmentFilter, positionFilter]
  );

  // ລາໄປແລ້ວຈັກມື້ / ລວມທັງໝົດ — both read from every APPROVED leave an employee
  // has this YEAR, independent of whichever month is currently being viewed
  // above (the annual balance doesn't reset just because the list is filtered
  // to one month). Counts billable days (server-computed, excludes any day in
  // the request that lands on the employee's own rest day) rather than the
  // raw date span — a rest day was never really taken off work, so it
  // shouldn't eat into the annual leave quota either — and only the days in
  // this year: a leave over a year end counts each day in its own year
  // (leaveDaysInYear, since 26/12/2026).
  const usedDaysByEmployee = useMemo(() => {
    const map: Record<string, number> = {};
    for (const l of allLeaves) {
      if (l.status !== 'approved') continue;
      const empId = idOf(l.employee);
      if (!empId) continue;
      const days = leaveDaysInYear(l, monthStart.year());
      if (days) map[empId] = (map[empId] ?? 0) + days;
    }
    return map;
  }, [allLeaves, monthStart]);

  // A straddling request is stored as 2 linked documents (see
  // Leave.splitGroupId) — this looks each one up by the OTHER one's id so the
  // table can show which pair a row belongs to and what its sibling's dates
  // are, even when the sibling falls in a different month than the one
  // currently being viewed.
  const splitSiblingById = useMemo(() => {
    const byGroup: Record<string, Leave[]> = {};
    for (const l of allLeaves) {
      if (!l.splitGroupId) continue;
      (byGroup[l.splitGroupId] ??= []).push(l);
    }
    const map: Record<string, Leave> = {};
    for (const group of Object.values(byGroup)) {
      if (group.length !== 2) continue; // defensive — a pair should always have exactly 2
      map[group[0]._id] = group[1];
      map[group[1]._id] = group[0];
    }
    return map;
  }, [allLeaves]);

  // Every date already covered by a pending/approved leave, per employee —
  // feeds the date-pickers below so an admin can see (and can't re-pick) a
  // day someone's already on leave, instead of only finding out from the
  // 409 the server would otherwise return on submit.
  const existingRangesByEmployee = useMemo(() => {
    const map: Record<string, { start: Dayjs; end: Dayjs; id: string }[]> = {};
    for (const l of allLeaves) {
      if (l.status === 'rejected') continue;
      const empId = idOf(l.employee);
      if (!empId) continue;
      (map[empId] ??= []).push({ start: dayjs(l.startDate), end: dayjs(l.endDate), id: l._id });
    }
    return map;
  }, [allLeaves]);

  const isDateTakenBy = (employeeId: string | undefined, excludeIds: string[], date: Dayjs) => {
    const ranges = (employeeId ? existingRangesByEmployee[employeeId] : undefined)?.filter((r) => !excludeIds.includes(r.id));
    return !!ranges?.some((r) => !date.isBefore(r.start, 'day') && !date.isAfter(r.end, 'day'));
  };

  // Tints an already-taken date reddish on top of AntD's own disabled
  // (greyed-out) styling, so it reads as "someone's already on leave here"
  // rather than just "unavailable for some unspecified reason."
  const renderTakenCell = (current: unknown, info: { type: string; originNode: React.ReactElement }, employeeId: string | undefined, excludeIds: string[]) => {
    if (info.type !== 'date' || !isDateTakenBy(employeeId, excludeIds, current as Dayjs)) return info.originNode;
    return (
      <Tooltip title="ພະນັກງານຄົນນີ້ລາ ຫຼື ລໍຖ້າອະນຸມັດຢູ່ແລ້ວໃນມື້ນີ້">
        <div style={{ background: 'rgba(255,77,79,0.18)', borderRadius: 4 }}>{info.originNode}</div>
      </Tooltip>
    );
  };

  const { modalProps, formProps, show } = useModalForm<Leave>({
    resource: 'leaves',
    action: 'create',
    // Without this, Refine's default post-submit redirect navigates to the
    // "leaves" resource's own list route (/leaves), which immediately
    // bounces to /leaves/summary via its index redirect — kicking the admin
    // off this page (ລາຍການຄໍາຂໍລາ) every time they create/edit. The modal
    // still closes and the table still refreshes in place either way.
    redirect: false,
  });

  const {
    modalProps: editModalProps,
    formProps: editFormProps,
    show: showEdit,
    query: editQuery,
  } = useModalForm<Leave>({
    resource: 'leaves',
    action: 'edit',
    redirect: false,
  });

  // "range" is a UI-only field (the RangePicker) with no matching path on the
  // record, so useModalForm's own auto-fill can't populate it — set it (and
  // the hidden startDate/endDate it drives) manually once the record loads.
  useEffect(() => {
    const record = editQuery?.data?.data;
    if (!record) return;
    editFormProps.form?.setFieldsValue({
      range: [dayjs(record.startDate), dayjs(record.endDate)],
      startDate: record.startDate,
      endDate: record.endDate,
      reason: record.reason,
      deductAmount: record.deductAmount ?? undefined,
      deductNote: record.deductNote ?? undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editQuery?.data?.data]);

  // Which employee's existing leaves should mark/block dates in each modal's
  // picker — the one selected in the create form (or the logged-in employee
  // themself when self-filing, since they never see the picker), and the
  // record's own employee when editing. Editing must not block the record's
  // own current dates (or its split sibling's) against itself.
  const watchedCreateEmployeeId = Form.useWatch('employee', formProps.form);
  const createEmployeeId = canApprove ? watchedCreateEmployeeId : idOf(identity?.employee ?? undefined);
  const editRecord = editQuery?.data?.data;
  const editEmployeeId = idOf(editRecord?.employee);
  const editExcludeIds = editRecord ? [editRecord._id, splitSiblingById[editRecord._id]?._id].filter((v): v is string => !!v) : [];

  // Only an admin/manager filing a request on someone else's behalf needs to
  // pick who it's for — a plain "employee" role user's own id is filled in
  // automatically server-side, so they never see this field.
  const { selectProps: employeeSelect } = useSelect<Employee>({
    resource: 'employees',
    optionLabel: (item) => (item.employeeCode ? `${item.employeeCode} - ${item.firstName} ${item.lastName}` : `${item.firstName} ${item.lastName}`),
    optionValue: '_id',
    filters: [{ field: 'status', operator: 'eq', value: 'active' }],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE, mode: 'server' },
  });

  const { mutate: deleteLeave } = useDelete();
  const invalidate = useInvalidate();
  const { open: notify } = useNotification();

  const handleDelete = (id: string) => {
    deleteLeave(
      { resource: 'leaves', id },
      {
        onSuccess: () => {
          notify?.({ type: 'success', message: 'ລຶບສຳເລັດ' });
          invalidate({ resource: 'leaves', invalidates: ['list'] });
        },
        onError: () => notify?.({ type: 'error', message: 'ລຶບບໍ່ສຳເລັດ' }),
      }
    );
  };

  // ພິມ / ສົ່ງອອກ (2026-12-05): a line per request as the table shows it. The
  // print keeps the columns that fit an A4 page; the Excel / CSV has them all.
  const usedOf = (row: LeaveRow) => usedDaysByEmployee[row.employee._id] ?? 0;
  const outputColumns: SummaryColumn<LeaveRow>[] = [
    // No ຕຳແໜ່ງ rows in this print (one table): who's where goes in a column.
    {
      header: 'ພະແນກ / ຕຳແໜ່ງ',
      printWidth: 85,
      sheetWidth: 26,
      text: true,
      value: (r) => ({ text: [nameOf(r.employee.department), nameOf(r.employee.position)].filter(Boolean).join(' / ') || '-' }),
    },
    { header: 'ມື້ເລີ່ມວຽກ', printWidth: 0, sheetWidth: 13, printHidden: true, value: (r) => ({ text: r.employee.hireDate ? dayjs(r.employee.hireDate).format('DD/MM/YYYY') : '-' }) },
    {
      header: 'ອາຍຸການເຮັດວຽກ',
      printWidth: 70,
      sheetWidth: 15,
      text: true,
      value: (r) => {
        if (!r.employee.hireDate) return { text: '-' };
        const full = wasCompletedOneYearForRecord(r, r.employee.hireDate);
        return { text: full ? 'ຄົບ 1 ປີ' : 'ຍັງບໍ່ຮອດ 1 ປີ', color: full ? '#389E0D' : '#D48806' };
      },
    },
    { header: 'ເຫດຜົນທີ່ລາ', printWidth: 85, sheetWidth: 26, text: true, value: (r) => ({ text: r.reason || '-' }) },
    {
      header: 'ວັນທີລາ',
      printWidth: 72,
      sheetWidth: 16,
      text: true,
      // A request split at the 1-year anniversary says which half it is, as the tag on screen does.
      value: (r) => ({ text: `${dayjs(r.startDate).format('DD/MM/YYYY')}${r.splitGroupId ? ` (${r.splitPart === 'before' ? '1/2' : '2/2'})` : ''}` }),
    },
    { header: 'ຫາວັນທີ', printWidth: 68, sheetWidth: 12, value: (r) => ({ text: dayjs(r.endDate).format('DD/MM/YYYY') }) },
    { header: 'ເຂົ້າວຽກປົກກະຕິ', printWidth: 0, sheetWidth: 14, printHidden: true, value: (r) => ({ text: dayjs(r.endDate).add(1, 'day').format('DD/MM/YYYY') }) },
    { header: 'ລາຈັກມື້', printWidth: 44, sheetWidth: 10, value: (r) => daysValue(leaveDays(r)) },
    { header: 'ລາໄປແລ້ວຈັກມື້', printWidth: 0, sheetWidth: 13, printHidden: true, value: (r) => daysValue(hasCompletedOneYear(r.employee.hireDate) ? usedOf(r) : 0) },
    { header: 'ລວມທັງໝົດ', printWidth: 0, sheetWidth: 11, printHidden: true, value: (r) => daysValue(usedOf(r)) },
    {
      header: 'ຍັງຈັກມື້',
      printWidth: 46,
      sheetWidth: 10,
      value: (r) => {
        const remaining = annualLeaveQuota(r.employee) - usedOf(r);
        return remaining < 0 ? { text: OUT_OF_LEAVE_TEXT, color: OUT_OF_LEAVE_COLOR } : daysValue(remaining);
      },
    },
    { header: 'ມື້ທີ່ຕ້ອງຕັດເງີນ x1', printWidth: 52, sheetWidth: 12, value: (r) => daysValue(r.deductDaysX1) },
    { header: 'ປ', printWidth: 38, sheetWidth: 8, value: (r) => daysValue(r.deductDaysX2) },
    { header: 'ຕັດເງີນຈັກເທົ່າ', printWidth: 44, sheetWidth: 10, value: (r) => ({ text: r.deductAmount || '-' }) },
    {
      header: 'ຈຳນວນເງິນທີ່ຕັດ',
      printWidth: 66,
      sheetWidth: 14,
      value: (r) => (r.deductAmountTotal != null ? { text: r.deductAmountTotal.toLocaleString(), cell: { value: r.deductAmountTotal, numFmt: MONEY_FORMAT } } : { text: '-' }),
    },
    {
      header: 'ລາຍລະອຽດ',
      printWidth: 90,
      sheetWidth: 34,
      text: true,
      value: (r) => {
        const { over, rest } = leaveDetailParts(r);
        return { text: [over, ...rest].filter(Boolean).join(' — ') || '-', ...(over ? { color: '#CF1322' } : {}) };
      },
    },
    { header: 'ຫມາຍເຫດ', printWidth: 70, sheetWidth: 26, text: true, value: (r) => ({ text: r.deductNote || '-' }) },
    { header: 'ສະຖານະ', printWidth: 66, sheetWidth: 13, value: (r) => requestStatusText(r.status) },
  ];
  // ລວມ of the approved requests only — a pending or refused one isn't leave taken.
  const outputTotals = (items: LeaveRow[]) => {
    const approved = items.filter((r) => r.status === 'approved');
    const add = (pick: (r: LeaveRow) => number | null | undefined) => approved.reduce((n, r) => n + (pick(r) ?? 0), 0);
    const money = add((r) => r.deductAmountTotal);
    return outputColumns.map((c) => {
      if (c.header === 'ລາຈັກມື້') return daysValue(add(leaveDays));
      if (c.header === 'ມື້ທີ່ຕ້ອງຕັດເງີນ x1') return daysValue(add((r) => r.deductDaysX1));
      if (c.header === 'ປ') return daysValue(add((r) => r.deductDaysX2));
      if (c.header === 'ຈຳນວນເງິນທີ່ຕັດ') return { text: money ? money.toLocaleString() : '-', cell: { value: money, numFmt: MONEY_FORMAT } };
      if (c.header === 'ສະຖານະ') return { text: 'ສະເພາະອະນຸມັດແລ້ວ' };
      return null;
    });
  };
  const outputRange: [Dayjs, Dayjs] = customRange ?? [monthStart.startOf('month'), monthStart.endOf('month')];
  const departmentName = departmentSelect.options?.find((o) => o.value === departmentFilter)?.label;
  const positionName = allPositions.find((p) => p._id === positionFilter)?.name;
  const output = useSummaryOutput<LeaveRow>({
    prefix: 'leave-manage',
    name: 'ຄໍາຂໍລາ',
    fileName: `leave-requests_${outputRange[0].format('YYYY-MM-DD')}_${outputRange[1].format('YYYY-MM-DD')}`,
    periodLabel: periodLabelOf(outputRange[0], outputRange[1]),
    // Every request in the period, whatever the filters — what ທັງໝົດ and the chosen departments take.
    everyone: allLeaves.filter(hasLeaveEmployee).filter((l) =>
      customRange
        ? !dayjs(l.startDate).isAfter(customRange[1], 'day') && !dayjs(l.endDate).isBefore(customRange[0], 'day')
        : dayjs(l.startDate).format('YYYY-MM') === monthKey
    ),
    shown: leaves.filter(hasLeaveEmployee),
    columns: outputColumns,
    employeeOf: (r) => r.employee,
    // ລະຫັດ as this table shows it: the scanner ID.
    codeOf: (r) => r.employee.deviceUserId,
    totals: outputTotals,
    combinedPrint: leavePrintOrder,
    nameWidth: 135,
    departmentFilter,
    positionFilter,
    filterLabel: [departmentName && `ພະແນກ ${departmentName}`, positionName && `ຕຳແໜ່ງ ${positionName}`, search && `ຄົ້ນຫາ "${search}"`].filter(Boolean).join(' '),
    narrowed: !!search,
  });

  const { ref: toolbarRef, stackTop, offsetHeader } = useTableStickyOffset();

  return (
    <div>
      {/* The page itself — the print is output.printArea below. */}
      <div className={output.noPrintClass}>
      <div ref={toolbarRef} style={{ position: 'sticky', top: stackTop, zIndex: 9, background: 'var(--app-surface-bg)', paddingBottom: 16 }}>
        <Space direction="vertical" style={{ width: '100%' }}>
          {toolbar}
          <Space wrap>
            <Typography.Text type="secondary">ຫຼືເລືອກຊ່ວງເອງ:</Typography.Text>
            <RangePicker
              value={customRange ?? undefined}
              onChange={(v) => setCustomRange(v && v[0] && v[1] ? [v[0], v[1]] : null)}
              format="DD/MM/YYYY"
              allowClear
              placeholder={['ບໍ່ໄດ້ຕັ້ງ — ໃຊ້ເດືອນຂ້າງເທິງ', '']}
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
            {output.buttons}
          </Space>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => show()}>
            ຂໍລາ
          </Button>
        </Space>
      </div>

      <Table
        dataSource={leaves}
        loading={isLoading}
        rowKey="_id"
        scroll={{ x: 'max-content' }}
        sticky={{ offsetHeader }}
        onRow={(record: Leave) => (record.splitGroupId ? { style: { background: '#fffbe6' } } : {})}
      >
        <Table.Column
          title="ລະຫັດ"
          width={110}
          fixed="left"
          render={(_, record: Leave) => (typeof record.employee === 'object' ? record.employee?.deviceUserId : undefined) || '-'}
        />
        <Table.Column
          title="ຊື່"
          width={160}
          fixed="left"
          render={(_, record: Leave) =>
            record.employee && typeof record.employee === 'object'
              ? `${(record.employee as Employee).firstName ?? ''} ${(record.employee as Employee).lastName ?? ''}`
              : '-'
          }
        />
        <Table.Column
          title="ພະແນກ"
          width={130}
          render={(_, record: Leave) => {
            const dept = typeof record.employee === 'object' ? record.employee?.department : undefined;
            return (dept && typeof dept === 'object' ? dept.name : undefined) || '-';
          }}
        />
        <Table.Column
          title="ຕຳແໜ່ງ"
          width={130}
          render={(_, record: Leave) => {
            const position = typeof record.employee === 'object' ? record.employee?.position : undefined;
            return (position && typeof position === 'object' ? position.name : undefined) || '-';
          }}
        />
        <Table.Column
          title="ມື້ເລີ່ມວຽກ"
          width={140}
          render={(_, record: Leave) => {
            const hireDate = typeof record.employee === 'object' ? record.employee?.hireDate : undefined;
            return hireDate ? dayjs(hireDate).format('DD/MM/YYYY') : '-';
          }}
        />
        <Table.Column
          title="ອາຍຸການເຮັດວຽກ"
          width={140}
          render={(_, record: Leave) => {
            const hireDate = typeof record.employee === 'object' ? record.employee?.hireDate : undefined;
            if (!hireDate) return '-';
            const hasFullYear = wasCompletedOneYearForRecord(record, hireDate);
            return (
              <Typography.Text type={hasFullYear ? 'success' : 'warning'}>
                {hasFullYear ? 'ຄົບ 1 ປີ' : 'ຍັງບໍ່ຮອດ 1 ປີ'}
              </Typography.Text>
            );
          }}
        />
        <Table.Column title="ເຫດຜົນທີ່ລາ" dataIndex="reason" width={180} ellipsis />
        <Table.Column
          title="ວັນທີລາ"
          width={130}
          render={(_, record: Leave) => {
            const date = dayjs(record.startDate).format('DD/MM/YYYY');
            if (!record.splitGroupId) return date;
            const sibling = splitSiblingById[record._id];
            const partLabel = record.splitPart === 'before' ? 'ກ່ອນຄົບປີ' : 'ຫຼັງຄົບປີ';
            const siblingLabel = sibling
              ? `${sibling.splitPart === 'before' ? 'ກ່ອນຄົບປີ' : 'ຫຼັງຄົບປີ'}: ${dayjs(sibling.startDate).format('DD/MM/YYYY')}-${dayjs(sibling.endDate).format('DD/MM/YYYY')}`
              : null;
            const tip = `ຄຳຂໍນີ້ຄ່ອມວັນຄົບຮອບ 1 ປີ ຂອງພະນັກງານ ຈຶ່ງຖືກແຍກເປັນ 2 ໃບ — ນີ້ແມ່ນພາກ "${partLabel}"${siblingLabel ? `, ອີກພາກ (${siblingLabel})` : ''}`;
            return (
              <Space size={4}>
                <Tooltip title={tip}>
                  <Tag color="gold" style={{ cursor: 'help', marginRight: 0 }}>
                    {record.splitPart === 'before' ? '1/2' : '2/2'}
                  </Tag>
                </Tooltip>
                {date}
              </Space>
            );
          }}
        />
        <Table.Column title="ຫາວັນທີ" width={110} render={(_, record: Leave) => dayjs(record.endDate).format('DD/MM/YYYY')} />
        <Table.Column
          title="ເຂົ້າວຽກປົກກະຕິ"
          width={130}
          render={(_, record: Leave) => dayjs(record.endDate).add(1, 'day').format('DD/MM/YYYY')}
        />
        <Table.Column
          title="ລາຈັກມື້"
          width={100}
          render={(_, record: Leave) => `${dayjs(record.endDate).diff(dayjs(record.startDate), 'day') + 1} ມື້`}
        />
        <Table.Column
          title="ລາໄປແລ້ວຈັກມື້"
          width={130}
          render={(_, record: Leave) => {
            // Counts against the formal annual entitlement only once the
            // employee has actually earned it (1 year of service) — before
            // that, leave taken still counts toward ລວມທັງໝົດ/ຍັງຈັກມື້ for
            // planning, but doesn't show here yet.
            const hireDate = typeof record.employee === 'object' ? record.employee?.hireDate : undefined;
            const used = hasCompletedOneYear(hireDate) ? usedDaysByEmployee[idOf(record.employee) ?? ''] ?? 0 : 0;
            return `${used} ມື້`;
          }}
        />
        <Table.Column
          title="ລວມທັງໝົດ"
          width={110}
          render={(_, record: Leave) => `${usedDaysByEmployee[idOf(record.employee) ?? ''] ?? 0} ມື້`}
        />
        <Table.Column
          title="ຍັງຈັກມື້"
          width={100}
          render={(_, record: Leave) => {
            if (typeof record.employee !== 'object') return '-';
            const used = usedDaysByEmployee[idOf(record.employee) ?? ''] ?? 0;
            const remaining = annualLeaveQuota(record.employee) - used;
            return remaining < 0 ? <Typography.Text type="danger">{OUT_OF_LEAVE_TEXT}</Typography.Text> : `${remaining} ມື້`;
          }}
        />
        <Table.Column
          title="ມື້ທີ່ຕ້ອງຕັດເງີນ x1"
          width={140}
          render={(_, record: Leave) => (record.deductDaysX1 != null ? `${record.deductDaysX1} ມື້` : '-')}
        />
        <Table.Column
          title="ປ"
          width={140}
          render={(_, record: Leave) => (record.deductDaysX2 != null ? `${record.deductDaysX2} ມື້` : '-')}
        />
        <Table.Column title="ຕັດເງີນຈັກເທົ່າ" dataIndex="deductAmount" width={110} render={(v) => v || '-'} />
        <Table.Column
          title="ຈຳນວນເງິນທີ່ຕັດ"
          width={140}
          render={(_, record: Leave) => (record.deductAmountTotal != null ? record.deductAmountTotal.toLocaleString() : '-')}
        />
        <Table.Column
          title="ລາຍລະອຽດ"
          width={220}
          ellipsis
          render={(_, record: Leave) => {
            const { over, rest } = leaveDetailParts(record);
            if (!over && !rest.length) return '-';
            return (
              <Tooltip title={[over, ...rest].filter(Boolean).join(' — ')}>
                {over && <Typography.Text type="danger">{over}</Typography.Text>}
                {over && rest.length ? ' — ' : ''}
                {rest.join(' — ')}
              </Tooltip>
            );
          }}
        />
        <Table.Column
          title="ຫມາຍເຫດ"
          width={180}
          ellipsis
          render={(_, record: Leave) => (record.deductNote ? <Tooltip title={record.deductNote}>{record.deductNote}</Tooltip> : '-')}
        />
        <Table.Column title="ສະຖານະ" dataIndex="status" width={110} render={(v) => <LeaveStatusTag status={v} />} />
        {isAdmin && (
          <Table.Column
            title="ຈັດການ"
            fixed="right"
            width={120}
            render={(_, record: Leave) => (
              <Space>
                <Button size="small" icon={<EditOutlined />} onClick={() => showEdit(record._id)} />
                <Popconfirm
                  title="ລຶບຄໍາຂໍລານີ້?"
                  description={
                    record.splitGroupId
                      ? 'ຄຳຂໍນີ້ຖືກແຍກເປັນ 2 ໃບ (ຄ່ອມວັນຄົບຮອບປີ) — ຈະລຶບພ້ອມກັນທັງຄູ່ ແລະລ້າງສະຖານະ "ລາ" ໃນລາຍງານການສະແກນຂອງວັນທີ່ກ່ຽວຂ້ອງອອກນຳ, ແກ້ບໍ່ໄດ້ຄືນ'
                      : 'ຈະລ້າງສະຖານະ "ລາ" ໃນລາຍງານການສະແກນຂອງວັນທີ່ກ່ຽວຂ້ອງອອກນຳ, ແກ້ບໍ່ໄດ້ຄືນ'
                  }
                  okText="ລຶບ"
                  okButtonProps={{ danger: true }}
                  cancelText="ບໍ່"
                  onConfirm={() => handleDelete(record._id)}
                >
                  <Button size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </Space>
            )}
          />
        )}
      </Table>
      </div>

      {output.printArea}

      <Modal {...modalProps} title="ຂໍລາງານ" destroyOnClose>
        <Form {...formProps} layout="vertical">
          {canApprove && (
            <Form.Item label="ພະນັກງານ" name="employee" rules={[{ required: true, message: 'ກະລຸນາເລືອກພະນັກງານ' }]}>
              <Select {...withLocalTextFilter(employeeSelect)} placeholder="ຄົ້ນຫາດ້ວຍລະຫັດ ຫຼື ຊື່" />
            </Form.Item>
          )}
          <Form.Item label="ຊ່ວງວັນທີລາ" name="range" rules={[{ required: true, message: 'ກະລຸນາເລືອກວັນທີ' }]}>
            <RangePicker
              style={{ width: '100%' }}
              format="DD/MM/YYYY"
              disabledDate={(current) => isDateTakenBy(createEmployeeId, [], current)}
              cellRender={(current, info) => renderTakenCell(current, info, createEmployeeId, [])}
              onChange={(dates) => {
                formProps.form?.setFieldsValue({
                  startDate: dates?.[0]?.toISOString(),
                  endDate: dates?.[1]?.toISOString(),
                });
              }}
            />
          </Form.Item>
          {createEmployeeId && (existingRangesByEmployee[createEmployeeId]?.length ?? 0) > 0 && (
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: -12, marginBottom: 12 }}>
              ວັນທີ່ມີສີແດງ = ພະນັກງານຄົນນີ້ລາ ຫຼື ລໍຖ້າອະນຸມັດຢູ່ແລ້ວ (ເລືອກຊ້ຳບໍ່ໄດ້)
            </Typography.Text>
          )}
          <Form.Item name="startDate" hidden>
            <Input />
          </Form.Item>
          <Form.Item name="endDate" hidden>
            <Input />
          </Form.Item>
          <Form.Item label="ເຫດຜົນ" name="reason">
            <Input.TextArea rows={3} placeholder="ລະບຸເຫດຜົນການລາ (ຖ້າມີ)" />
          </Form.Item>
          <Form.Item
            label="ຕັດເງີນຈັກເທົ່າ"
            name="deductAmount"
            tooltip="ຈຳນວນເງິນທີ່ຕັດ = (ເງິນເດືອນ ÷ 30) × ມື້ທີ່ຕ້ອງຕັດເງີນ x1 × ອັດຕານີ້ (X0=ບໍ່ຕັດ, X1=1 ເທົ່າ, X2=2 ເທົ່າ, X3=3 ເທົ່າ) — ອັດຕາຈະຖືກຕັ້ງອັດຕະໂນມັດ: X0 ເມື່ອ x1 ເປັນ 0, ຫຼື X1 ເມື່ອ x1 ຫຼາຍກວ່າ 0 ແລະຍັງບໍ່ໄດ້ເລືອກ (ປ່ຽນເປັນ X2/X3 ເອງໄດ້ພາຍຫຼັງ)"
          >
            <Select
              allowClear
              placeholder="ເລືອກອັດຕາ"
              options={[
                { label: 'X0 (ບໍ່ຕັດ)', value: 'X0' },
                { label: 'X1', value: 'X1' },
                { label: 'X2', value: 'X2' },
                { label: 'X3', value: 'X3' },
              ]}
            />
          </Form.Item>
          {canApprove && (
            <Form.Item label="ຫມາຍເຫດ" name="deductNote">
              <Input.TextArea rows={2} placeholder="ຫມາຍເຫດຈາກ HR (ຖ້າມີ)" />
            </Form.Item>
          )}
        </Form>
      </Modal>

      <Modal {...editModalProps} title="ແກ້ໄຂຄໍາຂໍລາ" destroyOnClose>
        <Form {...editFormProps} layout="vertical">
          {editQuery?.data?.data?.splitGroupId && (
            <Typography.Paragraph type="warning" style={{ marginBottom: 8 }}>
              ຄຳຂໍນີ້ຄ່ອມວັນຄົບຮອບ 1 ປີ ຈຶ່ງຖືກແຍກເປັນ 2 ໃບຜູກກັນ — ຖ້າແກ້ຊ່ວງວັນທີຢູ່ນີ້ ລະບົບຈະຖືວັນທີ່ໃສ່ນີ້ເປັນ "ຊ່ວງລວມທັງໝົດ" ຂອງທັງຄູ່ ແລ້ວຄິດໄລ່ທັງ 2 ໃບໃໝ່ອັດຕະໂນມັດ (ບໍ່ແມ່ນສະເພາະເຄິ່ງດຽວທີ່ກຳລັງແກ້)
            </Typography.Paragraph>
          )}
          <Form.Item label="ຊ່ວງວັນທີລາ" name="range" rules={[{ required: true, message: 'ກະລຸນາເລືອກວັນທີ' }]}>
            <RangePicker
              style={{ width: '100%' }}
              format="DD/MM/YYYY"
              disabledDate={(current) => isDateTakenBy(editEmployeeId, editExcludeIds, current)}
              cellRender={(current, info) => renderTakenCell(current, info, editEmployeeId, editExcludeIds)}
              onChange={(dates) => {
                editFormProps.form?.setFieldsValue({
                  startDate: dates?.[0]?.toISOString(),
                  endDate: dates?.[1]?.toISOString(),
                });
              }}
            />
          </Form.Item>
          {editEmployeeId && (existingRangesByEmployee[editEmployeeId]?.filter((r) => !editExcludeIds.includes(r.id)).length ?? 0) > 0 && (
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: -12, marginBottom: 12 }}>
              ວັນທີ່ມີສີແດງ = ພະນັກງານຄົນນີ້ລາ ຫຼື ລໍຖ້າອະນຸມັດຢູ່ແລ້ວ (ເລືອກຊ້ຳບໍ່ໄດ້)
            </Typography.Text>
          )}
          <Form.Item name="startDate" hidden>
            <Input />
          </Form.Item>
          <Form.Item name="endDate" hidden>
            <Input />
          </Form.Item>
          <Form.Item label="ເຫດຜົນ" name="reason">
            <Input.TextArea rows={3} placeholder="ລະບຸເຫດຜົນການລາ (ຖ້າມີ)" />
          </Form.Item>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
            "ມື້ທີ່ຕ້ອງຕັດເງີນ x1" ແລະ "ປ" ຄຳນວນອັດຕະໂນມັດຈາກວັນທີ່ລາ (ບໍ່ນັບວັນພັກຂອງພະນັກງານ) — ແກ້ໄຂໄດ້ສະເພາະອັດຕາທີ່ຕັດເງິນ ແລະ ໝາຍເຫດ
          </Typography.Paragraph>
          <Form.Item
            label="ຕັດເງີນຈັກເທົ່າ"
            name="deductAmount"
            tooltip="ຈຳນວນເງິນທີ່ຕັດ = (ເງິນເດືອນ ÷ 30) × ມື້ທີ່ຕ້ອງຕັດເງີນ x1 × ອັດຕານີ້ (X0=ບໍ່ຕັດ, X1=1 ເທົ່າ, X2=2 ເທົ່າ, X3=3 ເທົ່າ) — ອັດຕາຈະຖືກຕັ້ງອັດຕະໂນມັດ: X0 ເມື່ອ x1 ເປັນ 0, ຫຼື X1 ເມື່ອ x1 ຫຼາຍກວ່າ 0 ແລະຍັງບໍ່ໄດ້ເລືອກ (ປ່ຽນເປັນ X2/X3 ເອງໄດ້ພາຍຫຼັງ)"
          >
            <Select
              allowClear
              placeholder="ເລືອກອັດຕາ"
              options={[
                { label: 'X0 (ບໍ່ຕັດ)', value: 'X0' },
                { label: 'X1', value: 'X1' },
                { label: 'X2', value: 'X2' },
                { label: 'X3', value: 'X3' },
              ]}
            />
          </Form.Item>
          <Form.Item label="ຫມາຍເຫດ" name="deductNote">
            <Input.TextArea rows={2} placeholder="ຫມາຍເຫດຈາກ HR (ຖ້າມີ)" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
};

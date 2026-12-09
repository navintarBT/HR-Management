import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useModalForm, useSelect } from '@refinedev/antd';
import { useGetIdentity, useCreate, useDelete, useInvalidate, useList, useNotification } from '@refinedev/core';
import { Table, Button, Modal, Form, Select, DatePicker, TimePicker, Input, Space, Typography, Segmented } from 'antd';
import { PlusOutlined, EditOutlined, DeleteOutlined, LeftOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import type { Department, Employee, Identity, Overtime, Position } from '../../types';
import { OvertimeStatusTag, requestStatusText } from '../../components/StatusTags';
import { useTableStickyOffset } from '../../hooks/useTableStickyOffset';
import { withLocalTextFilter as withTextFilter } from '../../utils/selectFilters';
import { ALL_EMPLOYEES_PAGE_SIZE } from '../../utils/listLimits';
import { periodLabelOf, useSummaryOutput, type ColumnMark, type SummaryColumn } from '../leaves/summaryOutput';

const { RangePicker: TimeRangePicker } = TimePicker;
const { RangePicker: DateRangePicker } = DatePicker;

function idOf(value: unknown) {
  return value && typeof value === 'object' ? (value as { _id: string })._id : (value as string | undefined);
}

const employeeName = (v?: Employee | string) => (v && typeof v === 'object' ? `${v.firstName ?? ''} ${v.lastName ?? ''}` : '-');

// Overnight-safe: an OT range like 22:00-02:00 crosses midnight.
function computeHours(startTime: string, endTime: string): number {
  const [sh, sm] = startTime.split(':').map(Number);
  const [eh, em] = endTime.split(':').map(Number);
  let minutes = eh * 60 + em - (sh * 60 + sm);
  // <= 0, not < 0 — an equal start/end (00:00–00:00, the synthetic span a
  // "ແບບມື້" full-day OT entry is saved with) is a full day, not zero.
  if (minutes <= 0) minutes += 24 * 60;
  return Math.round((minutes / 60) * 100) / 100;
}

// The OT total as one figure: every full 24 hours is a ມື້, what's left is
// hours (and minutes) — 25 ຊມ. reads "1 ມື້ 1 ຊົ່ວໂມງ", 5.5 ຊມ. "5 ຊົ່ວໂມງ 30
// ນາທີ" rather than "5.5" (asked for 28/11/2026: two columns, total hours and
// days, confused people). Only whole days count — 47 ຊມ. is "1 ມື້ 23
// ຊົ່ວໂມງ", not 2 ມື້.
function formatOtTotal(hours: number): string {
  const totalMinutes = Math.round(hours * 60);
  const days = Math.floor(totalMinutes / (24 * 60));
  const wholeHours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [days > 0 && `${days} ມື້`, wholeHours > 0 && `${wholeHours} ຊົ່ວໂມງ`, minutes > 0 && `${minutes} ນາທີ`].filter(Boolean);
  return parts.length ? parts.join(' ') : '-';
}

// The OT hours marked in yellow in the print and the Excel — ລວມຊົ່ວໂມງ on
// ຈັດການ OT and ລວມ OT on ສະຫຼຸບ OT (asked for 2026-12-09).
const OT_HOURS_MARK: ColumnMark = { fill: '#FFF7CC', header: '#FFE58F', color: '#614700' };

// Shared by both pages: month nav + a free date-range, plus search/department/
// position — identical shape to what employees/list.tsx and the attendance
// reports already use, so it behaves the same way everywhere in the app.
function useOvertimeFilters() {
  const [range, setRange] = useState<[Dayjs, Dayjs]>(() => [dayjs().startOf('month'), dayjs().endOf('month')]);
  const goToMonth = (m: Dayjs) => setRange([m.startOf('month'), m.endOf('month')]);

  const [search, setSearch] = useState('');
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

  const matchesEmployee = (emp?: Employee) => {
    if (!emp) return false;
    if (search) {
      const q = search.trim().toLowerCase();
      const name = `${emp.firstName ?? ''} ${emp.lastName ?? ''}`.toLowerCase();
      const code = (emp.employeeCode ?? '').toLowerCase();
      if (!name.includes(q) && !code.includes(q)) return false;
    }
    if (departmentFilter && idOf(emp.department) !== departmentFilter) return false;
    if (positionFilter && idOf(emp.position) !== positionFilter) return false;
    return true;
  };

  // `extra` (ສະຫຼຸບ OT's ພິມ / ສົ່ງອອກ) goes at the end of the filters' row.
  const renderToolbar = (extra?: ReactNode) => (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Space wrap>
        <Button icon={<LeftOutlined />} onClick={() => goToMonth(range[0].subtract(1, 'month'))} />
        <Button onClick={() => goToMonth(dayjs())}>ເດືອນນີ້</Button>
        <Button icon={<RightOutlined />} onClick={() => goToMonth(range[0].add(1, 'month'))} />
        <Typography.Text strong>{range[0].format('MMMM YYYY')}</Typography.Text>
        <Typography.Text type="secondary">ຫຼືເລືອກຊ່ວງເອງ:</Typography.Text>
        <DateRangePicker value={range} onChange={(v) => v && v[0] && v[1] && setRange([v[0], v[1]])} format="DD/MM/YYYY" allowClear={false} />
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
        {extra}
      </Space>
    </Space>
  );

  // The filters in words, for a print's title.
  const departmentName = departmentQuery?.data?.data?.find((d) => d._id === departmentFilter)?.name;
  const positionName = allPositions.find((p) => p._id === positionFilter)?.name;
  const filterLabel = [
    departmentName && `ພະແນກ ${departmentName}`,
    positionName && `ຕຳແໜ່ງ ${positionName}`,
    search.trim() && `ຄົ້ນຫາ "${search.trim()}"`,
  ]
    .filter(Boolean)
    .join(' ');

  return {
    range,
    toolbar: renderToolbar(),
    renderToolbar,
    matchesEmployee,
    departmentFilter,
    positionFilter,
    search: search.trim(),
    filterLabel,
  };
}

// One row per employee — with 200+ people and possibly several OT entries
// each this month, the flat per-request list (ຈັດການ OT page) is too long to
// scan for "who's racking up OT hours". This rolls each employee's entries
// for the selected range into one line instead.
export const OvertimeSummaryGrid: React.FC = () => {
  const { range, renderToolbar, matchesEmployee, departmentFilter, positionFilter, search, filterLabel } = useOvertimeFilters();
  const rangeStartKey = range[0].format('YYYY-MM-DD');
  const rangeEndKey = range[1].format('YYYY-MM-DD');

  const { data: employeesData, isLoading: employeesLoading } = useList<Employee>({
    resource: 'employees',
    filters: [{ field: 'status', operator: 'eq', value: 'active' }],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE },
    sorters: [{ field: 'employeeCode', order: 'asc' }],
  });
  const allEmployees = employeesData?.data ?? [];

  const { data: otData, isLoading: otLoading } = useList<Overtime>({
    resource: 'overtime',
    filters: [
      { field: 'date', operator: 'gte', value: rangeStartKey },
      { field: 'date', operator: 'lte', value: rangeEndKey },
    ],
    pagination: { pageSize: 5000 },
  });
  const otRows = otData?.data ?? [];

  const summaryByEmployee = useMemo(() => {
    const map: Record<string, { approvedCount: number; approvedHours: number }> = {};
    for (const ot of otRows) {
      if (!ot.employee || ot.status !== 'approved') continue;
      const empId = idOf(ot.employee) ?? '';
      if (!map[empId]) map[empId] = { approvedCount: 0, approvedHours: 0 };
      map[empId].approvedCount += 1;
      map[empId].approvedHours += computeHours(ot.startTime, ot.endTime);
    }
    return map;
  }, [otRows]);

  // Only list employees who actually have OT this range — with 200+ staff,
  // a summary meant to answer "who racked up OT" shouldn't be buried under
  // everyone who didn't.
  const employees = useMemo(
    () => allEmployees.filter(matchesEmployee).filter((emp) => !!summaryByEmployee[emp._id]),
    [allEmployees, matchesEmployee, summaryByEmployee]
  );
  // Everyone with OT this range, whatever the filters — what ພິມ / ສົ່ງອອກ
  // ທັງໝົດ and the chosen departments take.
  const everyone = useMemo(() => allEmployees.filter((emp) => !!summaryByEmployee[emp._id]), [allEmployees, summaryByEmployee]);

  // ພິມ / ສົ່ງອອກ: the table's two figures, the OT total as the one merged
  // "X ມື້ Y ຊົ່ວໂມງ" the page shows (not split back into hours and days).
  const outputColumns: SummaryColumn[] = [
    {
      header: 'ຈຳນວນຄັ້ງ (ອະນຸມັດແລ້ວ)',
      printWidth: 140,
      sheetWidth: 14,
      value: (emp) => {
        const n = summaryByEmployee[emp._id]?.approvedCount ?? 0;
        return { text: String(n), cell: { value: n } };
      },
    },
    {
      header: 'ລວມ OT\nຄົບ 24 ຊົ່ວໂມງ = 1 ມື້',
      printWidth: 220,
      sheetWidth: 28,
      mark: OT_HOURS_MARK,
      value: (emp) => {
        const hours = summaryByEmployee[emp._id]?.approvedHours ?? 0;
        return { text: hours > 0 ? formatOtTotal(hours) : '-', bold: hours > 0 };
      },
    },
  ];
  const output = useSummaryOutput({
    prefix: 'ot-summary',
    name: 'ສະຫຼຸບ OT',
    fileName: `ot-summary_${rangeStartKey}_${rangeEndKey}`,
    periodLabel: periodLabelOf(range[0], range[1]),
    everyone,
    shown: employees,
    columns: outputColumns,
    departmentFilter,
    positionFilter,
    filterLabel,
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
        loading={employeesLoading || otLoading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        sticky={{ offsetHeader }}
        locale={{ emptyText: 'ບໍ່ມີໃຜເຮັດ OT ໃນຊ່ວງນີ້' }}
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
        <Table.Column
          title="ຈຳນວນຄັ້ງ (ອະນຸມັດແລ້ວ)"
          width={150}
          render={(_, emp: Employee) => summaryByEmployee[emp._id]?.approvedCount ?? 0}
        />
        <Table.Column
          title={
            <span>
              ລວມ OT
              <br />
              <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 'normal' }}>
                ຄົບ 24 ຊົ່ວໂມງ = 1 ມື້
              </Typography.Text>
            </span>
          }
          width={200}
          render={(_, emp: Employee) => {
            const hours = summaryByEmployee[emp._id]?.approvedHours ?? 0;
            return hours > 0 ? <Typography.Text strong>{formatOtTotal(hours)}</Typography.Text> : '-';
          }}
        />
      </Table>
      </div>
      {output.printArea}
    </div>
  );
};

// An OT entry whose employee came with it (the list populates it).
type OvertimeRow = Overtime & { employee: Employee };
const hasOtEmployee = (ot: Overtime): ot is OvertimeRow => !!ot.employee && typeof ot.employee === 'object';
const isFullDay = (ot: Overtime) => ot.startTime === '00:00' && ot.endTime === '00:00';
// One entry's ລວມຊົ່ວໂມງ: 24 hours (a whole day, the most an entry has) reads
// "1 ມື້" rather than "24 ຊມ." (asked for 2026-12-09).
const otHoursText = (hours: number) => (hours >= 24 ? '1 ມື້' : `${hours} ຊມ.`);
// The same in Excel, where the cell stays a number of hours.
const OT_HOURS_FORMAT = '[>=24]"1 ມື້";General" ຊມ."';

// ພິມ / ສົ່ງອອກ on ຈັດການ OT (2026-12-05): a line per entry as the table shows it.
const OT_OUTPUT_COLUMNS: SummaryColumn<OvertimeRow>[] = [
  { header: 'ວັນທີ່/ເດືອນ/ປີ', printWidth: 72, sheetWidth: 13, value: (ot) => ({ text: dayjs(ot.date).format('DD/MM/YYYY') }) },
  { header: 'ຈັກໂມງຫາຈັກໂມງ', printWidth: 88, sheetWidth: 15, value: (ot) => ({ text: isFullDay(ot) ? 'ເຕັມມື້' : `${ot.startTime} - ${ot.endTime}` }) },
  {
    header: 'ລວມຊົ່ວໂມງ',
    printWidth: 64,
    sheetWidth: 12,
    mark: OT_HOURS_MARK,
    value: (ot) => {
      const h = computeHours(ot.startTime, ot.endTime);
      return { text: otHoursText(h), cell: { value: h, numFmt: OT_HOURS_FORMAT } };
    },
  },
  { header: 'ເຫດຜົນ', printWidth: 170, sheetWidth: 30, text: true, value: (ot) => ({ text: ot.reason || '-' }) },
  { header: 'ຜູ້ອະນຸມັດ', printWidth: 130, sheetWidth: 22, value: (ot) => ({ text: ot.approver && typeof ot.approver === 'object' ? employeeName(ot.approver as Employee) : '-' }) },
  { header: 'ໝາຍເຫດ', printWidth: 130, sheetWidth: 26, text: true, value: (ot) => ({ text: ot.note || '' }) },
  { header: 'ສະຖານະ', printWidth: 80, sheetWidth: 13, value: (ot) => requestStatusText(ot.status) },
];
// ລວມ of the approved entries only, as ສະຫຼຸບ OT counts them.
const otOutputTotals = (items: OvertimeRow[]) => {
  const hours = items.filter((ot) => ot.status === 'approved').reduce((n, ot) => n + computeHours(ot.startTime, ot.endTime), 0);
  return OT_OUTPUT_COLUMNS.map((c) => {
    if (c.header === 'ລວມຊົ່ວໂມງ') return { text: hours > 0 ? formatOtTotal(hours) : '-', cell: { value: Math.round(hours * 100) / 100, numFmt: 'General" ຊມ."' } };
    if (c.header === 'ສະຖານະ') return { text: 'ສະເພາະອະນຸມັດແລ້ວ' };
    return null;
  });
};

export const OvertimeDetailList: React.FC = () => {
  const { data: identity } = useGetIdentity<Identity>();
  const canWrite = identity?.role === 'admin' || identity?.role === 'manager';
  const isAdmin = identity?.role === 'admin';

  const { range, renderToolbar, matchesEmployee, departmentFilter, positionFilter, search, filterLabel } = useOvertimeFilters();
  const rangeStartKey = range[0].format('YYYY-MM-DD');
  const rangeEndKey = range[1].format('YYYY-MM-DD');

  const { data: otData, isLoading, refetch } = useList<Overtime>({
    resource: 'overtime',
    filters: [
      { field: 'date', operator: 'gte', value: rangeStartKey },
      { field: 'date', operator: 'lte', value: rangeEndKey },
    ],
    sorters: [{ field: 'date', order: 'desc' }],
    pagination: { pageSize: 2000 },
  });
  const allRows = otData?.data ?? [];
  const rows = useMemo(
    () => allRows.filter((ot) => matchesEmployee(typeof ot.employee === 'object' ? ot.employee : undefined)),
    [allRows, matchesEmployee]
  );
  const output = useSummaryOutput<OvertimeRow>({
    prefix: 'ot-manage',
    name: 'ລາຍການ OT',
    fileName: `ot-requests_${rangeStartKey}_${rangeEndKey}`,
    periodLabel: periodLabelOf(range[0], range[1]),
    // Every entry in the range, whatever the filters — what ທັງໝົດ and the chosen departments take.
    everyone: allRows.filter(hasOtEmployee),
    shown: rows.filter(hasOtEmployee),
    columns: OT_OUTPUT_COLUMNS,
    employeeOf: (ot) => ot.employee,
    totals: otOutputTotals,
    departmentFilter,
    positionFilter,
    filterLabel,
    narrowed: !!search,
  });

  const { selectProps: employeeSelect } = useSelect<Employee>({
    resource: 'employees',
    optionLabel: (item) => (item.employeeCode ? `${item.employeeCode} - ${item.firstName} ${item.lastName}` : `${item.firstName} ${item.lastName}`),
    optionValue: '_id',
    filters: [{ field: 'status', operator: 'eq', value: 'active' }],
    pagination: { pageSize: ALL_EMPLOYEES_PAGE_SIZE, mode: 'server' },
  });

  const { modalProps, formProps, show, close } = useModalForm<Overtime>({
    resource: 'overtime',
    action: 'create',
    // Without this, Refine's default post-submit redirect bounces to
    // /overtime's own list route, which immediately redirects to
    // /overtime/summary via its index route — same fix as the leaves pages.
    redirect: false,
  });
  const createEmployeeId = Form.useWatch('employee', formProps.form);

  // Two distinct ways to log OT, picked explicitly rather than inferred from
  // what's filled in — mixing "one day with an exact time range" and "several
  // days at once" in a single field left it ambiguous whether multiple days
  // shared one time or each needed its own.
  // 'time': the original flow — exactly one day, plus the exact hours worked.
  // 'day': several whole OT days at once with no hour-by-hour entry (the
  // common case for "did OT 3 days this month") — each gets a synthetic
  // 00:00–00:00 span, which the existing overnight-wrap hour math already
  // turns into exactly 24.00h, i.e. exactly 1 ມື້ under the same "ນັບເປັນມື້
  // (24 ຊົ່ວໂມງ/ມື້)" rule the summary page already uses — no schema or
  // reporting change needed, just the UI never asks for a time in this mode.
  const [otMode, setOtMode] = useState<'time' | 'day'>('time');
  const { mutate: createOtForDate } = useCreate();
  const [submittingMany, setSubmittingMany] = useState(false);
  const submitCreate = async (values: any) => {
    if (otMode === 'time') {
      formProps.onFinish?.({ ...values, date: values.date ? dayjs(values.date).toISOString() : undefined });
      return;
    }
    const dates: Dayjs[] = Array.isArray(values.date) ? values.date : values.date ? [values.date] : [];
    setSubmittingMany(true);
    const { date: _date, ...rest } = values;
    let succeeded = 0;
    for (const d of dates) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        createOtForDate(
          { resource: 'overtime', values: { ...rest, startTime: '00:00', endTime: '00:00', date: d.toISOString() } },
          {
            onSuccess: () => {
              succeeded += 1;
              resolve();
            },
            onError: () => resolve(),
          }
        );
      });
    }
    setSubmittingMany(false);
    notify?.({
      type: succeeded === dates.length ? 'success' : 'error',
      message: `ບັນທຶກ OT ສຳເລັດ ${succeeded}/${dates.length} ມື້`,
    });
    formProps.form?.resetFields();
    close();
    invalidate({ resource: 'overtime', invalidates: ['list'] });
    refetch();
  };

  const {
    modalProps: editModalProps,
    formProps: editFormProps,
    show: showEdit,
    query: editQuery,
  } = useModalForm<Overtime>({
    resource: 'overtime',
    action: 'edit',
    redirect: false,
  });
  const submitEdit = (values: any) =>
    editFormProps.onFinish?.({ ...values, date: values.date ? dayjs(values.date).toISOString() : undefined });
  const editEmployeeId = Form.useWatch('employee', editFormProps.form);

  // A person can't sign off on their own OT — checked here for immediate
  // feedback, and again server-side (the real enforcement) in case this is
  // ever bypassed some other way.
  const notSelfApprover = (employeeId?: string) => [
    {
      validator: (_: unknown, value?: string) =>
        value && employeeId && value === employeeId
          ? Promise.reject(new Error('ຜູ້ອະນຸມັດ ຈະເປັນຄົນດຽວກັນກັບຄົນທີ່ເຮັດ OT ບໍ່ໄດ້'))
          : Promise.resolve(),
    },
  ];

  useEffect(() => {
    const record = editQuery?.data?.data;
    if (!record) return;
    editFormProps.form?.setFieldsValue({
      employee: idOf(record.employee),
      date: dayjs(record.date),
      time: [dayjs(record.startTime, 'HH:mm'), dayjs(record.endTime, 'HH:mm')],
      reason: record.reason,
      note: record.note,
      approver: idOf(record.approver),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editQuery?.data?.data]);

  const { mutate: deleteOvertime } = useDelete();
  const invalidate = useInvalidate();
  const { open: notify } = useNotification();

  const refreshAll = () => {
    invalidate({ resource: 'overtime', invalidates: ['list'] });
    refetch();
  };

  const handleDelete = (id: string) => {
    deleteOvertime(
      { resource: 'overtime', id },
      {
        onSuccess: () => {
          notify?.({ type: 'success', message: 'ລຶບສຳເລັດ' });
          refreshAll();
        },
        onError: () => notify?.({ type: 'error', message: 'ລຶບບໍ່ສຳເລັດ' }),
      }
    );
  };

  const { ref: toolbarRef, stackTop, offsetHeader } = useTableStickyOffset();

  return (
    <div>
      {/* The page itself — the print is output.printArea below. */}
      <div className={output.noPrintClass}>
      <div ref={toolbarRef} style={{ position: 'sticky', top: stackTop, zIndex: 9, background: 'var(--app-surface-bg)', paddingBottom: 16 }}>
        <Space direction="vertical" style={{ width: '100%' }}>
          {renderToolbar(output.buttons)}
          {canWrite && (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => show()}>
              ສະເໜີ OT
            </Button>
          )}
        </Space>
      </div>

      <Table dataSource={rows} loading={isLoading} rowKey="_id" scroll={{ x: 'max-content' }} sticky={{ offsetHeader }}>
        <Table.Column
          title="ລະຫັດ"
          width={90}
          render={(_, record: Overtime) => (typeof record.employee === 'object' ? record.employee?.employeeCode : undefined) || '-'}
        />
        <Table.Column title="ວັນທີ່/ເດືອນ/ປີ" width={120} render={(_, record: Overtime) => dayjs(record.date).format('DD/MM/YYYY')} />
        <Table.Column title="ຜູ້ສະເໜີ" width={160} render={(_, record: Overtime) => employeeName(record.employee as Employee)} />
        <Table.Column
          title="ພະແນກ"
          width={130}
          render={(_, record: Overtime) => {
            const dept = typeof record.employee === 'object' ? record.employee?.department : undefined;
            return (dept && typeof dept === 'object' ? dept.name : undefined) || '-';
          }}
        />
        <Table.Column
          title="ຕຳແໜ່ງ"
          width={130}
          render={(_, record: Overtime) => {
            const position = typeof record.employee === 'object' ? record.employee?.position : undefined;
            return (position && typeof position === 'object' ? position.name : undefined) || '-';
          }}
        />
        <Table.Column
          title="ຈັກໂມງຫາຈັກໂມງ"
          width={140}
          render={(_, record: Overtime) =>
            record.startTime === '00:00' && record.endTime === '00:00' ? (
              <Typography.Text type="secondary">ເຕັມມື້</Typography.Text>
            ) : (
              `${record.startTime} - ${record.endTime}`
            )
          }
        />
        <Table.Column
          title="ລວມຊົ່ວໂມງ"
          width={110}
          render={(_, record: Overtime) => otHoursText(computeHours(record.startTime, record.endTime))}
        />
        <Table.Column title="ເຫດຜົນ" dataIndex="reason" width={180} ellipsis />
        <Table.Column title="ຜູ້ອະນຸມັດ" width={150} render={(_, record: Overtime) => employeeName(record.approver as Employee)} />
        <Table.Column title="ໝາຍເຫດ" dataIndex="note" width={150} ellipsis />
        <Table.Column title="ສະຖານະ" dataIndex="status" width={110} render={(v) => <OvertimeStatusTag status={v} />} />
        {(canWrite || isAdmin) && (
          <Table.Column
            title="ຈັດການ"
            fixed="right"
            width={200}
            render={(_, record: Overtime) => (
              <Space>
                {canWrite && <Button size="small" icon={<EditOutlined />} onClick={() => showEdit(record._id)} />}
                {isAdmin && <Button size="small" danger icon={<DeleteOutlined />} onClick={() => handleDelete(record._id)} />}
              </Space>
            )}
          />
        )}
      </Table>
      </div>

      {output.printArea}

      <Modal
        {...modalProps}
        confirmLoading={modalProps.confirmLoading || submittingMany}
        title="ສະເໜີ OT"
        afterClose={() => {
          refreshAll();
          setOtMode('time');
        }}
      >
        <Form {...formProps} onFinish={submitCreate} layout="vertical">
          <Form.Item label="ພະນັກງານ" name="employee" rules={[{ required: true, message: 'ກະລຸນາເລືອກພະນັກງານ' }]}>
            <Select {...withTextFilter(employeeSelect)} placeholder="ຄົ້ນຫາດ້ວຍລະຫັດ ຫຼື ຊື່" />
          </Form.Item>
          <Form.Item label="ຜູ້ອະນຸມັດ" name="approver" rules={notSelfApprover(createEmployeeId)}>
            <Select {...withTextFilter(employeeSelect)} allowClear placeholder="ຄົ້ນຫາດ້ວຍລະຫັດ ຫຼື ຊື່" />
          </Form.Item>
          <Form.Item label="ຮູບແບບ">
            <Segmented
              block
              value={otMode}
              onChange={(v) => {
                setOtMode(v as 'time' | 'day');
                formProps.form?.resetFields(['date']);
              }}
              options={[
                { label: 'ແບບເວລາ (ວັນດຽວ, ລະບຸໂມງ)', value: 'time' },
                { label: 'ແບບມື້ (ຫຼາຍວັນ, ເຕັມມື້)', value: 'day' },
              ]}
            />
          </Form.Item>
          {otMode === 'time' ? (
            <>
              <Form.Item label="ວັນທີ່" name="date" rules={[{ required: true, message: 'ກະລຸນາເລືອກວັນທີ່' }]}>
                <DatePicker style={{ width: '100%' }} format="DD/MM/YYYY" />
              </Form.Item>
              <Form.Item label="ຈັກໂມງຫາຈັກໂມງ" name="time" rules={[{ required: true, message: 'ກະລຸນາເລືອກເວລາ' }]}>
                <TimeRangePicker
                  style={{ width: '100%' }}
                  format="HH:mm"
                  order={false}
                  onChange={(dates) => {
                    formProps.form?.setFieldsValue({
                      startTime: dates?.[0]?.format('HH:mm'),
                      endTime: dates?.[1]?.format('HH:mm'),
                    });
                  }}
                />
              </Form.Item>
              <Form.Item name="startTime" hidden>
                <Input />
              </Form.Item>
              <Form.Item name="endTime" hidden>
                <Input />
              </Form.Item>
            </>
          ) : (
            <Form.Item
              label="ວັນທີ່ (ເລືອກໄດ້ຫຼາຍວັນ)"
              name="date"
              rules={[{ required: true, message: 'ກະລຸນາເລືອກຢ່າງໜ້ອຍໜຶ່ງວັນ' }]}
              tooltip="ແຕ່ລະວັນທີ່ເລືອກຈະນັບເປັນ OT ເຕັມມື້ (24 ຊົ່ວໂມງ) — ບໍ່ຕ້ອງລະບຸໂມງ"
            >
              <DatePicker multiple maxTagCount="responsive" style={{ width: '100%' }} format="DD/MM/YYYY" />
            </Form.Item>
          )}
          <Form.Item label="ເຫດຜົນ" name="reason">
            <Input.TextArea rows={2} placeholder="ລະບຸເຫດຜົນທີ່ຕ້ອງເຮັດ OT" />
          </Form.Item>
          <Form.Item label="ໝາຍເຫດ" name="note">
            <Input.TextArea rows={2} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal {...editModalProps} title="ແກ້ໄຂ OT" afterClose={refreshAll}>
        <Form {...editFormProps} onFinish={submitEdit} layout="vertical">
          <Form.Item label="ພະນັກງານ" name="employee" rules={[{ required: true, message: 'ກະລຸນາເລືອກພະນັກງານ' }]}>
            <Select {...withTextFilter(employeeSelect)} placeholder="ຄົ້ນຫາດ້ວຍລະຫັດ ຫຼື ຊື່" />
          </Form.Item>
          <Form.Item label="ຜູ້ອະນຸມັດ" name="approver" rules={notSelfApprover(editEmployeeId)}>
            <Select {...withTextFilter(employeeSelect)} allowClear placeholder="ຄົ້ນຫາດ້ວຍລະຫັດ ຫຼື ຊື່" />
          </Form.Item>
          <Form.Item label="ວັນທີ່" name="date" rules={[{ required: true, message: 'ກະລຸນາເລືອກວັນທີ່' }]}>
            <DatePicker style={{ width: '100%' }} format="DD/MM/YYYY" />
          </Form.Item>
          <Form.Item label="ຈັກໂມງຫາຈັກໂມງ" name="time" rules={[{ required: true, message: 'ກະລຸນາເລືອກເວລາ' }]}>
            <TimeRangePicker
              style={{ width: '100%' }}
              format="HH:mm"
              order={false}
              onChange={(dates) => {
                editFormProps.form?.setFieldsValue({
                  startTime: dates?.[0]?.format('HH:mm'),
                  endTime: dates?.[1]?.format('HH:mm'),
                });
              }}
            />
          </Form.Item>
          <Form.Item name="startTime" hidden>
            <Input />
          </Form.Item>
          <Form.Item name="endTime" hidden>
            <Input />
          </Form.Item>
          <Form.Item label="ເຫດຜົນ" name="reason">
            <Input.TextArea rows={2} />
          </Form.Item>
          <Form.Item label="ໝາຍເຫດ" name="note">
            <Input.TextArea rows={2} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
};

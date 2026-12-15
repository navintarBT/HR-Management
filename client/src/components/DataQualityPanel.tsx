import { useMemo, useState } from 'react';
import { useCustom, useGetIdentity } from '@refinedev/core';
import { useNavigate } from 'react-router-dom';
import { Input, Modal, Table, Tag, Typography } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { API_URL } from '../providers/axios';
import type { DashboardDataQuality, DataQualityPerson, Identity } from '../types';
import { EmployeeStatusTag } from './StatusTags';
import { DEFAULT_ANNUAL_LEAVE_DAYS } from '../utils/leaveQuota';

export const DATA_QUALITY_LABELS: Record<keyof DashboardDataQuality, string> = {
  missingPosition: 'ບໍ່ມີຕຳແໜ່ງ',
  missingDepartment: 'ບໍ່ມີພະແນກ',
  missingHireDate: 'ບໍ່ມີວັນທີ່ເລີ່ມງານ',
  missingEmploymentType: 'ບໍ່ມີປະເພດການຈ້າງ',
  missingEmail: 'ບໍ່ມີອີເມວ',
  missingReportingLine: 'ບໍ່ມີຫົວໜ້າງານ/ຕຳແໜ່ງ',
  missingRestDay: 'ບໍ່ມີວັນພັກປະຈຳ',
  missingDeviceCode: 'ບໍ່ມີລະຫັດສະແກນ',
  stuckDrafts: 'ຍັງເປັນຮ່າງ (draft)',
  resignedNoTerminationDate: 'ລາອອກແຕ່ບໍ່ມີວັນທີ່ອອກ',
  missingSalary: 'ບໍ່ມີເງິນເດືອນ',
  missingAnnualLeaveDays: `ບໍ່ມີວັນພັກປະຈຳປີ (ໃຊ້ ${DEFAULT_ANNUAL_LEAVE_DAYS} ມື້)`,
};

export type DataQualityEntry = { key: keyof DashboardDataQuality; label: string; count: number };

// The checks that found someone, in DATA_QUALITY_LABELS order.
export function dataQualityEntries(quality?: DashboardDataQuality): DataQualityEntry[] {
  if (!quality) return [];
  return (Object.keys(DATA_QUALITY_LABELS) as (keyof DashboardDataQuality)[])
    .map((key) => ({ key, label: DATA_QUALITY_LABELS[key], count: quality[key] ?? 0 }))
    .filter((e) => e.count > 0);
}

// The counts, for admin/manager only (the server refuses anyone else).
export function useDataQuality() {
  const { data: identity } = useGetIdentity<Identity>();
  const allowed = identity?.role === 'admin' || identity?.role === 'manager';
  const query = useCustom<DashboardDataQuality>({
    url: `${API_URL}/dashboard/data-quality`,
    method: 'get',
    queryOptions: { enabled: allowed },
  });
  return { allowed, isLoading: query.isLoading, entries: dataQualityEntries(query.data?.data) };
}

const fullName = (p: DataQualityPerson) => `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() || '-';

// The checks as tags; a tag opens who it found, and a name goes to that
// person's ແກ້ໄຂ (ເບິ່ງ for a manager, who can't edit) — asked for 2026-12-15,
// on ລາຍຊື່ພະນັກງານ and the dashboard alike.
export const DataQualityTags: React.FC<{ entries: DataQualityEntry[] }> = ({ entries }) => {
  const { data: identity } = useGetIdentity<Identity>();
  const canEdit = identity?.role === 'admin';
  const navigate = useNavigate();
  const [open, setOpen] = useState<DataQualityEntry | null>(null);
  const [search, setSearch] = useState('');

  const peopleQuery = useCustom<DataQualityPerson[]>({
    url: `${API_URL}/dashboard/data-quality/${open?.key ?? ''}`,
    method: 'get',
    queryOptions: { enabled: !!open },
  });
  const people = useMemo(() => {
    const all = open ? peopleQuery.data?.data ?? [] : [];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter((p) => fullName(p).toLowerCase().includes(q) || (p.employeeCode ?? '').toLowerCase().includes(q));
  }, [open, peopleQuery.data, search]);

  const goTo = (p: DataQualityPerson) => {
    setOpen(null);
    navigate(canEdit ? `/employees/edit/${p._id}` : `/employees/show/${p._id}`);
  };

  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {entries.map((e) => (
          <Tag
            key={e.key}
            color="warning"
            style={{ cursor: 'pointer', marginInlineEnd: 0 }}
            onClick={() => {
              setSearch('');
              setOpen(e);
            }}
          >
            {e.label}: {e.count}
          </Tag>
        ))}
      </div>
      <Modal
        open={!!open}
        title={open ? `${open.label} (${open.count} ຄົນ)` : undefined}
        onCancel={() => setOpen(null)}
        footer={null}
        width={720}
      >
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {canEdit ? 'ກົດທີ່ຊື່ ເພື່ອໄປໜ້າແກ້ໄຂຂອງຄົນນັ້ນ' : 'ກົດທີ່ຊື່ ເພື່ອເບິ່ງຂໍ້ມູນຂອງຄົນນັ້ນ'}
        </Typography.Paragraph>
        <Input
          allowClear
          prefix={<SearchOutlined />}
          placeholder="ຄົ້ນຫາລະຫັດ ຫຼື ຊື່ພະນັກງານ"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ marginBottom: 12, maxWidth: 280 }}
        />
        <Table<DataQualityPerson>
          dataSource={people}
          rowKey="_id"
          size="small"
          loading={peopleQuery.isLoading}
          pagination={{ pageSize: 20, showSizeChanger: false, hideOnSinglePage: true }}
          onRow={(p) => ({ onClick: () => goTo(p), style: { cursor: 'pointer' } })}
          locale={{ emptyText: 'ບໍ່ມີ' }}
        >
          <Table.Column<DataQualityPerson> title="ລະຫັດ" width={90} render={(_, p) => p.employeeCode || '-'} />
          <Table.Column<DataQualityPerson> title="ຊື່" render={(_, p) => <Typography.Link>{fullName(p)}</Typography.Link>} />
          <Table.Column<DataQualityPerson> title="ພະແນກ" render={(_, p) => p.department?.name || '-'} />
          <Table.Column<DataQualityPerson> title="ຕຳແໜ່ງ" render={(_, p) => p.position?.name || '-'} />
          <Table.Column<DataQualityPerson> title="ສະຖານະ" width={120} render={(_, p) => <EmployeeStatusTag status={p.status} />} />
        </Table>
      </Modal>
    </>
  );
};

import { useEffect, useMemo, useState } from 'react';
import { useCustom } from '@refinedev/core';
import { Alert, Button, Modal, Space, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { API_URL } from '../../providers/axios';
import type { Employee, RestDayAlert } from '../../types';
import { WEEKDAY_OPTIONS } from '../../utils/weekdays';
import { RecurringRestDialog } from '../schedule/recurringRestDialog';

// Monday first, the way the week is counted for rest days.
const daysLabel = (days: number[]) =>
  [...days]
    .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
    .map((d) => WEEKDAY_OPTIONS[d].label)
    .join(', ');

const fullName = (e: Employee) => `${e.firstName ?? ''} ${e.lastName ?? ''}`.trim() || '-';

// Whether the change HR has already planned puts the rest day where the scans
// say it is: every weekday they're marked ຂາດ becomes a rest day, and every
// rest day they keep coming in on stops being one.
function planFits(a: RestDayAlert): boolean {
  if (!a.planned) return false;
  const next = a.planned.newRestDay;
  return a.absentSameDay.every((s) => next.includes(s.day)) && a.workedOnRest.every((s) => !next.includes(s.day));
}

// ວັນພັກອາດບໍ່ຖືກ (asked for 2026-12-23, after 10388 and 10315): someone who
// keeps coming in on their rest day on file, or is marked ຂາດ on the same
// weekday, 3 weeks in a row or more — most likely the wrong rest day is on
// file, and every week it stays that way the nightly sweep marks another ຂາດ.
// A warning at the top of the dashboard while anyone still needs a look; its
// list opens the same 📅 dialog as ວາງແຜນວັນພັກ to move their rest day.
export function RestDayAlertBanner({ refreshSignal }: { refreshSignal: number }) {
  const query = useCustom<RestDayAlert[]>({ url: `${API_URL}/dashboard/rest-day-alerts`, method: 'get' });
  useEffect(() => {
    if (refreshSignal) query.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);
  const alerts = useMemo(() => query.data?.data ?? [], [query.data]);
  const open = alerts.filter((a) => !planFits(a));
  const planned = alerts.length - open.length;
  const [listOpen, setListOpen] = useState(false);
  const [moving, setMoving] = useState<Employee | null>(null);

  if (!open.length) return null;

  return (
    <>
      <Alert
        type="warning"
        showIcon
        style={{ marginTop: 16 }}
        message={<Typography.Text strong>ວັນພັກອາດບໍ່ຖືກ {open.length} ຄົນ</Typography.Text>}
        description={
          <>
            ມາສະແກນໃນວັນພັກຂອງຕົນ ຫຼື ຖືກໝາຍ ຂາດ ວັນດຽວກັນ 3 ອາທິດຕິດຂຶ້ນໄປ — ອາດຕັ້ງວັນພັກໄວ້ຜິດມື້. ກວດວ່າພັກແທ້ມື້ໃດ ແລ້ວປ່ຽນວັນພັກ;
            ຖ້າປ່ອຍໄວ້ ລະບົບຈະໝາຍ ຂາດ ທຸກອາທິດ.
            {planned > 0 && <Typography.Text type="secondary"> (ວາງແຜນປ່ຽນແລ້ວອີກ {planned} ຄົນ)</Typography.Text>}
          </>
        }
        action={
          <Button size="small" onClick={() => setListOpen(true)}>
            ເບິ່ງລາຍຊື່
          </Button>
        }
      />
      <Modal open={listOpen} title={`ວັນພັກອາດບໍ່ຖືກ (${alerts.length} ຄົນ)`} onCancel={() => setListOpen(false)} footer={null} width={1080}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          ອ່ານຈາກການສະແກນ 8 ອາທິດຫຼ້າສຸດ — ນັບແຕ່ອາທິດຕິດກັນຫຼ້າສຸດ, ບໍ່ນັບມື້ລາ ແລະ ມື້ທີ່ມີການຕັ້ງຄ່າສະເພາະມື້. ຄົນທີ່ປ່ຽນວັນພັກແລ້ວຈະຫາຍໄປເອງ.
        </Typography.Paragraph>
        <Table<RestDayAlert>
          dataSource={alerts}
          rowKey={(a) => a.employee._id}
          size="small"
          loading={query.isFetching}
          pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
        >
          <Table.Column<RestDayAlert> title="ລະຫັດ" width={80} render={(_, a) => a.employee.employeeCode || '-'} />
          <Table.Column<RestDayAlert>
            title="ຊື່"
            render={(_, a) => {
              const dept = typeof a.employee.department === 'object' ? a.employee.department?.name : undefined;
              const pos = typeof a.employee.position === 'object' ? a.employee.position?.name : undefined;
              return (
                <>
                  <div>{fullName(a.employee)}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {[dept, pos].filter(Boolean).join(' / ') || '-'}
                  </Typography.Text>
                </>
              );
            }}
          />
          <Table.Column<RestDayAlert>
            title="ວັນພັກໃນລະບົບ"
            width={130}
            render={(_, a) => (a.restNow.length ? daysLabel(a.restNow) : <Typography.Text type="danger">ບໍ່ມີວັນພັກ</Typography.Text>)}
          />
          <Table.Column<RestDayAlert>
            title="ສິ່ງທີ່ເຫັນ"
            render={(_, a) => (
              <>
                {a.workedOnRest.map((s) => (
                  <div key={`w${s.day}`}>
                    ມາເຮັດວຽກທຸກ<b>{WEEKDAY_OPTIONS[s.day].label}</b> (ວັນພັກ) {s.weeks} ອາທິດຕິດ
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}> · ແຕ່ {dayjs(s.since).format('DD/MM')}</Typography.Text>
                  </div>
                ))}
                {a.absentSameDay.map((s) => (
                  <div key={`a${s.day}`}>
                    <Typography.Text type="danger">ຂາດ</Typography.Text> ທຸກ<b>{WEEKDAY_OPTIONS[s.day].label}</b> {s.weeks} ອາທິດຕິດ
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}> · ແຕ່ {dayjs(s.since).format('DD/MM')}</Typography.Text>
                  </div>
                ))}
              </>
            )}
          />
          <Table.Column<RestDayAlert>
            title="ອາດພັກແທ້"
            width={120}
            render={(_, a) =>
              a.absentSameDay.length ? (
                <Typography.Text strong>{daysLabel(a.absentSameDay.map((s) => s.day))}</Typography.Text>
              ) : (
                <Typography.Text type="secondary">ກວດເບິ່ງ</Typography.Text>
              )
            }
          />
          <Table.Column<RestDayAlert>
            title="ແຜນ"
            width={210}
            render={(_, a) => (
              <Space direction="vertical" size={4}>
                {a.planned && (
                  <Tag color={planFits(a) ? 'success' : 'warning'} style={{ marginInlineEnd: 0, whiteSpace: 'normal' }}>
                    {planFits(a) ? 'ວາງແຜນແລ້ວ' : 'ມີແຜນ ແຕ່ອາດບໍ່ກົງ'}: {daysLabel(a.planned.newRestDay) || 'ບໍ່ມີວັນພັກ'} ແຕ່{' '}
                    {dayjs(a.planned.effectiveDate).format('DD/MM')}
                  </Tag>
                )}
                <Button size="small" onClick={() => setMoving(a.employee)}>
                  📅 ປ່ຽນວັນພັກ
                </Button>
              </Space>
            )}
          />
        </Table>
      </Modal>
      <RecurringRestDialog employee={moving} onClose={() => setMoving(null)} onSaved={() => query.refetch()} />
    </>
  );
}

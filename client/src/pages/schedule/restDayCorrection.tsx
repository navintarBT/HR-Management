import { useEffect, useState } from 'react';
import { useInvalidate, useNotification } from '@refinedev/core';
import { Alert, Button, DatePicker, Input, Modal, Popconfirm, Radio, Select, Space, Table, Tag, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import type { Employee, RestDayCorrectionAction, RestDayCorrectionPreview, RestDayCorrectionRecord } from '../../types';
import { API_URL, axiosInstance } from '../../providers/axios';
import { WEEKDAY_OPTIONS } from '../../utils/weekdays';

// ແກ້ວັນພັກຍ້ອນຫຼັງ (asked for 23/12/2026) — admin only, opened from the 📅
// dialog. "From … to … (before today), this person really rested on …": the
// history says so for those days, the nightly sweep's ຂາດ on the days that
// become rest days goes, and a former rest day with no scan becomes ຂາດ or a
// one-off ພັກ, as the admin picks. The server works it out and does it
// (server/src/utils/restDayCorrection.js); here it's shown before saving, and
// a correction can be undone as a whole.

type Choice = 'absent' | 'rest';

// Monday first, the way the week is counted for rest days.
const restDaysLabel = (days: number[] | undefined) =>
  days?.length
    ? [...days]
        .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
        .map((d) => WEEKDAY_OPTIONS[d].label)
        .join(', ')
    : 'ບໍ່ມີວັນພັກ';

const dayRange = (from: string, to: string) =>
  from === to ? dayjs(from).format('DD/MM/YYYY') : `${dayjs(from).format('DD/MM/YYYY')} – ${dayjs(to).format('DD/MM/YYYY')}`;

const ACTION_TEXT: Record<RestDayCorrectionAction, string> = {
  removeAbsent: 'ລຶບ ຂາດ ອອກ',
  keepPunished: 'ຂາດ ທີ່ HR ລົງໂທດໄວ້ ຍັງຢູ່',
  workedOnRest: 'ມີສະແກນ — ນັບເປັນມາເຮັດວຽກໃນວັນພັກ',
  rest: 'ບໍ່ມີບັນທຶກ — ເປັນມື້ພັກ',
  workDay: 'ມີສະແກນ — ນັບເປັນມື້ເຮັດວຽກ',
  unscanned: 'ບໍ່ມີສະແກນ',
  alreadyAbsent: 'ມີ ຂາດ ຢູ່ແລ້ວ — ຄືເກົ່າ',
  other: 'ມີບັນທຶກຢູ່ແລ້ວ — ຄືເກົ່າ',
  override: 'ມີແຜນລາຍວັນ (ກະ / ພັກ / ສັບປ່ຽນ) — ຕາມແຜນນັ້ນ ບໍ່ປ່ຽນ',
  leave: 'ຢູ່ໃນໃບລາ — ຄິດມື້ລາໃໝ່',
};

const CHOICE_TEXT: Record<Choice, string> = {
  absent: 'ລົງເປັນ ຂາດ',
  rest: 'ໃຫ້ເປັນມື້ພັກ (ພັກ)',
};

export const RestDayCorrectionDialog: React.FC<{ employee: Employee | null; onClose: () => void; onSaved: () => void }> = ({
  employee,
  onClose,
  onSaved,
}) => {
  const todayKey = dayjs().format('YYYY-MM-DD');
  const hireKey = employee?.hireDate ? dayjs(employee.hireDate).format('YYYY-MM-DD') : null;
  const invalidate = useInvalidate();
  const { open: notify } = useNotification();

  const [range, setRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [restDays, setRestDays] = useState<number[]>([]);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<{ key: string; data?: RestDayCorrectionPreview; error?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [past, setPast] = useState<RestDayCorrectionRecord[] | null>(null);
  const [pastReload, setPastReload] = useState(0);

  // Opening starts afresh, with the rest days on file today picked — after HR
  // set the right ones from now on, those are usually what was wrong before.
  useEffect(() => {
    if (!employee) return;
    setRange(null);
    setRestDays(employee.defaultRestDay ?? []);
    setChoice(null);
    setReason('');
    setPreview(null);
  }, [employee]);

  useEffect(() => {
    if (!employee) return;
    let stale = false;
    setPast(null);
    axiosInstance
      .get<RestDayCorrectionRecord[]>(`${API_URL}/rest-day-history/corrections`, { params: { employee: employee._id } })
      .then(({ data }) => {
        if (!stale) setPast(data);
      })
      .catch(() => {
        if (!stale) setPast([]);
      });
    return () => {
      stale = true;
    };
  }, [employee, pastReload]);

  const from = range ? range[0].format('YYYY-MM-DD') : null;
  const to = range ? range[1].format('YYYY-MM-DD') : null;
  const askKey = from && to ? `${from}|${to}|${[...restDays].sort().join(',')}` : null;

  // What it would do, asked again whenever the range or the days change.
  useEffect(() => {
    if (!employee || !askKey || !from || !to) return;
    let stale = false;
    const key = askKey;
    axiosInstance
      .post<RestDayCorrectionPreview>(`${API_URL}/rest-day-history/corrections/preview`, { employee: employee._id, from, to, restDays })
      .then(({ data }) => {
        if (!stale) setPreview({ key, data });
      })
      .catch((err) => {
        if (!stale) setPreview({ key, error: err?.response?.data?.message || 'ກວດບໍ່ສຳເລັດ' });
      });
    return () => {
      stale = true;
    };
  }, [employee, askKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Only the answer for what's picked right now.
  const current = preview && preview.key === askKey ? preview : null;
  const plan = current?.data;
  const canSave = !!plan && !plan.unchanged && !!reason.trim() && (!plan.needsChoice || !!choice);

  const save = async () => {
    if (!employee || !plan || !canSave) return;
    setSaving(true);
    try {
      const { data } = await axiosInstance.post<{ counts: RestDayCorrectionPreview['counts']; leavesRecalculated: number }>(
        `${API_URL}/rest-day-history/corrections`,
        { employee: employee._id, from, to, restDays, unscannedChoice: plan.needsChoice ? choice : null, reason: reason.trim() }
      );
      notify?.({
        type: 'success',
        message: `ແກ້ວັນພັກຍ້ອນຫຼັງແລ້ວ — ${dayRange(plan.from, plan.to)}: ${restDaysLabel(plan.restDays)}`,
        description: [
          data.counts.absencesRemoved ? `ລຶບ ຂາດ ${data.counts.absencesRemoved} ມື້` : '',
          data.leavesRecalculated ? `ຄິດໃບລາໃໝ່ ${data.leavesRecalculated} ໃບ` : '',
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
      });
      onSaved();
      invalidate({ resource: 'employees', invalidates: ['list'] });
      invalidate({ resource: 'leaves', invalidates: ['list'] });
      invalidate({ resource: 'attendance-daily', invalidates: ['list'] });
      invalidate({ resource: 'rest-day-history', invalidates: ['list'] });
      onClose();
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ບັນທຶກບໍ່ສຳເລັດ' });
    } finally {
      setSaving(false);
    }
  };

  const undo = async (id: string) => {
    try {
      const { data } = await axiosInstance.post<{ notRestored: number; leavesRecalculated: number }>(
        `${API_URL}/rest-day-history/corrections/${id}/undo`,
        {}
      );
      notify?.({
        type: 'success',
        message: 'ຍົກເລີກການແກ້ຍ້ອນຫຼັງແລ້ວ — ກັບຄືເກົ່າ',
        description: data.notRestored ? `${data.notRestored} ມື້ ມີບັນທຶກໃໝ່ແລ້ວ ຈຶ່ງບໍ່ໄດ້ໃສ່ ຂາດ ຄືນ` : undefined,
      });
      setPastReload((n) => n + 1);
      setPreview(null);
      onSaved();
      invalidate({ resource: 'employees', invalidates: ['list'] });
      invalidate({ resource: 'leaves', invalidates: ['list'] });
      invalidate({ resource: 'attendance-daily', invalidates: ['list'] });
      invalidate({ resource: 'rest-day-history', invalidates: ['list'] });
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ຍົກເລີກບໍ່ສຳເລັດ' });
    }
  };

  const dayText = (d: RestDayCorrectionPreview['days'][number]) =>
    d.action === 'unscanned' ? `${ACTION_TEXT.unscanned} — ${choice ? CHOICE_TEXT[choice] : 'ເລືອກດ້ານລຸ່ມ'}` : ACTION_TEXT[d.action];

  return (
    <Modal
      title={employee ? `ແກ້ວັນພັກຍ້ອນຫຼັງ — ${employee.employeeCode} ${employee.firstName} ${employee.lastName}` : ''}
      open={!!employee}
      onOk={save}
      onCancel={onClose}
      confirmLoading={saving}
      okText="ບັນທຶກການແກ້"
      okButtonProps={{ disabled: !canSave, className: 'rest-correction-save' }}
      cancelText="ປິດ"
      width={720}
      destroyOnClose
    >
      <Typography.Paragraph type="secondary">
        ສຳລັບວັນພັກໃນລະບົບທີ່ຜິດໃນມື້ທີ່ຜ່ານມາແລ້ວ: ເລືອກຊ່ວງວັນທີ (ເຖິງມື້ວານ) ແລະ ວັນພັກແທ້ໃນຊ່ວງນັ້ນ — ລະບົບຈະແກ້ປະຫວັດວັນພັກ, ລຶບ ຂາດ
        ທີ່ລະບົບລົງເອງໃນວັນພັກແທ້, ແລະ ຄິດໃບລາໃໝ່. ການສະແກນທີ່ມີຢູ່ບໍ່ຖືກແກ້. ມື້ນີ້ ແລະ ມື້ຂ້າງໜ້າ ໃຊ້ການປ່ຽນວັນພັກປົກກະຕິ.
      </Typography.Paragraph>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <div>
          <Typography.Text>ຊ່ວງວັນທີ</Typography.Text>
          <DatePicker.RangePicker
            className="rest-correction-range"
            style={{ width: '100%', marginTop: 4 }}
            format="DD/MM/YYYY"
            value={range}
            disabledDate={(d: Dayjs) => {
              const k = d.format('YYYY-MM-DD');
              return k >= todayKey || (!!hireKey && k < hireKey);
            }}
            onChange={(v) => setRange(v && v[0] && v[1] ? [v[0], v[1]] : null)}
          />
        </div>
        <div>
          <Typography.Text>ວັນພັກແທ້ໃນຊ່ວງນີ້</Typography.Text>
          <Select
            className="rest-correction-days"
            mode="multiple"
            style={{ width: '100%', marginTop: 4 }}
            options={WEEKDAY_OPTIONS}
            placeholder="ບໍ່ມີວັນພັກ"
            value={restDays}
            onChange={(v: number[]) => setRestDays(v)}
          />
        </div>

        {askKey && (
          <div className="rest-correction-preview" style={{ padding: '8px 12px', border: '1px solid var(--app-border-color, #d9d9d9)', borderRadius: 6 }}>
            {!current && <Typography.Text type="secondary">ກຳລັງກວດ…</Typography.Text>}
            {current?.error && <Typography.Text type="danger">{current.error}</Typography.Text>}
            {plan && (
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <div>
                  ຈະເປັນ: ພັກ <Typography.Text strong>{restDaysLabel(plan.restDays)}</Typography.Text> ຕະຫຼອດ{' '}
                  <Typography.Text strong>{dayRange(plan.from, plan.to)}</Typography.Text>
                  {from && plan.from !== from ? ` (ເລີ່ມແຕ່ວັນເລີ່ມວຽກ)` : ''}
                </div>
                <Typography.Text type="secondary">
                  ໃນລະບົບຕອນນີ້:{' '}
                  {plan.before.map((s) => `${dayRange(s.from, s.to)}: ${restDaysLabel(s.restDays)}`).join(' · ')}
                </Typography.Text>
                {plan.replaced.length > 0 && (
                  <Typography.Text type="warning">
                    ແທນການປ່ຽນວັນພັກທີ່ມີໃນຊ່ວງນີ້:{' '}
                    {plan.replaced.map((r) => `${restDaysLabel(r.newRestDay)} ແຕ່ ${dayjs(r.effectiveDate).format('DD/MM/YYYY')}`).join('; ')}
                  </Typography.Text>
                )}
                {plan.unchanged ? (
                  <Typography.Text type="secondary">ບໍ່ມີຫຍັງປ່ຽນ — ວັນພັກໃນຊ່ວງນີ້ເປັນແບບນີ້ຢູ່ແລ້ວ</Typography.Text>
                ) : (
                  <>
                    <Space size={[6, 6]} wrap>
                      <Tag color="green">ກາຍເປັນມື້ພັກ {plan.counts.toRest} ມື້</Tag>
                      <Tag color="blue">ກາຍເປັນມື້ເຮັດວຽກ {plan.counts.toWork} ມື້</Tag>
                      {plan.counts.absencesRemoved > 0 && <Tag color="red">ລຶບ ຂາດ {plan.counts.absencesRemoved} ມື້</Tag>}
                      {plan.counts.punishedKept > 0 && <Tag color="orange">ຂາດ ທີ່ລົງໂທດໄວ້ ຍັງຢູ່ {plan.counts.punishedKept} ມື້</Tag>}
                      {plan.counts.unscanned > 0 && <Tag color="gold">ວັນພັກເກົ່າທີ່ບໍ່ມີສະແກນ {plan.counts.unscanned} ມື້</Tag>}
                    </Space>
                    {plan.days.length > 0 && (
                      <Table
                        className="rest-correction-days-table"
                        size="small"
                        rowKey="date"
                        pagination={false}
                        scroll={{ y: 240 }}
                        dataSource={plan.days}
                        columns={[
                          { title: 'ວັນທີ', dataIndex: 'date', width: 150, render: (d: string) => dayjs(d).format('dddd DD/MM/YYYY') },
                          {
                            title: 'ກາຍເປັນ',
                            dataIndex: 'toRest',
                            width: 110,
                            render: (r: boolean) => (r ? <Tag color="green">ມື້ພັກ</Tag> : <Tag color="blue">ມື້ເຮັດວຽກ</Tag>),
                          },
                          { title: 'ຈະເປັນແນວໃດ', key: 'action', render: (_: unknown, d: RestDayCorrectionPreview['days'][number]) => dayText(d) },
                        ]}
                      />
                    )}
                    {plan.needsChoice && (
                      <Alert
                        type="warning"
                        showIcon
                        message={`ວັນພັກເກົ່າ ${plan.counts.unscanned} ມື້ ທີ່ບໍ່ມີສະແກນ — ຈະໃຫ້ເປັນຫຍັງ?`}
                        description={
                          <Radio.Group className="rest-correction-choice" value={choice} onChange={(e) => setChoice(e.target.value)}>
                            <Radio value="absent">{CHOICE_TEXT.absent}</Radio>
                            <Radio value="rest">{CHOICE_TEXT.rest}</Radio>
                          </Radio.Group>
                        }
                      />
                    )}
                    {plan.leavesAffected > 0 && (
                      <Typography.Text type="secondary">ໃບລາ {plan.leavesAffected} ໃບ ຈະຖືກຄິດມື້ລາໃໝ່ຕາມວັນພັກທີ່ແກ້</Typography.Text>
                    )}
                  </>
                )}
              </Space>
            )}
          </div>
        )}

        <div>
          <Typography.Text>ເຫດຜົນທີ່ແກ້ (ຕ້ອງໃສ່)</Typography.Text>
          <Input.TextArea
            className="rest-correction-reason"
            style={{ marginTop: 4 }}
            rows={2}
            maxLength={300}
            value={reason}
            placeholder="ເຊັ່ນ: ພັກແທ້ວັນພະຫັດ ແຕ່ລະບົບຕັ້ງເປັນວັນອັງຄານ"
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        {!!past?.length && (
          <div className="rest-correction-past" style={{ padding: '8px 12px', background: 'rgba(0, 0, 0, 0.03)', borderRadius: 6 }}>
            <Typography.Text strong>ການແກ້ຍ້ອນຫຼັງທີ່ຜ່ານມາ</Typography.Text>
            {past.map((c, i) => {
              const latestOpen = !c.undoneAt && !past.slice(0, i).some((p) => !p.undoneAt);
              return (
                <div key={c._id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
                  <Typography.Text type={c.undoneAt ? 'secondary' : undefined} delete={!!c.undoneAt}>
                    {dayRange(c.from, c.to)}: {restDaysLabel(c.restDays)}
                    <Typography.Text type="secondary">
                      {' '}
                      — {c.reason} ({dayjs(c.createdAt).format('DD/MM/YYYY HH:mm')}
                      {c.changedByEmail ? `, ${c.changedByEmail}` : ''})
                    </Typography.Text>
                  </Typography.Text>
                  {c.undoneAt ? (
                    <Tag>ຍົກເລີກແລ້ວ</Tag>
                  ) : (
                    latestOpen && (
                      <Popconfirm
                        title="ຍົກເລີກການແກ້ນີ້?"
                        description="ປະຫວັດວັນພັກ ແລະ ຂາດ ທີ່ລຶບອອກ ຈະກັບຄືເກົ່າ"
                        okText="ຍົກເລີກການແກ້"
                        cancelText="ບໍ່"
                        onConfirm={() => undo(c._id)}
                      >
                        <Button size="small" type="link" danger className="rest-correction-undo">
                          ຍົກເລີກ
                        </Button>
                      </Popconfirm>
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Space>
    </Modal>
  );
};

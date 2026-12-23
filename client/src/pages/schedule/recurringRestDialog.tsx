import { useEffect, useMemo, useRef, useState } from 'react';
import { useGetIdentity, useInvalidate, useNotification } from '@refinedev/core';
import { Button, DatePicker, Input, Modal, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import type { Employee, Identity, RestDayChangePlan, RestDayCorrectionRecord, RestDayHistory } from '../../types';
import { API_URL, axiosInstance } from '../../providers/axios';
import { WEEKDAY_OPTIONS } from '../../utils/weekdays';
import {
  upcomingMondays,
  effectiveRestrictedRestDays,
  REST_DAY_FROM_THE_START,
  takenBackToday,
  todayOutcome,
  TODAY_OUTCOME_TEXT,
} from '../../utils/restDays';
import { CorrectionDaysPreview, RestDayCorrectionDialog, type Choice } from './restDayCorrection';

// How many changes already in effect the dialog lists, latest first.
const PAST_SHOWN = 5;
// How far back a move may start (ຍ້າຍວັນພັກຍ້ອນຫຼັງ) — as the server allows.
const MAX_DAYS_BACK = 399;

// A row from before effective dates existed took effect the day it was made
// (as on ປະຫວັດປ່ຽນວັນພັກ).
const effectiveDateOf = (r: RestDayHistory) => r.effectiveDate ?? dayjs(r.createdAt).format('YYYY-MM-DD');

const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every((d) => b.includes(d));

// Monday first, the way the week is counted for rest days.
const restDaysLabel = (days: number[]) =>
  days.length
    ? [...days]
        .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
        .map((d) => WEEKDAY_OPTIONS[d].label)
        .join(', ')
    : 'ບໍ່ມີວັນພັກປະຈຳ';

// ຕັ້ງວັນພັກປະຈຳອາທິດ for one person (moved from ຕັ້ງຄ່າແຜນວຽກ to ວາງແຜນວັນພັກ
// on 15/11/2026, with all of moving rest days). Open with `employee`;
// `onSaved` refreshes what the page shows (with the date a saved change starts).
export const RecurringRestDialog: React.FC<{ employee: Employee | null; onClose: () => void; onSaved: (effectiveDate?: string) => void }> = ({
  employee,
  onClose,
  onSaved,
}) => {
  const recurringRestFor = employee;
  const setRecurringRestFor = (next: Employee | null) => {
    if (!next) onClose();
  };
  const todayKey = dayjs().format('YYYY-MM-DD');
  // The earliest start: their first day, and no further back than the server allows.
  const earliestStart = (() => {
    const limit = dayjs().subtract(MAX_DAYS_BACK, 'day').format('YYYY-MM-DD');
    const hired = recurringRestFor?.hireDate ? dayjs(recurringRestFor.hireDate).format('YYYY-MM-DD') : null;
    return hired && hired > limit ? hired : limit;
  })();
  const invalidate = useInvalidate();
  const { open: notify } = useNotification();
  // ແກ້ວັນພັກຍ້ອນຫຼັງ (days already past) is for an admin only.
  const { data: identity } = useGetIdentity<Identity>();
  const isAdmin = identity?.role === 'admin';
  const [correcting, setCorrecting] = useState(false);

  // A recurring weekly rest day — set once here and it applies to every
  // matching weekday automatically, with no per-day clicking and no Shift
  // rows. A change starts on any day, any weekday — next Monday unless another
  // day is picked (agreed 18/12/2026; from 15/11 it had to be a coming Monday).
  // From 24/12/2026 the day may be one already past (ຍ້າຍວັນພັກຍ້ອນຫຼັງ): the
  // days from it to yesterday are put right as well (restDayCorrection.js
  // applyBackdatedChange), shown day by day before saving. The server settles
  // today for a change covering today (settleToday); the dialog shows what
  // saving does, today included, with any change still waiting to take effect,
  // beforehand.
  // Changes not in effect yet, earliest first; null while loading.
  const [waitingRestChanges, setWaitingRestChanges] = useState<RestDayChangePlan['pending'] | null>(null);
  // Changes already in effect, latest first — only to look at.
  const [pastRestChanges, setPastRestChanges] = useState<RestDayHistory[]>([]);
  // The day it starts (YYYY-MM-DD); null until loaded.
  const [restStart, setRestStart] = useState<string | null>(null);
  // The days picked in the dialog; null until the waiting changes are in.
  const [recurringRestDay, setRecurringRestDay] = useState<number[] | null>(null);
  // Once days are picked by hand, moving the start date keeps them.
  const [restDaysTouched, setRestDaysTouched] = useState(false);
  const [restPlan, setRestPlan] = useState<{ days: number[]; start: string; plan?: RestDayChangePlan; error?: string } | null>(null);
  const [restReload, setRestReload] = useState(0);
  const [savingRestDay, setSavingRestDay] = useState(false);
  // A start date already past (ຍ້າຍວັນພັກຍ້ອນຫຼັງ, from 24/12/2026): those days
  // are put right too — former rest days with no scan become ຂາດ or ພັກ, as
  // picked here — and a note on why. Today's such move can be taken back today.
  const [unscannedChoice, setUnscannedChoice] = useState<Choice | null>(null);
  const [backdatedReason, setBackdatedReason] = useState('');
  const [corrections, setCorrections] = useState<RestDayCorrectionRecord[]>([]);

  // What's set for the start date picked: the waiting change on or before it,
  // else what applies today. The picker starts there, so nothing changes until
  // a day is actually picked.
  const restDaysSetFor = (start: string | null, waiting = waitingRestChanges) => {
    const from = start ?? todayKey;
    const inForce = (waiting ?? []).filter((c) => c.effectiveDate <= from);
    return inForce.length ? inForce[inForce.length - 1].newRestDay : recurringRestFor?.defaultRestDay ?? [];
  };
  const plannedRestDays = useMemo(() => restDaysSetFor(restStart), [recurringRestFor, waitingRestChanges, restStart]); // eslint-disable-line react-hooks/exhaustive-deps

  // Whose dialog the last load was for — a reload after cancelling a waiting
  // change keeps the date picked; opening the dialog starts afresh.
  const restLoadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!recurringRestFor) {
      restLoadedFor.current = null;
      return;
    }
    let stale = false;
    setWaitingRestChanges(null);
    setPastRestChanges([]);
    setRecurringRestDay(null);
    setRestPlan(null);
    setUnscannedChoice(null);
    setBackdatedReason('');
    setCorrections([]);
    axiosInstance
      .get<RestDayCorrectionRecord[]>(`${API_URL}/rest-day-history/corrections`, { params: { employee: recurringRestFor._id } })
      .then(({ data }) => {
        if (!stale) setCorrections(data);
      })
      .catch(() => undefined);
    axiosInstance
      .get<RestDayHistory[]>(`${API_URL}/rest-day-history`, {
        params: { employee: recurringRestFor._id, _sort: 'effectiveDate', _order: 'desc', _start: 0, _end: 30 },
      })
      .then(({ data }) => {
        if (!stale) setPastRestChanges(data.filter((r) => effectiveDateOf(r) <= todayKey).slice(0, PAST_SHOWN));
      })
      .catch(() => undefined);
    // What's waiting doesn't depend on the days asked about, and asking about
    // none can't trip over the position's ຂໍ້ຈຳກັດວັນພັກ.
    axiosInstance
      .post<RestDayChangePlan>(`${API_URL}/rest-day-history/preview`, { employee: recurringRestFor._id, restDays: [] })
      .then(({ data }) => {
        if (stale) return;
        const waiting = [...data.replaces, ...data.pending].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
        // Fresh, it starts next Monday, unless another day is picked.
        const reloading = restLoadedFor.current === recurringRestFor._id && restStart;
        restLoadedFor.current = recurringRestFor._id;
        const start = reloading ? restStart : data.defaultStart;
        setWaitingRestChanges(waiting);
        setRestStart(start);
        setRestDaysTouched(false);
        setRecurringRestDay(restDaysSetFor(start, waiting));
      })
      .catch((err) => {
        if (stale) return;
        setWaitingRestChanges([]);
        setRestStart(upcomingMondays(dayjs())[0].format('YYYY-MM-DD'));
        setRecurringRestDay(recurringRestFor.defaultRestDay ?? []);
        notify?.({ type: 'error', message: err?.response?.data?.message || 'ໂຫຼດການປ່ຽນວັນພັກບໍ່ສຳເລັດ' });
      });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recurringRestFor, restReload]);

  const pickRestStart = (start: string) => {
    setRestStart(start);
    if (!restDaysTouched) setRecurringRestDay(restDaysSetFor(start));
  };
  const pickRestDays = (days: number[]) => {
    setRestDaysTouched(true);
    setRecurringRestDay(days);
  };

  // What saving the picked days from the picked date would do, asked again
  // whenever either changes.
  // A start already past always asks: the days before today may differ from
  // what's set now.
  const pastStart = !!restStart && restStart < todayKey;
  useEffect(() => {
    if (!recurringRestFor || !recurringRestDay || !restStart || (!pastStart && sameDays(recurringRestDay, plannedRestDays))) return;
    let stale = false;
    const days = recurringRestDay;
    const start = restStart;
    axiosInstance
      .post<RestDayChangePlan>(`${API_URL}/rest-day-history/preview`, {
        employee: recurringRestFor._id,
        restDays: days,
        effectiveDate: start,
      })
      .then(({ data }) => {
        if (!stale) setRestPlan({ days, start, plan: data });
      })
      .catch((err) => {
        if (!stale) setRestPlan({ days, start, error: err?.response?.data?.message || 'ກວດການປ່ຽນວັນພັກບໍ່ສຳເລັດ' });
      });
    return () => {
      stale = true;
    };
  }, [recurringRestFor, recurringRestDay, restStart, plannedRestDays, pastStart]);

  const restDayChanged = !!recurringRestDay && (pastStart || !sameDays(recurringRestDay, plannedRestDays));
  // Only the answer for the days and date picked right now — an older one is
  // still on its way out while the next is asked.
  const currentRestPlan =
    restDayChanged && restPlan && restPlan.start === restStart && sameDays(restPlan.days, recurringRestDay!) ? restPlan : null;
  // A pick that lands on what's already in force that day only cancels the
  // waiting change(s) it replaces — with none, there's nothing to save.
  const canSaveRestDay =
    !!currentRestPlan?.plan &&
    !(currentRestPlan.plan.unchanged && (currentRestPlan.plan.backdated || !currentRestPlan.plan.replaces.length)) &&
    !(currentRestPlan.plan.backdated && currentRestPlan.plan.past?.needsChoice && !unscannedChoice);
  const shownRestPlan = currentRestPlan?.plan;
  const clearingRestDay = restDayChanged && recurringRestDay!.length === 0;

  // Quick picks for the start: today, tomorrow, next Monday (the default).
  const startPresets = useMemo(() => {
    const today = dayjs().startOf('day');
    const tomorrow = today.add(1, 'day');
    const nextMonday = upcomingMondays(today)[0];
    return [
      { label: 'ມື້ນີ້', value: today },
      { label: 'ມື້ອື່ນ', value: tomorrow },
      ...(nextMonday.isSame(tomorrow, 'day') ? [] : [{ label: 'ວັນຈັນໜ້າ', value: nextMonday }]),
    ];
  }, []);
  const startsToday = restStart === todayKey;
  // What saving does to today, for a change starting today.
  const todayNote =
    shownRestPlan?.startsToday && canSaveRestDay ? todayOutcome(shownRestPlan.startsToday, shownRestPlan.restDays, dayjs().day()) : null;

  const restrictedDaysForRecurring = effectiveRestrictedRestDays(recurringRestFor);
  const weekdayOptionsForRecurringRest = useMemo(
    () => WEEKDAY_OPTIONS.map((opt) => ({ ...opt, disabled: restrictedDaysForRecurring.includes(opt.value) })),
    [restrictedDaysForRecurring]
  );

  const afterRestDayChange = (effectiveDate?: string) => {
    onSaved(effectiveDate);
    invalidate({ resource: 'employees', invalidates: ['list'] });
    invalidate({ resource: 'leaves', invalidates: ['list'] });
  };

  // Queued shifts on a new rest day are listed in the dialog itself
  // (plan.conflicts), so saving needs no second confirm.
  const saveRecurringRest = async () => {
    if (!recurringRestFor || !recurringRestDay || !restStart || !canSaveRestDay) return;
    setSavingRestDay(true);
    try {
      const { data } = await axiosInstance.post<RestDayChangePlan>(`${API_URL}/rest-day-history`, {
        employee: recurringRestFor._id,
        restDays: recurringRestDay,
        effectiveDate: restStart,
        ...(pastStart ? { unscannedChoice, reason: backdatedReason.trim() || undefined } : {}),
      });
      const fromToday = data.effectiveDate === todayKey;
      notify?.({
        type: 'success',
        message: data.backdated
          ? `ບັນທຶກສຳເລັດ — ມີຜົນຍ້ອນຫຼັງແຕ່ ${dayjs(data.effectiveDate).format('DD/MM/YYYY')}`
          : data.unchanged
          ? fromToday
            ? 'ຍົກເລີກການປ່ຽນທີ່ມີຜົນມື້ນີ້ແລ້ວ — ວັນພັກກັບຄືເກົ່າ'
            : 'ຍົກເລີກການປ່ຽນທີ່ລໍຖ້າແລ້ວ'
          : `ບັນທຶກສຳເລັດ — ມີຜົນແຕ່ ${dayjs(data.effectiveDate).format('DD/MM/YYYY')}${fromToday ? ' (ມື້ນີ້)' : ''}`,
        description:
          [
            data.counts?.absencesRemoved ? `ລຶບ ຂາດ ${data.counts.absencesRemoved} ມື້` : '',
            data.keptOffToday ? TODAY_OUTCOME_TEXT.keptOff : '',
          ]
            .filter(Boolean)
            .join(' · ') || undefined,
      });
      setRecurringRestFor(null);
      afterRestDayChange(data.unchanged ? undefined : data.effectiveDate);
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ບັນທຶກບໍ່ສຳເລັດ' });
    } finally {
      setSavingRestDay(false);
    }
  };

  // A change that hasn't taken effect yet can be cancelled, and one made today
  // that started today can be taken back today (the server settles today
  // again) — any other in effect is changed by picking new days instead.
  // Today's back-dated move (its row dated where it started) is taken back as
  // a whole, the same day (restDayCorrection.js undoCorrection).
  const backdatedMoveOf = (r: RestDayHistory) =>
    r.source === 'correction'
      ? corrections.find(
          (c) => c.onward && !c.undoneAt && c.from === effectiveDateOf(r) && dayjs(c.createdAt).format('YYYY-MM-DD') === todayKey
        )
      : undefined;
  const undoBackdatedMove = async (id: string) => {
    try {
      await axiosInstance.post(`${API_URL}/rest-day-history/corrections/${id}/undo`, {});
      notify?.({ type: 'success', message: 'ຍົກເລີກການຍ້າຍວັນພັກຍ້ອນຫຼັງແລ້ວ — ກັບຄືເກົ່າ' });
      afterRestDayChange();
      invalidate({ resource: 'attendance-daily', invalidates: ['list'] });
      setRecurringRestFor(null);
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ຍົກເລີກບໍ່ສຳເລັດ' });
    }
  };

  const cancelRestChange = async (id: string, startedToday = false) => {
    try {
      await axiosInstance.delete(`${API_URL}/rest-day-history/${id}`);
      notify?.({ type: 'success', message: startedToday ? 'ຍົກເລີກການປ່ຽນມື້ນີ້ແລ້ວ — ວັນພັກກັບຄືເກົ່າ' : 'ຍົກເລີກການປ່ຽນວັນພັກທີ່ລໍຖ້າແລ້ວ' });
      afterRestDayChange();
      // That changes the rest day in force today, which the dialog read from
      // the page when it opened: it closes, and opens afresh.
      if (startedToday) setRecurringRestFor(null);
      else setRestReload((n) => n + 1);
    } catch (err: any) {
      notify?.({ type: 'error', message: err?.response?.data?.message || 'ຍົກເລີກບໍ່ສຳເລັດ' });
    }
  };


  return (
      <Modal
        title={recurringRestFor ? `ຕັ້ງວັນພັກປະຈຳອາທິດ — ${recurringRestFor.firstName} ${recurringRestFor.lastName}` : ''}
        open={!!recurringRestFor}
        onOk={saveRecurringRest}
        onCancel={() => setRecurringRestFor(null)}
        confirmLoading={savingRestDay}
        okText={clearingRestDay ? 'ຢືນຢັນຍົກເລີກວັນພັກປະຈຳ' : 'ບັນທຶກ'}
        okButtonProps={{ disabled: !canSaveRestDay, danger: clearingRestDay }}
        cancelText="ປິດ"
        destroyOnClose
      >
        <Typography.Paragraph type="secondary">
          ເລືອກວັນໃນອາທິດທີ່ຄົນນີ້ພັກປະຈຳ (ເລືອກໄດ້ຫຼາຍວັນ) — ລະບົບຈະຕັ້ງເປັນວັນພັກໃຫ້ທຸກວັນນັ້ນອັດຕະໂນມັດ ນັບແຕ່ວັນທີ່ມີຜົນເປັນຕົ້ນໄປ ໂດຍບໍ່ຕ້ອງກົດເລືອກທີລະວັນ — ມື້ກ່ອນວັນທີ່ມີຜົນຍັງຄືເກົ່າ; ວັນທີ່ມີຜົນເລືອກຍ້ອນຫຼັງໄດ້
        </Typography.Paragraph>
        <Typography.Paragraph style={{ marginBottom: 8 }}>
          ວັນພັກປະຈຸບັນ: <Typography.Text strong>{restDaysLabel(recurringRestFor?.defaultRestDay ?? [])}</Typography.Text>
          {isAdmin && (
            <Button size="small" type="link" className="rest-correction-open" onClick={() => setCorrecting(true)}>
              🛠 ແກ້ວັນພັກຍ້ອນຫຼັງ
            </Button>
          )}
        </Typography.Paragraph>
        {!!waitingRestChanges?.length && (
          <div style={{ marginBottom: 12, padding: '8px 12px', background: '#f9f0ff', borderRadius: 6 }}>
            <Typography.Text strong>ລໍຖ້າມີຜົນ</Typography.Text>
            {waitingRestChanges.map((c) => (
              <div key={c._id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
                <span>
                  ແຕ່ {dayjs(c.effectiveDate).format('dddd DD/MM/YYYY')}: {restDaysLabel(c.newRestDay)}
                </span>
                <Popconfirm
                  title="ຍົກເລີກການປ່ຽນນີ້?"
                  okText="ຍົກເລີກການປ່ຽນ"
                  cancelText="ບໍ່"
                  onConfirm={() => cancelRestChange(c._id)}
                >
                  <Button size="small" type="link" danger>
                    ຍົກເລີກ
                  </Button>
                </Popconfirm>
              </div>
            ))}
          </div>
        )}
        {pastRestChanges.length > 0 && (
          <div className="rest-past-changes" style={{ marginBottom: 12, padding: '8px 12px', background: 'rgba(0, 0, 0, 0.03)', borderRadius: 6 }}>
            <Typography.Text strong>
              ປະຫວັດ — ມີຜົນແລ້ວ{pastRestChanges.some((r) => takenBackToday(r, todayKey) || backdatedMoveOf(r)) ? '' : ' (ເບິ່ງຢ່າງດຽວ)'}
            </Typography.Text>
            {pastRestChanges.map((r) => (
              <div key={r._id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
                <Typography.Text type="secondary">
                  {effectiveDateOf(r) === REST_DAY_FROM_THE_START ? 'ຕັ້ງແຕ່ເລີ່ມຕົ້ນ' : `ແຕ່ ${dayjs(effectiveDateOf(r)).format('dddd DD/MM/YYYY')}`}
                  {effectiveDateOf(r) === todayKey ? ' (ມື້ນີ້)' : ''}: {restDaysLabel(r.newRestDay ?? [])}
                  {r.source === 'correction' && (
                    <Tag color="purple" style={{ marginLeft: 6 }}>
                      ແກ້ຍ້ອນຫຼັງ
                    </Tag>
                  )}
                </Typography.Text>
                {backdatedMoveOf(r) && (
                  <Popconfirm
                    title="ຍົກເລີກການຍ້າຍວັນພັກຍ້ອນຫຼັງນີ້?"
                    description="ວັນພັກ ແລະ ມື້ທີ່ຖືກແກ້ ຈະກັບຄືເກົ່າ"
                    okText="ຍົກເລີກການຍ້າຍ"
                    cancelText="ບໍ່"
                    onConfirm={() => undoBackdatedMove(backdatedMoveOf(r)!._id)}
                  >
                    <Button size="small" type="link" danger className="rest-backdated-undo">
                      ຍົກເລີກ
                    </Button>
                  </Popconfirm>
                )}
                {/* Made today and started today: can still be taken back today. */}
                {takenBackToday(r, todayKey) && (
                  <Popconfirm
                    title="ຍົກເລີກການປ່ຽນມື້ນີ້?"
                    description={`ວັນພັກຈະກັບເປັນ ${restDaysLabel(r.previousRestDay ?? [])} ຕັ້ງແຕ່ມື້ນີ້`}
                    okText="ຍົກເລີກການປ່ຽນ"
                    cancelText="ບໍ່"
                    onConfirm={() => cancelRestChange(r._id, true)}
                  >
                    <Button size="small" type="link" danger>
                      ຍົກເລີກ
                    </Button>
                  </Popconfirm>
                )}
              </div>
            ))}
          </div>
        )}
        <div style={{ marginBottom: 12 }}>
          <Typography.Text>ເລີ່ມມີຜົນແຕ່</Typography.Text>
          <DatePicker
            className="rest-start-picker"
            style={{ width: '100%', marginTop: 4 }}
            format="dddd DD/MM/YYYY"
            inputReadOnly
            allowClear={false}
            disabled={!restStart}
            value={restStart ? dayjs(restStart) : null}
            disabledDate={(d: Dayjs) => d.format('YYYY-MM-DD') < earliestStart}
            presets={startPresets}
            onChange={(d: Dayjs | null) => d && pickRestStart(d.format('YYYY-MM-DD'))}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {startsToday ? 'ມື້ນີ້ — ວັນພັກໃໝ່ມີຜົນທັນທີທີ່ບັນທຶກ. ' : ''}
            {pastStart ? 'ມື້ທີ່ຜ່ານມາແລ້ວ — ແຕ່ມື້ນັ້ນຫາມື້ວານຈະຖືກແກ້ຕາມວັນພັກໃໝ່ ແລະ ມີຜົນຕໍ່ມາເຖິງມື້ນີ້ ແລະ ຕໍ່ໄປ. ' : ''}
            ເລືອກໄດ້ວັນໃດກໍໄດ້ — ມື້ທີ່ຜ່ານມາແລ້ວ (ຍ້ອນຫຼັງ), ມື້ນີ້ ຫຼື ມື້ຂ້າງໜ້າ
          </Typography.Text>
        </div>
        <Typography.Text>ວັນພັກ</Typography.Text>
        <Select
          mode="multiple"
          style={{ width: '100%', marginTop: 4 }}
          options={weekdayOptionsForRecurringRest}
          placeholder="ບໍ່ມີວັນພັກປະຈຳ"
          loading={!recurringRestDay}
          disabled={!recurringRestDay}
          value={recurringRestDay ?? []}
          onChange={(v) => pickRestDays(v)}
        />
        {restrictedDaysForRecurring.length > 0 && (
          <Typography.Paragraph type="warning" style={{ marginTop: 8, marginBottom: 0 }}>
            ຕຳແໜ່ງນີ້ຫ້າມພັກ: {restrictedDaysForRecurring.map((d: number) => WEEKDAY_OPTIONS[d].label).join(', ')}
          </Typography.Paragraph>
        )}
        {restDayChanged && (
          <div style={{ marginTop: 12, padding: '8px 12px', border: '1px solid var(--app-border-color, #d9d9d9)', borderRadius: 6 }}>
            {!currentRestPlan && <Typography.Text type="secondary">ກຳລັງກວດ…</Typography.Text>}
            {currentRestPlan?.error && <Typography.Text type="danger">{currentRestPlan.error}</Typography.Text>}
            {shownRestPlan && (
              <Space direction="vertical" size={4} style={{ width: '100%' }}>
                {shownRestPlan.unchanged ? (
                  <Typography.Text type={shownRestPlan.replaces.length ? undefined : 'secondary'}>
                    {shownRestPlan.replaces.length
                      ? shownRestPlan.effectiveDate === todayKey
                        ? `ຈະຍົກເລີກການປ່ຽນທີ່ມີຜົນມື້ນີ້ — ວັນພັກກັບເປັນ ${restDaysLabel(shownRestPlan.restDays)} ຄືເກົ່າ`
                        : `ຈະຍົກເລີກການປ່ຽນທີ່ລໍຖ້າຢູ່ — ວັນພັກຍັງເປັນ ${restDaysLabel(shownRestPlan.restDays)} ຄືເກົ່າ`
                      : 'ບໍ່ມີຫຍັງປ່ຽນ — ວັນພັກເປັນແບບນີ້ຢູ່ແລ້ວ'}
                  </Typography.Text>
                ) : (
                  <>
                    <div>
                      {shownRestPlan.restDays.length ? `ພັກ ${restDaysLabel(shownRestPlan.restDays)}` : 'ຍົກເລີກວັນພັກປະຈຳ'} ມີຜົນແຕ່{' '}
                      <Typography.Text strong>
                        {dayjs(shownRestPlan.effectiveDate).format('dddd DD/MM/YYYY')}
                        {shownRestPlan.effectiveDate === todayKey ? ' (ມື້ນີ້)' : ''}
                        {shownRestPlan.backdated ? ' (ຍ້ອນຫຼັງ)' : ''}
                      </Typography.Text>
                    </div>
                    {shownRestPlan.backdated && shownRestPlan.past && (
                      <div className="rest-backdated-preview">
                        <Typography.Text strong>
                          ມື້ທີ່ຜ່ານມາ ({dayjs(shownRestPlan.past.from).format('DD/MM')} – {dayjs(shownRestPlan.past.to).format('DD/MM')}) ຈະຖືກແກ້ດັ່ງນີ້:
                        </Typography.Text>
                        <CorrectionDaysPreview plan={shownRestPlan.past} choice={unscannedChoice} onChoice={setUnscannedChoice} />
                        <Input
                          className="rest-backdated-reason"
                          style={{ marginTop: 8 }}
                          maxLength={300}
                          value={backdatedReason}
                          placeholder="ເຫດຜົນ (ບໍ່ບັງຄັບ) — ເຊັ່ນ: ພັກແທ້ວັນຈັນ ແຕ່ວັນທີ 14"
                          onChange={(e) => setBackdatedReason(e.target.value)}
                        />
                      </div>
                    )}
                    {shownRestPlan.redirected && (
                      <Typography.Text type="warning">
                        ຕຳແໜ່ງນີ້ຫ້າມພັກບາງວັນທີ່ເລືອກ — ຈະບັນທຶກເປັນ: {restDaysLabel(shownRestPlan.restDays)}
                      </Typography.Text>
                    )}
                    {shownRestPlan.replaces.length > 0 && (
                      <Typography.Text type="secondary">
                        {shownRestPlan.backdated
                          ? 'ແທນການປ່ຽນໃນຊ່ວງນີ້'
                          : shownRestPlan.effectiveDate === todayKey
                            ? 'ແທນການປ່ຽນທີ່ມີຜົນມື້ນີ້'
                            : 'ແທນການປ່ຽນທີ່ລໍຖ້າຢູ່'}:{' '}
                        {shownRestPlan.replaces
                          .map((r) => `${restDaysLabel(r.newRestDay)} ແຕ່ ${dayjs(r.effectiveDate).format('DD/MM/YYYY')}`)
                          .join('; ')}
                      </Typography.Text>
                    )}
                    {shownRestPlan.conflicts.length > 0 && (
                      <div>
                        <Typography.Text type="warning">ມື້ຕໍ່ໄປນີ້ມີຄິວເຮັດວຽກຈັດໄວ້ແລ້ວ ຈະບໍ່ໄດ້ພັກຈົນກວ່າຈະລຶບຄິວອອກ:</Typography.Text>
                        <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>
                          {shownRestPlan.conflicts.map((c) => (
                            <li key={c.date}>
                              {dayjs(c.date).format('dddd DD/MM/YYYY')}
                              {c.startTime && c.endTime ? ` (${c.startTime}-${c.endTime})` : ''}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {clearingRestDay && (
                      <Typography.Text type="danger">ຫຼັງຈາກນັ້ນຈະບໍ່ມີວັນພັກປະຈຳອາທິດອີກ — ຕ້ອງໄປຕັ້ງວັນພັກເອງທີລະວັນຖ້າຕ້ອງການ</Typography.Text>
                    )}
                  </>
                )}
                {todayNote && (
                  <Typography.Text className="rest-today-note" type={todayNote === 'backToWork' ? 'warning' : undefined}>
                    {TODAY_OUTCOME_TEXT[todayNote]}
                  </Typography.Text>
                )}
                {canSaveRestDay && shownRestPlan.leavesAffected > 0 && (
                  <Typography.Text type="secondary">ໃບລາ {shownRestPlan.leavesAffected} ໃບ ຈະຖືກຄິດມື້ລາໃໝ່ຕາມວັນພັກໃໝ່</Typography.Text>
                )}
              </Space>
            )}
          </div>
        )}
        {/* Clearing the picker by hand works too — this is the findable way,
            and either way saving asks again with a red button. */}
        {plannedRestDays.length > 0 && !!recurringRestDay?.length && (
          <Button danger style={{ marginTop: 12 }} onClick={() => pickRestDays([])}>
            ຍົກເລີກວັນພັກປະຈຳ
          </Button>
        )}
        {isAdmin && (
          <RestDayCorrectionDialog
            employee={correcting ? recurringRestFor : null}
            onClose={() => setCorrecting(false)}
            onSaved={() => {
              afterRestDayChange();
              setRestReload((n) => n + 1);
            }}
          />
        )}
      </Modal>
  );
};

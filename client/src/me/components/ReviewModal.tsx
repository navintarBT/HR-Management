import { useEffect, useRef, useState } from 'react';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonLabel,
  IonModal,
  IonSegment,
  IonSegmentButton,
  IonTextarea,
  IonTitle,
  IonToolbar,
} from '@ionic/react';
import { alertCircleOutline, close, cloudOffline, cloudUploadOutline, downloadOutline, refreshOutline, timeOutline } from 'ionicons/icons';
import dayjs from 'dayjs';
import type { Kind } from '../lib/evidence';
import type { Connection } from '../lib/connection';
import { isIOS, photoFileName, saveToDevice } from '../lib/device';
import { KIND_LABEL, dateKeyOf, shiftDayLabel, shortDateTime, timeLabel } from '../lib/dates';
import { DayPicker } from './DayPicker';

// A photo just taken or picked (already kept on the phone: lib/queue.ts).
export interface ReviewPhoto {
  id: string;
  photo: Blob;
  previewUrl: string;
  takenAt: string;
  // Which shift-day and in/out it goes to, worked out by the screen that took
  // it; changeable here.
  date: string;
  kind: Kind;
  note?: string;
  // Replacing a photo that's already been sent.
  editId?: string;
  // The day and in/out were named by the employee (adding a photo for that
  // day), not worked out from the time.
  chosen?: boolean;
  // Goes by itself unless stopped: a photo of the shift in progress.
  autoSend: boolean;
  // Nothing is known about the shift (first time opened without internet):
  // unless the person chooses, the server places it by its time.
  unplaced?: boolean;
  // `takenAt` may be when it was picked from the gallery (lib/image.ts): it
  // says nothing about which day the photo is of.
  timeUnsure?: boolean;
}

export interface SendFields {
  date?: string;
  kind?: Kind;
  note?: string;
  // The employee chose the day or in/out: the server keeps them.
  chosen?: boolean;
  // Sent by a tap with "this replaces the photo there" on screen.
  replace?: boolean;
}

interface Props {
  review: ReviewPhoto | null;
  connection: Connection;
  // The current shift-day — nothing later can be picked.
  maxDate: string;
  // The shift-day a photo taken at this moment belongs to (lib/shift.ts shiftDayOf).
  dayOfTime: (at: string) => string;
  // A shift-day's hours, when known: "18:00 → 06:00 ມື້ຖັດໄປ".
  shiftOf: (date: string) => string | null;
  employeeCode?: string;
  // Whether that shift already has a photo of that kind (sending replaces it).
  slotTaken: (date: string, kind: Kind) => boolean;
  onSend: (review: ReviewPhoto, fields: SendFields) => void;
  // Thrown away, to take another.
  onRetake: (review: ReviewPhoto) => void;
  // The ✕: asks what to do with it.
  onClose: (review: ReviewPhoto, fields: SendFields) => void;
}

const AUTO_SEND_SECONDS = 10;
// A shift-day this many days or more from the date the photo was taken can't
// be the one it's of: a night's out is the day after, never two (asked for
// 2026-12-09, after an out taken 01/12 05:57 went to 1 November by a tap on
// the calendar).
const FAR_OFF_DAYS = 2;

// One look at the photo before it goes: which shift and in/out it's for
// (filled in already), an optional note, one big button to send. A photo of
// the shift in progress goes by itself after a few seconds — and at once if the
// person leaves the app — so a forgotten button doesn't lose it.
export const ReviewModal: React.FC<Props> = ({ review, ...rest }) => (
  <IonModal isOpen={!!review} backdropDismiss={false} className="me-review">
    {/* A fresh sheet for every photo: nothing carries over from the one before. */}
    {review && <ReviewSheet key={review.id} review={review} {...rest} />}
  </IonModal>
);

const ReviewSheet: React.FC<Props & { review: ReviewPhoto }> = ({
  review,
  connection,
  maxDate,
  dayOfTime,
  shiftOf,
  employeeCode,
  slotTaken,
  onSend,
  onRetake,
  onClose,
}) => {
  const [date, setDate] = useState(review.date);
  const [kind, setKind] = useState<Kind>(review.kind);
  const [note, setNote] = useState(review.note ?? '');
  const [noteOpen, setNoteOpen] = useState(!!review.note);
  const [chosen, setChosen] = useState(!!review.chosen);
  const [left, setLeft] = useState<number | null>(review.autoSend ? AUTO_SEND_SECONDS : null);
  // "Are you sure?" on screen, for a day far from when the photo was taken.
  const [checking, setChecking] = useState(false);

  const replaces = !review.editId && slotTaken(date, kind);
  // The day the photo goes to, against when it was taken.
  const placed = !(review.unplaced && !chosen);
  const knownTime = placed && !review.timeUnsure;
  const takenDay = dateKeyOf(review.takenAt);
  const byTime = dayOfTime(review.takenAt);
  const farOff = knownTime && Math.abs(dayjs(date).diff(dayjs(takenDay), 'day')) >= FAR_OFF_DAYS;
  // Not far off, but not the shift its time belongs to either (a night's out
  // put on the date it was taken): said, with a way back — not stopped.
  const otherThanTime = knownTime && !farOff && date !== byTime && byTime <= maxDate;
  // On the shift its time belongs to, taken after midnight: said why.
  const afterMidnight = knownTime && !farOff && date === byTime && takenDay !== date;
  const hoursOf = (d: string) => {
    const hours = shiftOf(d);
    return hours ? ` (${hours})` : '';
  };
  // `tapped`: by the employee, with the sheet in front of them — not the
  // countdown or leaving the app.
  const fields = (tapped: boolean): SendFields => ({
    ...(review.unplaced && !chosen ? {} : { date, kind }),
    chosen: chosen || undefined,
    replace: (tapped && replaces) || undefined,
    note: note.trim() || undefined,
  });
  // Once only: the button, the countdown and leaving the app can come together.
  const sent = useRef(false);
  // `sure`: the employee saw the day doesn't fit the photo's time and sent it
  // there anyway. Otherwise such a photo never goes by itself, and a tap first
  // asks.
  const send = (tapped = false, sure = false) => {
    if (sent.current) return;
    if (farOff && !sure) {
      setLeft(null);
      if (tapped) setChecking(true);
      return;
    }
    sent.current = true;
    onSend(review, fields(tapped));
  };
  const latest = useRef(send);
  latest.current = send;

  // Counts down to sending by itself.
  useEffect(() => {
    if (left === null) return undefined;
    if (left <= 0) {
      latest.current();
      return undefined;
    }
    const timer = setTimeout(() => setLeft((n) => (n === null ? null : n - 1)), 1000);
    return () => clearTimeout(timer);
  }, [left]);

  // Leaving the app (locking the phone, switching away) sends it there and then.
  useEffect(() => {
    if (!review.autoSend) return undefined;
    const onHidden = () => {
      if (document.hidden) latest.current();
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => document.removeEventListener('visibilitychange', onHidden);
  }, [review.autoSend]);

  const change = (apply: () => void) => {
    setLeft(null);
    setChosen(true);
    setChecking(false);
    apply();
  };
  const toTimeDay = () => change(() => setDate(byTime));

  const backdated = date < maxDate;

  return (
    <>
      <IonHeader>
        <IonToolbar>
          <IonButtons slot="start">
            <IonButton
              onClick={() => {
                setLeft(null);
                onClose(review, fields(true));
              }}
              aria-label="ປິດ"
            >
              <IonIcon icon={close} />
            </IonButton>
          </IonButtons>
          <IonTitle>{review.editId ? 'ປ່ຽນຮູບ' : 'ກວດຮູບກ່ອນສົ່ງ'}</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent>
        <div className="mx-auto flex max-w-xl flex-col gap-4 p-4">
          <div className="overflow-hidden rounded-3xl bg-black shadow-lg">
            <img src={review.previewUrl} alt="ຮູບທີ່ຖ່າຍ" className="mx-auto max-h-[46vh] w-full object-contain" />
          </div>
          <div className="flex items-center justify-between text-sm text-stone-500">
            <span className="inline-flex items-center gap-1">
              <IonIcon icon={timeOutline} /> ຖ່າຍ {shortDateTime(review.takenAt)}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-full px-3 py-1 font-medium text-wine-600 active:bg-wine-50"
              onClick={() => {
                setLeft(null);
                void saveToDevice(review.photo, photoFileName(employeeCode, date, kind));
              }}
            >
              <IonIcon icon={downloadOutline} /> {isIOS() ? 'ບັນທຶກລົງຄັງຮູບ' : 'ບັນທຶກລົງເຄື່ອງ'}
            </button>
          </div>

          <IonSegment value={kind} onIonChange={(e) => change(() => setKind(e.detail.value as Kind))}>
            <IonSegmentButton value="in">
              <IonLabel>{KIND_LABEL.in}</IonLabel>
            </IonSegmentButton>
            <IonSegmentButton value="out">
              <IonLabel>{KIND_LABEL.out}</IonLabel>
            </IonSegmentButton>
          </IonSegment>

          <DayPicker value={date || maxDate} max={maxDate} shiftOf={shiftOf} onChange={(d) => change(() => setDate(d))} />

          {afterMidnight && (
            <div className="rounded-2xl bg-sky-50 px-4 py-3 text-sm text-sky-900" data-taken-note>
              ຖ່າຍ {shortDateTime(review.takenAt)} → ເປັນຮູບ{KIND_LABEL[kind]}ຂອງກະວັນທີ {shiftDayLabel(date)}
              {hoursOf(date)}
            </div>
          )}
          {otherThanTime && (
            <div className="space-y-2 rounded-2xl bg-sky-50 px-4 py-3 text-sm text-sky-900" data-time-hint>
              <div>
                ຖ່າຍ {shortDateTime(review.takenAt)} — ຕາມເວລາຖ່າຍ ເປັນຂອງກະວັນທີ {shiftDayLabel(byTime)}
                {hoursOf(byTime)}
              </div>
              <button type="button" className="font-semibold text-sky-800 underline" onClick={toTimeDay}>
                ປ່ຽນເປັນກະວັນທີ {shiftDayLabel(byTime)}
              </button>
            </div>
          )}

          {connection !== 'online' && (
            <div className="flex items-start gap-2 rounded-2xl bg-stone-800 px-4 py-3 text-sm text-white">
              <IonIcon icon={cloudOffline} className="mt-0.5 shrink-0 text-lg text-amber-300" />
              <span>ຕອນນີ້ອອຟລາຍ — ກົດສົ່ງໄດ້ເລີຍ, ຮູບເກັບໄວ້ໃນເຄື່ອງ ແລະ ຈະສົ່ງເອງເມື່ອມີເນັດ</span>
            </div>
          )}

          {(backdated || replaces || farOff || (review.unplaced && !chosen)) && (
            <div className="space-y-1 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-800">
              {review.unplaced && !chosen && <div>• ຍັງບໍ່ຮູ້ກະຂອງທ່ານ (ບໍ່ມີເນັດ) — ຖ້າບໍ່ເລືອກ ລະບົບຈະຈັດເຂົ້າກະຕາມເວລາຖ່າຍ</div>}
              {farOff && (
                <div data-far-off>
                  • ຮູບນີ້ຖ່າຍວັນທີ {shortDateTime(review.takenAt)} — ຫ່າງຈາກກະວັນທີທີ່ເລືອກເກີນ 1 ມື້
                </div>
              )}
              {backdated && <div>• ອັບໂຫຼດຍ້ອນຫຼັງ — HR ຈະເຫັນວ່າສົ່ງຫຼັງວັນນັ້ນ</div>}
              {replaces && <div>• ກະນີ້ມີຮູບ{KIND_LABEL[kind]}ແລ້ວ — ຮູບນີ້ຈະແທນ (ຮູບເກົ່າຍັງເກັບໄວ້)</div>}
            </div>
          )}

          {noteOpen ? (
            <div className="rounded-2xl border border-stone-200 bg-white px-4 py-1">
              <IonTextarea label="ໝາຍເຫດ" labelPlacement="stacked" autoGrow maxlength={500} value={note} onIonInput={(e) => setNote(String(e.detail.value ?? ''))} />
            </div>
          ) : (
            <button
              type="button"
              className="self-start text-sm font-medium text-wine-600"
              onClick={() => {
                setLeft(null);
                setNoteOpen(true);
              }}
            >
              + ເພີ່ມໝາຍເຫດ
            </button>
          )}

          {left !== null && (
            <div className="flex items-center justify-between rounded-2xl bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800" data-auto-send>
              <span>
                ຈະສົ່ງເອງໃນ <b>{left}</b> ວິນາທີ
              </span>
              <button type="button" className="font-semibold text-emerald-900 underline" onClick={() => setLeft(null)}>
                ຢຸດ
              </button>
            </div>
          )}

          {checking && farOff && (
            <div className="space-y-3 rounded-2xl bg-amber-50 p-4 text-amber-900 ring-2 ring-amber-300" data-day-check>
              <div className="flex items-center gap-2 font-semibold">
                <IonIcon icon={alertCircleOutline} className="text-xl" /> ກວດວັນອີກເທື່ອ
              </div>
              <div className="text-sm">
                ຮູບນີ້ຖ່າຍວັນ{shiftDayLabel(takenDay)} ເວລາ {timeLabel(review.takenAt)} ແຕ່ເລືອກກະວັນ{shiftDayLabel(date)} — ແນ່ໃຈບໍ?
              </div>
              {byTime <= maxDate && (
                <IonButton expand="block" shape="round" onClick={toTimeDay} data-use-time-day>
                  ໃສ່ກະວັນທີ {shiftDayLabel(byTime)} (ຕາມເວລາຖ່າຍ)
                </IonButton>
              )}
              <IonButton expand="block" shape="round" fill="outline" color="medium" onClick={() => send(true, true)} data-send-anyway>
                ແນ່ໃຈ — ສົ່ງເຂົ້າກະວັນທີ {shiftDayLabel(date)}
              </IonButton>
            </div>
          )}

          <div className="grid grid-cols-[auto_1fr] gap-3 pb-safe">
            <IonButton fill="outline" shape="round" className="h-12" onClick={() => onRetake(review)}>
              <IonIcon slot="start" icon={refreshOutline} /> ຖ່າຍໃໝ່
            </IonButton>
            <IonButton shape="round" className="h-12 text-base font-semibold" onClick={() => send(true)}>
              <IonIcon slot="start" icon={cloudUploadOutline} /> {review.unplaced && !chosen ? 'ສົ່ງຮູບ' : `ສົ່ງຮູບ${KIND_LABEL[kind]}`}
            </IonButton>
          </div>
        </div>
      </IonContent>
    </>
  );
};

const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const ScanEvidence = require('../models/ScanEvidence');
const EvidencePhoto = require('../models/EvidencePhoto');
const Employee = require('../models/Employee');
const AttendanceDaily = require('../models/AttendanceDaily');
const Shift = require('../models/Shift');
const Leave = require('../models/Leave');
const { loadRestDaySchedules, restDaysOn } = require('../utils/restDaySchedule');
const { authenticate } = require('../middleware/auth');
const { resolveShiftDateKey, resolveShiftWindow, toDateKey } = require('../utils/attendanceProcessor');
const { sha256, isJpeg, storageState, storageChanged, serializeEvidence } = require('../utils/evidence');

// The employees' app (/me): their own photo evidence, one for coming in and
// one for going out per shift. Everything here is about the signed-in
// employee only (an employee account reaches nothing else —
// middleware/auth.js).
const router = express.Router();

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const MAX_THUMB_BYTES = 300 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 2 } }).fields([
  { name: 'photo', maxCount: 1 },
  { name: 'thumb', maxCount: 1 },
]);

function withUpload(req, res, next) {
  upload(req, res, (err) => {
    if (err) return res.status(400).json({ message: 'ໄຟລ໌ຮູບໃຫຍ່ເກີນໄປ ຫຼື ບໍ່ຖືກຕ້ອງ' });
    next();
  });
}

function ownEmployeeId(req, res) {
  const id = req.user.employeeId?._id;
  if (!id) res.status(400).json({ message: 'ບັນຊີນີ້ບໍ່ໄດ້ຜູກກັບພະນັກງານ' });
  return id;
}

const hm = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
const isDateKey = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T00:00:00`).getTime());

// The photo and thumbnail the app sends, checked.
function checkPhoto(files) {
  const photo = files?.photo?.[0]?.buffer;
  const thumb = files?.thumb?.[0]?.buffer;
  if (!isJpeg(photo) || !isJpeg(thumb) || thumb.length > MAX_THUMB_BYTES) {
    const err = new Error('ຮູບບໍ່ຖືກຕ້ອງ — ກະລຸນາຖ່າຍໃໝ່');
    err.status = 400;
    throw err;
  }
  return { photo, thumb, hash: sha256(photo) };
}

// The row that already took this upload. The phone sends a photo again whenever
// it didn't hear back, and one that did arrive the first time must not replace
// itself, fill the other slot or be marked as a duplicate. Told by the phone's
// own id for it (clientId), or by being the very photo a slot holds now.
async function alreadySent(employeeId, clientId, hash, rows) {
  if (clientId) {
    const row = await ScanEvidence.findOne({ employee: employeeId, $or: [{ clientId }, { 'replaced.clientId': clientId }] });
    if (row) return row;
  }
  if (!rows.length) return null;
  const same = new Set((await EvidencePhoto.find({ sha256: hash, employee: employeeId }, '_id').lean()).map((p) => String(p._id)));
  return rows.find((r) => same.has(String(r.photo))) ?? null;
}

// `slot`: the row it goes to, if there is one — the same picture there before
// isn't a duplicate, only the same picture used for another shift or in/out.
async function storePhoto(employeeId, { photo, thumb, hash }, slot) {
  const own = slot ? [slot.photo, ...slot.replaced.map((r) => r.photo)] : [];
  const reused = await EvidencePhoto.exists({ sha256: hash, employee: employeeId, _id: { $nin: own } });
  const doc = await EvidencePhoto.create({ employee: employeeId, data: photo, thumb, size: photo.length, sha256: hash });
  storageChanged();
  return { doc, reused: !!reused };
}

const clientIdOf = (req) => (typeof req.body.clientId === 'string' && req.body.clientId ? req.body.clientId.slice(0, 64) : undefined);

// A photo further than this from the one already in its slot is another
// shift's, not the same one taken again: it never takes that one's place
// unless the employee said so.
const REPLACE_WITHIN_MS = 3 * 3600e3;
// A second photo this soon after the in is the in taken again.
const RETAKE_MS = 30 * 60e3;
const KIND_TEXT = { in: 'ເຂົ້າວຽກ', out: 'ອອກວຽກ' };
const DAY_MS = 24 * 3600e3;
const daysApart = (a, b) => Math.abs(new Date(`${a}T00:00:00`) - new Date(`${b}T00:00:00`)) / DAY_MS;
const timeOf = (row) => (row ? new Date(row.takenAt ?? row.uploadedAt).getTime() : null);

// In or out, from when the photo was taken — never from which photo came
// first, so one forgotten in doesn't turn every photo after it around.
// With a shift that day: before its middle is the in (unless the in is there
// already and this comes well after it: leaving early), after it the out.
// With none (a DJ, a day off): the earlier of the day's photos is the in.
// The phone works it out the same way (client/src/me/lib/shift.ts nextKind).
function kindByTime(expected, date, at, rows) {
  const t = at.getTime();
  const tin = timeOf(rows.find((r) => r.kind === 'in'));
  const tout = timeOf(rows.find((r) => r.kind === 'out'));
  if (expected) {
    const start = new Date(`${date}T00:00:00`);
    start.setHours(expected.startHour, expected.startMinute, 0, 0);
    const end = new Date(`${date}T00:00:00`);
    end.setHours(expected.endHour, expected.endMinute, 0, 0);
    if (end <= start) end.setDate(end.getDate() + 1);
    if (t >= (start.getTime() + end.getTime()) / 2) return 'out';
    return tin !== null && t - tin > RETAKE_MS ? 'out' : 'in';
  }
  if (tin === null) return tout !== null && t >= tout ? 'out' : 'in';
  if (t < tin) return 'in';
  if (tout === null || t >= tout) return 'out';
  return Math.abs(t - tout) < Math.abs(t - tin) ? 'out' : 'in';
}

const dayMonth = (date) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

async function refuseWhenFull(res) {
  const storage = await storageState();
  if (!storage.full) return false;
  res.status(507).json({ message: 'ບ່ອນເກັບຮູບເຕັມແລ້ວ — ກະລຸນາແຈ້ງ HR', storageFull: true });
  return true;
}

// What the camera screen needs: the shift-day it's on right now (a night
// shift's small hours belong to the evening before), its hours, and which of
// the two photos are already in.
router.get('/evidence/today', authenticate, async (req, res, next) => {
  try {
    const employeeId = ownEmployeeId(req, res);
    if (!employeeId) return;
    const date = await resolveShiftDateKey(employeeId, new Date());
    const [{ expected, night }, rows, storage] = await Promise.all([
      resolveShiftWindow(employeeId, date),
      ScanEvidence.find({ employee: employeeId, date }),
      storageState(),
    ]);
    const slot = (kind) => {
      const row = rows.find((r) => r.kind === kind);
      return row ? serializeEvidence(row) : null;
    };
    res.json({
      date,
      shift: expected ? { start: hm(expected.startHour, expected.startMinute), end: hm(expected.endHour, expected.endMinute) } : null,
      // No shift, and their days run noon to noon (a DJ): the phone works out
      // the next day the same way without internet (client/src/me/lib/shift.ts).
      night: !!night,
      in: slot('in'),
      out: slot('out'),
      storageFull: storage.full,
    });
  } catch (err) {
    next(err);
  }
});

// ປະຫວັດ by month (asked for 2026-12-09): every shift-day of `month` from its
// 1st (or the day they started) up to the one in progress — with a photo or
// not, so a missing one can be added straight from its empty slot — newest
// first. Each day says what the app can't know by itself: that day's scans,
// whether it was their day off or leave, and the shift it was judged by.
router.get('/evidence/month', authenticate, async (req, res, next) => {
  try {
    const employeeId = ownEmployeeId(req, res);
    if (!employeeId) return;
    const currentDay = await resolveShiftDateKey(employeeId, new Date());
    const month = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : currentDay.slice(0, 7);
    const employee = await Employee.findById(employeeId, 'hireDate defaultRestDay').lean();
    const monthEnd = toDateKey(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0));
    const hired = employee?.hireDate ? toDateKey(employee.hireDate) : null;
    const from = hired && hired > `${month}-01` ? hired : `${month}-01`;
    const to = monthEnd < currentDay ? monthEnd : currentDay;
    if (from > to) return res.json({ month, currentDay, days: [] });
    const [rows, dailies, overrides, leaves, schedules] = await Promise.all([
      ScanEvidence.find({ employee: employeeId, date: { $gte: from, $lte: to } }),
      AttendanceDaily.find({ employee: employeeId, date: { $gte: from, $lte: to } }, 'date status firstIn lastOut shiftStart shiftEnd').lean(),
      Shift.find({ employee: employeeId, date: { $gte: from, $lte: to }, status: { $in: ['scheduled', 'rest', 'swapped'] } }, 'date status').lean(),
      Leave.find({ employee: employeeId, status: 'approved', startDate: { $lte: new Date(`${to}T23:59:59.999`) }, endDate: { $gte: new Date(`${from}T00:00:00`) } }, 'startDate endDate').lean(),
      loadRestDaySchedules([employeeId], from, to),
    ]);
    const dailyOf = new Map(dailies.map((d) => [d.date, d]));
    const overrideOf = new Map(overrides.map((o) => [o.date, o.status]));
    const restRows = schedules.get(String(employeeId));
    const days = [];
    for (let d = to; d >= from; d = toDateKey(new Date(new Date(`${d}T00:00:00`).getTime() - 12 * 3600e3))) {
      const daily = dailyOf.get(d);
      const override = overrideOf.get(d);
      const rest = override === 'rest' || override === 'swapped' || (!override && restDaysOn(restRows, employee?.defaultRestDay, d).includes(new Date(`${d}T00:00:00`).getDay()));
      const slot = (kind) => {
        const row = rows.find((r) => r.date === d && r.kind === kind);
        return row ? serializeEvidence(row) : null;
      };
      days.push({
        date: d,
        in: slot('in'),
        out: slot('out'),
        status: daily?.status ?? null,
        shift: daily?.shiftStart && daily?.shiftEnd ? { start: daily.shiftStart, end: daily.shiftEnd } : null,
        firstIn: daily?.firstIn ?? null,
        lastOut: daily?.lastOut ?? null,
        rest,
        leave: daily?.status === 'leave' || leaves.some((l) => toDateKey(l.startDate) <= d && toDateKey(l.endDate) >= d),
      });
    }
    res.json({ month, currentDay, days });
  } catch (err) {
    next(err);
  }
});

// Their history, newest shift first (the last 62 days unless asked for more).
router.get('/evidence', authenticate, async (req, res, next) => {
  try {
    const employeeId = ownEmployeeId(req, res);
    if (!employeeId) return;
    const today = toDateKey(new Date());
    const fallbackFrom = toDateKey(new Date(Date.now() - 62 * 24 * 3600000));
    const from = isDateKey(req.query.from) ? req.query.from : fallbackFrom;
    const to = isDateKey(req.query.to) ? req.query.to : today;
    const rows = await ScanEvidence.find({ employee: employeeId, date: { $gte: from, $lte: to } }).sort({ date: -1, kind: 1 });
    res.json(rows.map(serializeEvidence));
  } catch (err) {
    next(err);
  }
});

// A new photo. Which shift-day and in/out it is for comes from when it was
// taken (resolveShiftDateKey, kindByTime) — whatever the phone guessed —
// unless the employee chose them on the review sheet (`placed=chosen`). A
// date the phone sent more than a day from that is kept as sent: a photo added
// for a past day on purpose. Sending one for a slot that already has a photo
// replaces it — the old one is kept — but not one taken more than
// REPLACE_WITHIN_MS from it, unless the employee confirmed (`replace=1`): the
// phone keeps that one back for them to look at. Any past shift can be
// uploaded for (ອັບໂຫຼດຍ້ອນຫຼັງ — flagged), not a future one.
router.post('/evidence', authenticate, withUpload, async (req, res, next) => {
  let stored = null;
  let moved = null;
  try {
    const employeeId = ownEmployeeId(req, res);
    if (!employeeId) return;
    const incoming = checkPhoto(req.files);

    const now = new Date();
    const sentAt = req.body.takenAt ? new Date(req.body.takenAt) : null;
    const takenAt = sentAt && !Number.isNaN(sentAt.getTime()) && sentAt <= new Date(now.getTime() + 5 * 60000) ? sentAt : now;
    const currentDay = await resolveShiftDateKey(employeeId, now);
    // Apps from before 29/11/2026 say neither: they get the day and in/out
    // checked too, but replace as they always did.
    const placed = req.body.placed === 'chosen' || req.body.placed === 'auto' ? req.body.placed : null;
    const chosen = placed === 'chosen';
    const sentDate = isDateKey(req.body.date) ? req.body.date : null;
    const wanted = req.body.kind === 'in' || req.body.kind === 'out' ? req.body.kind : null;
    const dayByTime = await resolveShiftDateKey(employeeId, takenAt);
    let date = dayByTime;
    if (sentDate && (chosen || daysApart(sentDate, dayByTime) > 1)) date = sentDate;
    if (date > currentDay) return res.status(400).json({ message: 'ອັບໂຫຼດລ່ວງໜ້າບໍ່ໄດ້' });

    const existing = await ScanEvidence.find({ employee: employeeId, date });
    const clientId = clientIdOf(req);
    const again = await alreadySent(employeeId, clientId, incoming.hash, chosen && wanted ? existing.filter((r) => r.kind === wanted) : existing);
    if (again) return res.json(serializeEvidence(again));
    if (await refuseWhenFull(res)) return;

    let kind = chosen ? wanted : null;
    let expected = null;
    if (!kind && date === dayByTime) {
      ({ expected } = await resolveShiftWindow(employeeId, date));
      kind = kindByTime(expected, date, takenAt, existing);
    }
    if (!kind) kind = wanted ?? (existing.some((r) => r.kind === 'in') ? 'out' : 'in');

    let slot = existing.find((r) => r.kind === kind);
    // No shift, and the in there was taken well after this one with no out
    // yet (photos sent out of order): that one is the out.
    if (!chosen && date === dayByTime && !expected && kind === 'in' && slot && !existing.some((r) => r.kind === 'out') && timeOf(slot) - takenAt.getTime() > RETAKE_MS) {
      slot.kind = 'out';
      moved = await slot.save();
      slot = null;
    }
    const sameAsPhone = sentDate === date && wanted === kind;
    const confirmed = !placed || chosen || (req.body.replace === '1' && sameAsPhone);
    if (slot && !confirmed && Math.abs(takenAt.getTime() - timeOf(slot)) > REPLACE_WITHIN_MS) {
      return res.status(409).json({
        message: `ກະ ${dayMonth(date)} ມີຮູບ${KIND_TEXT[kind]}ແລ້ວ (ຖ່າຍ ${clock(timeOf(slot))}), ຮູບນີ້ຖ່າຍ ${clock(takenAt.getTime())} — ຫ່າງກັນເກີນ 3 ຊົ່ວໂມງ: ກົດ "ແກ້ໄຂ" ເພື່ອກວດວັນ ແລະ ເຂົ້າ/ອອກ ກ່ອນສົ່ງ`,
        slot: { date, kind },
      });
    }
    stored = await storePhoto(employeeId, incoming, slot);
    const fields = {
      photo: stored.doc._id,
      clientId,
      takenAt,
      uploadedAt: now,
      backdated: date < currentDay,
      duplicate: stored.reused,
      note: typeof req.body.note === 'string' ? req.body.note.slice(0, 500) : slot?.note ?? '',
    };
    let row;
    if (slot) {
      slot.replaced.push({ photo: slot.photo, clientId: slot.clientId, takenAt: slot.takenAt, uploadedAt: slot.uploadedAt, replacedAt: now });
      Object.assign(slot, fields, { editedAt: now });
      row = await slot.save();
    } else {
      row = await ScanEvidence.create({ employee: employeeId, date, kind, ...fields });
    }
    res.status(slot ? 200 : 201).json(serializeEvidence(row));
  } catch (err) {
    if (stored?.doc) await EvidencePhoto.deleteOne({ _id: stored.doc._id }).catch(() => undefined);
    if (moved) await ScanEvidence.updateOne({ _id: moved._id, kind: 'out' }, { $set: { kind: 'in' } }).catch(() => undefined);
    // The same slot filled a moment ago by another request — the phone tries
    // again by itself and finds it there (or replaces it, if it's another photo).
    if (err?.code === 11000) return res.status(503).json({ message: 'ລອງໃໝ່ອີກຄັ້ງ' });
    next(err);
  }
});

// Editing one: another photo, another shift-day or in/out, or the note —
// whenever they like (the photo itself shows who and when).
router.patch('/evidence/:id', authenticate, withUpload, async (req, res, next) => {
  let stored = null;
  try {
    const employeeId = ownEmployeeId(req, res);
    if (!employeeId) return;
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Not found' });
    const row = await ScanEvidence.findOne({ _id: req.params.id, employee: employeeId });
    if (!row) return res.status(404).json({ message: 'Not found' });

    const now = new Date();
    const currentDay = await resolveShiftDateKey(employeeId, now);
    const date = isDateKey(req.body.date) ? req.body.date : row.date;
    const kind = req.body.kind === 'in' || req.body.kind === 'out' ? req.body.kind : row.kind;
    if (date > currentDay) return res.status(400).json({ message: 'ເລືອກວັນໃນອະນາຄົດບໍ່ໄດ້' });
    if ((date !== row.date || kind !== row.kind) && (await ScanEvidence.exists({ employee: employeeId, date, kind, _id: { $ne: row._id } }))) {
      return res.status(409).json({ message: 'ວັນ ແລະ ປະເພດນັ້ນມີຮູບຢູ່ແລ້ວ — ແກ້ຮູບນັ້ນແທນ' });
    }

    // Sent again after it had arrived (see alreadySent): nothing to replace.
    const incoming = req.files?.photo ? checkPhoto(req.files) : null;
    const clientId = clientIdOf(req);
    const replacing = incoming && !(await alreadySent(employeeId, clientId, incoming.hash, [row]));
    if (replacing) {
      if (await refuseWhenFull(res)) return;
      stored = await storePhoto(employeeId, incoming, row);
      row.replaced.push({ photo: row.photo, clientId: row.clientId, takenAt: row.takenAt, uploadedAt: row.uploadedAt, replacedAt: now });
      row.photo = stored.doc._id;
      row.clientId = clientId;
      row.duplicate = stored.reused;
      const sentAt = req.body.takenAt ? new Date(req.body.takenAt) : null;
      row.takenAt = sentAt && !Number.isNaN(sentAt.getTime()) ? sentAt : now;
      row.uploadedAt = now;
    }
    // Uploaded after its shift-day — judged again when the photo or the day changes.
    if (replacing || date !== row.date) row.backdated = date < currentDay;
    row.date = date;
    row.kind = kind;
    if (typeof req.body.note === 'string') row.note = req.body.note.slice(0, 500);
    row.editedAt = now;
    await row.save();
    res.json(serializeEvidence(row));
  } catch (err) {
    if (stored?.doc) await EvidencePhoto.deleteOne({ _id: stored.doc._id }).catch(() => undefined);
    next(err);
  }
});

module.exports = router;

const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Employee = require('../models/Employee');
const User = require('../models/User');
const Position = require('../models/Position');
const Department = require('../models/Department');
const EmploymentType = require('../models/EmploymentType');
const ScheduledPositionSwap = require('../models/ScheduledPositionSwap');
const Device = require('../models/Device');
const { APPROVED_DEVICE_FILTER } = require('../utils/deviceApproval');
const { authenticate, requireRole } = require('../middleware/auth');
const { startOfChange, recordRestDayChange } = require('../utils/restDaySchedule');
const { recomputeLeavesAfterRestChange, recomputeLeavesAfterQuotaChange } = require('../utils/leaveDeduction');
const { computeSubstituteTransitionUpdate } = require('../utils/substituteRule');
const { resolveRestDayForEmployee } = require('../utils/restDayRules');
const { queueDeleteUserCommand } = require('../utils/deviceCommands');
const { pushEmployeeToDevices, removeStoredTemplates, moveStoredTemplates } = require('../utils/deviceSync');
const { OPTIONAL_UNIQUE_KEYS } = require('../utils/employeeKeys');
const { shiftFieldsDiffer, recordShiftChange } = require('../utils/shiftHistory');
const { toDateKey, linkUnmatchedScans } = require('../utils/attendanceProcessor');
const { lockedChanges, openRoundFor, markDone } = require('../utils/bulkEditRounds');

// Follow-up work that runs after the employee change itself is saved (queuing
// for the scanners, recording a shift change) — a problem there is logged
// rather than failing a save that already happened.
async function runAfterSave(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[employees] ${label} failed`, err);
  }
}

// Same "configured but incomplete" guards as positions.js's
// validateRestDayFallback/validateNoAbsenceSeverity, applied to this one
// employee's own override fields instead of a position's.
function validateEmployeeRestDayFallback(restrictedRestDays, restDayFallback) {
  const restricted = restrictedRestDays ?? [];
  if (!restricted.length) return null;
  if (restDayFallback == null) {
    return 'ຖ້າຕັ້ງວັນທີ່ຫ້າມພັກສະເພາະຄົນນີ້ ຕ້ອງຕັ້ງວັນພັກສຳຮອງນຳທຸກຄັ້ງ';
  }
  if (restricted.includes(restDayFallback)) {
    return 'ວັນພັກສຳຮອງຕ້ອງບໍ່ແມ່ນວັນທີ່ຢູ່ໃນລາຍການຫ້າມພັກ';
  }
  return null;
}
function validateEmployeeNoAbsenceSeverity(noAbsenceDays, noAbsenceSeverity) {
  if (!(noAbsenceDays ?? []).length) return null;
  if (!noAbsenceSeverity) {
    return 'ຖ້າຕັ້ງວັນຫ້າມຂາດສະເພາະຄົນນີ້ ຕ້ອງຕັ້ງລະດັບການຕັດເງິນນຳທຸກຄັ້ງ';
  }
  return null;
}

const router = express.Router();

// supervisor/positionHead reference a full Employee document (including
// salary, phone, etc.) — scoped to display-only fields so looking up a
// colleague's manager never leaks their pay or contact details.
const SAFE_PERSON_FIELDS = 'firstName lastName employeeCode photoUrl';
const POPULATE = [
  'department',
  'position',
  { path: 'supervisor', select: SAFE_PERSON_FIELDS },
  { path: 'positionHead', select: SAFE_PERSON_FIELDS },
  'employmentType',
  'defaultShiftCategory',
];

const PHOTOS_DIR = path.join(__dirname, '../../uploads/employees');
fs.mkdirSync(PHOTOS_DIR, { recursive: true });

// Client-supplied mimetype/originalname are just request metadata an attacker
// fully controls — `fileFilter` below is a cheap first reject, but the actual
// type/extension used for storage comes from sniffing the real file bytes
// (magic numbers), so a renamed/relabeled .svg or .html can't slip through
// and later get served (and executed) as one by routes/index.js's static
// mount for /uploads.
const PHOTO_SIGNATURES = [
  { ext: '.jpg', mimetype: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  { ext: '.png', mimetype: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  // WEBP: "RIFF"....{"WEBP" — bytes 8-11 checked separately below.
  { ext: '.webp', mimetype: 'image/webp', magic: [0x52, 0x49, 0x46, 0x46] },
];

function sniffPhotoType(buffer) {
  for (const sig of PHOTO_SIGNATURES) {
    if (buffer.length < sig.magic.length) continue;
    const matches = sig.magic.every((byte, i) => buffer[i] === byte);
    if (!matches) continue;
    if (sig.ext === '.webp' && buffer.toString('ascii', 8, 12) !== 'WEBP') continue;
    return sig;
  }
  return null;
}

const ALLOWED_PHOTO_TYPES = PHOTO_SIGNATURES.map((s) => s.mimetype);

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_PHOTO_TYPES.includes(file.mimetype)) {
      return cb(new Error('Only JPEG, PNG, or WEBP images are allowed'));
    }
    cb(null, true);
  },
});

function uploadPhoto(req, res, next) {
  photoUpload.single('photo')(req, res, (err) => {
    if (err) {
      err.status = 400;
      return next(err);
    }
    if (req.file) {
      const sig = sniffPhotoType(req.file.buffer);
      if (!sig) {
        const typeErr = new Error('File content is not a valid JPEG, PNG, or WEBP image');
        typeErr.status = 400;
        return next(typeErr);
      }
      req.file.detectedExt = sig.ext;
    }
    next();
  });
}

function savePhotoBuffer(file) {
  const filename = `${Date.now()}-${Math.round(Math.random() * 1e9)}${file.detectedExt}`;
  fs.writeFileSync(path.join(PHOTOS_DIR, filename), file.buffer);
  return filename;
}

function buildListQuery(req) {
  const { _start = 0, _end = 10, _sort = 'employeeCode', _order = 'asc', q, ...filters } = req.query;
  const query = {};

  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === '') continue;
    if (key.endsWith('_gte') || key.endsWith('_lte')) {
      const field = key.replace(/_(gte|lte)$/, '');
      const op = key.endsWith('_gte') ? '$gte' : '$lte';
      query[field] = { ...query[field], [op]: value };
    } else if (key.endsWith('_in')) {
      query[key.replace(/_in$/, '')] = { $in: String(value).split(',') };
    } else {
      query[key] = value;
    }
  }

  if (q) {
    query.$or = ['firstName', 'lastName', 'nameEn', 'employeeCode', 'email', 'phone'].map((field) => ({
      [field]: { $regex: q, $options: 'i' },
    }));
  }

  if (req.user.role === 'employee') {
    query._id = req.user.employeeId ? req.user.employeeId._id : null;
  }

  return { query, _start: Number(_start) || 0, _end: Number(_end) || 10, _sort, _order };
}

function cleanEmployeePayload(body) {
  const { createUser, userEmail, userPassword, userRole, mustChangePassword, ...employeePayload } = body;
  // Set only by routes/deviceUsers.js, which also sends it to the scanners.
  delete employeePayload.scannerAdmin;

  for (const field of ['employeeCode', 'email', 'phone', 'deviceUserId', 'defaultShiftStart', 'defaultShiftEnd']) {
    if (employeePayload[field] === '') delete employeePayload[field];
  }
  // Number/ObjectId fields: an empty string would fail Mongoose's cast, so
  // drop it (a request that never mentions the field at all); explicit null
  // still passes through so a PATCH can deliberately clear a previously-set value.
  for (const field of ['defaultRestDay', 'salary', 'annualLeaveDays', 'defaultShiftCategory']) {
    if (employeePayload[field] === '' || employeePayload[field] === undefined) {
      delete employeePayload[field];
    }
  }
  if (!employeePayload.terminationDate) delete employeePayload.terminationDate;
  if (!employeePayload.supervisor) delete employeePayload.supervisor;
  if (typeof employeePayload.nameEn === 'string') {
    employeePayload.nameEn = employeePayload.nameEn.replace(/\s+/g, ' ').trim();
    if (!employeePayload.nameEn) delete employeePayload.nameEn;
  }

  return {
    employeePayload,
    userPayload: {
      createUser: Boolean(createUser),
      email: userEmail || employeePayload.email,
      password: userPassword,
      role: userRole || 'employee',
      mustChangePassword: mustChangePassword !== false,
    },
  };
}

// Plain numeric, zero-padded to 5 digits (e.g. "00212") — no "EMP" prefix, so
// the same value can double as the scan-device user id (deviceUserId), which
// on most ADMS hardware only accepts a numeric id anyway.
async function generateEmployeeCode() {
  const existing = await Employee.find({ employeeCode: { $regex: /^\d+$/ } }, 'employeeCode');
  const max = existing.reduce((acc, e) => {
    const n = parseInt(e.employeeCode, 10);
    return Number.isFinite(n) && n > acc ? n : acc;
  }, 0);
  return String(max + 1).padStart(5, '0');
}

// Manually-entered employeeCode must stay numeric and within 5 digits — it
// doubles as deviceUserId below, and ADMS scanner hardware only accepts a
// numeric id anyway (see generateEmployeeCode's own comment).
function validateEmployeeCodeFormat(code) {
  if (!/^\d{1,5}$/.test(code)) {
    const err = new Error('ລະຫັດພະນັກງານຕ້ອງເປັນຕົວເລກ ແລະ ບໍ່ເກີນ 5 ຕົວ');
    err.status = 400;
    throw err;
  }
}

// Resolves "ມາແທນ" eligibility: an explicit true/false wins outright, otherwise
// falls back to whatever the position currently has set.
async function effectiveAllowsSubstitute(allowsOverride, positionId) {
  if (allowsOverride === true || allowsOverride === false) return allowsOverride;
  if (!positionId) return false;
  const position = await Position.findById(positionId);
  return position?.allowsSubstituteStatus === true;
}

// Keeps defaultShiftCategory/Start/End in sync with the employee's effective
// eligibility computed above — backs up the current shift time the moment it
// turns on (nothing else keeps a copy once cleared), and restores it the
// moment it turns back off, whether the change came from this employee's own
// override or from being moved into/out of a flagged position. Only affects
// how NEW scans get judged from now on — past AttendanceDaily records are
// untouched either way. `current` is null on create (nothing existed before).
async function syncSubstituteShiftTime(current, payload) {
  const wasEnabled = current ? await effectiveAllowsSubstitute(current.allowsSubstituteStatus, current.position) : false;

  const nextAllows = 'allowsSubstituteStatus' in payload ? payload.allowsSubstituteStatus : current?.allowsSubstituteStatus;
  const nextPositionId = payload.position !== undefined ? payload.position : current?.position;
  const willBeEnabled = await effectiveAllowsSubstitute(nextAllows, nextPositionId);

  const transition = computeSubstituteTransitionUpdate(current ?? payload, wasEnabled, willBeEnabled);
  if (transition) Object.assign(payload, transition);
}

// Says which value is taken and by whom — with codes editable, "0020 is
// already someone's" needs to name that someone.
async function ensureUniqueEmployeeFields(payload, currentId) {
  const checks = [
    ['employeeCode', payload.employeeCode, 'ລະຫັດພະນັກງານ'],
    ['email', payload.email ? payload.email.toLowerCase() : null, 'ອີເມວ'],
    ['deviceUserId', payload.deviceUserId, 'ລະຫັດເຄື່ອງສະແກນ'],
  ];
  for (const [field, value, label] of checks) {
    if (!value) continue;
    const query = { [field]: value };
    if (currentId) query._id = { $ne: currentId };
    // eslint-disable-next-line no-await-in-loop
    const existing = await Employee.findOne(query, 'employeeCode firstName lastName');
    if (!existing) continue;
    const who = [existing.employeeCode, existing.firstName, existing.lastName].filter(Boolean).join(' ');
    const err = new Error(`${label} "${value}" ມີຢູ່ແລ້ວ — ເປັນຂອງ ${who}`);
    err.status = 409;
    throw err;
  }
}

function validateEmployee(payload, partial = false) {
  const isDraft = payload.status === 'draft';
  if (!isDraft && !partial && (!payload.employeeCode || !payload.firstName || !payload.lastName || !payload.hireDate)) {
    const err = new Error('ກະລຸນາປ້ອນ ລະຫັດພະນັກງານ, ຊື່, ນາມສະກຸນ, ແລະ ວັນທີເລີ່ມວຽກ ໃຫ້ຄົບ');
    err.status = 400;
    throw err;
  }
  if (payload.terminationDate && payload.hireDate && new Date(payload.terminationDate) < new Date(payload.hireDate)) {
    const err = new Error('ວັນທີອອກງານ ຈະຢູ່ກ່ອນ ວັນທີເລີ່ມວຽກ ບໍ່ໄດ້');
    err.status = 400;
    throw err;
  }
}

// The English name goes on the scanners as is: Latin letters only, and no
// longer than their name field (utils/zkProtocol.js DEVICE_NAME_MAX_BYTES).
// Required wherever the form's name section is saved; staff from before the
// field existed keep working until someone edits them.
function validateNameEn(payload, required) {
  if (required && payload.status !== 'draft' && !payload.nameEn) {
    const err = new Error('ກະລຸນາປ້ອນຊື່ພາສາອັງກິດ (ສຳລັບເຄື່ອງສະແກນ)');
    err.status = 400;
    throw err;
  }
  if (payload.nameEn && !/^[A-Za-z0-9 .'-]{1,24}$/.test(payload.nameEn)) {
    const err = new Error('ຊື່ພາສາອັງກິດໃຊ້ໄດ້ສະເພາະຕົວອັກສອນ A-Z, ຕົວເລກ ແລະ ຍະຫວ່າງ — ບໍ່ເກີນ 24 ຕົວ');
    err.status = 400;
    throw err;
  }
}

router.post('/upload-photo', authenticate, requireRole('admin'), uploadPhoto, (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'No file uploaded' });
  const filename = savePhotoBuffer(req.file);
  res.status(201).json({ url: `/uploads/employees/${filename}` });
});

router.get('/', authenticate, requireRole('admin', 'manager', 'employee'), async (req, res, next) => {
  try {
    const { query, _start, _end, _sort, _order } = buildListQuery(req);
    const [items, total] = await Promise.all([
      Employee.find(query)
        .populate(POPULATE)
        .sort({ [_sort]: _order === 'asc' ? 1 : -1 })
        .skip(_start)
        .limit(_end - _start),
      Employee.countDocuments(query),
    ]);
    res.set('X-Total-Count', String(total));
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// How many people every ພະແນກ / ຕໍາແໜ່ງ / ປະເພດການຈ້າງ has, by status, for the
// organization page, so the unused ones can be found and removed. Every one
// of them is listed, those with nobody included. Every status counts, ລາອອກ
// too: deleting is refused while anyone at all still points at it (the
// beforeDelete of departments.js / positions.js / employmentTypes.js). Also, a
// department's positions, and a position's still-pending ສະຫຼັບກະ (also
// refused, positions.js).
router.get('/organization-counts', authenticate, requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const listOf = async (Model) => {
      const out = {};
      for (const { _id } of await Model.find({}, '_id').lean()) out[String(_id)] = { employees: {} };
      return out;
    };
    const countInto = async (out, field) => {
      const rows = await Employee.aggregate([
        { $match: { [field]: { $ne: null } } },
        { $group: { _id: { id: `$${field}`, status: { $ifNull: ['$status', 'active'] } }, n: { $sum: 1 } } },
      ]);
      // Someone pointing at one deleted since isn't counted against anything.
      for (const r of rows) {
        const entry = out[String(r._id.id)];
        if (entry) entry.employees[r._id.status] = r.n;
      }
      return out;
    };
    const [departments, positions, employmentTypes] = await Promise.all([
      listOf(Department).then((out) => countInto(out, 'department')),
      listOf(Position).then((out) => countInto(out, 'position')),
      listOf(EmploymentType).then((out) => countInto(out, 'employmentType')),
    ]);
    const [positionsPerDepartment, pendingSwaps] = await Promise.all([
      Position.aggregate([{ $unwind: '$departments' }, { $group: { _id: '$departments', n: { $sum: 1 } } }]),
      ScheduledPositionSwap.find({ status: 'pending' }, 'positionA positionB').lean(),
    ]);
    for (const r of positionsPerDepartment) {
      const entry = departments[String(r._id)];
      if (entry) entry.positions = r.n;
    }
    for (const swap of pendingSwaps) {
      for (const id of new Set([String(swap.positionA), String(swap.positionB)])) {
        const entry = positions[id];
        if (entry) entry.pendingSwaps = (entry.pendingSwaps ?? 0) + 1;
      }
    }
    res.json({ departments, positions, employmentTypes });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', authenticate, requireRole('admin', 'manager', 'employee'), async (req, res, next) => {
  try {
    const query = { _id: req.params.id };
    if (req.user.role === 'employee') {
      query._id = req.user.employeeId ? req.user.employeeId._id : null;
    }
    const item = await Employee.findOne(query).populate(POPULATE);
    if (!item) return res.status(404).json({ message: 'Not found' });
    res.json(item);
  } catch (err) {
    next(err);
  }
});

router.post('/', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const { employeePayload, userPayload } = cleanEmployeePayload(req.body);
    // The create form now collects this directly (ເພີ່ມພະນັກງານ) — only
    // auto-generate when it's genuinely missing (a draft save, or any other
    // caller that doesn't send one).
    if (employeePayload.employeeCode) {
      validateEmployeeCodeFormat(employeePayload.employeeCode);
    } else {
      employeePayload.employeeCode = await generateEmployeeCode();
    }
    // Same number doubles as the scan-device id unless the admin set a
    // different one explicitly (a device that's already provisioned with its
    // own numbering, say).
    if (!employeePayload.deviceUserId) employeePayload.deviceUserId = employeePayload.employeeCode;
    validateEmployee(employeePayload);
    validateNameEn(employeePayload, true);
    await ensureUniqueEmployeeFields(employeePayload);
    await syncSubstituteShiftTime(null, employeePayload);
    const restFallbackError = validateEmployeeRestDayFallback(employeePayload.restrictedRestDays, employeePayload.restDayFallback);
    if (restFallbackError) return res.status(400).json({ message: restFallbackError });
    const noAbsenceError = validateEmployeeNoAbsenceSeverity(employeePayload.noAbsenceDays, employeePayload.noAbsenceSeverity);
    if (noAbsenceError) return res.status(400).json({ message: noAbsenceError });
    if (employeePayload.defaultRestDay != null) {
      employeePayload.defaultRestDay = await resolveRestDayForEmployee(employeePayload, employeePayload.position, employeePayload.defaultRestDay);
    }
    // ສິດໃຊ້ເຄື່ອງສະແກນ: a new person starts on the approved scanners there are
    // now, ticked one by one, not "ທຸກເຄື່ອງ" (no list): a scanner added later
    // doesn't take them in until it's ticked for them (agreed 2026-11-09).
    // Everyone from before keeps what they had. With no approved scanner yet (a
    // fresh setup) that list would be empty — no scanner ever — so they stay on
    // ທຸກເຄື່ອງ then.
    if (!Array.isArray(employeePayload.allowedScanners)) {
      const scanners = (await Device.find(APPROVED_DEVICE_FILTER, 'serialNumber').sort({ serialNumber: 1 }).lean()).map((d) => d.serialNumber);
      if (scanners.length) employeePayload.allowedScanners = scanners;
    }

    if (userPayload.createUser) {
      if (!userPayload.email || !userPayload.password) {
        return res.status(400).json({ message: 'ກະລຸນາປ້ອນອີເມວ ແລະ ລະຫັດຜ່ານ ສຳລັບບັນຊີເຂົ້າສູ່ລະບົບ' });
      }
      const existingUser = await User.findOne({ email: userPayload.email.toLowerCase() });
      if (existingUser) return res.status(409).json({ message: 'ອີເມວນີ້ຖືກໃຊ້ເຂົ້າສູ່ລະບົບແລ້ວ' });
    }

    const employee = await Employee.create(employeePayload);

    if (userPayload.createUser) {
      const passwordHash = await bcrypt.hash(userPayload.password, 10);
      await User.create({
        email: userPayload.email,
        passwordHash,
        role: userPayload.role,
        employeeId: employee._id,
        mustChangePassword: userPayload.mustChangePassword,
      });
    }

    // Onto every sync-enabled scanner right away, so the new person only has
    // to enroll a face/finger there.
    await runAfterSave('push new employee to scanners', () => pushEmployeeToDevices(employee));
    // Scans made with this PIN before the record existed (utils/attendanceProcessor.js).
    await runAfterSave('link earlier scans', () => linkUnmatchedScans(employee));

    const populated = await employee.populate(POPULATE);
    res.status(201).json(populated);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const { employeePayload } = cleanEmployeePayload(req.body);
    delete employeePayload.bulkEditRound;
    const current = await Employee.findById(req.params.id);
    if (!current) return res.status(404).json({ message: 'Not found' });

    // Department, position and the regular shift are set when someone is added
    // (still a draft counts as being added). After that they move only from
    // ແກ້ໄຂກະແບບກຸ່ມ, which records each round (utils/bulkEditRounds.js): a
    // department or position move comes with that round's id. A shift moves
    // only through ຍ້າຍກະ (routes/scheduledShiftChanges.js — the employee page,
    // ແກ້ໄຂກະແບບກຸ່ມ and ຕັ້ງຄ່າແຜນວຽກ all use it), never here.
    let bulkRound = null;
    const locked = current.status === 'draft' ? [] : lockedChanges(current, employeePayload);
    if (locked.includes('shift')) {
      return res.status(400).json({ message: 'ປ່ຽນໂມງເຂົ້າວຽກໄດ້ດ້ວຍປຸ່ມ ຍ້າຍກະ ເທົ່ານັ້ນ (ໜ້າພະນັກງານ, ແກ້ໄຂກະແບບກຸ່ມ ຫຼື ຕັ້ງຄ່າແຜນວຽກ)' });
    }
    if (locked.length) {
      // A department move also clears a position the new department doesn't have.
      const action = locked.includes('department') ? 'department' : 'position';
      bulkRound = await openRoundFor(req.body.bulkEditRound, current._id, action);
      if (!bulkRound) return res.status(400).json({ message: 'ປ່ຽນພະແນກ ຫຼື ຕຳແໜ່ງໄດ້ທີ່ໜ້າ ແກ້ໄຂກະແບບກຸ່ມ ເທົ່ານັ້ນ' });
    }
    // A new code follows the same format as when adding someone. Only a changed
    // one is checked, so older codes in another format can still be saved as is.
    if ('employeeCode' in employeePayload && employeePayload.employeeCode !== current.employeeCode) {
      validateEmployeeCodeFormat(employeePayload.employeeCode);
    }

    // Termination date is set when status transitions into "resigned" — the
    // caller's last working day if given, otherwise today.
    if (employeePayload.status !== undefined && employeePayload.status !== current.status) {
      if (employeePayload.status === 'resigned') {
        employeePayload.terminationDate = employeePayload.terminationDate ? new Date(employeePayload.terminationDate) : new Date();
      } else if (current.status === 'resigned') {
        employeePayload.terminationDate = null;
        employeePayload.terminationReason = null;
      }
    }

    const nextPayload = {
      ...current.toObject(),
      ...employeePayload,
    };
    validateEmployee(nextPayload);
    validateNameEn(nextPayload, 'firstName' in employeePayload || 'lastName' in employeePayload);
    await ensureUniqueEmployeeFields(employeePayload, req.params.id);
    await syncSubstituteShiftTime(current, employeePayload);

    const effectiveRestrictedRestDays = 'restrictedRestDays' in employeePayload ? employeePayload.restrictedRestDays : current.restrictedRestDays;
    const effectiveRestDayFallback = 'restDayFallback' in employeePayload ? employeePayload.restDayFallback : current.restDayFallback;
    if ('restrictedRestDays' in employeePayload || 'restDayFallback' in employeePayload) {
      const restFallbackError = validateEmployeeRestDayFallback(effectiveRestrictedRestDays, effectiveRestDayFallback);
      if (restFallbackError) return res.status(400).json({ message: restFallbackError });
    }
    const effectiveNoAbsenceDays = 'noAbsenceDays' in employeePayload ? employeePayload.noAbsenceDays : current.noAbsenceDays;
    const effectiveNoAbsenceSeverity = 'noAbsenceSeverity' in employeePayload ? employeePayload.noAbsenceSeverity : current.noAbsenceSeverity;
    if ('noAbsenceDays' in employeePayload || 'noAbsenceSeverity' in employeePayload) {
      const noAbsenceError = validateEmployeeNoAbsenceSeverity(effectiveNoAbsenceDays, effectiveNoAbsenceSeverity);
      if (noAbsenceError) return res.status(400).json({ message: noAbsenceError });
    }

    // A recurring rest day isn't overwritten here — that re-read every earlier
    // day as the new rest day. It's scheduled like ວາງແຜນວັນພັກ does
    // (routes/restDayHistory.js), from startOfChange's default day: next
    // Monday.
    // 'defaultRestDay' in employeePayload (rather than a truthy check) also
    // catches deliberately clearing it back to none — cleanEmployeePayload
    // already strips the key entirely when the field wasn't touched at all.
    let requestedRestDay = null;
    if ('defaultRestDay' in employeePayload) {
      const effectivePosition = employeePayload.position !== undefined ? employeePayload.position : current.position;
      requestedRestDay = await resolveRestDayForEmployee(
        { restrictedRestDays: effectiveRestrictedRestDays, restDayFallback: effectiveRestDayFallback },
        effectivePosition,
        employeePayload.defaultRestDay ?? []
      );
      delete employeePayload.defaultRestDay;
    }

    // A cleared code comes off the record rather than being stored as null
    // (utils/employeeKeys.js).
    const update = { ...employeePayload };
    for (const field of OPTIONAL_UNIQUE_KEYS) {
      if (update[field] === null) {
        delete update[field];
        update.$unset = { ...update.$unset, [field]: 1 };
      }
    }
    const item = await Employee.findByIdAndUpdate(req.params.id, update, {
      new: true,
      runValidators: true,
    }).populate(POPULATE);

    if (requestedRestDay) {
      // Same as routes/restDayHistory.js: replaces a change already waiting
      // on that day.
      const { effectiveDate } = startOfChange();
      await recordRestDayChange({
        employeeId: item._id,
        newRestDay: requestedRestDay,
        effectiveDate,
        source: 'manual',
        changedBy: req.user.employeeId ? req.user.employeeId._id : undefined,
        changedByEmail: req.user.email,
      });
      await runAfterSave('recompute leaves after a rest-day change', () => recomputeLeavesAfterRestChange(item._id, effectiveDate));
    }

    // A new ວັນພັກປະຈຳປີ moves which of this year's leave days run past it
    // (leaveDeduction.js). Earlier years' leaves are left as they were — but
    // one over the year end into this year is worked out again, whole.
    if ('annualLeaveDays' in employeePayload && (employeePayload.annualLeaveDays ?? null) !== (current.annualLeaveDays ?? null)) {
      await runAfterSave('recompute leaves after a ວັນພັກປະຈຳປີ change', () =>
        recomputeLeavesAfterQuotaChange(item._id, new Date(new Date().getFullYear(), 0, 1), 'ວັນພັກປະຈຳປີປ່ຽນ')
      );
    }

    if (['inactive', 'resigned', 'suspended'].includes(item.status)) {
      await User.updateMany({ employeeId: item._id }, { isActive: false });
    }

    // A changed regular shift applies from today on ("ມີຜົນນັບແຕ່ນີ້ໄປ", as
    // the bulk-move page puts it) — recorded so earlier days keep being judged
    // by the shift they had then (models/ShiftChangeLog.js).
    if (shiftFieldsDiffer(current, item)) {
      await runAfterSave('record shift change', () =>
        recordShiftChange(current._id, current, item, toDateKey(new Date()), 'employee-edit')
      );
    }

    // Scanner side: a changed PIN comes off the scanners under the old number
    // (keeping the person's stored templates for the new one), and a new PIN,
    // a new name or a return to active is pushed to the sync-enabled ones.
    const oldPin = current.deviceUserId || null;
    const newPin = item.deviceUserId || null;
    const pinChanged = oldPin !== newPin;
    const nameChanged =
      current.firstName !== item.firstName || current.lastName !== item.lastName || current.nameEn !== item.nameEn;
    const becameActive = current.status !== 'active' && item.status === 'active';
    await runAfterSave('update employee on scanners', async () => {
      if (pinChanged && oldPin) {
        await queueDeleteUserCommand({ _id: current._id, deviceUserId: oldPin });
        if (newPin) await moveStoredTemplates(oldPin, newPin);
        else await removeStoredTemplates(oldPin);
      }
      if (newPin && (pinChanged || nameChanged || becameActive)) await pushEmployeeToDevices(item);
    });
    if (newPin && pinChanged) await runAfterSave('link earlier scans', () => linkUnmatchedScans(item));
    if (bulkRound) await runAfterSave('record the bulk move', () => markDone(bulkRound._id, item._id));

    res.json(item);
  } catch (err) {
    next(err);
  }
});

// Deleting someone who's still active/resigned wipes out attendance/shift/leave
// history that other pages (and this month's payroll) still depend on — the
// "ຢຸດເຮັດວຽກ" flow exists specifically so someone goes through 'resigned' then
// 'inactive' first, by which point their pay/history has already been settled.
// Restricted to that state here rather than just as a UI nicety, so a direct
// API call can't skip it either.
router.delete('/:id', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const existing = await Employee.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Not found' });
    if (existing.status !== 'inactive') {
      return res.status(400).json({ message: 'ລຶບໄດ້ສະເພາະພະນັກງານທີ່ສະຖານະ "ບໍ່ໃຊ້ງານ" (inactive) ເທົ່ານັ້ນ' });
    }
    await queueDeleteUserCommand(existing);
    await removeStoredTemplates(existing.deviceUserId);
    const item = await Employee.findByIdAndDelete(req.params.id);
    await User.updateMany({ employeeId: item._id }, { isActive: false });
    res.json({ id: req.params.id });
  } catch (err) {
    next(err);
  }
});

// The other half of the delete-confirmation choice — removes the enrollment
// from the physical scanner(s) only, keeping the Employee record (and all its
// history) intact. Clears deviceUserId so the PIN is free to hand to someone
// else and old scans stop trying to match this person.
router.post('/:id/clear-device', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const existing = await Employee.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Not found' });
    if (existing.status !== 'inactive') {
      return res.status(400).json({ message: 'ເຮັດໄດ້ສະເພາະພະນັກງານທີ່ສະຖານະ "ບໍ່ໃຊ້ງານ" (inactive) ເທົ່ານັ້ນ' });
    }
    if (!existing.deviceUserId) {
      return res.status(400).json({ message: 'ພະນັກງານຄົນນີ້ບໍ່ມີລະຫັດເຄື່ອງສະແກນຢູ່ແລ້ວ' });
    }
    const queued = await queueDeleteUserCommand(existing);
    await removeStoredTemplates(existing.deviceUserId);
    await Employee.updateOne({ _id: existing._id }, { $unset: { deviceUserId: 1 } });
    res.json({ id: existing._id, queuedCommands: queued.length });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

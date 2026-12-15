const crudRouter = require('./crudFactory');
const ShiftCategory = require('../models/ShiftCategory');

// If autoAbsentMinutes/severeLateMinutes were ever allowed to sit at or below
// graceMinutes, the "ຊ້າ" (plain) tier would never actually be reachable — an
// employee would already be judged "ຂາດວຽກ" (or jump straight to the most
// severe label) before their lateness ever crossed the grace boundary that's
// supposed to come first. Catches that footgun on save rather than letting an
// admin configure a policy whose middle tier can never show.
function validateLatePolicy(graceMinutes, autoAbsentMinutes, severeLateMinutes) {
  if (graceMinutes != null && autoAbsentMinutes != null && autoAbsentMinutes <= graceMinutes) {
    return 'ຄ່າ "ສາຍເກີນເທົ່າໃດນັບເປັນຂາດວຽກ" ຕ້ອງຫຼາຍກວ່າ "ຊ້າລະດັບທຳມະດາບໍ່ເກີນ" — ບໍ່ດັ່ງນັ້ນຈະບໍ່ມີໂອກາດເຫັນປ້າຍ "ຊ້າ" ທຳມະດາເລີຍ';
  }
  if (graceMinutes != null && severeLateMinutes != null && severeLateMinutes <= graceMinutes) {
    return 'ຄ່າ "ຊ້າຮ້າຍແຮງເກີນ" ຕ້ອງຫຼາຍກວ່າ "ຊ້າລະດັບທຳມະດາບໍ່ເກີນ"';
  }
  return null;
}

const TIER_RANK = { X1: 1, X2: 2, X3: 3 };

// ມາຊ້າເກີນ … ນາທີ → X1/X2/X3 (ShiftCategory.lateDeductionSteps): sorted by
// minutes here (`body` is changed in place), each minute count once, a later
// step never charging less than an earlier one, and none at or past
// autoAbsentMinutes — lateness past that is already ຂາດວຽກ, so such a step
// could never apply.
function normalizeLateSteps(body, autoAbsentMinutes) {
  if (!('lateDeductionSteps' in body)) return null;
  const steps = (body.lateDeductionSteps ?? [])
    .filter((st) => st && st.overMinutes != null && st.tier)
    .map((st) => ({ overMinutes: Number(st.overMinutes), tier: st.tier }))
    .sort((a, b) => a.overMinutes - b.overMinutes);
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!Number.isFinite(st.overMinutes) || st.overMinutes < 0) return 'ຈຳນວນນາທີຂອງຂັ້ນຕັດເງິນມາຊ້າບໍ່ຖືກຕ້ອງ';
    if (!TIER_RANK[st.tier]) return 'ລະດັບຕັດເງິນມາຊ້າຕ້ອງເປັນ X1, X2 ຫຼື X3';
    if (i > 0 && st.overMinutes === steps[i - 1].overMinutes) return `ຂັ້ນຕັດເງິນມາຊ້າ "ເກີນ ${st.overMinutes} ນາທີ" ມີຊ້ຳກັນ`;
    if (i > 0 && TIER_RANK[st.tier] < TIER_RANK[steps[i - 1].tier]) {
      return `ຊ້າເກີນ ${st.overMinutes} ນາທີ ຕ້ອງຕັດເທົ່າກັບ ຫຼື ຫຼາຍກວ່າ ຊ້າເກີນ ${steps[i - 1].overMinutes} ນາທີ (${steps[i - 1].tier})`;
    }
    if (autoAbsentMinutes != null && st.overMinutes >= autoAbsentMinutes) {
      return `ຂັ້ນ "ຊ້າເກີນ ${st.overMinutes} ນາທີ" ຈະບໍ່ມີຜົນ ເພາະສາຍເກີນ ${autoAbsentMinutes} ນາທີ ນັບເປັນຂາດວຽກແລ້ວ — ຕັ້ງໃຫ້ໜ້ອຍກວ່າ ${autoAbsentMinutes} ນາທີ`;
    }
  }
  body.lateDeductionSteps = steps;
  return null;
}

const LATE_POLICY_FIELDS = ['graceMinutes', 'autoAbsentMinutes', 'severeLateMinutes', 'lateDeductionSteps'];

// The name is optional, so fall back to the time range instead of printing "undefined".
function duplicateMessage(conflict) {
  const label = conflict.name || `${conflict.startTime}-${conflict.endTime}`;
  return `ມີໝວດໝູ່ກະ "${label}" ທີ່ໃຊ້ເວລາດຽວກັນ (${conflict.startTime}-${conflict.endTime}) ຢູ່ແລ້ວ`;
}

module.exports = crudRouter(ShiftCategory, {
  writeRoles: ['admin', 'manager'],
  readRoles: ['admin', 'manager', 'employee'],
  searchFields: ['name'],
  // Two categories with the exact same time range are almost certainly a
  // duplicate created by accident (e.g. via the quick-add picker on the
  // employee form) rather than an intentional second preset for the same hours.
  beforeCreate: async (body) => {
    if (body.startTime && body.endTime) {
      const conflict = await ShiftCategory.findOne({ startTime: body.startTime, endTime: body.endTime });
      if (conflict) return duplicateMessage(conflict);
    }
    // Every category shares one late policy (set for all at once on ໝວດໝູ່ກະ),
    // so a new one takes it from the others rather than the schema's defaults —
    // which would have left a new shift's people with no ມາຊ້າ → X1/X2/X3 charge.
    const sibling = await ShiftCategory.findOne({}, LATE_POLICY_FIELDS.join(' ')).sort({ updatedAt: -1 }).lean();
    if (sibling) {
      for (const field of LATE_POLICY_FIELDS) {
        if (!(field in body) && sibling[field] !== undefined) body[field] = sibling[field];
      }
    }
    return (
      validateLatePolicy(body.graceMinutes, body.autoAbsentMinutes, body.severeLateMinutes) ??
      normalizeLateSteps(body, body.autoAbsentMinutes ?? null)
    );
  },
  beforeUpdate: async (id, body) => {
    if (body.startTime && body.endTime) {
      const conflict = await ShiftCategory.findOne({ startTime: body.startTime, endTime: body.endTime, _id: { $ne: id } });
      if (conflict) return duplicateMessage(conflict);
    }
    // Merge with the current record so a partial update (e.g. the "apply to
    // every category" bulk tool, which only sends the late-policy fields)
    // still gets validated against whatever the other value already is.
    const current = await ShiftCategory.findById(id);
    if (!current) return null;
    const graceMinutes = 'graceMinutes' in body ? body.graceMinutes : current.graceMinutes;
    const autoAbsentMinutes = 'autoAbsentMinutes' in body ? body.autoAbsentMinutes : current.autoAbsentMinutes;
    const severeLateMinutes = 'severeLateMinutes' in body ? body.severeLateMinutes : current.severeLateMinutes;
    // Steps not being changed are still checked against a new autoAbsentMinutes.
    const stepsHolder = 'lateDeductionSteps' in body ? body : { lateDeductionSteps: current.lateDeductionSteps ?? [] };
    return validateLatePolicy(graceMinutes, autoAbsentMinutes, severeLateMinutes) ?? normalizeLateSteps(stepsHolder, autoAbsentMinutes ?? null);
  },
});

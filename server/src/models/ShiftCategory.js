const mongoose = require('mongoose');

const shiftCategorySchema = new mongoose.Schema(
  {
    name: { type: String, trim: true }, // optional label, e.g. "ກະທ່ຽງ" — the time range is what must be unique, not the name
    startTime: { type: String, required: true }, // HH:mm, used to prefill a new shift's time
    endTime: { type: String, required: true }, // HH:mm
    color: { type: String, trim: true }, // optional hex, for chip coloring
    // Late-arrival policy for shifts created from this category — checked by
    // attendanceProcessor.recomputeDay against the employee's actual first scan.
    // Late by up to this many minutes shows the plain "ຊ້າ" label; beyond it
    // shows "ຊ້າເກີນ X ນາທີ" — no longer keeps someone classified as "present"
    // (see attendanceProcessor.recomputeDay: lateMinutes is measured from the
    // exact shift start with no grace offset).
    graceMinutes: { type: Number, default: 15, min: 0 },
    autoAbsentMinutes: { type: Number, min: 0 }, // late beyond this many minutes is recorded as "absent" instead of "late"; unset = never auto-absent
    severeLateMinutes: { type: Number, default: 60, min: 0 }, // late beyond this many minutes shows the most severe "ຊ້າເກີນ..." label
    // ມາຊ້າເກີນ … ນາທີ → ຕັດ X1/X2/X3 (asked for 2026-12-17): a late day is
    // charged at the tier of the highest step its lateMinutes is past — X1/X2/
    // X3 the same 1/2/3 days' pay as a leave's or an absence's. Empty = late
    // costs nothing (labels only, as before). Set for every category at once
    // with the rest of the late policy (ໝວດໝູ່ກະ's ຕັ້ງນະໂຍບາຍມາຊ້າໃຫ້ທຸກໝວດໝູ່).
    lateDeductionSteps: [
      {
        _id: false,
        overMinutes: { type: Number, required: true, min: 0 },
        tier: { type: String, enum: ['X1', 'X2', 'X3'], required: true },
      },
    ],
  },
  { timestamps: true }
);

module.exports = mongoose.model('ShiftCategory', shiftCategorySchema);

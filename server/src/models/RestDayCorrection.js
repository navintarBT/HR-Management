const mongoose = require('mongoose');

// One ແກ້ວັນພັກຍ້ອນຫຼັງ (asked for 2026-12-23): an admin putting right the rest
// day on file for days already past — "from `from` to `to`, this person really
// rested on `restDays`" — when the wrong one was on file (10388 had Tuesday
// but was off every Thursday; 10315 had none and was marked ຂາດ every
// Thursday). What it changed is kept here so it can be undone as a whole
// (utils/restDayCorrection.js).
const restDayCorrectionSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    from: { type: String, required: true }, // YYYY-MM-DD, first day put right
    to: { type: String, required: true }, // YYYY-MM-DD, last day (before today)
    restDays: { type: [{ type: Number, min: 0, max: 6 }], default: [] },
    reason: { type: String, trim: true },
    // What the former rest days with no scan became, now work days: 'absent'
    // (ຂາດ) or 'rest' (a one-off ພັກ) — null when there were none.
    unscannedChoice: { type: String, enum: ['absent', 'rest', null], default: null },
    // The RestDayHistory rows it took out (as they were) and the ones it wrote.
    removedRows: { type: [mongoose.Schema.Types.Mixed], default: [] },
    createdRows: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // The row already on the day after the range, kept but relinked (its
    // previousRestDay changed) — as it was, it's in removedRows too.
    relinkedRow: { type: mongoose.Schema.Types.ObjectId, default: null },
    // A rest-day move with a past start date from the 📅 dialog (ຍ້າຍວັນພັກ
    // ຍ້ອນຫຼັງ, asked for 2026-12-24): "from `from` on" — the past days as a
    // correction up to `to` (yesterday), and the change carried on from today.
    // Rows it changed (originals in removedRows) and what today began on, for
    // undo — the same day only.
    onward: { type: Boolean, default: false },
    touchedRows: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    morningRest: { type: [{ type: Number, min: 0, max: 6 }], default: undefined },
    keptOffToday: { type: Boolean, default: false },
    // The sweep's ຂາດ it took off the days that became rest days (as they were).
    removedAbsences: { type: [mongoose.Schema.Types.Mixed], default: [] },
    // Former rest days with no scan, now work days: the ຂາດ it marked
    // (AttendanceDaily ids) or the one-off ພັກ it set (Shift ids).
    markedAbsent: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    restShifts: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    summary: { type: mongoose.Schema.Types.Mixed, default: {} },
    leavesRecalculated: { type: Number, default: 0 },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee' },
    changedByEmail: { type: String, trim: true },
    undoneAt: { type: Date, default: null },
    undoneByEmail: { type: String, trim: true },
  },
  { timestamps: true }
);

restDayCorrectionSchema.index({ employee: 1, createdAt: -1 });

module.exports = mongoose.model('RestDayCorrection', restDayCorrectionSchema);

const mongoose = require('mongoose');

// ວັນຫ້າມຂາດ by calendar date (asked for 26/12/2026) — next to the weekday rule
// kept on each position (Position.noAbsenceDays): an absence on `date` costs
// `severity` for everyone in `positions`, or for everyone at all with
// `allPositions` (a night like New Year's Eve — positions made later included).
// Several may share a date (other positions, another tier). Where an absence
// falls under more than one of them, or under one and the weekday rule, the
// heavier tier is charged (utils/absenceSeverity.js severityUnderRules). Like
// the weekday rule it never touches a day off — only a day someone was meant to
// work and didn't come.
const noAbsenceDateSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, trim: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // YYYY-MM-DD
    severity: { type: String, enum: ['X2', 'X3'], required: true },
    allPositions: { type: Boolean, default: false },
    positions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Position' }],
    note: { type: String, trim: true },
  },
  { timestamps: true }
);

noAbsenceDateSchema.index({ date: 1 });

module.exports = mongoose.model('NoAbsenceDate', noAbsenceDateSchema);

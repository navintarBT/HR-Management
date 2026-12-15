const mongoose = require('mongoose');

const overtimeSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    date: { type: Date, required: true },
    startTime: { type: String, required: true }, // HH:mm
    endTime: { type: String, required: true }, // HH:mm
    proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }, // ຜູ້ສະເໜີ — picked on the form; empty falls back to the logged-in user's employee
    reason: { type: String, trim: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    approver: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee' },
    decidedAt: { type: Date },
    note: { type: String, trim: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Overtime', overtimeSchema);

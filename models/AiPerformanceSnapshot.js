const mongoose = require('mongoose');

const aiPerformanceSnapshotSchema = new mongoose.Schema({
  companyCode: { type: String, required: true, trim: true, uppercase: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  period: { type: String, required: true, trim: true },
  windowKey: { type: String, required: true, trim: true },
  audience: { type: String, enum: ['admin', 'self'], default: 'admin' },
  language: { type: String, default: 'hinglish' },
  report: { type: mongoose.Schema.Types.Mixed, required: true },
  promptVersion: { type: Number, default: 1 },
  tokens: { type: Number, default: 0 },
  generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  generatedAt: { type: Date, default: Date.now },
}, { timestamps: true });

aiPerformanceSnapshotSchema.index(
  { companyCode: 1, employeeId: 1, period: 1, windowKey: 1, audience: 1 },
  { unique: true }
);

module.exports = mongoose.model('AiPerformanceSnapshot', aiPerformanceSnapshotSchema);

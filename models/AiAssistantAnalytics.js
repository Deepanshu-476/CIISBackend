const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  company: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  date: { type: String, required: true }, // YYYY-MM-DD in IST
  intent: { type: String, required: true, maxlength: 48 },
  language: { type: String, required: true, maxlength: 16 },
  path: { type: String, enum: ['local', 'llm', 'unknown', 'stt'], required: true },
  pattern: { type: String, default: '', maxlength: 120 }, // allowlisted terms only; never raw transcript
  count: { type: Number, default: 0, min: 0 },
  tokens: { type: Number, default: 0, min: 0 },
  audioSeconds: { type: Number, default: 0, min: 0 },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

schema.index({ company: 1, date: 1, intent: 1, language: 1, path: 1, pattern: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.AiAssistantAnalytics || mongoose.model('AiAssistantAnalytics', schema);

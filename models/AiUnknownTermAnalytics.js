const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  company: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  date: { type: String, required: true },
  term: { type: String, required: true, maxlength: 40 },
  count: { type: Number, default: 0, min: 0 },
  lastSeen: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

schema.index({ company: 1, date: 1, term: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.AiUnknownTermAnalytics || mongoose.model('AiUnknownTermAnalytics', schema);

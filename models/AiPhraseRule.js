const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  phrase: { type: String, required: true, trim: true, maxlength: 120 },
  intent: { type: String, required: true, enum: ['self_task', 'task_assigned_user', 'task_project', 'create_client_task'] },
  enabled: { type: Boolean, default: false, index: true },
  testedAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

schema.index({ phrase: 1 }, { unique: true });
module.exports = mongoose.models.AiPhraseRule || mongoose.model('AiPhraseRule', schema);

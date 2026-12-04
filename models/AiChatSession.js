const mongoose = require('mongoose');

const aiChatSessionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Company',
      default: null,
      index: true,
    },
    sessionId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    title: {
      type: String,
      default: 'Conversation',
      trim: true,
      maxlength: 160,
    },
    timestamp: {
      type: Number,
      default: () => Date.now(),
    },
    messages: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    draft: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    result: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    status: {
      type: String,
      default: 'open',
      trim: true,
      maxlength: 64,
    },
    language: {
      type: String,
      default: 'en',
      trim: true,
      maxlength: 16,
    },
    entityContext: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    lastCreatedTask: {
      id: { type: String, trim: true, maxlength: 64 },
      taskType: { type: String, enum: ['task', 'project_task', 'client_task'] },
      title: { type: String, trim: true, maxlength: 200 },
    },
  },
  {
    timestamps: true,
  }
);

aiChatSessionSchema.index({ user: 1, sessionId: 1 }, { unique: true });
aiChatSessionSchema.index({ user: 1, timestamp: -1, updatedAt: -1 });

module.exports = mongoose.model('AiChatSession', aiChatSessionSchema);

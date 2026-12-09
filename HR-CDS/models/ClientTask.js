const mongoose = require('mongoose');
const { trackHoldClock } = require('../utils/onHoldDeadline');

const normalizeClientTaskPriority = value => {
  const priority = String(value || '').trim().toLowerCase();
  if (priority === 'low') return 'Low';
  if (priority === 'high') return 'High';
  return 'Medium';
};

const reminderSettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    options: {
      type: [String],
      enum: ['hourly', 'halfHourly', 'oneHourBefore', 'custom', 'interval', 'beforeDue'],
      default: []
    },
    reminderTime: { type: Date, default: null },
    customTime: { type: String, default: null },
    repeatIntervalMinutes: { type: Number, default: null },
    minutesBeforeDue: { type: Number, default: null },
    sentKeys: { type: [String], default: [] }
  },
  { _id: false }
);

const clienttaskSchema = new mongoose.Schema({
  clientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Client',
    required: true
  },
  subscriptionId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
    index: true
  },
  subscriptionNo: {
    type: Number,
    default: null,
    index: true
  },
  planId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClientPlan',
    default: null
  },
  planName: {
    type: String,
    trim: true,
    default: ''
  },
  templateTaskId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null
  },
  isPlanTask: {
    type: Boolean,
    default: false
  },
  service: {
    type: String,
    required: true,
    trim: true
  },
  name: {
    type: String,
    required: [true, 'Task name is required'],
    trim: true,
    maxlength: [200, 'Task name cannot exceed 200 characters']
  },
  mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  description: {
    type: String,
    trim: true,
    default: ''
  },
  dueDate: {
    type: Date,
    default: null
  },
  dueDateSource: {
    type: String,
    enum: ['subscription', 'manual'],
    default: 'subscription'
  },
  assignee: {
    type: String,
    trim: true,
    default: '',
  },
  assigneeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  priority: {
    type: String,
    enum: ['Low', 'Medium', 'High'],
    default: 'Medium',
    set: normalizeClientTaskPriority
  },
  effortSize: { type: String, enum: ['small', 'medium', 'large'], default: null },
  qualityReviews: [{
    outcome: { type: String, enum: ['pass', 'needs-rework'], required: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reviewedAt: { type: Date, default: Date.now },
    note: { type: String, trim: true, maxlength: 500, default: '' },
  }],
  status: {
    type: String,
    enum: ['pending', 'in-progress', 'completed', 'overdue', 'onhold', 'reopen'],
    default: 'pending'
  },
  completed: {
    type: Boolean,
    default: false
  },
  completedAt: {
    type: Date,
    default: null
  },
  timeSpent: {
    type: Number,
    default: 0
  },
  inProgressSince: {
    type: Date,
    default: null
  },
  // When a user last changed the status; the task list shows the task on this day.
  statusChangedAt: {
    type: Date,
    default: null
  },
  holdStartedAt: {
    type: Date,
    default: null
  },
  holdOverdueCheckAt: { type: Date, default: null },
  totalHoldSeconds: {
    type: Number,
    default: 0
  },
  files: [{
    filename: String,
    originalName: String,
    path: String,
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    uploadedAt: { type: Date, default: Date.now }
  }],
  checkpoints: [{
    title: { type: String, required: true, trim: true },
    completed: { type: Boolean, default: false },
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // In Progress time from the previous ticked checkpoint (or task start) to this one.
    durationSeconds: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now }
  }],
  reminderSettings: {
    type: reminderSettingsSchema,
    default: () => ({ enabled: false, options: [], sentKeys: [] })
  },
  remarks: [{
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    text: String,
    images: [{
      url: String,
      filename: String,
      originalName: String,
      size: Number,
      mimeType: String,
      uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      uploadedAt: { type: Date, default: Date.now }
    }],
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    userName: String,
    // Set when the remark was given with a status change; chat shows both in one message.
    statusChange: String,
    createdAt: { type: Date, default: Date.now }
  }],
  activityLogs: [{
    action: String,
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    userName: String,
    description: String,
    oldValues: mongoose.Schema.Types.Mixed,
    newValues: mongoose.Schema.Types.Mixed,
    ipAddress: String,
    userAgent: String,
    createdAt: { type: Date, default: Date.now }
  }],
  lastEditedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  lastEditedByName: {
    type: String,
    trim: true,
    default: ''
  },
  lastEditedAt: {
    type: Date,
    default: null
  },
  lastEditChanges: {
    type: String,
    trim: true,
    default: ''
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});


clienttaskSchema.index({ clientId: 1, service: 1 });
clienttaskSchema.index({ clientId: 1, subscriptionId: 1 });
clienttaskSchema.index({ clientId: 1, completed: 1 });
clienttaskSchema.index({ clientId: 1, status: 1, dueDate: 1 });
clienttaskSchema.index({ clientId: 1, status: 1, updatedAt: -1 });
clienttaskSchema.index({ dueDate: 1 });
clienttaskSchema.index({ assigneeId: 1, createdAt: -1 });
clienttaskSchema.index({ assignee: 1, createdAt: -1 });
clienttaskSchema.index({ status: 1, dueDate: 1 });
clienttaskSchema.index({ priority: 1 });
clienttaskSchema.index({ createdAt: -1 });
clienttaskSchema.index({ 'activityLogs.createdAt': -1 });
clienttaskSchema.index({ 'remarks.createdAt': -1 });


clienttaskSchema.virtual('isOverdue').get(function() {
  if (!this.dueDate || this.completed) return false;
  const status = String(this.status || 'pending').trim().toLowerCase();
  if (['completed', 'onhold', 'on hold'].includes(status)) return false;
  const dueDate = new Date(this.dueDate);
  if (Number.isNaN(dueDate.getTime())) return false;
  return dueDate < new Date();
});


clienttaskSchema.pre('save', function(next) {
  if (this.isModified('completed')) {
    if (this.completed && !this.completedAt) {
      this.completedAt = new Date();
      this.status = 'completed';
    } else if (!this.completed) {
      this.completedAt = null;
      if (this.status === 'completed') {
        this.status = 'pending';
      }
    }
  }
  trackHoldClock(this, this.status, this.isModified('status'));
  // Automatic overdue marking is not a user change; the task keeps its listed date.
  if (!this.isNew && (this.isModified('status') || this.isModified('completed')) && this.status !== 'overdue') {
    this.statusChangedAt = new Date();
  }
  next();
});

clienttaskSchema.index({ status: 1, holdOverdueCheckAt: 1 });

clienttaskSchema.plugin(require('../utils/clientChatPlugin'), { task: true });
module.exports = mongoose.model('ClientTask', clienttaskSchema);

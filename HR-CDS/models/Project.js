const { trackHoldClock } = require('../utils/onHoldDeadline');
const mongoose = require("mongoose");
const { Schema } = mongoose;

 
const TASK_STATUS = ["pending", "in progress", "completed", "cancelled", "on hold", "overdue", "reopen"];
const PROJECT_STATUS = ["active", "on hold", "completed", "planning", "cancelled"];
const PRIORITY_LEVELS = ["low", "medium", "high"];
const ACTIVITY_TYPES = ["assignment", "remark", "creation", "update", "status_change"];
const NOTIFICATION_TYPES = ["task_assigned", "status_changed", "remark_added", "deadline_approaching", "project_updated"];

 
const NotificationSchema = new Schema(
  {
    title: { type: String, required: true },
    message: { type: String, required: true },
    type: { type: String,  required: true },
    relatedTo: { type: String }, 
    referenceId: { type: Schema.Types.ObjectId },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    isRead: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: true }
);

 
const ActivityLogSchema = new Schema(
  {
    type: { type: String, enum: ACTIVITY_TYPES, required: true },
    description: { type: String, required: true },
    oldValue: { type: String },
    newValue: { type: String },
    performedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    performedAt: { type: Date, default: Date.now },
    remark: { type: String }
  },
  { _id: true }
);

 
const RemarkSchema = new Schema(
  {
    mentions: [{ type: Schema.Types.ObjectId, ref: "User" }],
    text: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    image: { type: String },
    // Set when the remark was given with a status change; chat shows both in one message.
    statusChange: { type: String }
  },
  { _id: true }
);

const CheckpointSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    completed: { type: Boolean, default: false },
    completedAt: { type: Date, default: null },
    completedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    // In Progress time from the previous ticked checkpoint (or task start) to this one.
    durationSeconds: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: true }
);

// An assignee of a late task asks the manager for more time; the manager approves or rejects it.
const ExtensionRequestSchema = new Schema(
  {
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    days: { type: Number, required: true, min: 1, max: 60 },
    reason: { type: String, trim: true, default: "" },
    requestedDueDate: { type: Date, required: true },
    status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    decidedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    decidedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: true }
);

const ReminderSettingsSchema = new Schema(
  {
    enabled: { type: Boolean, default: false },
    options: {
      type: [String],
      enum: ["hourly", "halfHourly", "oneHourBefore", "custom", "interval", "beforeDue"],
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

 
const TaskSchema = new Schema(
  {
    title: { type: String, trim: true, default: "Untitled Task" },
    mentions: [{ type: Schema.Types.ObjectId, ref: "User" }],
    description: { type: String, trim: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: "User" },
    assignedUsers: [{ type: Schema.Types.ObjectId, ref: "User" }],
    dueDate: { type: Date },
    dueDateTime: { type: Date },
    onHoldReleasedAt: { type: Date, default: null },
    holdStartedAt: { type: Date, default: null },
    holdOverdueCheckAt: { type: Date, default: null },
    completionDate: { type: Date, default: null },
    // When a user last changed the status; the task list shows the task on this day.
    statusChangedAt: { type: Date, default: null },
    priority: { type: String, enum: PRIORITY_LEVELS, default: "medium" },
    effortSize: { type: String, enum: ['small', 'medium', 'large'], default: null },
    qualityReviews: [{
      outcome: { type: String, enum: ['pass', 'needs-rework'], required: true },
      reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      reviewedAt: { type: Date, default: Date.now },
      note: { type: String, trim: true, maxlength: 500, default: '' },
    }],
    status: { type: String, enum: TASK_STATUS, default: "pending" },
    pdfFile: {
      filename: String,
      path: String,
      uploadedAt: Date
    },
    checkpoints: [CheckpointSchema],
    extensionRequests: { type: [ExtensionRequestSchema], default: [] },
    reminderSettings: {
      type: ReminderSettingsSchema,
      default: () => ({ enabled: false, options: [], sentKeys: [] })
    },
    remarks: [RemarkSchema],
    activityLogs: [ActivityLogSchema],
    createdBy: { type: Schema.Types.ObjectId, ref: "User" }
  },
  { timestamps: true }
);

 
TaskSchema.pre('save', function(next) {
  trackHoldClock(this, this.status, this.isModified('status'));
  next();
});

const ProjectSchema = new Schema(
  {
    projectName: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    company: { type: Schema.Types.ObjectId, ref: "Company" },
    companyCode: { type: String, trim: true, uppercase: true },
    branch: { type: Schema.Types.ObjectId, ref: "Branch", index: true },
    managers: [{ type: Schema.Types.ObjectId, ref: "User" }],
    users: [{ type: Schema.Types.ObjectId, ref: "User" }],
    status: { type: String, enum: PROJECT_STATUS, default: "active" },
    startDate: { type: Date },
    endDate: { type: Date },
    priority: { type: String, enum: PRIORITY_LEVELS, default: "medium" },
    milestones: [{ title: { type: String, required: true, trim: true, maxlength: 120 }, completed: { type: Boolean, default: false }, createdAt: { type: Date, default: Date.now } }],
    pdfFile: {
      filename: String,
      path: String,
      uploadedAt: Date
    },
    tasks: [TaskSchema],
    notifications: [NotificationSchema],
    createdBy: { type: Schema.Types.ObjectId, ref: "User" }
  },
  { timestamps: true }
);

ProjectSchema.index({ projectName: "text" });
ProjectSchema.index({ company: 1, createdAt: -1 });
ProjectSchema.index({ companyCode: 1, createdAt: -1 });
ProjectSchema.index({ company: 1, branch: 1, createdAt: -1 });
ProjectSchema.index({ companyCode: 1, branch: 1, createdAt: -1 });
ProjectSchema.index({ status: 1 });
ProjectSchema.index({ priority: 1 });
ProjectSchema.index({ createdBy: 1 });
ProjectSchema.index({ 'tasks.assignedTo': 1 });
ProjectSchema.index({ 'tasks.assignedUsers': 1 });
ProjectSchema.index({ users: 1 });
ProjectSchema.index({ company: 1, status: 1 });
ProjectSchema.index({ companyCode: 1, status: 1 });

 
ProjectSchema.pre('save', function(next) {
  
  if (this.status) {
    this.status = this.status.toLowerCase();
  }
  if (this.priority) {
    this.priority = this.priority.toLowerCase();
  }
  
  
  if (this.tasks && this.tasks.length > 0) {
    this.tasks.forEach(task => {
      if (task.status) {
        task.status = task.status.toLowerCase();
      }
      if (task.priority) {
        task.priority = task.priority.toLowerCase();
      }
    });
  }
  
  next();
});


ProjectSchema.pre('findOneAndUpdate', function(next) {
  const update = this.getUpdate();
  
  if (update.$set) {
    if (update.$set.status) {
      update.$set.status = update.$set.status.toLowerCase();
    }
    if (update.$set.priority) {
      update.$set.priority = update.$set.priority.toLowerCase();
    }
  }
  
  if (update.$push && update.$push.tasks) {
    const task = update.$push.tasks.$each ? update.$push.tasks.$each[0] : update.$push.tasks;
    if (task.status) {
      task.status = task.status.toLowerCase();
    }
    if (task.priority) {
      task.priority = task.priority.toLowerCase();
    }
  }
  
  next();
});


ProjectSchema.virtual('formattedStartDate').get(function() {
  return this.startDate ? this.startDate.toISOString().split('T')[0] : null;
});

ProjectSchema.virtual('formattedEndDate').get(function() {
  return this.endDate ? this.endDate.toISOString().split('T')[0] : null;
});


ProjectSchema.methods.addNotification = function(notification) {
  this.notifications.push(notification);
  return this.save();
};


TaskSchema.methods.addActivityLog = function(activity) {
  this.activityLogs.push(activity);
  return this.save();
};

 
ProjectSchema.index({ 'tasks.status': 1, 'tasks.holdOverdueCheckAt': 1 });

ProjectSchema.plugin(require('../utils/projectChatPlugin'));

const Project = mongoose.model("Project", ProjectSchema);

module.exports = {
  Project,
  TASK_STATUS,
  PROJECT_STATUS,
  PRIORITY_LEVELS,
  ACTIVITY_TYPES,
  NOTIFICATION_TYPES,
};

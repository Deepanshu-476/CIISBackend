const mongoose = require('mongoose');
const { Schema } = mongoose;

const ENTITY_TYPES = ['self', 'assigned', 'project_task', 'client', 'project'];
const EXTENSION_STATUSES = ['pending', 'approved', 'rejected'];

const extensionRequestSchema = new Schema(
  {
    company: {
      type: Schema.Types.ObjectId,
      ref: 'Company',
      default: null,
      index: true,
    },
    companyCode: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
      index: true,
    },
    branch: {
      type: Schema.Types.ObjectId,
      ref: 'Branch',
      default: null,
      index: true,
    },
    departmentId: {
      type: String,
      trim: true,
      default: '',
    },
    entityType: {
      type: String,
      enum: ENTITY_TYPES,
      required: true,
      index: true,
    },
    taskId: {
      type: Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    projectId: {
      type: Schema.Types.ObjectId,
      ref: 'Project',
      default: null,
      index: true,
    },
    clientId: {
      type: Schema.Types.ObjectId,
      ref: 'Client',
      default: null,
    },
    legacySubRequestId: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    title: {
      type: String,
      trim: true,
      required: true,
    },
    projectName: {
      type: String,
      trim: true,
      default: '',
    },
    clientName: {
      type: String,
      trim: true,
      default: '',
    },
    currentStatus: {
      type: String,
      trim: true,
      default: '',
    },
    requestedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    ownerUserIds: [
      {
        type: Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    currentDueDate: {
      type: Date,
      default: null,
    },
    requestedDueDate: {
      type: Date,
      required: true,
    },
    approvedDueDate: {
      type: Date,
      default: null,
    },
    extraDays: {
      type: Number,
      min: 0,
      max: 365,
      default: 1,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },
    status: {
      type: String,
      enum: EXTENSION_STATUSES,
      default: 'pending',
      index: true,
    },
    decidedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    decidedAt: {
      type: Date,
      default: null,
    },
    decisionNote: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },
  },
  { timestamps: true }
);

extensionRequestSchema.index({ company: 1, status: 1, createdAt: -1 });
extensionRequestSchema.index({ companyCode: 1, status: 1, createdAt: -1 });
extensionRequestSchema.index({ requestedBy: 1, status: 1, createdAt: -1 });
extensionRequestSchema.index({ entityType: 1, taskId: 1, projectId: 1, status: 1 });

const ExtensionRequest = mongoose.model('ExtensionRequest', extensionRequestSchema);

module.exports = {
  ExtensionRequest,
  ENTITY_TYPES,
  EXTENSION_STATUSES,
};

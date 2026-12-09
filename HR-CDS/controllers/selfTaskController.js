const { OVERDUE_STATUS_MESSAGE, isOverdueStatus, isCompanyTaskWrite, isCompanyTaskWriteRequest } = require('../utils/companyTaskStatus');
const { ensureTaskStatusAttendance } = require('../utils/taskAttendance');
const { CHECKPOINT_LOCKED_MESSAGE, CHECKPOINT_CONFLICT_MESSAGE, isCheckpointStatus, isCheckpointWriteConflict, preserveCheckpointProgress, applyCheckpointDurations, checkpointActivityText } = require('../utils/taskCheckpoints');

const {
  Task,
  parsePositiveInt,
  getCleanTaskDateRange,
  normalizeTaskStatus,
  isOnHoldStatus,
  canChangeFromOnHold,
  parseTaskCheckpoints,
  isTaskOverdueForStatus,
  calculateUnifiedTaskStats,
  groupTasksByDate,
  sortTasksNewestFirst,
  paginateTasks,
  getRequestCompanyCode,
  createNotification,
  createActivityLog,
  enrichStatusInfo,
  applyCleanListFilters,
  sendCleanTaskList,
  User,
  fs,
  path,
  sharp,
  TASK_USER_POPULATE_FIELDS,
  TASK_GROUP_POPULATE_FIELDS,
  TASK_CREATOR_POPULATE_FIELDS,
  getUserStatusChangedAt
} = require('./taskHelper');
const { enqueueCompletionJob } = require('../utils/backgroundJobQueue');
const {
  normalizeTaskRecurrenceFields,
  getNextRecurringDate,
  validateRecurrenceSettings,
  stopTaskRecurrenceSeries,
} = require('../utils/taskRecurrence');
const {
  resolveShiftScheduleForUser,
} = require('../utils/shiftSchedule');
const {
  generateRecurringOccurrences,
  runRecurringTaskSweep,
  buildAbsenceChecker,
  cleanRecurringTasksForAbsentUser,
} = require('../cron/recurringTasks');
const { normalizeTaskReminderSettings } = require('../utils/taskReminderSettings');
const { requireEffortSize, normalizeEffortSize } = require('../utils/taskEffort');

const parseRecurringSettingsFromBody = (body = {}) => {
  const normalized = normalizeTaskRecurrenceFields(body);
  return {
    repeatPattern: normalized.repeatPattern,
    repeatDays: normalized.repeatDays,
    recurrenceEndDate: normalized.recurrenceEndDate,
    isRecurring: normalized.repeatPattern !== 'none' && normalized.isRecurring,
  };
};

const applyRecurringFields = (task, body = {}, dueDateTime = null) => {
  const recurring = parseRecurringSettingsFromBody(body);
  task.repeatPattern = recurring.repeatPattern;
  task.repeatDays = recurring.repeatDays;
  task.recurringPattern = recurring.repeatPattern;
  task.isRecurring = recurring.isRecurring;
  task.recurrenceEndDate = recurring.isRecurring ? recurring.recurrenceEndDate : null;
  task.recurrenceStoppedAt = recurring.isRecurring ? null : (task.recurrenceStoppedAt || new Date());
  task.nextRecurringDate = recurring.isRecurring && dueDateTime
    ? getNextRecurringDate(dueDateTime, recurring.repeatPattern, recurring.repeatDays)
    : null;
  if (!task.isRecurring) {
    task.recurrenceSourceId = null;
    task.recurrenceOccurrenceKey = null;
  }
  return task;
};


// The 15-minute cron covers everyone; a user's own list refresh only re-runs their sweep once a minute.
const USER_RECURRING_SWEEP_MS = 60 * 1000;
const lastUserRecurringSweepAt = new Map();
const shouldRunUserRecurringSweep = (userId) => {
  const key = String(userId);
  const now = Date.now();
  if (now - (lastUserRecurringSweepAt.get(key) || 0) < USER_RECURRING_SWEEP_MS) return false;
  lastUserRecurringSweepAt.set(key, now);
  if (lastUserRecurringSweepAt.size > 5000) {
    for (const [id, at] of lastUserRecurringSweepAt) {
      if (now - at >= USER_RECURRING_SWEEP_MS) lastUserRecurringSweepAt.delete(id);
    }
  }
  return true;
};

const fetchPersonalTaskList = async (req) => {
  const companyCode = req.user.companyCode;
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  const tasks = await Task.find({
    companyCode: companyFilter,
    createdBy: req.user._id,
    taskFor: 'self',
    isActive: true
  })
    .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
    .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
    .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
    .sort({ createdAt: -1 })
    .lean();

  const isPendingOccurrence = t => (
    t.recurrenceSourceId && String(t.recurrenceSourceId) !== 'null' && t.overallStatus === 'pending'
  );
  const isAbsentOn = await buildAbsenceChecker(
    req.user._id,
    tasks.filter(isPendingOccurrence).map(t => t.dueDateTime)
  );

  const filteredTasks = [];
  for (const t of tasks) {
    if (isPendingOccurrence(t)) {
      const isAbsent = isAbsentOn(t.dueDateTime);
      if (isAbsent) {
        cleanRecurringTasksForAbsentUser(req.user._id, t.dueDateTime).catch(() => { });
        continue;
      }
    }
    filteredTasks.push(t);
  }

  const enriched = await enrichStatusInfo(filteredTasks);
  return enriched.map(t => ({
    ...t,
    statusChangedAt: getUserStatusChangedAt(t, req.user._id),
    status: normalizeTaskStatus(t.overallStatus),
    taskSource: 'self',
    __taskSource: 'self'
  }));
};

const normalizeCodeBase = (code) => {
  if (!code) return '';
  return String(code).split('-')[0].trim().toUpperCase();
};

const isPrivilegedCompanyUser = (user) => {
  const roles = [user?.role, user?.companyRole, user?.jobRole]
    .map(role => String(role || '').toLowerCase().replace(/[\s_]/g, '-'));
  return roles.some(role => ['admin', 'super-admin', 'superadmin', 'owner', 'company-admin', 'hr', 'manager'].includes(role));
};

const isCompanyAllTaskEdit = (req) => (
  req.body?.allowCompanyAllTaskEdit === true ||
  req.body?.allowCompanyAllTaskEdit === 'true' ||
  req.headers?.['x-company-all-task-edit'] === 'true'
);

const isSameCompanyTaskRequest = (req, task) => {
  const requesterCompany = normalizeCodeBase(getRequestCompanyCode(req));
  const taskCompany = normalizeCodeBase(task?.companyCode);
  return Boolean(requesterCompany && taskCompany && requesterCompany === taskCompany);
};

const canManagePersonalTask = async (req, task) => {
  if (task.taskFor !== 'self') return false;
  if (isCompanyTaskWriteRequest(req)) return isCompanyTaskWrite(req, task);
  const currentUserId = (req.user._id || req.user.id).toString();
  if (task.createdBy.toString() === currentUserId) return true;
  if (isCompanyAllTaskEdit(req) && isSameCompanyTaskRequest(req, task)) return true;
  if (!isPrivilegedCompanyUser(req.user)) return false;

  const requesterCompany = normalizeCodeBase(getRequestCompanyCode(req));
  if (isSameCompanyTaskRequest(req, task)) return true;

  const owner = await User.findById(task.createdBy).select('companyCode company').lean();
  return Boolean(
    requesterCompany &&
    normalizeCodeBase(owner?.companyCode) &&
    requesterCompany === normalizeCodeBase(owner.companyCode)
  );
};


exports.createTaskForSelf = async (req, res) => {
  try {
    const { title, description, dueDateTime, whatsappNumber, priorityDays, priority, checkpoints, status } = req.body;
    const effortSize = normalizeEffortSize(req.body.effortSize) || null;
    const companyCode = getRequestCompanyCode(req);

    if (!companyCode) {
      return res.status(400).json({ success: false, error: 'Company code is missing. Please login again.' });
    }

    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, error: 'Task title is required.' });
    }

    const parsedUsers = [req.user._id.toString()];
    const files = (req.files?.files || []).map(f => ({ filename: f.filename, originalName: f.originalname, path: f.path, uploadedBy: req.user._id }));
    const voiceNote = req.files?.voiceNote?.[0] ? { filename: req.files.voiceNote[0].filename, originalName: req.files.voiceNote[0].originalname, path: req.files.voiceNote[0].path, uploadedBy: req.user._id } : null;

    let parsedDue = null;
    if (dueDateTime) {
      parsedDue = new Date(dueDateTime);
      if (isNaN(parsedDue.getTime())) return res.status(400).json({ success: false, error: 'Invalid due date format' });
    }

    const rawStatus = normalizeTaskStatus(status || 'pending');
    const validStatuses = ['pending', 'in-progress', 'completed', 'approved', 'rejected', 'onhold', 'reopen', 'cancelled', 'overdue'];
    const safeStatus = validStatuses.includes(rawStatus) ? rawStatus : 'pending';
    const statusByUser = parsedUsers.map(uid => ({ user: uid, status: safeStatus, updatedAt: new Date() }));
    const parsedCheckpoints = parseTaskCheckpoints(checkpoints);
    const reminderSettings = normalizeTaskReminderSettings(req.body);
    const recurringSettings = parseRecurringSettingsFromBody(req.body);
    let taskStartDateTime = null;
    let taskDueDateTime = parsedDue;

    if (recurringSettings.isRecurring) {
      const shiftContext = await resolveShiftScheduleForUser(req.user, parsedDue || new Date());
      if (shiftContext?.schedule?.shiftStart && shiftContext?.schedule?.shiftEnd) {
        taskStartDateTime = shiftContext.schedule.shiftStart;
        taskDueDateTime = shiftContext.schedule.shiftEnd;
      } else if (parsedDue) {
        taskStartDateTime = new Date(parsedDue.getTime() - 8 * 60 * 60 * 1000);
        taskDueDateTime = parsedDue;
      }
    }
    const recurrenceError = validateRecurrenceSettings(recurringSettings, taskDueDateTime);
    if (recurrenceError) return res.status(400).json({ success: false, error: recurrenceError, message: recurrenceError });

    const cleanPriority = String(priority || 'medium').trim().toLowerCase();
    const validPriorities = ['low', 'medium', 'high'];
    const safePriority = validPriorities.includes(cleanPriority) ? cleanPriority : 'medium';

    const task = await Task.create({
      title: String(title).trim(),
      description: String(description || '').trim(),
      startDateTime: taskStartDateTime,
      dueDateTime: taskDueDateTime,
      whatsappNumber,
      priorityDays: priorityDays ? String(priorityDays).trim() : '1',
      priority: safePriority,
      effortSize,
      companyCode,
      assignedUsers: parsedUsers,
      assignedGroups: [],
      statusByUser,
      overallStatus: safeStatus,
      creatorStatus: {
        status: safeStatus === 'completed' ? 'completed' : 'pending',
        updatedAt: new Date(),
      },
      completionDate: safeStatus === 'completed' ? new Date() : null,
      checkpoints: parsedCheckpoints,
      reminderSettings,
      files,
      voiceNote,
      createdBy: req.user._id,
      taskFor: 'self',
      isRecurring: recurringSettings.isRecurring,
      repeatPattern: recurringSettings.repeatPattern,
      repeatDays: recurringSettings.repeatDays,
      recurringPattern: recurringSettings.repeatPattern,
      recurrenceEndDate: recurringSettings.recurrenceEndDate,
      recurrenceStoppedAt: null,
      nextRecurringDate: recurringSettings.isRecurring && taskDueDateTime
        ? getNextRecurringDate(taskDueDateTime, recurringSettings.repeatPattern, recurringSettings.repeatDays)
        : null,
      statusHistory: [{ status: safeStatus, changedBy: req.user._id, remarks: `Self task created with status: ${safeStatus}` }]
    });

    if (task.isRecurring) {
      try {
        await generateRecurringOccurrences(task);
      } catch (recErr) {
        console.error(`Failed to auto-generate recurring occurrences for task ${task._id}:`, recErr);
      }
    }

    await task.populate('assignedUsers', TASK_USER_POPULATE_FIELDS);
    await task.populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS);
    await task.populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);

    if (global.io) {
      const creatorId = String(req.user?._id || task.createdBy?._id || task.createdBy);
      if (creatorId) {
        global.io.to('user:' + creatorId).emit('task:new', task);
      }
    }

    await createActivityLog(req.user, 'self_task_created', task._id, `Created self task: ${title}`, null, task.toObject(), req);

    return res.status(201).json({ success: true, task, message: 'Self task created successfully' });
  } catch (error) {
    console.error('createTaskForSelf error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};


exports.getPersonalTasks = async (req, res) => {
  try {
    if (req.user?._id && shouldRunUserRecurringSweep(req.user._id)) {
      try {
        await runRecurringTaskSweep({ createdBy: req.user._id });
      } catch (sweepErr) {
        console.error('Error during on-demand recurring tasks sync:', sweepErr);
      }
    }
    const list = await fetchPersonalTaskList(req);
    return sendCleanTaskList(res, applyCleanListFilters(list, req), 'personal', 'createdAt', (req.query?.page || req.query?.limit ? req : null));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


exports.getPersonalTaskStats = async (req, res) => {
  try {
    const list = applyCleanListFilters(await fetchPersonalTaskList(req), req);
    return res.json({ success: true, view: 'personal', stats: calculateUnifiedTaskStats(list) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


exports.updateTask = async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!(await canManagePersonalTask(req, task))) return res.status(403).json({ success: false, error: 'Not authorized' });

    if (req.body.status && req.body.status !== 'null' && !isOverdueStatus(req.body.status) &&
      (isOverdueStatus(task.overallStatus) ||
        isTaskOverdueForStatus(task.dueDateTime || task.dueDate, task.overallStatus, task)) &&
      !isCompanyTaskWrite(req, task)) {
      return res.status(409).json({ success: false, error: OVERDUE_STATUS_MESSAGE });
    }

    if (req.body.status && req.body.status !== 'null' && !isCompanyTaskWrite(req, task) && !(await ensureTaskStatusAttendance(req, res))) {
      return;
    }

    if (req.body.status && req.body.status !== 'null') task.$where = { updatedAt: task.updatedAt ?? null };

    const oldTask = task.toObject();

    if (req.files?.files) {
      task.files.push(...req.files.files.map(f => ({ filename: f.filename, originalName: f.originalname, path: f.path, uploadedBy: req.user._id })));
    }
    if (req.files?.voiceNote?.[0]) {
      task.voiceNote = { filename: req.files.voiceNote[0].filename, originalName: req.files.voiceNote[0].originalname, path: req.files.voiceNote[0].path, uploadedBy: req.user._id };
    }

    const fields = ['title', 'description', 'dueDateTime', 'whatsappNumber', 'priorityDays', 'priority'];
    fields.forEach(f => {
      if (req.body[f] !== undefined && req.body[f] !== 'null') task[f] = req.body[f];
    });
    if (req.body.effortSize !== undefined) {
      const effortSize = normalizeEffortSize(req.body.effortSize);
      if (effortSize) task.effortSize = effortSize;
    }
    const hasRecurringUpdate = ['repeatPattern', 'repeatDays', 'isRecurring', 'recurringPattern', 'recurrenceEndDate', 'repeatEndDate', 'endDate']
      .some(field => Object.prototype.hasOwnProperty.call(req.body, field));
    if (hasRecurringUpdate) {
      applyRecurringFields(task, req.body, task.dueDateTime);
      const recurrenceError = !task.recurrenceSourceId && validateRecurrenceSettings(task, task.dueDateTime);
      if (recurrenceError) return res.status(400).json({ success: false, error: recurrenceError, message: recurrenceError });
    } else if (
      task.isRecurring &&
      Object.prototype.hasOwnProperty.call(req.body, 'dueDateTime') &&
      req.body.dueDateTime !== 'null'
    ) {
      task.nextRecurringDate = getNextRecurringDate(
        task.dueDateTime,
        task.repeatPattern || task.recurringPattern,
        task.repeatDays || []
      );
    }
    if (req.body.checkpoints !== undefined) {
      task.checkpoints = preserveCheckpointProgress(task.checkpoints, parseTaskCheckpoints(req.body.checkpoints, true));
    }
    if (
      req.body.reminderSettings !== undefined ||
      req.body.reminderEnabled !== undefined ||
      req.body.reminderOptions !== undefined ||
      req.body.reminderTime !== undefined ||
      req.body.customTime !== undefined
    ) {
      task.reminderSettings = normalizeTaskReminderSettings(req.body);
    }
    if (req.body.status !== undefined && req.body.status !== 'null') {
      task.overallStatus = req.body.status;
      task.status = req.body.status;
      if (Array.isArray(task.statusByUser)) {
        task.statusByUser.forEach(s => {
          s.status = req.body.status;
          if (req.body.status === 'completed') s.completedAt = new Date();
        });
      }
    }

    await task.save();

    if (hasRecurringUpdate && !task.isRecurring && !oldTask.recurrenceSourceId && oldTask.isRecurring) {
      await stopTaskRecurrenceSeries({ TaskModel: Task, sourceTask: task });
    } else if (task.isRecurring && !task.recurrenceSourceId) {
      try {
        await generateRecurringOccurrences(task);
      } catch (recErr) {
        console.error(`Failed to sync recurring occurrences on update for task ${task._id}:`, recErr);
      }
    }

    await createActivityLog(req.user, 'task_updated', task._id, `Updated task details`, oldTask, task.toObject(), req);

    res.json({ success: true, message: 'Task updated successfully', task });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateTaskReminder = async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!(await canManagePersonalTask(req, task))) return res.status(403).json({ success: false, error: 'Not authorized' });

    task.reminderSettings = normalizeTaskReminderSettings(req.body);
    await task.save();

    await createActivityLog(req.user, 'task_reminder_updated', task._id, 'Updated task reminder settings', null, task.toObject(), req);

    res.json({ success: true, message: 'Reminder settings updated successfully', task });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.stopRecurringTask = async (req, res) => {
  try {
    const { taskId } = req.params;
    const requestedTask = await Task.findById(taskId);
    if (!requestedTask) return res.status(404).json({ success: false, error: 'Task not found' });

    const sourceTask = requestedTask.recurrenceSourceId
      ? await Task.findById(requestedTask.recurrenceSourceId)
      : null;
    const taskToStop = sourceTask || requestedTask;

    if (!(await canManagePersonalTask(req, taskToStop))) return res.status(403).json({ success: false, error: 'Not authorized' });
    if (taskToStop.taskFor !== 'self') return res.status(400).json({ success: false, error: 'Only personal recurring tasks can be stopped' });

    const oldTask = taskToStop.toObject();
    const stoppedTask = await stopTaskRecurrenceSeries({
      TaskModel: Task,
      sourceTask: taskToStop,
      requestedTask,
    });

    await createActivityLog(req.user, 'recurring_task_stopped', taskToStop._id, 'Stopped recurring task', oldTask, taskToStop.toObject(), req);
    res.json({ success: true, message: 'Repeat task stopped successfully', task: stoppedTask });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};


exports.deleteTask = async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (task.createdBy.toString() !== req.user._id.toString()) return res.status(403).json({ success: false, error: 'Not authorized' });

    task.isActive = false;
    await task.save();

    if (!task.recurrenceSourceId && task.isRecurring) {
      await Task.updateMany(
        { recurrenceSourceId: task._id, overallStatus: 'pending', dueDateTime: { $gt: new Date() } },
        { $set: { isActive: false } }
      );
    }

    await createActivityLog(req.user, 'task_deleted', taskId, `Deleted task: ${task.title}`, task.toObject(), null, req);
    res.json({ success: true, message: 'Task deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};


exports.updateStatus = async (req, res) => {
  try {
    const { taskId } = req.params;
    const { status, remarks } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!(await canManagePersonalTask(req, task))) return res.status(403).json({ success: false, error: 'Not authorized' });

    const oldStatus = normalizeTaskStatus(task.overallStatus || 'pending');
    const normalizedStatus = normalizeTaskStatus(status);
    const ownerUserId = task.createdBy;
    const allowCompanyAllEdit = isCompanyTaskWrite(req, task) || isCompanyAllTaskEdit(req);

    if (isOnHoldStatus(oldStatus) && !canChangeFromOnHold(normalizedStatus) && !allowCompanyAllEdit) {
      return res.status(400).json({
        success: false,
        error: 'On hold tasks can only be changed to in-progress or completed'
      });
    }

    const isResumedFromHold = isOnHoldStatus(oldStatus) && normalizedStatus === 'in-progress';
    if (normalizedStatus !== 'overdue' &&
      (isOverdueStatus(task.overallStatus) || isOverdueStatus(oldStatus) ||
        isTaskOverdueForStatus(task.dueDateTime || task.dueDate, oldStatus, task)) &&
      !isCompanyTaskWrite(req, task)) {
      return res.status(409).json({ success: false, error: OVERDUE_STATUS_MESSAGE });
    }

    if (!isCompanyTaskWrite(req, task) && !(await ensureTaskStatusAttendance(req, res))) return;

    task.$where = { updatedAt: task.updatedAt ?? null };

    const idx = task.statusByUser.findIndex(entry => entry.user?.toString() === ownerUserId.toString());
    if (idx === -1) {
      task.statusByUser.push({ user: ownerUserId, status: normalizedStatus, updatedAt: new Date(), remarks });
    } else {
      task.statusByUser[idx].status = normalizedStatus;
      task.statusByUser[idx].updatedAt = new Date();
      if (remarks) task.statusByUser[idx].remarks = remarks;
    }

    task.overallStatus = normalizedStatus;
    if (isResumedFromHold) {
      const now = new Date();
      task.onHoldReleasedAt = now;
      task.dueDateTime = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      task.dueDate = task.dueDateTime;
    } else if (normalizedStatus === 'onhold') {
      task.onHoldReleasedAt = null;
    }
    if (normalizedStatus === 'completed') {
      task.completionDate = new Date();
    } else if (normalizedStatus !== 'completed' && task.completionDate) {
      task.completionDate = null;
    }

    task.statusHistory.push({ status: normalizedStatus, changedBy: req.user._id, remarks: remarks || `Status changed from ${oldStatus} to ${normalizedStatus}` });

    await task.save();
    res.json({ success: true, message: 'Status updated successfully', data: { taskId, newStatus: normalizedStatus, overallStatus: task.overallStatus } });

    const runStatusPostProcessing = async () => {
      await createActivityLog(req.user, 'status_updated', task._id, `Updated task status to ${normalizedStatus}`, { status: oldStatus }, { status: normalizedStatus, remarks }, req);
    };

    if (normalizedStatus === 'completed') {
      enqueueCompletionJob(async () => {
        try {
          await runStatusPostProcessing();
        } catch (asyncErr) {
          console.error('❌ Background self task post-processing failed:', asyncErr);
        }
      });
    } else {
      void (async () => {
        try {
          await runStatusPostProcessing();
        } catch (asyncErr) {
          console.error('❌ Background self task post-processing failed:', asyncErr);
        }
      })();
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateCheckpoint = async (req, res) => {
  try {
    const { taskId, checkpointId } = req.params;
    const { completed } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!(await canManagePersonalTask(req, task))) return res.status(403).json({ success: false, error: 'Not authorized' });

    if (!isCheckpointStatus(task.overallStatus)) {
      return res.status(409).json({ success: false, error: CHECKPOINT_LOCKED_MESSAGE });
    }

    if (isTaskOverdueForStatus(task.dueDateTime || task.dueDate, task.overallStatus, task)) {
      return res.status(409).json({ success: false, error: OVERDUE_STATUS_MESSAGE });
    }

    const checkpoint = task.checkpoints.id(checkpointId);
    if (!checkpoint) return res.status(404).json({ success: false, error: 'Checkpoint not found' });

    const isCompleted = completed !== false;
    task.$where = { overallStatus: task.overallStatus, updatedAt: task.updatedAt ?? null };
    checkpoint.completed = isCompleted;
    checkpoint.completedAt = isCompleted ? new Date() : null;
    checkpoint.completedBy = isCompleted ? req.user._id : null;
    applyCheckpointDurations(task, checkpoint.completedAt || new Date());

    const hasCheckpoints = task.checkpoints.length > 0;
    const allCompleted = hasCheckpoints && task.checkpoints.every(item => item.completed);
    const ownerUserId = task.createdBy;
    const idx = task.statusByUser.findIndex(s => s.user?.toString() === ownerUserId.toString());

    if (allCompleted) {
      task.overallStatus = 'completed';
      task.completionDate = new Date();
      if (idx === -1) {
        task.statusByUser.push({ user: ownerUserId, status: 'completed', updatedAt: new Date(), remarks: 'All checkpoints completed' });
      } else {
        task.statusByUser[idx].status = 'completed';
        task.statusByUser[idx].updatedAt = new Date();
        task.statusByUser[idx].remarks = 'All checkpoints completed';
      }
      task.statusHistory.push({ status: 'completed', changedBy: req.user._id, remarks: 'All checkpoints completed' });
    }

    await task.save();
    await createActivityLog(req.user, 'checkpoint_updated', task._id, checkpointActivityText(checkpoint, isCompleted), null, { checkpointId, completed: isCompleted, durationSeconds: checkpoint.durationSeconds ?? null }, req);

    res.json({ success: true, message: 'Checkpoint updated successfully', task });
  } catch (err) {
    if (isCheckpointWriteConflict(err)) {
      return res.status(409).json({ success: false, error: CHECKPOINT_CONFLICT_MESSAGE });
    }
    res.status(500).json({ success: false, error: err.message });
  }
};


exports.addRemark = async (req, res) => {
  try {
    const { taskId } = req.params;
    const { text } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    let imgPath = null;
    if (req.file) {
      const uploadDir = path.join(__dirname, '../../uploads/remarks');
      if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
      const filename = `remark_${Date.now()}_${req.user._id}.jpg`;
      const savePath = path.join(uploadDir, filename);
      imgPath = `remarks/${filename}`;

      try {
        await sharp(req.file.buffer).resize(1200, 1200, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(savePath);
      } catch (sharpErr) {
        console.warn('Sharp compression failed in selfTaskController.addRemark, saving raw buffer:', sharpErr.message);
        fs.writeFileSync(savePath, req.file.buffer);
      }
    }

    const remark = { user: req.user._id, userName: req.user.name || '', text: text || '', image: imgPath, createdAt: new Date() };
    task.remarks.push(remark);
    await task.save();

    const savedRemark = task.remarks[task.remarks.length - 1];
    const responseRemark = {
      ...(typeof savedRemark.toObject === 'function' ? savedRemark.toObject() : savedRemark),
      user: {
        _id: req.user._id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role,
        avatar: req.user.avatar || null
      },
      userName: req.user.name || ''
    };

    res.status(201).json({ success: true, message: 'Remark added successfully', remark: responseRemark });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getRemarks = async (req, res) => {
  try {
    const task = await Task.findById(req.params.taskId).populate('remarks.user', 'name role email avatar').select('remarks');
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    res.json({ success: true, remarks: task.remarks.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

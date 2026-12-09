const { OVERDUE_STATUS_MESSAGE, isOverdueStatus, isCompanyTaskWrite } = require('../utils/companyTaskStatus');
const { ensureTaskStatusAttendance } = require('../utils/taskAttendance');
const { CHECKPOINT_LOCKED_MESSAGE, CHECKPOINT_CONFLICT_MESSAGE, isCheckpointStatus, isCheckpointWriteConflict, applyCheckpointDurations, checkpointActivityText } = require('../utils/taskCheckpoints');

const {
  Task,
  Group,
  User,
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
  sendTaskCreationEmail,
  applyCleanListFilters,
  sendCleanTaskList,
  fs,
  path,
  sharp,
  TASK_USER_POPULATE_FIELDS,
  TASK_GROUP_POPULATE_FIELDS,
  TASK_CREATOR_POPULATE_FIELDS,
  getUserStatusChangedAt
} = require('./taskHelper');
const { enqueueCompletionJob, enqueueBackgroundJob } = require('../utils/backgroundJobQueue');
const {
  normalizeTaskRecurrenceFields,
  getNextRecurringDate,
  validateRecurrenceSettings,
} = require('../utils/taskRecurrence');
const { normalizeTaskReminderSettings } = require('../utils/taskReminderSettings');
const { requireEffortSize } = require('../utils/taskEffort');
const { generateRecurringOccurrences } = require('../cron/recurringTasks');
const mongoose = require('mongoose');

const getRequestedTaskBranchId = req => {
  const branchId = req.body?.branchId || req.body?.branch;
  const cleanBranchId = branchId ? String(branchId).trim() : '';
  return mongoose.Types.ObjectId.isValid(cleanBranchId) ? cleanBranchId : '';
};


const fetchAssignedToMeTaskList = async (req) => {
  const currentUserId = req.user._id || req.user.id;
  const groups = await Group.find({ members: currentUserId, isActive: true }).select('_id').lean();
  const groupIds = groups.map(g => g._id);

  const companyCode = req.user.companyCode;
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  const tasks = await Task.find({
    companyCode: companyFilter,
    isActive: true,
    taskFor: 'others',
    createdBy: { $ne: currentUserId },
    $or: [
      { assignedUsers: currentUserId },
      { assignedGroups: { $in: groupIds } }
    ]
  })
    .select('-remarks -statusHistory')
    .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
    .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
    .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
    .sort({ createdAt: -1 })
    .lean();

  const enriched = await enrichStatusInfo(tasks);
  return enriched.map(t => {
    const userEntry = t.statusByUser?.find(s => (s.user?._id || s.user)?.toString() === currentUserId.toString());
    const status = userEntry?.status || t.overallStatus || 'pending';
    return {
      ...t,
      statusChangedAt: getUserStatusChangedAt(t, currentUserId),
      status: normalizeTaskStatus(status),
      taskSource: 'assigned',
      __taskSource: 'assigned'
    };
  });
};


exports.createTaskForOthers = async (req, res) => {
  try {
    const { title, description, dueDateTime, whatsappNumber, priorityDays, priority, assignedUsers, assignedGroups, checkpoints, status } = req.body;
    const { normalizeEffortSize } = require('../utils/taskEffort');
    const effortSize = normalizeEffortSize(req.body.effortSize) || null;
    const companyCode = getRequestCompanyCode(req);
    const branchId = getRequestedTaskBranchId(req);

    if (!companyCode) {
      return res.status(400).json({ success: false, error: 'Company code is missing. Please login again.' });
    }

    let parsedUsers = [];
    if (assignedUsers && assignedUsers !== 'null') {
      parsedUsers = typeof assignedUsers === 'string' ? JSON.parse(assignedUsers) : assignedUsers;
    }

    const parsedGroups = assignedGroups && assignedGroups !== 'null' ?
      (typeof assignedGroups === 'string' ? JSON.parse(assignedGroups) : assignedGroups) : [];

    const files = (req.files?.files || []).map(f => ({ filename: f.filename, originalName: f.originalname, path: f.path, uploadedBy: req.user._id }));
    const voiceNote = req.files?.voiceNote?.[0] ? { filename: req.files.voiceNote[0].filename, originalName: req.files.voiceNote[0].originalname, path: req.files.voiceNote[0].path, uploadedBy: req.user._id } : null;

    if (!String(title || '').trim()) {
      return res.status(400).json({ success: false, error: 'Title is required' });
    }
    if (!Array.isArray(parsedUsers) || !Array.isArray(parsedGroups) || (parsedUsers.length === 0 && parsedGroups.length === 0)) {
      return res.status(400).json({ success: false, error: 'Select at least one user or group' });
    }
    if (!dueDateTime) {
      return res.status(400).json({ success: false, error: 'Due date is required' });
    }
    const parsedDue = new Date(dueDateTime);
    if (isNaN(parsedDue.getTime())) return res.status(400).json({ success: false, error: 'Invalid due date format' });

    const rawStatus = normalizeTaskStatus(status || 'pending');
    const validStatuses = ['pending', 'in-progress', 'completed', 'approved', 'rejected', 'onhold', 'reopen', 'cancelled', 'overdue'];
    const safeStatus = validStatuses.includes(rawStatus) ? rawStatus : 'pending';
    const statusByUser = parsedUsers.map(uid => ({ user: uid, status: safeStatus, updatedAt: new Date() }));
    const parsedCheckpoints = parseTaskCheckpoints(checkpoints);
    const reminderSettings = normalizeTaskReminderSettings(req.body);
    const parsedStart = req.body?.startDateTime ? new Date(req.body.startDateTime) : null;
    const normalizedRecurrence = normalizeTaskRecurrenceFields(req.body);
    const recurringSettings = {
      repeatPattern: normalizedRecurrence.repeatPattern,
      repeatDays: normalizedRecurrence.repeatDays,
      recurrenceEndDate: normalizedRecurrence.recurrenceEndDate,
      isRecurring: normalizedRecurrence.repeatPattern !== 'none' && normalizedRecurrence.isRecurring,
    };
    const recurrenceError = validateRecurrenceSettings(recurringSettings, parsedDue);
    if (recurrenceError) {
      return res.status(400).json({ success: false, error: recurrenceError, message: recurrenceError });
    }

    const task = await Task.create({
      title,
      description,
      startDateTime: parsedStart && !isNaN(parsedStart.getTime()) ? parsedStart : null,
      dueDateTime: parsedDue,
      whatsappNumber,
      priorityDays,
      priority: priority || 'medium',
      effortSize,
      companyCode,
      branch: branchId || null,
      assignedUsers: parsedUsers,
      assignedGroups: parsedGroups,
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
      taskFor: 'others',
      isRecurring: recurringSettings.isRecurring,
      repeatPattern: recurringSettings.repeatPattern,
      repeatDays: recurringSettings.repeatDays,
      recurringPattern: recurringSettings.repeatPattern,
      recurrenceEndDate: recurringSettings.recurrenceEndDate,
      recurrenceStoppedAt: null,
      nextRecurringDate: recurringSettings.isRecurring && parsedDue
        ? getNextRecurringDate(parsedDue, recurringSettings.repeatPattern, recurringSettings.repeatDays)
        : null,
      statusHistory: [{ status: safeStatus, changedBy: req.user._id, remarks: `Task assigned to others with status: ${safeStatus}` }]
    });

    await task.populate('assignedUsers', TASK_USER_POPULATE_FIELDS);
    await task.populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS);
    await task.populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);

    if (task.isRecurring) {
      try {
        await generateRecurringOccurrences(task);
      } catch (recErr) {
        console.error(`Failed to auto-generate recurring occurrences for task ${task._id}:`, recErr);
      }
    }

    if (global.io) {
      const assignees = task.assignedUsers || [];
      const recipientIds = new Set();
      for (const u of assignees) {
        const uid = String(u?._id || u?.id || u);
        if (uid) recipientIds.add(uid);
      }
      for (const assigneeId of recipientIds) {
        global.io.to('user:' + assigneeId).emit('task:new', task);
      }
    }
    await createActivityLog(req.user, 'task_created_for_others', task._id, `Created task for others: ${title}`, null, task.toObject(), req);

    if (task.assignedUsers?.length > 0) {
      const assignedUsers = task.assignedUsers.map(user => ({
        _id: user._id,
        name: user.name,
        email: user.email,
      }));
      const targetUsers = assignedUsers.map(u => u._id.toString()).filter(id => id !== req.user._id.toString());
      const createdById = task.createdBy._id;
      const taskId = task._id;
      const creatorName = req.user.name || 'Someone';

      enqueueBackgroundJob(async () => {
        await sendTaskCreationEmail({ ...task.toObject(), _id: taskId, assignedUsers }, assignedUsers);
        // Each assignee gets the notification (it used to go to the creator only).
        for (const userId of targetUsers) {
          await createNotification(
            userId,
            'New Task Assigned',
            `${creatorName} assigned you task "${title}"`,
            'task_assigned',
            taskId,
            { priority, dueDateTime: parsedDue, createdBy: createdById }
          );
        }
      });
    }

    return res.status(201).json({ success: true, task, message: 'Task created successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

exports.addCheckpoint = async (req, res) => {
  try {
    const { taskId } = req.params;
    const title = String(req.body.title || '').trim();

    if (!title) {
      return res.status(400).json({ success: false, error: 'Checkpoint title is required' });
    }

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const currentUserId = (req.user._id || req.user.id).toString();
    const userGroups = await Group.find({ members: req.user._id, isActive: true }).select('_id').lean();
    const groupIds = userGroups.map(group => group._id.toString());
    const isCreator = task.createdBy.toString() === currentUserId;
    const isAssigned = task.assignedUsers.some(userId => userId.toString() === currentUserId);
    const isGroupAssigned = task.assignedGroups?.some(groupId => groupIds.includes(groupId.toString()));

    if (!isCreator && !isAssigned && !isGroupAssigned) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const userStatusEntry = task.statusByUser?.find(item => item.user?.toString() === currentUserId);
    const effectiveStatus = String(userStatusEntry?.status || task.overallStatus || '')
      .toLowerCase()
      .replace(/[\s_]+/g, '-');

    if (!['pending', 'in-progress', 'reopen'].includes(effectiveStatus)) {
      return res.status(400).json({
        success: false,
        error: 'Checkpoints can only be added to pending or in-progress tasks'
      });
    }

    const duplicateCheckpoint = task.checkpoints.some(
      checkpoint => String(checkpoint.title || '').trim().toLowerCase() === title.toLowerCase()
    );
    if (duplicateCheckpoint) {
      return res.status(409).json({ success: false, error: 'This checkpoint already exists' });
    }

    task.checkpoints.push({ title, completed: false });
    await task.save();

    const checkpoint = task.checkpoints[task.checkpoints.length - 1];
    await createActivityLog(
      req.user,
      'checkpoint_added',
      task._id,
      `Added checkpoint: ${title}`,
      null,
      { checkpointId: checkpoint._id, title },
      req
    );

    return res.status(201).json({
      success: true,
      message: 'Checkpoint added successfully',
      checkpoint,
      task
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.deleteCheckpoint = async (req, res) => {
  try {
    const { taskId, checkpointId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const currentUserId = (req.user._id || req.user.id).toString();
    const userGroups = await Group.find({ members: req.user._id, isActive: true }).select('_id').lean();
    const groupIds = userGroups.map(group => group._id.toString());
    const isCreator = task.createdBy.toString() === currentUserId;
    const isAssigned = task.assignedUsers.some(userId => userId.toString() === currentUserId);
    const isGroupAssigned = task.assignedGroups?.some(groupId => groupIds.includes(groupId.toString()));

    if (!isCreator && !isAssigned && !isGroupAssigned) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const checkpoint = task.checkpoints.id(checkpointId);
    if (!checkpoint) return res.status(404).json({ success: false, error: 'Checkpoint not found' });

    const checkpointTitle = checkpoint.title;
    task.checkpoints.pull(checkpointId);
    await task.save();

    await createActivityLog(
      req.user,
      'checkpoint_deleted',
      task._id,
      `Deleted checkpoint: ${checkpointTitle}`,
      null,
      { checkpointId, title: checkpointTitle },
      req
    );

    return res.json({ success: true, message: 'Checkpoint deleted successfully', task });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateCheckpoint = async (req, res) => {
  try {
    const { taskId, checkpointId } = req.params;
    const { completed } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const currentUserId = (req.user._id || req.user.id).toString();
    const userGroups = await Group.find({ members: req.user._id, isActive: true }).select('_id').lean();
    const groupIds = userGroups.map(g => g._id.toString());
    const isCreator = task.createdBy.toString() === currentUserId;
    const isAssigned = task.assignedUsers.some(uid => uid.toString() === currentUserId);
    const isGroupAssigned = task.assignedGroups?.some(gid => groupIds.includes(gid.toString()));

    if (!isCreator && !isAssigned && !isGroupAssigned) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const userStatus = task.statusByUser?.find(entry => entry.user?.toString() === currentUserId)?.status;
    if (!isCheckpointStatus(task.overallStatus) || !isCheckpointStatus(userStatus || task.overallStatus)) {
      return res.status(409).json({ success: false, error: CHECKPOINT_LOCKED_MESSAGE });
    }

    if (isTaskOverdueForStatus(task.dueDateTime || task.dueDate, userStatus || task.overallStatus, task)) {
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

    if (allCompleted) {
      task.overallStatus = 'completed';
      task.completionDate = new Date();
      task.statusByUser.forEach(item => {
        item.status = 'completed';
        item.updatedAt = new Date();
        item.remarks = 'All checkpoints completed';
      });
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


exports.getAssignedToMeTasks = async (req, res) => {
  try {
    const list = await fetchAssignedToMeTaskList(req);
    return sendCleanTaskList(res, applyCleanListFilters(list, req), 'assigned', 'createdAt', (req.query?.page || req.query?.limit ? req : null));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


exports.getAssignedToMeTaskStats = async (req, res) => {
  try {
    const list = applyCleanListFilters(await fetchAssignedToMeTaskList(req), req);
    return res.json({ success: true, view: 'assigned', stats: calculateUnifiedTaskStats(list) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


exports.getAssignedTasks = async (req, res) => {
  try {
    const currentUserId = req.user._id || req.user.id;
    const tasks = await Task.find({
      companyCode: req.user.companyCode,
      createdBy: currentUserId,
      taskFor: 'others',
      isActive: true
    })
      .select('-remarks -statusHistory')
      .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .sort({ createdAt: -1 })
      .lean();

    const enriched = await enrichStatusInfo(tasks);
    const mapped = enriched.map(t => ({ ...t, status: normalizeTaskStatus(t.overallStatus) }));
    const filtered = sortTasksNewestFirst(applyCleanListFilters(mapped, req));

    return res.json({ success: true, groupedTasks: groupTasksByDate(filtered, 'createdAt', 'assignedSerialNo') });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


exports.updateStatus = async (req, res) => {
  try {
    const { taskId } = req.params;
    const { status, remarks } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const currentUserId = (req.user._id || req.user.id).toString();

    const isCreator = task.createdBy.toString() === currentUserId;
    const isAssigned = task.assignedUsers.some(uid => uid.toString() === currentUserId);


    const userGroups = await Group.find({ members: req.user._id, isActive: true }).select('_id').lean();
    const groupIds = userGroups.map(g => g._id.toString());
    const isGroupAssigned = task.assignedGroups?.some(gid => groupIds.includes(gid.toString()));

    // Same company alone is not enough to change a colleague's task; company-wide
    // edits need the Company All Task permission (same rule as the /task API).
    const { canManageTaskFromCompanyAll } = require('./taskController');
    const allowCompanyAllEdit = await canManageTaskFromCompanyAll(req, task);

    if (!isCreator && !isAssigned && !isGroupAssigned && !allowCompanyAllEdit) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const oldStatusEntry = task.statusByUser.find(s => s.user?.toString() === currentUserId);
    const oldStatus = oldStatusEntry?.status || task.overallStatus || 'pending';
    const normalizedStatus = normalizeTaskStatus(status);

    if (isOnHoldStatus(oldStatus) && !canChangeFromOnHold(normalizedStatus)) {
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

    if (oldStatus === 'completed' && status !== 'completed' && status !== 'reopen' && !allowCompanyAllEdit) {
      return res.status(400).json({ success: false, error: 'Completed tasks can only be reopened.' });
    }
    if (oldStatus === 'reopen' && status !== 'reopen' && status !== 'completed' && !allowCompanyAllEdit) {
      return res.status(400).json({ success: false, error: 'Reopened tasks can only be completed.' });
    }

    if (!isCompanyTaskWrite(req, task) && !(await ensureTaskStatusAttendance(req, res))) return;

    task.$where = { updatedAt: task.updatedAt ?? null };

    const updateUserStatusInList = (targetUserId, newStatus, userRemarks) => {
      const idx = task.statusByUser.findIndex(s => s.user?.toString() === targetUserId.toString());
      if (idx === -1) {
        task.statusByUser.push({ user: targetUserId, status: newStatus, updatedAt: new Date(), remarks: userRemarks });
      } else {
        task.statusByUser[idx].status = newStatus;
        task.statusByUser[idx].updatedAt = new Date();
        if (userRemarks) task.statusByUser[idx].remarks = userRemarks;
      }
    };

    const isUpdaterAssignee = isAssigned || isGroupAssigned;
    if (isUpdaterAssignee) {
      updateUserStatusInList(currentUserId, status, remarks);

      if (status === 'completed') {
        let allCompleted = true;
        if (task.assignedUsers && task.assignedUsers.length > 0) {
          for (const uid of task.assignedUsers) {
            const entry = task.statusByUser.find(s => s.user?.toString() === uid.toString());
            if (!entry || !['completed', 'approved', 'cancelled'].includes(entry.status)) {
              allCompleted = false;
              break;
            }
          }
        }
        if (allCompleted) {
          task.overallStatus = 'completed';
          task.completionDate = new Date();
        } else if (['pending', 'overdue'].includes(task.overallStatus)) {
          task.overallStatus = 'in-progress';
        }
      } else if (status === 'in-progress') {
        if (['pending', 'overdue'].includes(task.overallStatus)) {
          task.overallStatus = 'in-progress';
        }
      } else {
        if (isCreator) {
          task.overallStatus = status;
          if (status === 'completed') task.completionDate = new Date();
        }
      }
    } else {
      task.overallStatus = status;
      if (status === 'completed') {
        task.completionDate = new Date();
      } else {
        task.completionDate = null;
      }

      const targetStatus = status === 'reopen' ? 'pending' : status;
      if (task.assignedUsers && task.assignedUsers.length > 0) {
        task.assignedUsers.forEach(uid => {
          updateUserStatusInList(uid, targetStatus, remarks || 'Updated by administrator');
        });
      }
      task.statusByUser.forEach(s => {
        s.status = targetStatus;
        s.updatedAt = new Date();
        if (remarks) s.remarks = remarks;
      });
    }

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

    task.statusHistory.push({ status, changedBy: req.user._id, remarks: remarks || `Status changed from ${oldStatus} to ${status}` });

    await task.save();

    res.json({ success: true, message: 'Status updated successfully', data: { taskId, newStatus: status, overallStatus: task.overallStatus } });

    const runStatusPostProcessing = async () => {
      if (!isCreator) {
        await createNotification(
          task.createdBy,
          'Task Status Updated',
          `${req.user.name || 'User'} updated task status to ${status}`,
          'status_updated',
          task._id
        );
      }

      await createActivityLog(
        req.user,
        'status_updated',
        task._id,
        `Updated task status to ${status}`,
        { status: oldStatus },
        { status, remarks },
        req
      );
    };

    if (status === 'completed') {
      enqueueCompletionJob(async () => {
        try {
          await runStatusPostProcessing();
        } catch (asyncErr) {
          console.error('❌ Background assigned task post-processing failed:', asyncErr);
        }
      });
    } else {
      void (async () => {
        try {
          await runStatusPostProcessing();
        } catch (asyncErr) {
          console.error('❌ Background assigned task post-processing failed:', asyncErr);
        }
      })();
    }
  } catch (err) {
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
        console.warn('Sharp compression failed in assignedTaskController.addRemark, saving raw buffer:', sharpErr.message);
        fs.writeFileSync(savePath, req.file.buffer);
      }
    }

    const remark = { user: req.user._id, text: text || '', image: imgPath, createdAt: new Date() };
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

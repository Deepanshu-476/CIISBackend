const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_REPEAT_PATTERNS = new Set(['none', 'daily', 'weekly', 'monthly', 'yearly']);
const WEEKDAY_TO_INDEX = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6
};

const normalizeRepeatPattern = (value) => {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '-');
  if (normalized === 'no') return 'none';
  if (VALID_REPEAT_PATTERNS.has(normalized)) return normalized;
  return 'none';
};

const normalizeRepeatDay = (value) => {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return Object.prototype.hasOwnProperty.call(WEEKDAY_TO_INDEX, normalized) ? normalized : '';
};

const toBoolean = (value) => (
  value === true ||
  value === 'true' ||
  value === 1 ||
  value === '1'
);

const normalizeRepeatDays = (value) => {
  let rawValues = [];

  if (Array.isArray(value)) {
    rawValues = value;
  } else if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    try {
      const parsed = JSON.parse(trimmed);
      rawValues = Array.isArray(parsed) ? parsed : trimmed.split(',');
    } catch {
      rawValues = trimmed.split(',');
    }
  }

  return [...new Set(rawValues.map(normalizeRepeatDay).filter(Boolean))];
};

const toValidDate = (value, referenceDate = new Date()) => {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }
  const clean = String(value).trim().toLowerCase();
  const ref = referenceDate instanceof Date && !Number.isNaN(referenceDate.getTime()) ? referenceDate : new Date();
  if (clean === '+1month' || clean === '1 month' || clean === '1month' || clean === '1 mahina' || clean === 'ek mahina') {
    return new Date(ref.getTime() + 30 * DAY_MS);
  }
  if (clean === '+3months' || clean === '3 months' || clean === '3months' || clean === '3 mahine' || clean === 'teen mahine') {
    return new Date(ref.getTime() + 90 * DAY_MS);
  }
  if (clean === '+6months' || clean === '6 months' || clean === '6months' || clean === '6 mahine' || clean === 'chheh mahine' || clean === 'che mahine') {
    return new Date(ref.getTime() + 180 * DAY_MS);
  }
  if (clean === '+1year' || clean === '1 year' || clean === '1year' || clean === '1 saal' || clean === 'ek saal') {
    return new Date(ref.getTime() + 365 * DAY_MS);
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const getIndiaDateParts = (value) => {
  const date = toValidDate(value);
  if (!date) return null;

  const shifted = new Date(date.getTime() + INDIA_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    monthIndex: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
    weekday: shifted.getUTCDay(),
  };
};

const buildIndiaDateTime = (dateParts, timeParts = null) => {
  if (!dateParts) return null;

  const hours = timeParts?.hour ?? dateParts.hour ?? 0;
  const minutes = timeParts?.minute ?? dateParts.minute ?? 0;
  const seconds = timeParts?.second ?? dateParts.second ?? 0;
  const milliseconds = timeParts?.millisecond ?? dateParts.millisecond ?? 0;

  return new Date(Date.UTC(
    dateParts.year,
    dateParts.monthIndex,
    dateParts.day,
    hours,
    minutes,
    seconds,
    milliseconds
  ) - INDIA_OFFSET_MS);
};

const cloneDateTimeForOccurrence = (occurrenceDate, sourceDateTime) => {
  const occurrenceParts = getIndiaDateParts(occurrenceDate);
  const sourceParts = getIndiaDateParts(sourceDateTime);
  if (!occurrenceParts || !sourceParts) return null;

  return buildIndiaDateTime(occurrenceParts, {
    hour: sourceParts.hour,
    minute: sourceParts.minute,
    second: sourceParts.second,
    millisecond: sourceParts.millisecond,
  });
};

const getRecurringTimeParts = (value) => {
  const dateParts = getIndiaDateParts(value);
  if (!dateParts) return null;

  return {
    hour: dateParts.hour,
    minute: dateParts.minute,
    second: dateParts.second,
    millisecond: dateParts.millisecond,
  };
};

const getNextRecurringDate = (referenceDate, repeatPattern, repeatDays) => {
  const baseDate = toValidDate(referenceDate);
  if (!baseDate) return null;

  const pattern = normalizeRepeatPattern(repeatPattern);
  if (pattern === 'none') return null;

  const timeParts = getRecurringTimeParts(baseDate);
  const localBase = getIndiaDateParts(baseDate);
  if (!localBase) return null;

  const localMidnight = buildIndiaDateTime({
    year: localBase.year,
    monthIndex: localBase.monthIndex,
    day: localBase.day,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0
  });

  if (!localMidnight) return null;

  const selectedDays = normalizeRepeatDays(repeatDays);
  const selectedIndexes = selectedDays.map(day => WEEKDAY_TO_INDEX[day]).filter(Number.isInteger);

  if (pattern === 'weekly') {
    const nextLocal = new Date(localMidnight.getTime() + 7 * DAY_MS);
    return buildIndiaDateTime(getIndiaDateParts(nextLocal), timeParts);
  }

  if (pattern === 'monthly') {
    const nextYear = localBase.monthIndex === 11 ? localBase.year + 1 : localBase.year;
    const nextMonth = (localBase.monthIndex + 1) % 12;
    const maxDaysInNextMonth = new Date(Date.UTC(nextYear, nextMonth + 1, 0)).getUTCDate();
    const nextDay = Math.min(localBase.day, maxDaysInNextMonth);
    return buildIndiaDateTime({
      year: nextYear,
      monthIndex: nextMonth,
      day: nextDay,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0
    }, timeParts);
  }

  if (pattern === 'yearly') {
    return buildIndiaDateTime({
      year: localBase.year + 1,
      monthIndex: localBase.monthIndex,
      day: localBase.day,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0
    }, timeParts);
  }

  if (pattern !== 'daily') return null;

  if (selectedIndexes.length > 0) {
    for (let offset = 1; offset <= 7; offset += 1) {
      const candidateLocal = new Date(localMidnight.getTime() + (offset * DAY_MS));
      const candidateParts = getIndiaDateParts(candidateLocal);
      if (!candidateParts) continue;
      if (selectedIndexes.includes(candidateParts.weekday)) {
        return buildIndiaDateTime(candidateParts, timeParts);
      }
    }
  }

  const nextLocal = new Date(localMidnight.getTime() + DAY_MS);
  return buildIndiaDateTime(getIndiaDateParts(nextLocal), timeParts);
};

const normalizeTaskRecurrenceFields = (task = {}) => {
  const repeatPattern = normalizeRepeatPattern(task.repeatPattern || task.recurringPattern);
  const repeatDays = normalizeRepeatDays(task.repeatDays);
  const isRecurring = toBoolean(task.isRecurring) || repeatPattern !== 'none';
  const nextRecurringDate = task.nextRecurringDate ? toValidDate(task.nextRecurringDate) : null;
  // The end date is a calendar day: occurrences anywhere on that IST day are included.
  const recurrenceEndDate = task.recurrenceEndDate || task.repeatEndDate || task.endDate
    ? getIndiaDayRange(task.recurrenceEndDate || task.repeatEndDate || task.endDate)?.end || null
    : null;
  const recurrenceSourceId = task.recurrenceSourceId || null;
  const recurrenceOccurrenceKey = task.recurrenceOccurrenceKey || null;

  return {
    repeatPattern,
    repeatDays,
    isRecurring,
    nextRecurringDate,
    recurrenceEndDate,
    recurrenceSourceId,
    recurrenceOccurrenceKey,
  };
};

const buildRecurringTaskClone = (templateTask, occurrenceDate, options = {}) => {
  const baseTask = typeof templateTask?.toObject === 'function' ? templateTask.toObject() : { ...(templateTask || {}) };
  const normalized = normalizeTaskRecurrenceFields(baseTask);
  const dueDateTime = toValidDate(occurrenceDate);
  if (!dueDateTime) return null;

  const sourceId = baseTask.recurrenceSourceId || baseTask._id || null;
  const nextRecurringDate = getNextRecurringDate(dueDateTime, normalized.repeatPattern, normalized.repeatDays);
  const rawAssignedUsers = Array.isArray(options.assignedUsers)
    ? options.assignedUsers
    : (Array.isArray(baseTask.assignedUsers) && baseTask.assignedUsers.length > 0
      ? baseTask.assignedUsers
      : (baseTask.taskFor === 'self' && baseTask.createdBy ? [baseTask.createdBy] : []));
  const assignedUsers = rawAssignedUsers.map(user => user?._id || user).filter(Boolean);
  const checkpoints = Array.isArray(baseTask.checkpoints)
    ? baseTask.checkpoints.map(checkpoint => ({
        title: String(checkpoint?.title || '').trim(),
        completed: false,
        completedAt: null,
        completedBy: null,
      })).filter(checkpoint => checkpoint.title)
    : [];
  const statusByUser = assignedUsers.map(userId => ({
    user: userId,
    status: 'pending',
    updatedAt: new Date(),
    remarks: 'Recurring task auto-created'
  }));

  const occurrenceCreatedAt = baseTask.startDateTime
    ? cloneDateTimeForOccurrence(dueDateTime, baseTask.startDateTime)
    : dueDateTime;
  const clonedReminderSettings = baseTask.reminderSettings
    ? {
        enabled: Boolean(baseTask.reminderSettings.enabled),
        options: Array.isArray(baseTask.reminderSettings.options) ? [...baseTask.reminderSettings.options] : [],
        reminderTime: baseTask.reminderSettings.reminderTime
          ? cloneDateTimeForOccurrence(dueDateTime, baseTask.reminderSettings.reminderTime)
          : null,
        customTime: baseTask.reminderSettings.customTime || null,
        repeatIntervalMinutes: baseTask.reminderSettings.repeatIntervalMinutes ?? null,
        minutesBeforeDue: baseTask.reminderSettings.minutesBeforeDue ?? null,
        sentKeys: [],
      }
    : undefined;

  return {
    title: baseTask.title,
    description: baseTask.description,
    startDateTime: baseTask.startDateTime
      ? cloneDateTimeForOccurrence(dueDateTime, baseTask.startDateTime)
      : null,
    dueDateTime,
    createdAt: occurrenceCreatedAt || dueDateTime,
    whatsappNumber: baseTask.whatsappNumber,
    priorityDays: baseTask.priorityDays,
    priority: baseTask.priority || 'medium',
    companyCode: baseTask.companyCode,
    branch: baseTask.branch?._id || baseTask.branch || null,
    assignedUsers,
    assignedGroups: Array.isArray(baseTask.assignedGroups)
      ? baseTask.assignedGroups.map(g => g?._id || g).filter(Boolean)
      : [],
    statusByUser,
    statusHistory: [{
      status: 'pending',
      changedBy: baseTask.createdBy?._id || baseTask.createdBy,
      remarks: 'Recurring task auto-created',
      changedAt: occurrenceCreatedAt || new Date()
    }],
    checkpoints,
    ...(clonedReminderSettings ? { reminderSettings: clonedReminderSettings } : {}),
    remarks: [],
    files: Array.isArray(baseTask.files) ? [...baseTask.files] : [],
    voiceNote: baseTask.voiceNote ? { ...baseTask.voiceNote } : null,
    createdBy: baseTask.createdBy?._id || baseTask.createdBy,
    taskFor: baseTask.taskFor || 'self',
    isRecurring: normalized.isRecurring,
    repeatPattern: normalized.repeatPattern,
    repeatDays: normalized.repeatDays,
    recurringPattern: normalized.repeatPattern,
    nextRecurringDate,
    recurrenceEndDate: normalized.recurrenceEndDate,
    recurrenceStoppedAt: null,
    recurrenceSourceId: sourceId,
    recurrenceOccurrenceKey: dueDateTime.toISOString(),
    creatorStatus: {
      status: 'pending',
      updatedAt: new Date(),
    },
    overallStatus: 'pending',
    completionDate: null,
    markedOverdueAt: null,
    overdueReason: undefined,
    overdueNotified: false,
    onHoldReleasedAt: null,
    snoozedUntil: null,
    isSnoozed: false,
    lastActivityAt: new Date(),
    isActive: true,
  };
};

const getIndiaDayRange = (value = new Date()) => {
  const date = toValidDate(value);
  if (!date) return null;
  const parts = getIndiaDateParts(date);
  if (!parts) return null;
  const start = buildIndiaDateTime(parts, { hour: 0, minute: 0, second: 0, millisecond: 0 });
  const end = buildIndiaDateTime(parts, { hour: 23, minute: 59, second: 59, millisecond: 999 });
  return { start, end };
};

const MAX_RECURRENCE_DAYS = 365;

// Same rules as the web and app forms. Returns an error message, or null when valid.
const validateRecurrenceSettings = (settings, dueDateTime) => {
  if (!settings?.isRecurring) return null;
  const endDate = toValidDate(settings.recurrenceEndDate);
  if (!endDate) return 'Please select repeat end date.';
  const due = toValidDate(dueDateTime);
  if (!due) return 'Please select due date.';
  if (endDate < getIndiaDayRange(due).start) return 'Repeat end date cannot be before due date.';
  if (endDate > getIndiaDayRange(due.getTime() + MAX_RECURRENCE_DAYS * DAY_MS).end) return 'Repeat end date can be at most 1 year after due date.';
  return null;
};

const STOPPED_RECURRENCE_FIELDS = {
  isRecurring: false,
  repeatPattern: 'none',
  recurringPattern: 'none',
  repeatDays: [],
  nextRecurringDate: null,
  recurrenceEndDate: null,
};

const stopTaskRecurrenceSeries = async ({
  TaskModel,
  sourceTask,
  requestedTask = null,
  stoppedAt = new Date(),
}) => {
  const stoppedValues = {
    ...STOPPED_RECURRENCE_FIELDS,
    recurrenceStoppedAt: stoppedAt,
  };
  const primaryTask = sourceTask || requestedTask;
  if (!primaryTask) return null;

  Object.assign(primaryTask, stoppedValues);
  await primaryTask.save();

  const sourceId = primaryTask.recurrenceSourceId || primaryTask._id;
  if (sourceId) {
    await TaskModel.deleteMany({
      recurrenceSourceId: sourceId,
      overallStatus: 'pending',
      dueDateTime: { $gt: stoppedAt },
    });

    const occurrenceIds = [primaryTask._id, requestedTask?._id].filter(Boolean);
    await TaskModel.updateMany(
      {
        $or: [
          { recurrenceSourceId: sourceId },
          ...(occurrenceIds.length ? [{ _id: { $in: occurrenceIds } }] : []),
        ],
      },
      { $set: stoppedValues }
    );
  }

  if (requestedTask && String(requestedTask._id) !== String(primaryTask._id)) {
    Object.assign(requestedTask, stoppedValues);
  }
  return requestedTask || primaryTask;
};

module.exports = {
  INDIA_OFFSET_MS,
  MAX_RECURRENCE_DAYS,
  STOPPED_RECURRENCE_FIELDS,
  validateRecurrenceSettings,
  normalizeRepeatPattern,
  normalizeRepeatDays,
  toBoolean,
  normalizeTaskRecurrenceFields,
  getNextRecurringDate,
  buildRecurringTaskClone,
  stopTaskRecurrenceSeries,
  toValidDate,
  getIndiaDayRange,
};

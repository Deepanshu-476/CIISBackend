const { isPresentAttendance, ensureTaskStatusAttendance } = require('../utils/taskAttendance');
const { OVERDUE_STATUS_MESSAGE, isOverdueStatus, isCompanyTaskWrite, isCompanyTaskWriteRequest, hasCompanyTaskWriteGrant } = require('../utils/companyTaskStatus');
const { preserveCheckpointProgress } = require('../utils/taskCheckpoints');

const Task = require('../models/Task');
const ClientTask = require('../models/ClientTask');
const Client = require('../models/Client');
const { Project } = require('../models/Project');
const Attendance = require('../models/Attendance');
const { breakIntervals, subtractBreakIntervals, getTaskBreakActivity } = require('../utils/taskBreaks');
const { isClientLogin } = require('../../middleware/pageAccess');
const User = require('../../models/User');
const Group = require('../models/Group');
const Notification = require('../models/Notification');
const ActivityLog = require('../models/ActivityLog');
const PagePermission = require('../../models/PagePermission');
const Department = require('../../models/Department');
const JobRole = require('../../models/JobRole');
const Branch = require('../../models/Branch');
const moment = require('moment');
const mongoose = require('mongoose');
const { sendEmail } = require('../../utils/sendEmail');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { notifyDirectUsers, notifyPageUsers } = require('../utils/systemNotificationService');
const { enqueueCompletionJob, enqueueBackgroundJob } = require('../utils/backgroundJobQueue');
const { getPaginationOptions, buildPaginationMeta } = require('../../utils/pagination');
const {
  normalizeTaskRecurrenceFields,
  getNextRecurringDate,
  validateRecurrenceSettings,
  getIndiaDayRange,
  stopTaskRecurrenceSeries,
  toValidDate,
} = require('../utils/taskRecurrence');
const { normalizeTaskReminderSettings } = require('../utils/taskReminderSettings');
const { requireEffortSize, normalizeEffortSize } = require('../utils/taskEffort');
const {
  generateRecurringOccurrences,
} = require('../cron/recurringTasks');
const {
  getTaskCompletionDate,
  getTaskStatusChangeDate,
  getTaskReportDate,
  getUserStatusChangedAt,
  getClientLegacyStatusChangedAt,
  getTaskSourceAwareDate,
  trimStatusHistoryForList,
  getTaskManagementCompanyFilter,
  getPersonalTaskCriteria,
  getAssignedTaskCriteria,
  getClientTaskAssigneeCriteria,
  getCleanTaskDateRange: getTaskManagementDateRange,
  getCleanTaskStatus,
  expandRecurringTaskPreviews,
  calculateUnifiedTaskStats: calculateTaskManagementStats
} = require('./taskHelper');

const TASK_USER_POPULATE_FIELDS = 'name email role jobRole companyRole profileImage avatar department branch assignedBranches';
const TASK_GROUP_POPULATE_FIELDS = 'name members description';
const TASK_CREATOR_POPULATE_FIELDS = 'name email role jobRole companyRole profileImage avatar department branch';

const parsePositiveInt = (value, fallback, max = 100) => {
  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
};

const normalizeId = (value) => {
  if (!value) return '';
  if (value._id && value._id !== value) return normalizeId(value._id);
  return String(value).trim();
};

const escapeRegex = value => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getAssigneeNameAliases = value => {
  const name = String(value || '').trim();
  if (!name) return [];

  const aliases = new Set([name]);
  const firstName = name.split(/\s+/).find(Boolean);
  if (firstName && firstName.length >= 3) aliases.add(firstName);

  return [...aliases];
};

const buildAssigneeNameConditions = names => {
  const aliases = [...new Set(
    (Array.isArray(names) ? names : [names])
      .flatMap(getAssigneeNameAliases)
      .map(name => String(name || '').trim())
      .filter(Boolean)
  )];

  return aliases.flatMap(name => ([
    { assignee: name },
    { assignee: { $regex: `^${escapeRegex(name)}$`, $options: 'i' } },
    { assignee: { $regex: `^${escapeRegex(name)}(?:\\s|$)`, $options: 'i' } }
  ]));
};

const normalizeCompanyCodeStrict = value => String(value || '').trim().toUpperCase();

const buildExactCompanyCodeFilter = companyCode => {
  const normalized = normalizeCompanyCodeStrict(companyCode);
  return normalized ? { $regex: new RegExp(`^${escapeRegex(normalized)}$`, 'i') } : companyCode;
};

const getRequestedTaskBranchId = (req) => {
  const value = req.body?.branchId || req.body?.branch || req.query?.branchId || req.query?.branch;
  return value ? String(value).trim() : '';
};

const toIstBoundaryDate = (dateMoment, boundary) => (
  boundary === 'end'
    ? dateMoment.clone().endOf('day').toDate()
    : dateMoment.clone().startOf('day').toDate()
);

const getCleanTaskDateRange = ({ period = 'all', fromDate, toDate }) => {
  if (fromDate || toDate) {
    const range = {};
    if (fromDate) {
      // Date inputs are calendar dates selected in the CIIS UI.  Parsing a
      // YYYY-MM-DD value directly makes it midnight UTC, which moves the
      // selected day by 5½ hours for our India-based reports.
      const start = /^\d{4}-\d{2}-\d{2}$/.test(String(fromDate))
        ? new Date(`${fromDate}T00:00:00.000+05:30`)
        : new Date(fromDate);
      if (!isNaN(start.getTime())) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate))) start.setHours(0, 0, 0, 0);
        range.$gte = start;
      }
    }
    if (toDate) {
      const end = /^\d{4}-\d{2}-\d{2}$/.test(String(toDate))
        ? new Date(`${toDate}T23:59:59.999+05:30`)
        : new Date(toDate);
      if (!isNaN(end.getTime())) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(toDate))) end.setHours(23, 59, 59, 999);
        range.$lte = end;
      }
    }
    return Object.keys(range).length ? range : null;
  }

  if (period === 'all') return null;

  const now = moment().utcOffset(330);
  const startOfDay = now.clone().startOf('day');

  switch (period) {
    case 'today':
      return { $gte: toIstBoundaryDate(startOfDay, 'start'), $lte: toIstBoundaryDate(startOfDay, 'end') };
    case 'yesterday': {
      const day = startOfDay.clone().subtract(1, 'day');
      return { $gte: toIstBoundaryDate(day, 'start'), $lte: toIstBoundaryDate(day, 'end') };
    }
    case 'this-week':
    case 'week': {
      const start = startOfDay.clone().subtract(startOfDay.day(), 'days');
      return { $gte: toIstBoundaryDate(start, 'start'), $lte: toIstBoundaryDate(start.clone().add(6, 'days'), 'end') };
    }
    case 'last-week': {
      const start = startOfDay.clone().subtract(startOfDay.day() + 7, 'days');
      return { $gte: toIstBoundaryDate(start, 'start'), $lte: toIstBoundaryDate(start.clone().add(6, 'days'), 'end') };
    }
    case 'this-month':
    case 'month':
      return {
        $gte: now.clone().startOf('month').toDate(),
        $lte: now.clone().endOf('month').toDate()
      };
    case 'last-month':
      return {
        $gte: now.clone().subtract(1, 'month').startOf('month').toDate(),
        $lte: now.clone().subtract(1, 'month').endOf('month').toDate()
      };
    case '7days': {
      return { $gte: startOfDay.clone().subtract(7, 'days').toDate(), $lte: now.toDate() };
    }
    case '30days': {
      return { $gte: startOfDay.clone().subtract(30, 'days').toDate(), $lte: now.toDate() };
    }
    case '90days': {
      return { $gte: startOfDay.clone().subtract(90, 'days').toDate(), $lte: now.toDate() };
    }
    default:
      return null;
  }
};

const normalizeTaskStatus = status => {
  if (!status) return 'pending';
  const val = String(status).toLowerCase().trim();
  const map = {
    'in progress': 'in-progress',
    inprogress: 'in-progress',
    'in-progress': 'in-progress',
    'on hold': 'onhold',
    onhold: 'onhold',
    're open': 'reopen',
    're-open': 'reopen',
    cancelled: 'cancelled',
    canceled: 'cancelled'
  };
  return map[val] || val;
};

const getTaskOverdueEligibilityDate = (dueDateTime, task) => {
  if (task?.onHoldReleasedAt) {
    const releasedAt = new Date(task.onHoldReleasedAt);
    if (!isNaN(releasedAt.getTime())) {
      return new Date(releasedAt.getTime() + 24 * 60 * 60 * 1000);
    }
  }

  if (!dueDateTime) return null;
  const dueDate = new Date(dueDateTime);
  if (isNaN(dueDate.getTime())) return null;

  return dueDate;
};

const isTaskOverdueForStatus = (dueDateTime, status, task = null) => {
  if (!dueDateTime) return false;
  const normalizedStatus = normalizeTaskStatus(status);
  if (normalizedStatus === 'overdue') return true;
  if (['onhold', 'completed', 'approved', 'rejected', 'cancelled'].includes(normalizedStatus)) return false;
  const dueDate = getTaskOverdueEligibilityDate(dueDateTime, task);
  if (!dueDate) return false;
  return dueDate < new Date();
};

const isOnHoldStatus = status => normalizeTaskStatus(status) === 'onhold';

const canChangeFromOnHold = nextStatus => {
  return ['in-progress', 'completed'].includes(normalizeTaskStatus(nextStatus));
};

const secondsToDurationLabel = seconds => {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours <= 0 && minutes <= 0) return '0m';
  if (hours <= 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
};

const getTaskReportDateRange = query => {
  const range = getCleanTaskDateRange({
    period: query?.fromDate || query?.toDate ? 'all' : (query?.period || 'today'),
    fromDate: query?.fromDate,
    toDate: query?.toDate
  });
  if (range) return { start: range.$gte || null, end: range.$lte || null };

  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return { start, end };
};

const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const parseIndiaReportDate = (value, endOfDay = false) => {
  const match = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  return new Date(
    Date.UTC(
      year,
      monthIndex,
      day,
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0
    ) - INDIA_OFFSET_MS
  );
};

const getAttendanceReportDateRange = (query, fallbackRange) => ({
  start: parseIndiaReportDate(query?.fromDate, false) || fallbackRange.start,
  end: parseIndiaReportDate(query?.toDate || query?.fromDate, true) || fallbackRange.end,
});

const getIndiaWorkDateKey = value => {
  const date = toValidWorkDate(value);
  if (!date) return '';
  const shifted = new Date(date.getTime() + INDIA_OFFSET_MS);
  return [
    shifted.getUTCFullYear(),
    String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    String(shifted.getUTCDate()).padStart(2, '0')
  ].join('-');
};

const getAttendanceComparableDateKeys = (record = {}) => ([
  record.date,
  record.inTime,
  record.outTime,
  record.createdAt,
  record.updatedAt
].map(getIndiaWorkDateKey).filter(Boolean));

const isMeaningfulAttendanceRecord = (record = {}) => (
  Boolean(record.inTime || record.outTime || record.isClockedIn) ||
  String(record.status || '').trim().toUpperCase() !== 'ABSENT'
);

const pickBestAttendanceRecord = (records = [], requestedDateKey = '') => {
  if (!Array.isArray(records) || records.length === 0) return null;

  const exactMatches = records.filter(record => {
    const keys = getAttendanceComparableDateKeys(record);
    return requestedDateKey ? keys.includes(requestedDateKey) : keys.length > 0;
  });

  const candidatePool = exactMatches.length > 0 ? exactMatches : records;

  return [...candidatePool].sort((a, b) => {
    const aScore = isMeaningfulAttendanceRecord(a) ? 1 : 0;
    const bScore = isMeaningfulAttendanceRecord(b) ? 1 : 0;
    if (aScore !== bScore) return bScore - aScore;

    const aUpdated = new Date(a.updatedAt || a.inTime || a.date || 0).getTime();
    const bUpdated = new Date(b.updatedAt || b.inTime || b.date || 0).getTime();
    return bUpdated - aUpdated;
  })[0] || null;
};

const toValidWorkDate = value => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const getOverlapSeconds = (start, end, windowStart, windowEnd) => {
  const safeStart = toValidWorkDate(start);
  const safeEnd = toValidWorkDate(end);
  if (!safeStart || !safeEnd || !windowStart || !windowEnd) return 0;
  const from = Math.max(safeStart.getTime(), windowStart.getTime());
  const to = Math.min(safeEnd.getTime(), windowEnd.getTime());
  return to > from ? Math.floor((to - from) / 1000) : 0;
};

const getClippedInterval = (start, end, windowStart, windowEnd) => {
  const safeStart = toValidWorkDate(start);
  const safeEnd = toValidWorkDate(end);
  if (!safeStart || !safeEnd || !windowStart || !windowEnd) return null;
  const from = Math.max(safeStart.getTime(), windowStart.getTime());
  const to = Math.min(safeEnd.getTime(), windowEnd.getTime());
  return to > from ? { start: new Date(from), end: new Date(to) } : null;
};

const getMergedIntervalSeconds = (intervals = []) => {
  const sorted = intervals
    .filter(interval => interval?.start && interval?.end)
    .map(interval => ({
      start: new Date(interval.start).getTime(),
      end: new Date(interval.end).getTime()
    }))
    .filter(interval => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end > interval.start)
    .sort((a, b) => a.start - b.start);

  if (sorted.length === 0) return 0;

  const merged = [];
  sorted.forEach(interval => {
    const last = merged[merged.length - 1];
    if (!last || interval.start > last.end) {
      merged.push({ ...interval });
      return;
    }
    last.end = Math.max(last.end, interval.end);
  });

  return merged.reduce((sum, interval) => sum + Math.floor((interval.end - interval.start) / 1000), 0);
};

const buildProgressSessions = (events = [], currentStatus, windowEnd) => {
  const sorted = [...events]
    .map(event => ({
      status: normalizeTaskStatus(event.status),
      at: toValidWorkDate(event.at)
    }))
    .filter(event => event.status && event.at)
    .sort((a, b) => a.at - b.at);

  const sessions = [];
  let activeStart = null;

  sorted.forEach(event => {
    if (event.status === 'in-progress') {
      if (!activeStart) activeStart = event.at;
      return;
    }

    if (activeStart && event.at > activeStart) {
      sessions.push({ start: activeStart, end: event.at });
      activeStart = null;
    }
  });

  if (activeStart && normalizeTaskStatus(currentStatus) === 'in-progress') {
    const activeEnd = toValidWorkDate(windowEnd) || new Date();
    if (activeEnd > activeStart) {
      sessions.push({ start: activeStart, end: activeEnd });
    }
  }

  return sessions;
};

const getTaskStatusEvents = (task, userId) => {
  if (Array.isArray(task.statusHistory) && task.statusHistory.length > 0) {
    const hasMultipleWorkers = task.statusByUser?.length > 1;
    return task.statusHistory.filter(entry => !hasMultipleWorkers || entry.changedByType === 'system' ||
      normalizeId(entry.changedBy) === String(userId)).map(entry => ({
        status: entry.status,
        at: entry.changedAt || entry.createdAt || entry.updatedAt
      }));
  }

  const logs = Array.isArray(task.activityLogs) ? task.activityLogs : [];
  const events = logs
    .map(entry => ({
      status: entry.newValue || entry.newValues?.status || entry.status,
      oldStatus: entry.oldValue || entry.oldValues?.status,
      at: entry.performedAt || entry.createdAt || entry.updatedAt
    }))
    .filter(entry => entry.status && toValidWorkDate(entry.at))
    .sort((a, b) => toValidWorkDate(a.at) - toValidWorkDate(b.at));

  // A task created straight as "in progress" (project tasks before the creation log
  // carried the status) has no event for that start: its first change says it came
  // *from* in progress, or it never changed at all. It has been running since creation.
  const createdAt = toValidWorkDate(task.createdAt);
  const startedAtCreation = createdAt && (events.length
    ? normalizeTaskStatus(events[0].oldStatus) === 'in-progress'
    : task.taskSource === 'project' && normalizeTaskStatus(task.userStatus || task.status) === 'in-progress');
  if (startedAtCreation && (!events.length || createdAt <= toValidWorkDate(events[0].at))) {
    events.unshift({ status: 'in-progress', at: createdAt });
  }
  return events.map(({ status, at }) => ({ status, at }));
};

const parseDurationStringToSeconds = (str) => {
  if (!str || typeof str !== 'string') return 0;
  const parts = str.split(':').map(Number);
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    return parts[0] * 3600 + parts[1] * 60;
  }
  return 0;
};

const calculateTaskWork = (task, workWindow, range, userId) => {
  if (!workWindow.intervals.length) return { seconds: 0, intervals: [] };

  const windowEnd = new Date(Math.min(range.end?.getTime() ?? Date.now(), Date.now()));
  const status = task.userStatus || task.status || task.overallStatus;
  const events = getTaskStatusEvents(task, userId);
  const sessions = buildProgressSessions(events, status, windowEnd);

  if (!sessions.length && !events.length && normalizeTaskStatus(status) === 'in-progress') {
    const userStatus = task.statusByUser?.find(entry => normalizeId(entry.user) === String(userId));
    const started = task.inProgressSince || userStatus?.updatedAt || task.updatedAt || task.createdAt;
    if (started) sessions.push({ start: started, end: windowEnd });
  }

  const rawIntervals = sessions
    .flatMap(session => workWindow.intervals.map(window => getClippedInterval(
      session.start, session.end, window.start, window.end
    )))
    .filter(Boolean);
  const grossSeconds = getMergedIntervalSeconds(rawIntervals);
  let intervals = rawIntervals;
  if (intervals.length && workWindow.breaks.length) {
    intervals = subtractBreakIntervals(intervals, workWindow.breaks);
  }
  const netSeconds = getMergedIntervalSeconds(intervals);
  const breakDeductedSeconds = Math.max(0, grossSeconds - netSeconds);
  return { seconds: netSeconds, breakDeductedSeconds, intervals };
};

const getUserWorkWindow = async (userId, query, companyCode = '') => {
  const taskRange = getTaskReportDateRange(query);
  const range = getAttendanceReportDateRange(query, taskRange);
  const requestedDateKey = query?.fromDate
    ? String(query.fromDate).slice(0, 10)
    : getIndiaWorkDateKey(range.start || new Date());
  const searchStart = new Date((range.start || new Date()).getTime() - DAY_MS);
  const searchEnd = new Date((range.end || new Date()).getTime() + DAY_MS);

  const userQuery = mongoose.Types.ObjectId.isValid(userId)
    ? { $in: [userId, new mongoose.Types.ObjectId(userId)] }
    : userId;
  const attendanceCompanyCode = normalizeCompanyCodeStrict(companyCode);

  const attendanceCandidates = await Attendance.find({
    user: userQuery,
    ...(attendanceCompanyCode ? { companyCode: buildExactCompanyCodeFilter(attendanceCompanyCode) } : {}),
    $or: [
      { date: { $gte: searchStart, $lte: searchEnd } },
      { inTime: { $gte: searchStart, $lte: searchEnd } },
      { outTime: { $gte: searchStart, $lte: searchEnd } },
      { createdAt: { $gte: searchStart, $lte: searchEnd } },
      { updatedAt: { $gte: searchStart, $lte: searchEnd } }
    ]
  }).select('date inTime outTime isClockedIn breaks autoBreaks breakMinutes status totalTime lateBy earlyLeave createdAt updatedAt companyCode').sort({ updatedAt: -1, inTime: -1, date: -1 }).lean();

  let attendance = pickBestAttendanceRecord(attendanceCandidates, requestedDateKey);

  // Older attendance records may have an inconsistent `date` value. Fall
  // back to the nearest clock-in and validate its calendar day in IST.
  if (!attendance && query?.fromDate) {
    const nearbyAttendance = await Attendance.find({
      user: userQuery,
      ...(attendanceCompanyCode ? { companyCode: buildExactCompanyCodeFilter(attendanceCompanyCode) } : {}),
      $or: [
        {
          inTime: {
            $gte: new Date(searchStart.getTime() - DAY_MS),
            $lte: new Date(searchEnd.getTime() + DAY_MS)
          }
        },
        {
          outTime: {
            $gte: new Date(searchStart.getTime() - DAY_MS),
            $lte: new Date(searchEnd.getTime() + DAY_MS)
          }
        },
        {
          date: {
            $gte: new Date(searchStart.getTime() - DAY_MS),
            $lte: new Date(searchEnd.getTime() + DAY_MS)
          }
        }
      ]
    }).select('date inTime outTime isClockedIn breaks autoBreaks breakMinutes status totalTime lateBy earlyLeave createdAt updatedAt companyCode').sort({ updatedAt: -1, inTime: -1, date: -1 }).lean();

    attendance = pickBestAttendanceRecord(nearbyAttendance, requestedDateKey);
  }

  // If still not found and requested date is today, check if there is an active clocked-in record
  if (!attendance && requestedDateKey === getIndiaWorkDateKey(new Date())) {
    attendance = await Attendance.findOne({
      user: userQuery,
      ...(attendanceCompanyCode ? { companyCode: buildExactCompanyCodeFilter(attendanceCompanyCode) } : {}),
      isClockedIn: true
    }).select('date inTime outTime isClockedIn breaks autoBreaks breakMinutes status totalTime lateBy earlyLeave createdAt updatedAt companyCode').sort({ updatedAt: -1 }).lean();
  }

  // Aggregate one attendance interval per India calendar day. Earlier code
  // used only the first selected day's attendance for a multi-day report.
  const byDay = new Map();
  [...attendanceCandidates, ...(attendance ? [attendance] : [])].forEach(record => {
    const clockIn = toValidWorkDate(record.inTime);
    if (!clockIn || !isPresentAttendance(record)) return;
    const dayKey = getIndiaWorkDateKey(record.date || record.inTime);
    if (!dayKey) return;
    const existing = byDay.get(dayKey);
    const updatedAt = new Date(record.updatedAt || record.inTime || 0).getTime();
    const existingUpdatedAt = new Date(existing?.updatedAt || existing?.inTime || 0).getTime();
    if (!existing || updatedAt >= existingUpdatedAt) byDay.set(dayKey, record);
  });

  const now = new Date();
  const intervals = [...byDay.values()].map(record => {
    const clockIn = toValidWorkDate(record.inTime);
    const explicitSeconds = parseDurationStringToSeconds(record.totalTime);
    const rawClockOut = toValidWorkDate(record.outTime)
      || (record.isClockedIn ? now : null)
      || (explicitSeconds > 0 ? new Date(clockIn.getTime() + explicitSeconds * 1000) : null);
    return getClippedInterval(clockIn, rawClockOut, range.start, new Date(Math.min(range.end?.getTime() ?? now.getTime(), now.getTime())));
  }).filter(Boolean);
  const totalSeconds = getMergedIntervalSeconds(intervals);
  const clockIn = toValidWorkDate(attendance?.inTime);
  const rawClockOut = toValidWorkDate(attendance?.outTime);
  const start = intervals[0]?.start || clockIn;
  const end = intervals[intervals.length - 1]?.end || rawClockOut;

  const breaks = breakIntervals([...byDay.values()], now);
  const totalBreakSeconds = getMergedIntervalSeconds(breaks);

  return {
    start,
    end,
    intervals,
    breaks,
    attendance,
    summary: {
      hasAttendance: Boolean(attendance),
      clockIn,
      clockOut: rawClockOut,
      isClockedIn: Boolean(attendance?.isClockedIn),
      totalClockedSeconds: totalSeconds,
      totalClockedLabel: secondsToDurationLabel(totalSeconds),
      totalBreakSeconds,
      totalBreakMinutes: Math.round(totalBreakSeconds / 60),
    }
  };
};

const normalizeCodeBase = (code) => {
  if (!code) return '';
  return String(code).split('-')[0].trim().toUpperCase();
};

const isCompanyAllTaskEdit = (req) => (
  req.body?.allowCompanyAllTaskEdit === true ||
  req.body?.allowCompanyAllTaskEdit === 'true' ||
  req.headers?.['x-company-all-task-edit'] === 'true'
);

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

const isSameCompanyTaskRequest = (req, task) => {
  const requesterCompany = normalizeCodeBase(getRequestCompanyCode(req));
  const taskCompany = normalizeCodeBase(task?.companyCode);
  return Boolean(requesterCompany && taskCompany && requesterCompany === taskCompany);
};

const canManageTaskFromCompanyAll = async (req, task) => {
  if (isCompanyTaskWriteRequest(req)) return isCompanyTaskWrite(req, task);
  if (!isSameCompanyTaskRequest(req, task) || !isCompanyAllTaskEdit(req)) return false;
  return hasCompanyTaskWriteGrant(req);
};

const parseTaskCheckpoints = (value, includeId = false) => {
  if (!value || value === 'null') return [];
  const raw = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(raw)) return [];

  return raw
    .map(item => {
      const title = typeof item === 'string' ? item : item?.title;
      const cleanTitle = String(title || '').trim();
      if (!cleanTitle) return null;

      const completed = Boolean(typeof item === 'object' ? item.completed : false);
      return {
        ...(includeId ? { _id: item?._id || item?.id } : {}),
        title: cleanTitle,
        completed,
        completedAt: completed ? (item?.completedAt ? new Date(item.completedAt) : new Date()) : null,
        completedBy: item?.completedBy || null
      };
    })
    .filter(Boolean);
};

const calculateUnifiedTaskStats = (tasks, userId) => {
  const counts = {
    highPriority: 0,
    highPriorityCompleted: 0,
    mediumPriority: 0,
    mediumPriorityCompleted: 0,
    lowPriority: 0,
    lowPriorityCompleted: 0,
    pending: 0,
    'in-progress': 0,
    completed: 0,
    approved: 0,
    rejected: 0,
    onhold: 0,
    reopen: 0,
    cancelled: 0,
    overdue: 0
  };

  tasks.forEach(task => {
    let status = 'pending';
    if (userId) {
      const userStatusEntry = task.statusByUser?.find(s =>
        (s.user?._id || s.user)?.toString() === userId.toString()
      );
      status = userStatusEntry?.status || task.status || task.overallStatus || 'pending';
    } else {
      status = task.status || task.overallStatus || 'pending';
    }

    status = normalizeTaskStatus(status);

    if (isTaskOverdueForStatus(task.dueDateTime || task.dueDate, status, task)) {
      status = 'overdue';
    }

    const priority = String(task.priority || '').toLowerCase();
    if (priority === 'high') {
      counts.highPriority++;
      if (status === 'completed' || status === 'approved') counts.highPriorityCompleted++;
    } else if (priority === 'medium') {
      counts.mediumPriority++;
      if (status === 'completed' || status === 'approved') counts.mediumPriorityCompleted++;
    } else if (priority === 'low') {
      counts.lowPriority++;
      if (status === 'completed' || status === 'approved') counts.lowPriorityCompleted++;
    }

    if (counts[status] !== undefined) {
      counts[status]++;
    } else {
      counts.pending++;
    }
  });

  const total = tasks.length;
  const pct = count => total > 0 ? Math.round((count / total) * 100) : 0;

  return {
    total,
    highPriority: {
      count: counts.highPriority,
      completed: counts.highPriorityCompleted,
      percentage: counts.highPriority > 0 ? Math.round((counts.highPriorityCompleted / counts.highPriority) * 100) : 0
    },
    mediumPriority: {
      count: counts.mediumPriority,
      completed: counts.mediumPriorityCompleted,
      percentage: counts.mediumPriority > 0 ? Math.round((counts.mediumPriorityCompleted / counts.mediumPriority) * 100) : 0
    },
    lowPriority: {
      count: counts.lowPriority,
      completed: counts.lowPriorityCompleted,
      percentage: counts.lowPriority > 0 ? Math.round((counts.lowPriorityCompleted / counts.lowPriority) * 100) : 0
    },
    pending: { count: counts.pending, percentage: pct(counts.pending) },
    inProgress: { count: counts['in-progress'], percentage: pct(counts['in-progress']) },
    completed: { count: counts.completed, percentage: pct(counts.completed) },
    approved: { count: counts.approved, percentage: pct(counts.approved) },
    rejected: { count: counts.rejected, percentage: pct(counts.rejected) },
    onHold: { count: counts.onhold, percentage: pct(counts.onhold) },
    reopen: { count: counts.reopen, percentage: pct(counts.reopen) },
    cancelled: { count: counts.cancelled, percentage: pct(counts.cancelled) },
    overdue: { count: counts.overdue, percentage: pct(counts.overdue) }
  };
};

const groupTasksByDate = (tasks, dateField = 'createdAt', serialKey = 'serialNo') => {
  const grouped = {};

  tasks.forEach(task => {
    let dateValue = task[dateField] || task.createdAt;
    if (dateField === 'source-aware' || dateField === 'reportDate') {
      dateValue = getTaskReportDate(task);
    }
    const dateKey = dateValue ? moment(dateValue).format('DD-MM-YYYY') : 'No Date';
    if (!grouped[dateKey]) grouped[dateKey] = [];
    grouped[dateKey].push(task);
  });

  const sortedKeys = Object.keys(grouped).sort((a, b) => {
    if (a === 'No Date') return 1;
    if (b === 'No Date') return -1;
    return moment(b, 'DD-MM-YYYY').toDate() - moment(a, 'DD-MM-YYYY').toDate();
  });

  const sortedGrouped = {};
  sortedKeys.forEach(dateKey => {
    sortedGrouped[dateKey] = grouped[dateKey]
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .map((task, index) => ({
        ...task,
        [serialKey]: index + 1
      }));
  });

  return sortedGrouped;
};

const getTaskSortDate = task => {
  const dateValue = getTaskReportDate(task) || task?.createdAt || task?.createdDate || task?.updatedAt || task?.dueDateTime || task?.dueDate;
  const date = new Date(dateValue || 0);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
};

const sortTasksNewestFirst = tasks => {
  return [...tasks].sort((a, b) => {
    const dateDiff = getTaskSortDate(b) - getTaskSortDate(a);
    if (dateDiff !== 0) return dateDiff;
    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
  });
};

const paginateTasks = (tasks, req) => {
  if (
    req.query.all === 'true' ||
    req.query.pagination === 'false' ||
    req.query.limit === 'all' ||
    req.query.limit === '0' ||
    req.query.limit === '-1'
  ) {
    return {
      page: 1,
      limit: tasks.length,
      total: tasks.length,
      pages: 1,
      hasNext: false,
      hasPrev: false,
      tasks
    };
  }

  const page = parsePositiveInt(req.query.page, 1, 100000);
  const limit = parsePositiveInt(req.query.limit, 10, 1000);
  const total = tasks.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, pages);
  const start = (safePage - 1) * limit;

  return {
    page: safePage,
    limit,
    total,
    pages,
    hasNext: safePage * limit < total,
    hasPrev: safePage > 1,
    tasks: tasks.slice(start, start + limit)
  };
};

const getRequestCompanyCode = (req, user = null) => {
  const companyCode = req.user?.companyCode || user?.companyCode || user?.company?.companyCode;
  return typeof companyCode === 'string' ? companyCode.trim().toUpperCase() : companyCode;
};

const getRequestCompanyId = (req) => {
  const company = req.user?.company?._id || req.user?.company || req.user?.companyId;
  return company ? String(company) : '';
};

const isUserInRequestCompany = (targetUser, req) => {
  if (!targetUser) return false;
  const requestCompanyId = getRequestCompanyId(req);
  const targetCompanyId = targetUser.company?._id || targetUser.company || targetUser.companyId;
  if (requestCompanyId && targetCompanyId && String(targetCompanyId) === requestCompanyId) return true;

  const requestCompanyCode = normalizeCompanyCodeStrict(getRequestCompanyCode(req));
  const targetCompanyCode = normalizeCompanyCodeStrict(targetUser.companyCode || targetUser.company?.companyCode);
  return Boolean(requestCompanyCode && targetCompanyCode && requestCompanyCode === targetCompanyCode);
};

const loadTargetUserInRequestCompany = async (userId, req, select = 'name email company companyCode') => {
  if (!mongoose.Types.ObjectId.isValid(String(userId))) return null;
  const targetUser = await User.findById(userId).select(select).lean();
  return isUserInRequestCompany(targetUser, req) ? targetUser : null;
};

const createNotification = async (userId, title, message, type, relatedTask = null, metadata = null) => {
  try {
    await notifyDirectUsers({
      userIds: [userId],
      targetPath: metadata?.targetPath || '/ciisUser/task-management',
      title,
      message,
      type,
      data: {
        ...(metadata || {}),
        ...(relatedTask ? { taskId: relatedTask, relatedTask } : {})
      },
      priority: metadata?.priority === 'high' ? 'high' : 'medium'
    });
  } catch (error) {
    console.error('❌ Error creating notification:', error);
  }
};

const createActivityLog = async (user, action, task, description, oldValues = null, newValues = null, req = null) => {
  try {
    if (!user || !user._id) return;
    await ActivityLog.create({
      user: user._id,
      action,
      task,
      description,
      oldValues,
      newValues,
      ipAddress: req?.ip || req?.connection?.remoteAddress,
      userAgent: req?.get('User-Agent')
    });
  } catch (error) {
    console.error('❌ Error creating activity log:', error);
  }
};

const enrichStatusInfo = async (tasks) => {
  if (!tasks || tasks.length === 0) return tasks;

  const userIds = [];
  tasks.forEach(task => {
    task.statusByUser?.forEach(s => {
      const uid = s?.user?._id || s?.user;
      if (uid) userIds.push(uid.toString());
    });
  });

  if (userIds.length === 0) return tasks;

  const users = await User.find({ _id: { $in: [...new Set(userIds)] } }).select('name role jobRole companyRole email profileImage avatar department branch').lean();
  const userMap = {};
  users.forEach(u => { userMap[u._id.toString()] = u; });

  return tasks.map(task => {
    if (!task.statusByUser || !Array.isArray(task.statusByUser)) return task;

    const seenUserIds = new Set();
    const latestStatusByUser = [];
    for (let i = task.statusByUser.length - 1; i >= 0; i--) {
      const s = task.statusByUser[i];
      const uid = String(s?.user?._id || s?.user || '');
      if (!uid || seenUserIds.has(uid)) continue;
      seenUserIds.add(uid);
      latestStatusByUser.unshift(s);
    }

    const info = latestStatusByUser.map(s => {
      const uid = String(s?.user?._id || s?.user || '');
      const u = userMap[uid];
      let img = u?.profileImage || u?.avatar || null;
      if (typeof img === 'string' && img.startsWith('data:') && img.length > 500) {
        img = null;
      }
      return {
        userId: s.user,
        name: u?.name || 'Unknown',
        role: u?.role || u?.jobRole || u?.companyRole || 'N/A',
        email: u?.email || 'N/A',
        profileImage: img,
        department: u?.department || null,
        branch: u?.branch || null,
        status: s.status,
        ...(s.status === 'approved' && { approvedByUser: `${u?.name} (${u?.role || u?.jobRole || 'User'})` }),
        ...(s.status === 'rejected' && { rejectedByUser: `${u?.name} (${u?.role || u?.jobRole || 'User'})` })
      };
    });
    return { ...task, statusByUser: latestStatusByUser, statusInfo: info };
  });
};

const sendTaskCreationEmail = async (task, assignedUsers) => {
  try {
    for (const u of assignedUsers) {
      const subject = `🎯 New Task Assigned: ${task.title}`;
      const html = `<div style="font-family: Arial; padding: 20px;">
        <h2>New Task Assigned</h2>
        <p>Hello <strong>${u.name}</strong>,</p>
        <p>You have been assigned a new task: <strong>${task.title}</strong></p>
        <p>Priority: ${task.priority.toUpperCase()}</p>
        <p>Assigned By: ${task.createdBy.name}</p>
      </div>`;
      await sendEmail(u.email, subject, html, { skipNotification: true });
    }
  } catch (err) {
    console.error('❌ Email failed:', err);
  }
};




const fetchPersonalTaskList = async (req, { lightweight = false } = {}) => {
  const companyCode = req.user.companyCode;
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  const taskQuery = Task.find({
    companyCode: companyFilter,
    createdBy: req.user._id,
    taskFor: 'self',
    isActive: true
  }).select(lightweight
    ? '-remarks -statusHistory -files -checkpoints -activityLogs'
    : '-remarks -statusHistory');
  if (!lightweight) {
    taskQuery.populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);
  }
  const tasks = await taskQuery.sort({ createdAt: -1 }).lean();
  // Filtering/sorting needs raw IDs and status, not populated user profiles.
  // The visible page is hydrated once in hydratePagedTaskItems.
  const enriched = lightweight ? tasks : await enrichStatusInfo(tasks);
  return enriched.map(t => ({ ...t, status: normalizeTaskStatus(t.overallStatus), taskSource: 'self', __taskSource: 'self' }));
};

const fetchAssignedToMeTaskList = async (req, { lightweight = false } = {}) => {
  const currentUserId = req.user._id || req.user.id;
  const groups = await Group.find({ members: currentUserId, isActive: true }).select('_id').lean();
  const groupIds = groups.map(g => g._id);

  const companyCode = req.user.companyCode;
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  const taskQuery = Task.find({
    companyCode: companyFilter,
    isActive: true,
    taskFor: 'others',
    createdBy: { $ne: currentUserId },
    $or: [
      { assignedUsers: currentUserId },
      { assignedGroups: { $in: groupIds } }
    ]
  }).select(lightweight
    ? '-remarks -statusHistory -files -checkpoints -activityLogs'
    : '-remarks -statusHistory');
  if (!lightweight) {
    taskQuery.populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);
  }
  const tasks = await taskQuery.sort({ createdAt: -1 }).lean();
  // Filtering/sorting needs raw IDs and status, not populated user profiles.
  // The visible page is hydrated once in hydratePagedTaskItems.
  const enriched = lightweight ? tasks : await enrichStatusInfo(tasks);
  return enriched.map(t => {
    const userEntry = t.statusByUser?.find(s => (s.user?._id || s.user)?.toString() === currentUserId.toString());
    const status = userEntry?.status || t.overallStatus || 'pending';
    return { ...t, status: normalizeTaskStatus(status), taskSource: 'assigned', __taskSource: 'assigned' };
  });
};

const getAdminTaskPageScope = async (req, preferredAccessTypes = ['edit', 'view']) => {
  const user = req.user;
  if (!user) return { hasAccess: false, isOwner: false, branchIds: [], departmentIds: [] };

  const role = String(user.role || user.userRole || '').toLowerCase();
  const companyRole = String(user.companyRole || '').toLowerCase();
  const isOwner = user.isSuperAdmin === true ||
    user.superAdmin === true ||
    role.includes('owner') ||
    companyRole.includes('owner') ||
    (role.includes('admin') && role.includes('super'));

  if (isOwner) {
    return { isOwner: true, hasAccess: true, branchIds: ['all'], departmentIds: ['all'] };
  }

  const company = user.company?._id || user.company || user.companyId;
  const userId = String(user._id || user.id || '');

  const page = await PagePermission.findOne({
    company,
    path: { $in: ['/ciisUser/admin-task-create', 'admin-task-create'] }
  }).lean();

  if (!page) {
    return { isOwner: false, hasAccess: true, branchIds: ['all'], departmentIds: ['all'] };
  }

  const accessFieldByType = {
    view: 'viewUsers',
    edit: 'editUsers',
    delete: 'deleteUsers',
    approve: 'approvers'
  };
  const preferredTypes = (Array.isArray(preferredAccessTypes) ? preferredAccessTypes : ['edit', 'view'])
    .map(type => String(type || '').trim().toLowerCase())
    .filter(type => accessFieldByType[type]);
  const fallbackTypes = ['view', 'edit', 'delete', 'approve'];
  const allowedTypes = preferredTypes.length ? preferredTypes : fallbackTypes;
  const allowedUserIds = new Set(
    allowedTypes.flatMap(type => page[accessFieldByType[type]] || [])
      .map(item => String(item?.user?._id || item?.user || ''))
      .filter(Boolean)
  );

  if (allowedUserIds.size > 0 && !allowedUserIds.has(userId)) {
    return { isOwner: false, hasAccess: false, branchIds: [], departmentIds: [] };
  }

  const scopes = Array.isArray(page.userAccessScopes) ? page.userAccessScopes : [];
  const userScopes = scopes.filter(s => String(s?.user?._id || s?.user || '') === userId);
  const matchingScopes = allowedTypes
    .map(type => userScopes.filter(s => String(s?.accessType || '').trim().toLowerCase() === type))
    .find(items => items.length) || [];

  if (!matchingScopes.length) {
    return { isOwner: false, hasAccess: true, branchIds: ['all'], departmentIds: ['all'] };
  }

  let branchIds = [];
  let departmentIds = [];
  let hasAllBranches = false;
  let hasAllDepartments = false;

  matchingScopes.forEach(s => {
    const bIds = (Array.isArray(s.branchIds) ? s.branchIds : [])
      .map(b => String(b?._id || b).trim())
      .filter(Boolean);
    const dIds = (Array.isArray(s.departmentIds) ? s.departmentIds : [])
      .map(d => String(d?._id || d).trim())
      .filter(Boolean);

    if (bIds.includes('all') || bIds.length === 0) hasAllBranches = true;
    else branchIds.push(...bIds);

    if (dIds.includes('all') || dIds.length === 0) hasAllDepartments = true;
    else departmentIds.push(...dIds);
  });

  return {
    isOwner: false,
    hasAccess: true,
    branchIds: hasAllBranches ? ['all'] : [...new Set(branchIds)],
    departmentIds: hasAllDepartments ? ['all'] : [...new Set(departmentIds)]
  };
};

const getBranchScopedUserIds = async (req) => {
  const requestedBranchId = req.query?.branch || req.query?.branchId;
  if (!requestedBranchId) return null;

  const companyCode = getRequestCompanyCode(req);
  if (!companyCode) return [];

  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;
  const users = await User.find({
    companyCode: companyFilter,
    $or: [
      { branch: requestedBranchId },
      { branchId: requestedBranchId },
      { assignedBranches: requestedBranchId }
    ]
  }).select('_id').lean();

  return users.map(user => user._id);
};

const fetchAssignedClientTaskList = async (req, { lightweight = false } = {}) => {
  const companyCode = getRequestCompanyCode(req);
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  const clients = await Client.find(companyFilter ? { companyCode: companyFilter } : {}).select('_id client name').lean();
  const clientIds = clients.map(c => c._id);
  const clientNames = new Map(clients.map(client => [String(client._id), client.client || client.name || 'Unknown Client']));
  const currentUser = req.user;

  const taskQuery = ClientTask.find({
    clientId: { $in: clientIds },
    $or: [
      { assigneeId: currentUser._id },
      { assignee: currentUser.id?.toString() },
      { assignee: currentUser._id?.toString() },
      { assignee: currentUser.name },
      { assignee: currentUser.email }
    ].filter(Boolean)
  }).select(lightweight ? '-remarks -activityLogs -files' : '-remarks -activityLogs');
  if (!lightweight) taskQuery.populate('clientId', 'client name email company phone companyCode');
  const tasks = await taskQuery.sort({ createdAt: -1 }).lean();

  return tasks.map(t => {
    const status = t.completed ? 'completed' : normalizeTaskStatus(t.status || 'pending');
    return {
      _id: t._id,
      title: t.name,
      name: t.name,
      description: t.description || t.name,
      dueDate: t.dueDate,
      dueDateTime: t.dueDate,
      completed: t.completed,
      status,
      priority: (t.priority || 'Medium').toLowerCase(),
      effortSize: t.effortSize || null,
      qualityReviews: Array.isArray(t.qualityReviews) ? t.qualityReviews : [],
      clientName: t.clientId?.client || t.clientId?.name || clientNames.get(String(t.clientId)) || 'Unknown Client',
      clientId: t.clientId,
      files: t.files || [],
      remarks: t.remarks || [],
      createdAt: t.createdAt,
      taskSource: 'client',
      __taskSource: 'client',
      isOverdue: isTaskOverdueForStatus(t.dueDate, status, t)
    };
  });
};

const normalizeProjectTaskStatus = status => {
  const normalized = normalizeTaskStatus(status || 'pending');
  if (normalized === 'in-progress') return 'in-progress';
  if (normalized === 'onhold') return 'onhold';
  return normalized;
};

const getProjectTaskAssignedBy = (task, project) => {
  const creationLog = (task.activityLogs || []).find(log => log.type === 'creation');
  return task.createdBy || creationLog?.performedBy || project.createdBy;
};

const fetchAssignedProjectTaskList = async (req) => {
  const currentUserId = (req.user._id || req.user.id).toString();

  const projects = await Project.find({ 'tasks.assignedTo': currentUserId })
    .select('-notifications -tasks.remarks -tasks.activityLogs')
    .populate('createdBy', 'name email')
    .populate('tasks.assignedTo', 'name email')
    .populate('tasks.createdBy', 'name email')
    .lean();

  const tasks = [];

  projects.forEach(project => {
    (project.tasks || []).forEach(task => {
      const assignedTo = task.assignedTo?._id || task.assignedTo;
      const isAssignedToMe = assignedTo?.toString() === currentUserId;
      if (!isAssignedToMe) return;

      const status = normalizeProjectTaskStatus(task.status);
      const lastActivityAt = task.updatedAt || task.createdAt || project.updatedAt || project.createdAt;
      const assignedBy = getProjectTaskAssignedBy(task, project);

      tasks.push({
        _id: task._id,
        projectId: project._id,
        title: task.title || 'Untitled Project Task',
        name: task.title || 'Untitled Project Task',
        description: task.description || project.description || '',
        dueDate: task.dueDate,
        dueDateTime: task.dueDate,
        priority: String(task.priority || 'medium').toLowerCase(),
        effortSize: task.effortSize || null,
        qualityReviews: Array.isArray(task.qualityReviews) ? task.qualityReviews : [],
        status,
        userStatus: status,
        assignedTo: task.assignedTo,
        createdBy: assignedBy,
        assignedBy,
        assignedByName: assignedBy?.name || assignedBy?.email || 'Unknown',
        assignedToName: task.assignedTo?.name || 'Unknown',
        assignedToEmail: task.assignedTo?.email || '',
        projectName: project.projectName,
        projectTaskId: task._id,
        checkpoints: task.checkpoints || [],
        files: task.pdfFile?.path ? [{
          filename: task.pdfFile.filename,
          originalName: task.pdfFile.filename,
          path: task.pdfFile.path
        }] : [],
        remarks: task.remarks || [],
        activityLogs: task.activityLogs || [],
        completionDate: task.completionDate || null,
        statusChangedAt: task.statusChangedAt || null,
        createdAt: task.createdAt || project.createdAt,
        updatedAt: task.updatedAt || project.updatedAt,
        lastActivityAt,
        source: 'project',
        taskSource: 'project',
        __taskSource: 'project',
        isOverdue: isTaskOverdueForStatus(task.dueDate, status, task)
      });
    });
  });

  return tasks;
};

const fetchPersonalTaskStatsList = async (req) => {
  const companyCode = req.user.companyCode;
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  const tasks = await Task.find({
    companyCode: companyFilter,
    createdBy: req.user._id,
    taskFor: 'self',
    isActive: true
  })
    .select('title description priority effortSize qualityReviews dueDate dueDateTime createdAt updatedAt overallStatus statusByUser completedAt completionDate isRecurring repeatPattern recurringPattern repeatDays nextRecurringDate recurrenceEndDate recurrenceStoppedAt recurrenceSourceId recurrenceOccurrenceKey taskFor createdBy assignedUsers assignedGroups')
    .lean();

  return tasks.map(t => ({
    ...t,
    statusChangedAt: getUserStatusChangedAt(t, req.user._id),
    status: normalizeTaskStatus(t.overallStatus),
    taskSource: 'self',
    __taskSource: 'self'
  }));
};

const fetchAssignedToMeTaskStatsList = async (req) => {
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
    .select('title description priority effortSize qualityReviews dueDate dueDateTime createdAt updatedAt overallStatus statusByUser completedAt completionDate isRecurring repeatPattern recurringPattern repeatDays nextRecurringDate recurrenceEndDate recurrenceStoppedAt recurrenceSourceId recurrenceOccurrenceKey taskFor createdBy assignedUsers assignedGroups')
    .lean();

  return tasks.map(t => {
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

const fetchAssignedClientTaskStatsList = async (req) => {
  const companyCode = getRequestCompanyCode(req);
  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;
  const clients = await Client.find(companyFilter ? { companyCode: companyFilter } : {}).select('_id client name').lean();
  const clientIds = clients.map(c => c._id);
  const clientNameById = new Map(clients.map(c => [String(c._id), c.client || c.name || 'Unknown Client']));
  const currentUser = req.user;

  const tasks = await ClientTask.find({
    clientId: { $in: clientIds },
    $or: [
      { assigneeId: currentUser._id },
      { assignee: currentUser.id?.toString() },
      { assignee: currentUser._id?.toString() },
      { assignee: currentUser.name },
      { assignee: currentUser.email }
    ].filter(Boolean)
  })
    .select('clientId name description service priority status completed dueDate createdAt updatedAt completedAt inProgressSince holdStartedAt statusChangedAt')
    .lean();

  return tasks.map(t => {
    const status = t.completed ? 'completed' : normalizeTaskStatus(t.status || 'pending');
    return {
      _id: t._id,
      title: t.name,
      name: t.name,
      description: t.description || t.name,
      service: t.service,
      dueDate: t.dueDate,
      dueDateTime: t.dueDate,
      completed: t.completed,
      status,
      priority: (t.priority || 'Medium').toLowerCase(),
      clientName: clientNameById.get(String(t.clientId)) || 'Unknown Client',
      completedAt: t.completedAt || null,
      inProgressSince: t.inProgressSince || null,
      statusChangedAt: t.statusChangedAt || getClientLegacyStatusChangedAt(t, status),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      taskSource: 'client',
      __taskSource: 'client'
    };
  });
};

const fetchAssignedProjectTaskStatsList = async (req) => {
  const currentUserId = (req.user._id || req.user.id).toString();
  const userObjectId = mongoose.Types.ObjectId.isValid(currentUserId) ? new mongoose.Types.ObjectId(currentUserId) : currentUserId;
  // Only this user's tasks and only the fields counting needs.
  const projects = await Project.aggregate([
    { $match: { 'tasks.assignedTo': userObjectId } },
    {
      $project: {
        description: 1, createdAt: 1, updatedAt: 1,
        tasks: {
          $map: {
            input: { $filter: { input: '$tasks', as: 'task', cond: { $eq: ['$$task.assignedTo', userObjectId] } } },
            as: 'task',
            in: {
              _id: '$$task._id', title: '$$task.title', description: '$$task.description', dueDate: '$$task.dueDate',
              priority: '$$task.priority', status: '$$task.status', createdAt: '$$task.createdAt', updatedAt: '$$task.updatedAt',
              completionDate: '$$task.completionDate', statusChangedAt: '$$task.statusChangedAt'
            }
          }
        }
      }
    }
  ]);
  const tasks = [];

  projects.forEach(project => {
    (project.tasks || []).forEach(task => {
      const status = normalizeProjectTaskStatus(task.status);
      tasks.push({
        _id: task._id,
        projectId: project._id,
        title: task.title || 'Untitled Project Task',
        name: task.title || 'Untitled Project Task',
        description: task.description || project.description || '',
        dueDate: task.dueDate,
        dueDateTime: task.dueDate,
        priority: String(task.priority || 'medium').toLowerCase(),
        status,
        userStatus: status,
        completionDate: task.completionDate || null,
        statusChangedAt: task.statusChangedAt || null,
        createdAt: task.createdAt || project.createdAt,
        updatedAt: task.updatedAt || project.updatedAt,
        taskSource: 'project',
        __taskSource: 'project'
      });
    });
  });

  return tasks;
};

const hydratePagedTaskItems = async (req, pagedTasks = []) => {
  if (!Array.isArray(pagedTasks) || pagedTasks.length === 0) return [];

  const taskIds = [...new Set(
    pagedTasks
      .filter(task => ['self', 'assigned'].includes(task.__taskSource || task.taskSource))
      .map(task => task._sourceTaskId || task._id)
      .filter(Boolean)
      .map(id => String(id))
  )];
  const clientTaskIds = pagedTasks
    .filter(task => (task.__taskSource || task.taskSource) === 'client')
    .map(task => task._id)
    .filter(Boolean);

  const [taskDocs, clientTaskDocs] = await Promise.all([
    taskIds.length
      ? Task.find({ _id: { $in: taskIds } })
        .select('-remarks -statusHistory')
        .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
        .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
        .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
        .lean()
      : [],
    clientTaskIds.length
      ? ClientTask.find({ _id: { $in: clientTaskIds } })
        .select('-remarks -activityLogs')
        .populate('clientId', 'client name email company phone companyCode')
        .lean()
      : []
  ]);

  const enrichedTaskDocs = await enrichStatusInfo(taskDocs);
  const taskMap = new Map(enrichedTaskDocs.map(task => [String(task._id), task]));
  const clientTaskMap = new Map(clientTaskDocs.map(task => [String(task._id), task]));
  const currentUserId = req.user._id || req.user.id;

  return pagedTasks.map(item => {
    const source = item.__taskSource || item.taskSource;
    if (source === 'self' || source === 'assigned') {
      const lookupId = item._sourceTaskId || item._id;
      const doc = taskMap.get(String(lookupId));
      if (!doc) return item;
      if (item.isRecurringPreview) {
        return {
          ...doc,
          _id: item._id,
          _sourceTaskId: doc._id,
          recurrenceSourceId: item.recurrenceSourceId || doc.recurrenceSourceId || doc._id,
          dueDateTime: item.dueDateTime,
          dueDate: item.dueDate,
          reportDate: item.reportDate,
          createdAt: item.createdAt,
          status: 'pending',
          overallStatus: 'pending',
          completionDate: null,
          completedAt: null,
          statusChangedAt: null,
          isOverdue: false,
          isRecurringPreview: true,
          taskSource: source,
          __taskSource: source,
        };
      }
      const userEntry = doc.statusByUser?.find(s => (s.user?._id || s.user)?.toString() === currentUserId.toString());
      const status = source === 'assigned'
        ? normalizeTaskStatus(userEntry?.status || doc.overallStatus || 'pending')
        : normalizeTaskStatus(doc.overallStatus || 'pending');
      return { ...doc, status, taskSource: source, __taskSource: source };
    }

    if (source === 'client') {
      const doc = clientTaskMap.get(String(item._id));
      if (!doc) return item;
      const status = doc.completed ? 'completed' : normalizeTaskStatus(doc.status || 'pending');
      return {
        _id: doc._id,
        title: doc.name,
        name: doc.name,
        description: doc.description || doc.name,
        dueDate: doc.dueDate,
        dueDateTime: doc.dueDate,
        completed: doc.completed,
        status,
        priority: (doc.priority || 'Medium').toLowerCase(),
        clientName: doc.clientId?.client || doc.clientId?.name || 'Unknown Client',
        clientId: doc.clientId,
        files: doc.files || [],
        remarks: doc.remarks || [],
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        taskSource: 'client',
        __taskSource: 'client',
        isOverdue: isTaskOverdueForStatus(doc.dueDate, status, doc)
      };
    }

    return item;
  });
};

const getCleanFilterDate = (task, dateField) => {
  const normalizedField = String(dateField || '').toLowerCase();
  if (normalizedField === 'createdat' || normalizedField === 'createddate') {
    return task.createdAt;
  }
  if (normalizedField === 'completedat' || normalizedField === 'completiondate') {
    return getTaskCompletionDate(task) || task.completionDate || task.completedAt;
  }
  return getTaskReportDate(task);
};

const matchesAssignedUser = (task, assignedTo) => {
  if (!assignedTo || assignedTo === 'all') return true;
  const target = String(assignedTo);
  const assignedUsers = Array.isArray(task.assignedUsers) ? task.assignedUsers : [];
  return assignedUsers.some(user => String(user?._id || user?.id || user) === target)
    || String(task.assignedTo?._id || task.assignedTo?.id || task.assignedTo || '') === target
    || String(task.userId?._id || task.userId?.id || task.userId || '') === target;
};

const applyCleanListFilters = (tasks, req) => {
  const { status, search, period, priority, overdue, assignedTo, dateField } = req.query;
  const fromDate = req.query.fromDate || req.query.startDate;
  const toDate = req.query.toDate || req.query.endDate;
  const range = getCleanTaskDateRange({ period: fromDate || toDate ? 'all' : period, fromDate, toDate });
  const query = search ? String(search).trim().toLowerCase() : '';

  return tasks.filter(t => {
    if (status && status !== 'all') {
      const requestedStatus = normalizeTaskStatus(status);
      const requestedPriority = String(status).toLowerCase().replace('-priority', '');
      if (['high', 'medium', 'low'].includes(requestedPriority) && String(t.priority || '').toLowerCase() !== requestedPriority) {
        return false;
      } else if (['high', 'medium', 'low'].includes(requestedPriority)) {
        // Priority stat cards filter by priority, not by task status.
      } else if (requestedStatus === 'overdue') {
        const taskOverdue = isTaskOverdueForStatus(t.dueDateTime || t.dueDate, t.status || t.overallStatus, t);
        if (!taskOverdue && normalizeTaskStatus(t.status) !== 'overdue') return false;
      } else if (normalizeTaskStatus(t.status) !== requestedStatus) {
        return false;
      }
    }
    if (priority && priority !== 'all' && String(t.priority || '').toLowerCase() !== String(priority).toLowerCase()) return false;
    if (overdue && overdue !== 'all') {
      const taskOverdue = isTaskOverdueForStatus(t.dueDateTime || t.dueDate, t.status || t.overallStatus, t);
      if ((overdue === 'true' || overdue === 'overdue') && !taskOverdue) return false;
      if ((overdue === 'false' || overdue === 'not-overdue') && taskOverdue) return false;
    }
    if (!matchesAssignedUser(t, assignedTo)) return false;
    if (query) {
      const searchHaystack = [t.title, t.name, t.description, t.clientName, t.service].map(v => String(v || '').toLowerCase()).join(' ');
      if (!searchHaystack.includes(query)) return false;
    }
    if (range) {
      let sourceDate;
      try {
        sourceDate = getCleanFilterDate(t, dateField);
      } catch (error) {
        // A malformed old record is left out of date filters instead of failing the list.
        console.error('[tasks] date filter skipped task', String(t?._id || ''), error.message);
        return false;
      }
      const dateVal = new Date(sourceDate);
      if (isNaN(dateVal.getTime())) return false;
      if (range.$gte && dateVal < range.$gte) return false;
      if (range.$lte && dateVal > range.$lte) return false;
    }
    return true;
  });
};

const sendCleanTaskList = (res, tasks, view, dateField = 'createdAt', req = null) => {
  const safeReportDate = task => {
    try { return getTaskReportDate(task); } catch { return null; }
  };
  const timeOf = value => {
    const time = new Date(value || 0).getTime();
    return Number.isNaN(time) ? 0 : time;
  };
  // Pages follow the date the list is grouped by (status-change day, otherwise due
  // date). Sorting by createdAt put re-imported old tasks first, so page 1 jumped
  // from today straight to July while Aug-Oct tasks sat on later pages.
  const sortedTasks = tasks
    .map(task => ({ ...task, reportDate: safeReportDate(task) }))
    .sort((a, b) => (timeOf(b.reportDate) - timeOf(a.reportDate)) || (timeOf(b.createdAt) - timeOf(a.createdAt)));
  const shouldPaginate = req && !['true', '1', 'yes'].includes(String(req.query?.all || req.query?.noPagination || '').toLowerCase());
  const pagination = shouldPaginate ? paginateTasks(sortedTasks, req) : null;
  const responseTasks = (pagination ? pagination.tasks : sortedTasks).map(trimStatusHistoryForList);

  return res.json({
    success: true,
    view,
    groupedTasks: groupTasksByDate(responseTasks, dateField, 'serialNo'),
    tasks: responseTasks,
    stats: calculateUnifiedTaskStats(sortedTasks),
    count: responseTasks.length,
    total: sortedTasks.length,
    ...(pagination ? {
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total: pagination.total,
        pages: pagination.pages,
        hasNext: pagination.hasNext,
        hasPrev: pagination.hasPrev
      }
    } : {})
  });
};



exports.getPersonalTasks = async (req, res) => {
  try {
    const list = expandRecurringTaskPreviews(await fetchPersonalTaskList(req), req);
    return sendCleanTaskList(res, applyCleanListFilters(list, req), 'personal', 'createdAt', (req.query?.page || req.query?.limit ? req : null));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAssignedToMeTasks = async (req, res) => {
  try {
    const list = expandRecurringTaskPreviews(await fetchAssignedToMeTaskList(req), req);
    return sendCleanTaskList(res, applyCleanListFilters(list, req), 'assigned', 'createdAt', (req.query?.page || req.query?.limit ? req : null));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAssignedProjectTasks = async (req, res) => {
  try {
    const list = await fetchAssignedProjectTaskList(req);
    return sendCleanTaskList(res, applyCleanListFilters(list, req), 'project', 'createdAt', (req.query?.page || req.query?.limit ? req : null));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAllMyTaskViews = async (req, res) => {
  try {
    const requestedView = String(req.query.view || req.query.taskType || req.query.type || 'all').trim().toLowerCase();
    const viewLoaders = {
      self: fetchPersonalTaskStatsList,
      personal: fetchPersonalTaskStatsList,
      'my-personal-task': fetchPersonalTaskStatsList,
      'my-personal-tasks': fetchPersonalTaskStatsList,
      assigned: fetchAssignedToMeTaskStatsList,
      'assigned-to-me': fetchAssignedToMeTaskStatsList,
      client: fetchAssignedClientTaskStatsList,
      'client-tasks': fetchAssignedClientTaskStatsList,
      project: fetchAssignedProjectTaskStatsList,
      'project-tasks': fetchAssignedProjectTaskStatsList
    };
    const view = requestedView === 'all' || !Object.prototype.hasOwnProperty.call(viewLoaders, requestedView)
      ? 'all'
      : requestedView;
    const list = view === 'all'
      ? (await Promise.all([
        fetchPersonalTaskList(req, { lightweight: true }),
        fetchAssignedToMeTaskList(req, { lightweight: true }),
        fetchAssignedClientTaskList(req, { lightweight: true }),
        fetchAssignedProjectTaskList(req)
      ])).flat()
      : await viewLoaders[view](req);

    const listWithPreviews = expandRecurringTaskPreviews(list, req);
    const filteredList = sortTasksNewestFirst(applyCleanListFilters(listWithPreviews, req));
    const pagination = paginateTasks(filteredList, req);
    const responseTasks = await hydratePagedTaskItems(req, pagination.tasks);

    return res.json({
      success: true,
      view,
      groupedTasks: groupTasksByDate(responseTasks, 'createdAt', 'serialNo'),
      tasks: responseTasks,
      stats: calculateUnifiedTaskStats(filteredList),
      count: responseTasks.length,
      total: filteredList.length,
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total: pagination.total,
        pages: pagination.pages,
        hasNext: pagination.hasNext,
        hasPrev: pagination.hasPrev
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getPersonalTaskStats = async (req, res) => {
  try {
    const list = applyCleanListFilters(expandRecurringTaskPreviews(await fetchPersonalTaskList(req), req), req);
    return res.json({ success: true, view: 'personal', stats: calculateUnifiedTaskStats(list) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAssignedToMeTaskStats = async (req, res) => {
  try {
    const list = applyCleanListFilters(expandRecurringTaskPreviews(await fetchAssignedToMeTaskList(req), req), req);
    return res.json({ success: true, view: 'assigned', stats: calculateUnifiedTaskStats(list) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAllMyTaskStats = async (req, res) => {
  try {
    const requestedView = String(req.query.view || req.query.taskType || req.query.type || 'all').trim().toLowerCase();
    const viewLoaders = {
      self: fetchPersonalTaskStatsList,
      personal: fetchPersonalTaskStatsList,
      'my-personal-task': fetchPersonalTaskStatsList,
      'my-personal-tasks': fetchPersonalTaskStatsList,
      assigned: fetchAssignedToMeTaskStatsList,
      'assigned-to-me': fetchAssignedToMeTaskStatsList,
      client: fetchAssignedClientTaskStatsList,
      'client-tasks': fetchAssignedClientTaskStatsList,
      project: fetchAssignedProjectTaskStatsList,
      'project-tasks': fetchAssignedProjectTaskStatsList
    };
    const view = requestedView === 'all' || !Object.prototype.hasOwnProperty.call(viewLoaders, requestedView)
      ? 'all'
      : requestedView;
    const list = view === 'all'
      ? (await Promise.all([
        fetchPersonalTaskStatsList(req),
        fetchAssignedToMeTaskStatsList(req),
        fetchAssignedClientTaskStatsList(req),
        fetchAssignedProjectTaskStatsList(req)
      ])).flat()
      : await viewLoaders[view](req);

    const filteredList = applyCleanListFilters(expandRecurringTaskPreviews(list, req), req);
    return res.json({ success: true, view, stats: calculateUnifiedTaskStats(filteredList) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getTasks = async (req, res) => {
  try {
    const [personal, assigned] = await Promise.all([
      fetchPersonalTaskList(req),
      fetchAssignedToMeTaskList(req)
    ]);
    const list = applyCleanListFilters(expandRecurringTaskPreviews([...personal, ...assigned], req), req);
    return sendCleanTaskList(res, list, 'tasks', 'createdAt', req);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getMyTasks = async (req, res) => {
  try {
    const list = expandRecurringTaskPreviews(await fetchAssignedToMeTaskList(req), req);
    const filtered = applyCleanListFilters(list, req);
    return sendCleanTaskList(res, filtered, 'my', 'createdAt', req);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAssignedTasks = async (req, res) => {
  try {
    const currentUserId = req.user._id || req.user.id;
    const branchUserIds = await getBranchScopedUserIds(req);
    const pageScope = await getAdminTaskPageScope(req);

    if (!pageScope.hasAccess) {
      return res.json({
        success: true,
        tasks: [],
        groupedTasks: {},
        stats: calculateUnifiedTaskStats([]),
        summaryStats: { total: 0, pending: 0, inProgress: 0, completed: 0, rejected: 0, overdue: 0 },
        overallStats: { total: 0, pending: 0, inProgress: 0, completed: 0, rejected: 0, overdue: 0 },
        total: 0,
        pagination: { page: 1, limit: 10, total: 0, pages: 1, hasNext: false, hasPrev: false, tasks: [] }
      });
    }

    const companyCode = getRequestCompanyCode(req);
    const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
    const groupCompanyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : req.user.companyCode;

    // Resolve requested filters from query
    const requestedBranch = req.query?.branch || req.query?.branchId;
    const requestedDepartment = req.query?.department || req.query?.departmentId;

    let effectiveBranchIds = null;
    if (!pageScope.branchIds.includes('all')) {
      if (requestedBranch && requestedBranch !== 'all') {
        const rBranchList = String(requestedBranch).split(',').map(s => s.trim()).filter(Boolean);
        const validRequested = rBranchList.filter(rb => pageScope.branchIds.map(String).includes(rb));
        if (validRequested.length === 0) {
          return res.json({
            success: true,
            tasks: [],
            groupedTasks: {},
            stats: calculateUnifiedTaskStats([]),
            summaryStats: { total: 0, pending: 0, inProgress: 0, completed: 0, rejected: 0, overdue: 0 },
            overallStats: { total: 0, pending: 0, inProgress: 0, completed: 0, rejected: 0, overdue: 0 },
            total: 0,
            pagination: { page: 1, limit: 10, total: 0, pages: 1, hasNext: false, hasPrev: false, tasks: [] }
          });
        }
        effectiveBranchIds = validRequested;
      } else {
        effectiveBranchIds = pageScope.branchIds.map(String);
      }
    } else if (requestedBranch && requestedBranch !== 'all') {
      effectiveBranchIds = String(requestedBranch).split(',').map(s => s.trim()).filter(Boolean);
    }

    let effectiveDepartmentIds = null;
    if (!pageScope.departmentIds.includes('all')) {
      if (requestedDepartment && requestedDepartment !== 'all') {
        const rDeptList = String(requestedDepartment).split(',').map(s => s.trim()).filter(Boolean);
        const validObjectIds = pageScope.departmentIds.filter(id => mongoose.Types.ObjectId.isValid(id));
        const allowedDeptDocs = await Department.find({
          _id: { $in: validObjectIds }
        }).select('_id name departmentName').lean();
        const allowedNames = new Set(allowedDeptDocs.map(d => (d.name || d.departmentName || '').trim().toLowerCase()));
        const allowedIdSet = new Set(pageScope.departmentIds.map(String));

        const validRequested = rDeptList.filter(rd => allowedIdSet.has(rd) || allowedNames.has(rd.toLowerCase()));
        if (validRequested.length === 0) {
          return res.json({
            success: true,
            tasks: [],
            groupedTasks: {},
            stats: calculateUnifiedTaskStats([]),
            summaryStats: { total: 0, pending: 0, inProgress: 0, completed: 0, rejected: 0, overdue: 0 },
            overallStats: { total: 0, pending: 0, inProgress: 0, completed: 0, rejected: 0, overdue: 0 },
            total: 0,
            pagination: { page: 1, limit: 10, total: 0, pages: 1, hasNext: false, hasPrev: false, tasks: [] }
          });
        }
        effectiveDepartmentIds = validRequested;
      } else {
        effectiveDepartmentIds = pageScope.departmentIds.map(String);
      }
    } else if (requestedDepartment && requestedDepartment !== 'all') {
      effectiveDepartmentIds = String(requestedDepartment).split(',').map(s => s.trim()).filter(Boolean);
    }

    // Admin Task Management lists only the tasks this user assigned to other people.
    const taskFilter = {
      companyCode: req.user.companyCode,
      taskFor: 'others',
      isActive: true,
      createdBy: currentUserId
    };

    if (effectiveBranchIds || effectiveDepartmentIds) {
      const userConditions = [{ companyCode: groupCompanyFilter, isActive: true }];

      if (effectiveBranchIds) {
        const branchObjectIds = effectiveBranchIds
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id));

        userConditions.push({
          $or: [
            { branch: { $in: [...branchObjectIds, ...effectiveBranchIds] } },
            { branchId: { $in: [...branchObjectIds, ...effectiveBranchIds] } },
            { assignedBranches: { $in: [...branchObjectIds, ...effectiveBranchIds] } }
          ]
        });
      }

      if (effectiveDepartmentIds) {
        const deptObjectIds = effectiveDepartmentIds
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id));

        const deptDocs = await Department.find({
          $or: [
            ...(deptObjectIds.length ? [{ _id: { $in: deptObjectIds } }] : []),
            { name: { $in: effectiveDepartmentIds } },
            { departmentName: { $in: effectiveDepartmentIds } }
          ]
        }).select('_id name departmentName').lean();

        const allDeptNames = [
          ...effectiveDepartmentIds,
          ...deptDocs.map(d => d.name),
          ...deptDocs.map(d => d.departmentName)
        ].filter(Boolean);

        const allDeptIds = [
          ...deptObjectIds,
          ...deptDocs.map(d => d._id)
        ];

        userConditions.push({
          $or: [
            { department: { $in: allDeptNames } },
            { department: { $in: allDeptIds } },
            { departmentId: { $in: allDeptNames } },
            { departmentId: { $in: allDeptIds } }
          ]
        });
      }

      const matchingUsers = await User.find({ $and: userConditions }).select('_id').lean();
      const scopedUserIds = matchingUsers.map(u => u._id);

      const matchingGroups = await Group.find({
        companyCode: groupCompanyFilter,
        isActive: true,
        members: { $in: scopedUserIds }
      }).distinct('_id');

      const orConditions = [
        { assignedUsers: { $in: scopedUserIds } },
        ...(matchingGroups.length ? [{ assignedGroups: { $in: matchingGroups } }] : [])
      ];

      if (effectiveBranchIds && !effectiveDepartmentIds) {
        const branchObjectIds = effectiveBranchIds
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id));
        orConditions.push({ branch: { $in: [...branchObjectIds, ...effectiveBranchIds] } });
      }

      taskFilter.$or = orConditions;
    }

    // Filters, sorting and stats only need a few fields, so every matching task is loaded light
    // (no populate, no remarks/files/checkpoints). Full documents are loaded for the returned page only.
    const lightFields = [
      'title', 'name', 'clientName', 'service', 'priority', 'overallStatus', 'statusByUser', 'dueDateTime',
      'dueDate', 'createdAt', 'updatedAt', 'completionDate', 'completedAt', 'onHoldReleasedAt', 'assignedUsers',
      'createdBy', 'taskFor', 'isActive', 'branch',
      ...(req.query?.search ? ['description'] : [])
    ].join(' ');
    const lightTasks = await Task.find(taskFilter).select(lightFields).sort({ createdAt: -1 }).lean();

    const mapped = lightTasks.map(t => ({ ...t, status: normalizeTaskStatus(t.overallStatus) }));
    const filtered = sortTasksNewestFirst(applyCleanListFilters(mapped, req));
    const paginated = paginateTasks(filtered, req);

    const pageIds = paginated.tasks.map(t => t._id);
    const fullTasks = pageIds.length ? await Task.find({ _id: { $in: pageIds } })
      .select('-remarks -statusHistory')
      .populate('branch', 'name branchCode')
      .populate('assignedUsers', 'name role email department branch assignedBranches')
      .populate('createdBy', 'name email')
      .lean() : [];
    const enrichedPage = await enrichStatusInfo(fullTasks);
    const fullById = new Map(enrichedPage.map(t => [String(t._id), { ...t, status: normalizeTaskStatus(t.overallStatus) }]));
    paginated.tasks = pageIds.map(id => fullById.get(String(id))).filter(Boolean);

    const calculateTaskSummary = (taskList = []) => {
      let pending = 0;
      let inProgress = 0;
      let completed = 0;
      let rejected = 0;
      let overdue = 0;

      taskList.forEach(t => {
        const rawStatus = t.overallStatus || t.status || 'pending';
        const st = normalizeTaskStatus(rawStatus);

        if (st === 'completed' || st === 'approved') {
          completed++;
        } else if (st === 'in-progress') {
          inProgress++;
        } else if (st === 'rejected') {
          rejected++;
        } else {
          pending++;
        }

        const due = t.dueDateTime || t.dueDate;
        if (due && new Date(due) < new Date() && st !== 'completed' && st !== 'approved') {
          overdue++;
        }
      });

      return {
        total: taskList.length,
        pending,
        inProgress,
        completed,
        rejected,
        overdue
      };
    };

    const summaryStats = calculateTaskSummary(filtered);
    const overallStats = calculateTaskSummary(mapped);

    return res.json({
      success: true,
      tasks: paginated.tasks,
      groupedTasks: groupTasksByDate(paginated.tasks, 'createdAt', 'assignedSerialNo'),
      stats: calculateUnifiedTaskStats(filtered),
      summaryStats,
      overallStats,
      total: paginated.total,
      pagination: paginated
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

const handleTaskCreation = async (req, res, isSelf) => {
  const { title, description, dueDateTime, whatsappNumber, priorityDays, priority, assignedGroups, checkpoints, status } = req.body;
  // Some clients (web Company All Task "Assign Task") send `assignedTo`; it was ignored, creating tasks with no assignee.
  const assignedUsers = req.body.assignedUsers ?? req.body.assignedTo;
  const companyCode = getRequestCompanyCode(req);
  let branchId = getRequestedTaskBranchId(req);
  const failTaskCreation = (status, message) => res.status(status).json({ success: false, error: message, message });

  if (!companyCode) {
    return failTaskCreation(400, 'Company code is missing. Please login again.');
  }
  const effortSize = normalizeEffortSize(req.body.effortSize) || null;

  if (branchId && !mongoose.Types.ObjectId.isValid(branchId)) {
    return failTaskCreation(400, 'Invalid branch selected');
  }

  let parsedUsers = isSelf ? [req.user._id.toString()] : [];
  if (!isSelf && assignedUsers && assignedUsers !== 'null') {
    parsedUsers = typeof assignedUsers === 'string' ? JSON.parse(assignedUsers) : assignedUsers;
  }
  parsedUsers = parsedUsers.map(userId => normalizeId(userId)).filter(Boolean);

  // Validate creator's Page Management scope for admin-task-create
  const pageScope = await getAdminTaskPageScope(req);
  if (!pageScope.hasAccess) {
    return failTaskCreation(403, 'You do not have permission to create tasks');
  }

  if (!isSelf && !pageScope.isOwner) {
    if (!pageScope.branchIds.includes('all')) {
      if (branchId && !pageScope.branchIds.map(String).includes(String(branchId))) {
        return failTaskCreation(403, 'Cannot create task for a branch outside your assigned scope');
      }
      if (!branchId && pageScope.branchIds.length === 1) {
        branchId = pageScope.branchIds[0];
      }
    }

    if (parsedUsers.length > 0) {
      const branchConditions = !pageScope.branchIds.includes('all') ? [
        { branch: { $in: pageScope.branchIds } },
        { branchId: { $in: pageScope.branchIds } },
        { assignedBranches: { $in: pageScope.branchIds } }
      ] : null;

      let deptConditions = null;
      if (!pageScope.departmentIds.includes('all')) {
        const validObjectIds = pageScope.departmentIds.filter(id => mongoose.Types.ObjectId.isValid(id));
        const deptDocs = await Department.find({
          _id: { $in: validObjectIds }
        }).select('_id name departmentName').lean();
        const names = deptDocs.map(d => d.name || d.departmentName).filter(Boolean);
        deptConditions = [
          { department: { $in: [...pageScope.departmentIds, ...names] } },
          { departmentId: { $in: pageScope.departmentIds } }
        ];
      }

      const userConditions = [
        { _id: { $in: parsedUsers } },
        ...(branchConditions ? [{ $or: branchConditions }] : []),
        ...(deptConditions ? [{ $or: deptConditions }] : [])
      ];

      const validUsers = await User.find({ $and: userConditions }).select('_id').lean();
      const validUserSet = new Set(validUsers.map(u => String(u._id)));
      const hasInvalidUser = parsedUsers.some(uId => !validUserSet.has(String(uId)));

      if (hasInvalidUser) {
        return failTaskCreation(403, 'Cannot assign task to users outside your assigned branch/department scope');
      }
    }
  }

  if (!isSelf && branchId && parsedUsers.length > 0) {
    const branchUsers = await User.find({
      companyCode,
      _id: { $in: parsedUsers },
      $or: [
        { branch: branchId },
        { assignedBranches: branchId }
      ]
    }).select('_id').lean();
    const allowedUserIds = new Set(branchUsers.map(user => normalizeId(user._id)));
    parsedUsers = parsedUsers.filter(userId => allowedUserIds.has(String(userId)));

    if (parsedUsers.length === 0) {
      return failTaskCreation(400, 'Select at least one user from the selected branch');
    }
  }

  const parsedGroups = !isSelf && assignedGroups && assignedGroups !== 'null' ?
    (typeof assignedGroups === 'string' ? JSON.parse(assignedGroups) : assignedGroups) : [];

  if (!isSelf && parsedUsers.length === 0 && (!Array.isArray(parsedGroups) || parsedGroups.length === 0)) {
    return failTaskCreation(400, 'Select at least one user or group to assign this task');
  }

  const files = (req.files?.files || []).map(f => ({ filename: f.filename, originalName: f.originalname, path: f.path, uploadedBy: req.user._id }));
  const voiceNote = req.files?.voiceNote?.[0] ? { filename: req.files.voiceNote[0].filename, originalName: req.files.voiceNote[0].originalname, path: req.files.voiceNote[0].path, uploadedBy: req.user._id } : null;

  if (!dueDateTime) {
    return failTaskCreation(400, 'Due date & time is required');
  }
  const parsedDue = new Date(dueDateTime);
  if (isNaN(parsedDue.getTime())) {
    return failTaskCreation(400, 'Invalid due date format');
  }

  const rawStatus = normalizeTaskStatus(status || 'pending');
  const validStatuses = ['pending', 'in-progress', 'completed', 'approved', 'rejected', 'onhold', 'reopen', 'cancelled', 'overdue'];
  const safeStatus = validStatuses.includes(rawStatus) ? rawStatus : 'pending';
  const statusByUser = parsedUsers.map(uid => ({ user: uid, status: safeStatus, updatedAt: new Date() }));
  const parsedCheckpoints = parseTaskCheckpoints(checkpoints);
  const reminderSettings = normalizeTaskReminderSettings(req.body);
  const recurringSettings = parseRecurringSettingsFromBody(req.body);
  const recurrenceError = validateRecurrenceSettings(recurringSettings, parsedDue);
  if (recurrenceError) return res.status(400).json({ success: false, error: recurrenceError, message: recurrenceError });

  const task = await Task.create({
    title,
    description,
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
    taskFor: isSelf ? 'self' : 'others',
    isRecurring: recurringSettings.isRecurring,
    repeatPattern: recurringSettings.repeatPattern,
    repeatDays: recurringSettings.repeatDays,
    recurringPattern: recurringSettings.repeatPattern,
    recurrenceEndDate: recurringSettings.recurrenceEndDate,
    recurrenceStoppedAt: null,
    nextRecurringDate: recurringSettings.isRecurring && parsedDue
      ? getNextRecurringDate(parsedDue, recurringSettings.repeatPattern, recurringSettings.repeatDays)
      : null,
    statusHistory: [{ status: safeStatus, changedBy: req.user._id, remarks: isSelf ? `Self task created with status: ${safeStatus}` : `Task assigned to others with status: ${safeStatus}` }]
  });

  await task.populate('assignedUsers', TASK_USER_POPULATE_FIELDS);
  await task.populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS);
  await task.populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);

  if (global.io) {
    if (isSelf) {
      const creatorId = String(req.user?._id || task.createdBy?._id || task.createdBy);
      if (creatorId) {
        global.io.to('user:' + creatorId).emit('task:new', task);
      }
    } else {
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
  }

  if (task.isRecurring) {
    try {
      await generateRecurringOccurrences(task);
    } catch (recErr) {
      console.error(`Failed to auto-generate recurring occurrences for task ${task._id}:`, recErr);
    }
  }

  await createActivityLog(req.user, isSelf ? 'self_task_created' : 'task_created_for_others', task._id, `Created task: ${title}`, null, task.toObject(), req);

  if (task.assignedUsers?.length > 0) {
    const taskId = task._id;
    const assignedUsers = task.assignedUsers.map(user => ({
      _id: user._id,
      name: user.name,
      email: user.email,
    }));
    const creatorId = req.user._id;
    const creatorName = req.user.name || 'Someone';
    const targetUsers = assignedUsers.map(u => u._id.toString()).filter(id => id !== creatorId.toString());

    enqueueBackgroundJob(async () => {
      await sendTaskCreationEmail({ ...task.toObject(), _id: taskId, assignedUsers }, assignedUsers);
      await notifyDirectUsers({
        userIds: targetUsers,
        targetPath: '/ciisUser/task-management',
        type: 'task_assigned',
        title: 'New Task Assigned',
        message: `${creatorName} assigned you task "${title}"`,
        data: { taskId, title, priority, dueDateTime: parsedDue },
        priority: priority || 'medium'
      });
    });
  }

  return res.status(201).json({ success: true, task, message: 'Task created successfully' });
};

exports.createTaskForSelf = (req, res) => handleTaskCreation(req, res, true);
exports.createTaskForOthers = (req, res) => handleTaskCreation(req, res, false);
exports.createTask = (req, res) => {
  const isSelf = !req.body.assignedUsers || JSON.parse(req.body.assignedUsers || '[]').length === 0;
  return handleTaskCreation(req, res, isSelf);
};

exports.updateTask = async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    if (isCompanyTaskWriteRequest(req) && !isCompanyTaskWrite(req, task)) {
      return res.status(403).json({ success: false, error: 'Task belongs to another company' });
    }
    const currentUserId = (req.user._id || req.user.id).toString();
    const isAssignedUser = (task.assignedUsers || []).some(u => String(u._id || u.id || u) === currentUserId);
    const isOnlyReminderUpdate = ['reminderSettings', 'reminderEnabled', 'reminderOptions', 'reminderTime', 'customTime']
      .some(field => Object.prototype.hasOwnProperty.call(req.body, field)) &&
      Object.keys(req.body).every(k => ['reminderSettings', 'reminderEnabled', 'reminderOptions', 'reminderTime', 'customTime'].includes(k));

    if (isOnlyReminderUpdate && (isAssignedUser || (task.createdBy && task.createdBy.toString() === currentUserId))) {
      task.reminderSettings = normalizeTaskReminderSettings(req.body);
      await task.save();
      return res.json({ success: true, message: 'Reminder settings updated successfully', task });
    }
    const allowCompanyAllEdit = await canManageTaskFromCompanyAll(req, task);
    if (task.createdBy.toString() !== req.user._id.toString() && !allowCompanyAllEdit) return res.status(403).json({ success: false, error: 'Not authorized' });

    if (req.body.status && req.body.status !== 'null' && !isOverdueStatus(req.body.status) &&
      (isOverdueStatus(task.overallStatus) ||
        isTaskOverdueForStatus(task.dueDateTime || task.dueDate, task.overallStatus, task)) &&
      !isCompanyTaskWrite(req, task)) {
      return res.status(409).json({ success: false, error: OVERDUE_STATUS_MESSAGE });
    }

    if (req.body.status && req.body.status !== 'null' && !isCompanyTaskWrite(req, task) && !(await ensureTaskStatusAttendance(req, res))) {
      return;
    }

    const hasStatusChangedFromPending = task.overallStatus !== 'pending' || task.statusByUser.some(s => s.status !== 'pending');
    if (hasStatusChangedFromPending && !allowCompanyAllEdit) {
      return res.status(400).json({ success: false, error: 'Task cannot be edited after its status has changed from pending' });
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

    if (req.body.assignedUsers) {
      task.assignedUsers = typeof req.body.assignedUsers === 'string' ? JSON.parse(req.body.assignedUsers) : req.body.assignedUsers;
      const parsedUpdateUsers = (typeof req.body.assignedUsers === 'string' ? JSON.parse(req.body.assignedUsers) : req.body.assignedUsers)
        .map(u => normalizeId(u))
        .filter(Boolean);

      const pageScope = await getAdminTaskPageScope(req);
      if (!pageScope.isOwner && (!pageScope.branchIds.includes('all') || !pageScope.departmentIds.includes('all'))) {
        const branchConditions = !pageScope.branchIds.includes('all') ? [
          { branch: { $in: pageScope.branchIds } },
          { branchId: { $in: pageScope.branchIds } },
          { assignedBranches: { $in: pageScope.branchIds } }
        ] : null;

        let deptConditions = null;
        if (!pageScope.departmentIds.includes('all')) {
          const validObjectIds = pageScope.departmentIds.filter(id => mongoose.Types.ObjectId.isValid(id));
          const deptDocs = await Department.find({
            _id: { $in: validObjectIds }
          }).select('_id name departmentName').lean();
          const names = deptDocs.map(d => d.name || d.departmentName).filter(Boolean);
          deptConditions = [
            { department: { $in: [...pageScope.departmentIds, ...names] } },
            { departmentId: { $in: pageScope.departmentIds } }
          ];
        }

        const userConditions = [
          { _id: { $in: parsedUpdateUsers } },
          ...(branchConditions ? [{ $or: branchConditions }] : []),
          ...(deptConditions ? [{ $or: deptConditions }] : [])
        ];

        const validUsers = await User.find({ $and: userConditions }).select('_id').lean();
        const validUserSet = new Set(validUsers.map(u => String(u._id)));
        const hasInvalidUser = parsedUpdateUsers.some(uId => !validUserSet.has(String(uId)));

        if (hasInvalidUser) {
          return res.status(403).json({
            success: false,
            error: 'Cannot assign task to users outside your assigned branch/department scope'
          });
        }
      }

      task.assignedUsers = parsedUpdateUsers;
      task.statusByUser = task.assignedUsers.map(uid => ({ user: uid, status: 'pending' }));
    }
    if (req.body.checkpoints !== undefined) {
      task.checkpoints = preserveCheckpointProgress(task.checkpoints, parseTaskCheckpoints(req.body.checkpoints, true));
    }
    if (
      req.body.reminderSettings !== undefined ||
      req.body.reminderEnabled !== undefined ||
      req.body.reminderOptions !== undefined
    ) {
      task.reminderSettings = normalizeTaskReminderSettings(req.body);
    }
    if (req.body.status !== undefined && req.body.status !== 'null') {
      task.overallStatus = req.body.status;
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

    const editorName = req.user?.name || req.user?.username || 'Team Member';
    task.lastEditedBy = req.user?._id || null;
    task.lastEditedByName = editorName;
    task.lastEditedAt = new Date();
    task.lastEditChanges = 'Updated task details';
    await task.save();

    await createActivityLog(req.user, 'task_updated', task._id, `Updated task details by ${editorName}`, oldTask, task.toObject(), req);

    await task.populate('assignedUsers', TASK_USER_POPULATE_FIELDS);
    await task.populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS);
    await task.populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);

    res.json({ success: true, message: 'Task updated successfully', task });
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

exports.stopRecurringTask = async (req, res) => {
  try {
    const { taskId } = req.params;
    const requestedTask = await Task.findById(taskId);
    if (!requestedTask) return res.status(404).json({ success: false, error: 'Task not found' });

    const sourceTask = requestedTask.recurrenceSourceId
      ? await Task.findById(requestedTask.recurrenceSourceId)
      : null;
    const taskToStop = sourceTask || requestedTask;

    const allowCompanyAllEdit = await canManageTaskFromCompanyAll(req, taskToStop);
    if (taskToStop.createdBy.toString() !== req.user._id.toString() && !allowCompanyAllEdit) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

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

exports.updateStatus = async (req, res) => {
  try {
    const { taskId } = req.params;
    const { status, remarks } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    if (isCompanyTaskWriteRequest(req) && !isCompanyTaskWrite(req, task)) {
      return res.status(403).json({ success: false, error: 'Task belongs to another company' });
    }
    const currentUserId = (req.user._id || req.user.id).toString();
    const isCreator = task.createdBy.toString() === currentUserId;
    const isAssigned = task.assignedUsers.some(uid => uid.toString() === currentUserId);


    const userGroups = await Group.find({ members: req.user._id, isActive: true }).select('_id').lean();
    const groupIds = userGroups.map(g => g._id.toString());
    const isGroupAssigned = task.assignedGroups?.some(gid => groupIds.includes(gid.toString()));


    const allowCompanyAllEdit = await canManageTaskFromCompanyAll(req, task);

    // Being in the same company is not, by itself, authority to update a
    // colleague's task. Company-wide changes require the explicit page
    // permission verified by canManageTaskFromCompanyAll.
    if (!isCreator && !isAssigned && !isGroupAssigned && !allowCompanyAllEdit) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const oldStatusEntry = task.statusByUser.find(s => s.user?.toString() === currentUserId);
    const oldStatus = oldStatusEntry?.status || task.overallStatus || 'pending';
    const normalizedStatus = normalizeTaskStatus(status);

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

    if (task.taskFor === 'self') {
      const targetUserId = task.createdBy.toString();
      updateUserStatusInList(targetUserId, status, remarks);
      task.overallStatus = status;
      if (isOnHoldStatus(oldStatus) && normalizedStatus === 'in-progress') {
        task.onHoldReleasedAt = new Date();
      } else if (normalizedStatus === 'onhold') {
        task.onHoldReleasedAt = null;
      }
      if (status === 'completed') {
        task.completionDate = new Date();
      } else {
        task.completionDate = null;
      }
    } else {
      const isUpdaterAssignee = !isCompanyTaskWrite(req, task) && (isAssigned || isGroupAssigned);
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
          console.error('❌ Background task status post-processing failed:', asyncErr);
        }
      });
    } else {
      void (async () => {
        try {
          await runStatusPostProcessing();
        } catch (asyncErr) {
          console.error('❌ Background task status post-processing failed:', asyncErr);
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

      await sharp(req.file.buffer).resize(1200, 1200, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(savePath);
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

exports.getNotifications = async (req, res) => {
  try {
    // Notification has no `user` field, so the old { $or: [recipient, user] } could not use an index and
    // scanned the whole collection. The list was also unbounded (thousands of rows for active users);
    // the task pages only show it in a drawer, and unreadCount is computed separately.
    const ownerFilter = { recipient: req.user._id };
    const filter = { ...ownerFilter };
    if (req.query.unreadOnly === 'true') filter.isRead = false;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);

    const [notifications, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
      Notification.countDocuments({ ...ownerFilter, isRead: false }),
    ]);
    res.json({ success: true, notifications, unreadCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.markNotificationAsRead = async (req, res) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.notificationId, recipient: req.user._id },
      { isRead: true, readAt: new Date() },
      { new: true }
    );
    res.json({ success: true, notification });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.markAllNotificationsAsRead = async (req, res) => {
  try {
    await Notification.updateMany(
      { recipient: req.user._id, isRead: false },
      { isRead: true, readAt: new Date() }
    );
    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getTaskActivityLogs = async (req, res) => {
  try {
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 100, maxLimit: 200 });
    const taskId = req.params.taskId;
    const filter = { task: taskId };

    const [dbLogs, task] = await Promise.all([
      ActivityLog.find(filter)
        .select('user userName action description oldValues newValues createdAt')
        .populate('user', 'name role email')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      Task.findById(taskId)
        .select('title taskFor isSelfTask createdAt updatedAt completionDate overallStatus statusHistory statusByUser createdBy assignedUsers companyCode')
        .populate('createdBy', 'name email role')
        .populate('statusHistory.changedBy', 'name email role')
        .lean()
    ]);

    const combinedMap = new Map();
    const requesterCode = normalizeCompanyCodeStrict(req.user.companyCode || req.user.company?.companyCode);
    const taskCompanyCode = normalizeCompanyCodeStrict(task?.companyCode);
    if (task && requesterCode && requesterCode === taskCompanyCode && !isClientLogin(req.user)) {
      const selfTask = task.taskFor === 'self' || task.isSelfTask;
      const workers = selfTask
        ? [{ user: task.createdBy, status: task.overallStatus }]
        : (task.statusByUser || []).map(entry => ({ user: entry.user, status: entry.status, startedAt: entry.updatedAt }));
      if (!workers.length && task.assignedUsers?.length === 1) workers.push({ user: task.assignedUsers[0] });
      const breaks = await getTaskBreakActivity({ task, workers, companyCode: taskCompanyCode, individual: !selfTask });
      for (const log of breaks) combinedMap.set(log._id, log);
    }

    // 1. Add all explicit ActivityLog records
    if (Array.isArray(dbLogs)) {
      dbLogs.forEach((log) => {
        const timeKey = log.createdAt ? new Date(log.createdAt).getTime() : 0;
        const key = `${log.action || 'log'}_${timeKey}_${String(log._id || '')}`;
        combinedMap.set(key, {
          _id: log._id,
          action: log.action || 'activity_logged',
          user: log.user,
          userName: log.user?.name || log.userName || 'User',
          description: log.description || log.text || 'Activity logged',
          oldValues: log.oldValues,
          newValues: log.newValues,
          createdAt: log.createdAt || new Date()
        });
      });
    }

    // 2. If task was not in Task model, check Project model for project tasks
    if (!task) {
      try {
        const { Project: ProjectModel } = require('../models/Project');
        const projectDoc = await ProjectModel.findOne(
          { "tasks._id": taskId },
          { "tasks.$": 1, projectName: 1, createdBy: 1, users: 1 }
        ).lean();
        if (projectDoc && projectDoc.tasks?.[0]) {
          const pTask = projectDoc.tasks[0];
          (pTask.activityLogs || []).forEach((log, idx) => {
            const lDate = log.performedAt || log.createdAt || new Date();
            const lTime = new Date(lDate).getTime();
            const key = `p_${lTime}_${idx}`;
            combinedMap.set(key, {
              _id: log._id || key,
              action: log.type || 'activity_logged',
              user: log.performedBy,
              userName: 'User',
              description: log.description || log.remark || 'Activity logged',
              oldValues: log.oldValue ? { status: log.oldValue } : undefined,
              newValues: log.newValue ? { status: log.newValue } : undefined,
              status: log.newValue || log.status,
              createdAt: lDate,
              performedAt: lDate
            });
          });
        }
      } catch (err) {
        console.error("Error looking up project task activity logs:", err.message);
      }
    }

    // 2. Add status history records from the task if any are missing
    if (task && Array.isArray(task.statusHistory)) {
      task.statusHistory.forEach((sh, idx) => {
        const shDate = sh.changedAt || (idx === 0 ? task.createdAt : task.updatedAt) || new Date();
        const shTime = new Date(shDate).getTime();
        // Check if there's already an activity log within 2 seconds with similar status
        const exists = Array.from(combinedMap.values()).some((l) => {
          const lTime = new Date(l.createdAt).getTime();
          return Math.abs(lTime - shTime) < 3000 && String(l.action).includes('status');
        });

        if (!exists) {
          const key = `sh_${shTime}_${idx}`;
          combinedMap.set(key, {
            _id: `sh_${sh._id || idx}`,
            action: 'status_updated',
            user: sh.changedBy || task.createdBy,
            userName: sh.changedBy?.name || task.createdBy?.name || 'User',
            description: sh.remarks || `Status updated to ${sh.status}`,
            status: sh.status,
            createdAt: shDate
          });
        }
      });
    }

    // 3. Ensure initial "Task Created" event is always present
    if (task && task.createdAt) {
      const createTime = new Date(task.createdAt).getTime();
      const hasCreateLog = Array.from(combinedMap.values()).some((l) => {
        const lTime = new Date(l.createdAt).getTime();
        return Math.abs(lTime - createTime) < 5000 && (String(l.action).includes('create') || String(l.description).toLowerCase().includes('task created'));
      });

      if (!hasCreateLog) {
        const isSelf = task.taskFor === 'self' || task.isSelfTask;
        const key = `create_${createTime}`;
        combinedMap.set(key, {
          _id: `create_${task._id}`,
          action: isSelf ? 'self_task_created' : 'task_created',
          user: task.createdBy,
          userName: task.createdBy?.name || 'User',
          description: `Task created: ${task.title || 'Task'}`,
          status: 'pending',
          createdAt: task.createdAt
        });
      }
    }

    // 4. Sort all combined logs chronologically descending
    const allLogs = Array.from(combinedMap.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );

    const paginatedLogs = allLogs.slice(skip, skip + limit);
    const total = allLogs.length;

    res.json({
      success: true,
      logs: paginatedLogs,
      count: paginatedLogs.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total })
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getUserActivityTimeline = async (req, res) => {
  try {
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 50, maxLimit: 100 });
    const targetUser = await loadTargetUserInRequestCompany(req.params.userId, req, '_id company companyCode');
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found in this company' });
    }
    const filter = { user: req.params.userId };
    const [logs, total] = await Promise.all([
      ActivityLog.find(filter)
        .populate('task', 'title')
        .populate('user', 'name role email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ActivityLog.countDocuments(filter)
    ]);
    res.json({ success: true, logs, count: logs.length, total, pagination: buildPaginationMeta({ page, limit, total }) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAssignableUsers = async (req, res) => {
  try {
    const companyId = req.user.company?._id || req.user.company || req.user.companyId;
    const companyCode = req.user.companyCode || req.user.company?.companyCode;
    const userCompanyFilters = [];
    if (companyId) userCompanyFilters.push({ company: companyId });
    if (companyCode) userCompanyFilters.push({ companyCode });
    const userCompanyQuery = userCompanyFilters.length > 1 ? { $or: userCompanyFilters } : userCompanyFilters[0] || {};

    const users = await User.find({ isActive: true, _id: { $ne: req.user._id }, ...userCompanyQuery })
      .select('_id name email role jobRole companyRole profileImage avatar department departmentName branch branchName assignedBranches company companyCode')
      .populate('branch', 'name branchCode')
      .populate('assignedBranches', 'name branchCode')
      .lean();
    const companyUserIds = users.map(user => user._id);
    const groupCompanyFilters = [];
    if (companyId) groupCompanyFilters.push({ company: companyId });
    if (companyCode) groupCompanyFilters.push({ companyCode });
    if (companyUserIds.length) {
      groupCompanyFilters.push({
        company: { $exists: false },
        companyCode: { $exists: false },
        $or: [
          { createdBy: { $in: companyUserIds } },
          { members: { $in: companyUserIds } },
        ],
      });
    }
    const groupCompanyQuery = groupCompanyFilters.length ? { $or: groupCompanyFilters } : {};

    const groups = await Group.find({ isActive: true, ...groupCompanyQuery })
      .populate('members', 'name role email jobRole companyRole profileImage avatar department departmentName branch branchName company companyCode')
      .select('name description members company companyCode')
      .lean();
    res.json({ success: true, users, groups });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getTaskStatusCounts = async (req, res) => {
  try {
    const [personal, assigned, project] = await Promise.all([
      fetchPersonalTaskList(req),
      fetchAssignedToMeTaskList(req),
      fetchAssignedProjectTaskList(req)
    ]);
    const list = applyCleanListFilters([...personal, ...assigned, ...project], req);
    res.json({ success: true, statistics: calculateUnifiedTaskStats(list) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getUserDetailedAnalytics = async (req, res) => {
  try {
    const { userId } = req.params;
    const { period = 'all' } = req.query;
    const dateRange = getCleanTaskDateRange({ period });

    const targetUser = await User.findById(userId).select('name email role employeeType joiningDate').lean();
    if (!targetUser) return res.status(404).json({ success: false, error: 'User not found' });

    const groups = await Group.find({ members: userId, isActive: true }).select('_id').lean();
    const groupIds = groups.map(g => g._id);

    const filter = {
      isActive: true,
      companyCode: req.user.companyCode,
      $or: [{ assignedUsers: userId }, { assignedGroups: { $in: groupIds } }, { createdBy: userId }]
    };
    if (dateRange) filter.createdAt = dateRange;

    const tasks = await Task.find(filter)
      .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .sort({ createdAt: -1 })
      .lean();

    const recentTasks = tasks.slice(0, 10).map(t => ({
      _id: t._id,
      title: t.title,
      type: t.createdBy?._id.toString() === userId ? 'created' : 'assigned',
      status: t.statusByUser?.find(s => s.user?.toString() === userId)?.status || 'pending',
      priority: t.priority,
      dueDate: t.dueDateTime,
      createdAt: t.createdAt
    }));

    res.json({
      success: true,
      userAnalytics: {
        userInfo: targetUser,
        summary: {
          totalInvolved: tasks.length,
          assigned: tasks.filter(t => t.assignedUsers?.some(u => u._id.toString() === userId)).length,
          created: tasks.filter(t => t.createdBy?._id.toString() === userId).length,
          groupTasks: tasks.filter(t => t.assignedGroups?.length > 0).length
        },
        statusAnalysis: calculateUnifiedTaskStats(tasks, userId),
        recentTasks
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

const queryAllUserTasks = async (userId, req, queryOptions = {}) => {
  const companyCode = getRequestCompanyCode(req);
  const requestCompanyId = getRequestCompanyId(req);
  const taskManagementScope = queryOptions.scope === 'task-management';
  const ownTaskManagementScope = taskManagementScope && String(req.user._id || req.user.id) === String(userId);
  const groupScopeClauses = [];
  if (!ownTaskManagementScope && requestCompanyId) groupScopeClauses.push({ $or: [{ company: requestCompanyId }, { company: { $exists: false } }] });
  if (!ownTaskManagementScope && companyCode) groupScopeClauses.push({ $or: [{ companyCode: buildExactCompanyCodeFilter(companyCode) }, { companyCode: { $exists: false } }] });
  const companyFilter = ownTaskManagementScope
    ? getTaskManagementCompanyFilter(companyCode)
    : buildExactCompanyCodeFilter(companyCode);
  const [targetUser, groups, companyClients] = await Promise.all([
    loadTargetUserInRequestCompany(userId, req, 'name email company companyCode'),
    Group.find({
      members: userId,
      isActive: true,
      ...(groupScopeClauses.length ? { $and: groupScopeClauses } : {})
    }).select('_id').lean(),
    companyCode ? Client.find({ companyCode: companyFilter }).select('_id').lean() : []
  ]);
  if (!targetUser) return [];
  const groupIds = groups.map(g => g._id);

  const companyClientIds = companyClients.map(client => client._id);
  // Task Management filters the merged list by report date, including active
  // tasks with no due date. Its results cannot be prefiltered by stored dates.
  const range = taskManagementScope ? null : getCleanTaskDateRange({
    period: queryOptions.fromDate || queryOptions.toDate ? 'all' : queryOptions.period,
    fromDate: queryOptions.fromDate,
    toDate: queryOptions.toDate
  });
  const priority = queryOptions.priority && queryOptions.priority !== 'all'
    ? String(queryOptions.priority).toLowerCase()
    : '';
  const search = String(queryOptions.search || '').trim();
  const todayRange = getIndiaDayRange(new Date());
  const rangeIncludesToday = Boolean(range && (!range.$lte || (todayRange && range.$lte >= todayRange.start)));
  const dateOr = range ? [
    { dueDateTime: range },
    { dueDate: range },
    { completionDate: range },
    { completedAt: range },
    { inProgressSince: range },
    { 'statusHistory.changedAt': range },
    ...(rangeIncludesToday ? [
      { overallStatus: { $in: ['in-progress', 'in progress', 'inprogress'] } },
      { statusByUser: { $elemMatch: { user: userId, status: { $in: ['in-progress', 'in progress', 'inprogress'] } } } }
    ] : [])
  ] : null;

  const assignedOnly = String(queryOptions.scope || '').trim().toLowerCase() === 'assigned';
  const assignmentCriteria = [{ assignedUsers: userId }, { assignedGroups: { $in: groupIds } }];
  if (!assignedOnly) assignmentCriteria.push({ createdBy: userId });
  const personalQuery = {
    isActive: true,
    companyCode: companyFilter,
    $or: taskManagementScope
      ? [getPersonalTaskCriteria(userId), getAssignedTaskCriteria(userId, groupIds)]
      : assignmentCriteria
  };
  if (dateOr) personalQuery.$and = [{ $or: dateOr }];
  if (priority) personalQuery.priority = new RegExp(`^${priority}$`, 'i');
  if (search) {
    personalQuery.$and = [
      ...(personalQuery.$and || []),
      { $or: [{ title: new RegExp(search, 'i') }, { description: new RegExp(search, 'i') }] }
    ];
  }

  const clientQuery = taskManagementScope ? {
    clientId: { $in: companyClientIds },
    $or: getClientTaskAssigneeCriteria(ownTaskManagementScope ? req.user : targetUser)
  } : {
    ...(companyCode ? {
      $and: [{
        $or: [
          { companyCode: companyFilter },
          ...(companyClientIds.length ? [{ clientId: { $in: companyClientIds } }] : [])
        ]
      }]
    } : {}),
    $or: [
      { assigneeId: userId },
      { assignee: userId.toString() },
      ...buildAssigneeNameConditions([targetUser?.name, targetUser?.email])
    ].filter(condition => Object.values(condition)[0])
  };
  if (range) {
    clientQuery.$and = [
      ...(clientQuery.$and || []),
      {
        $or: [
          { dueDate: range },
          { dueDateTime: range },
          { completionDate: range },
          { completedAt: range },
          { inProgressSince: range },
          { 'activityLogs.performedAt': range },
          ...(rangeIncludesToday ? [
            { status: { $in: ['in-progress', 'in progress', 'inprogress'] }, completed: { $ne: true } }
          ] : [])
        ]
      }
    ];
  }
  if (priority) clientQuery.priority = new RegExp(`^${priority}$`, 'i');
  if (search) {
    clientQuery.$and = [
      ...(clientQuery.$and || []),
      { $or: [{ name: new RegExp(search, 'i') }, { description: new RegExp(search, 'i') }] }
    ];
  }

  const projectTaskElemMatch = {
    $and: [taskManagementScope
      ? { assignedTo: userId }
      : { $or: [{ assignedTo: userId }, { assignedUsers: userId }] }]
  };
  if (range) {
    projectTaskElemMatch.$and.push({
      $or: [
        { dueDate: range },
        { dueDateTime: range },
        { completionDate: range },
        { completedAt: range },
        { inProgressSince: range },
        { 'activityLogs.performedAt': range },
        ...(rangeIncludesToday ? [
          { status: { $in: ['in-progress', 'in progress', 'inprogress'] } }
        ] : []),
        {
          status: { $in: ['pending', 'in-progress', 'inprogress', 'onhold', 'on-hold', 'reopen'] },
          $or: [{ dueDate: { $exists: false } }, { dueDate: null }]
        }
      ]
    });
  }
  if (priority) projectTaskElemMatch.priority = new RegExp(`^${priority}$`, 'i');

  const projectQuery = {
    tasks: { $elemMatch: projectTaskElemMatch },
    ...(!ownTaskManagementScope && (requestCompanyId || companyCode) ? {
      $or: [
        ...(requestCompanyId ? [{ company: requestCompanyId }] : []),
        ...(companyCode ? [{ companyCode: companyFilter }] : []),
        { users: userId }
      ]
    } : {})
  };

  const performanceOnly = queryOptions.performanceOnly === 'true';
  const personalTasksQuery = Task.find(personalQuery)
      .select('title description dueDate dueDateTime priority priorityDays checkpoints reminderSettings overallStatus statusByUser statusHistory completionDate assignedUsers assignedGroups createdBy companyCode taskFor onHoldReleasedAt createdAt updatedAt remarks lastEditedBy lastEditedByName lastEditedAt lastEditChanges')
      .sort({ createdAt: -1 });
  const clientTasksQuery = ClientTask.find(clientQuery)
      .select('name description dueDate priority status completed completedAt checkpoints reminderSettings service timeSpent inProgressSince activityLogs clientId createdAt updatedAt assignee assigneeId remarks lastEditedBy lastEditedByName lastEditedAt lastEditChanges')
      .populate('clientId', 'client name email company phone companyCode')
      .sort({ createdAt: -1 });
  const projectTasksQuery = Project.find(projectQuery)
      .select('projectName description createdBy tasks company companyCode createdAt updatedAt');
  if (!performanceOnly) {
    personalTasksQuery.populate('assignedUsers', TASK_USER_POPULATE_FIELDS).populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS).populate('createdBy', TASK_CREATOR_POPULATE_FIELDS);
    personalTasksQuery.populate('statusHistory.changedBy', TASK_USER_POPULATE_FIELDS).populate('remarks.user', TASK_USER_POPULATE_FIELDS);
    clientTasksQuery.populate('assigneeId', TASK_USER_POPULATE_FIELDS).populate('activityLogs.user', TASK_USER_POPULATE_FIELDS).populate('remarks.user', TASK_USER_POPULATE_FIELDS);
    projectTasksQuery.populate('createdBy', TASK_CREATOR_POPULATE_FIELDS).populate('tasks.assignedTo', TASK_USER_POPULATE_FIELDS).populate('tasks.assignedUsers', TASK_USER_POPULATE_FIELDS).populate('tasks.createdBy', TASK_CREATOR_POPULATE_FIELDS).populate('tasks.activityLogs.performedBy', TASK_USER_POPULATE_FIELDS);
  }
  const [personalTasks, clientTasks, projectTasks] = await Promise.all([
    personalTasksQuery.lean(), clientTasksQuery.lean(), projectTasksQuery.lean()
  ]);

  const personalFormatted = personalTasks.map(t => {
    const createdById = (t.createdBy?._id || t.createdBy)?.toString();
    const taskSource = createdById === userId.toString() ? 'self' : 'assigned';
    const userStatuses = t.statusByUser || [];
    const matchesUser = item => String(item.user?._id || item.user) === String(userId);
    const userEntry = taskManagementScope
      ? (taskSource === 'self' ? null : userStatuses.findLast(matchesUser))
      : userStatuses.find(matchesUser);
    const userStatus = normalizeTaskStatus(
      userEntry?.status || t.overallStatus || 'pending'
    );
    const displayStatus = userStatus;

    return {
      ...t,
      title: t.title || 'Untitled Task',
      description: t.description || '',
      dueDate: t.dueDateTime || t.dueDate,
      dueDateTime: t.dueDateTime || t.dueDate,
      priority: String(t.priority || 'Medium').toLowerCase(),
      status: displayStatus,
      userStatus,
      completedAt: t.completionDate || null,
      source: taskSource,
      taskSource,
      __taskSource: taskSource,
      remarks: Array.isArray(t.remarks) ? t.remarks : [],
      reminderSettings: t.reminderSettings,
      lastEditedBy: t.lastEditedBy || null,
      lastEditedByName: t.lastEditedByName || '',
      lastEditedAt: t.lastEditedAt || null,
      lastEditChanges: t.lastEditChanges || ''
    };
  });

  const clientFormatted = clientTasks.map(t => {
    const clientStatus = t.completed ? 'completed' : normalizeTaskStatus(t.status || 'pending');
    const displayStatus = clientStatus;

    return {
      _id: t._id,
      title: t.name || 'Untitled Task',
      description: t.description || t.name || '',
      dueDate: t.dueDate,
      dueDateTime: t.dueDate,
      completed: t.completed,
      completedAt: t.completedAt || null,
      checkpoints: t.checkpoints || [],
      reminderSettings: t.reminderSettings,
      priority: String(t.priority || 'Medium').toLowerCase(),
      status: displayStatus,
      userStatus: clientStatus,
      clientName: t.clientId?.client || t.clientId?.name || 'Unknown Client',
      createdAt: t.createdAt,
      service: t.service || '',
      assignee: t.assignee || '',
      assigneeId: t.assigneeId,
      assigneeName: t.assigneeId?.name || t.assignee || 'Unassigned',
      timeSpent: t.timeSpent || 0,
      inProgressSince: t.inProgressSince || null,
      activityLogs: Array.isArray(t.activityLogs) ? t.activityLogs : [],
      remarks: Array.isArray(t.remarks) ? t.remarks : [],
      lastEditedBy: t.lastEditedBy || null,
      lastEditedByName: t.lastEditedByName || '',
      lastEditedAt: t.lastEditedAt || null,
      lastEditChanges: t.lastEditChanges || '',
      source: 'client',
      taskSource: 'client',
      __taskSource: 'client'
    };
  });

  const projectFormatted = [];
  projectTasks.forEach(project => {
    (project.tasks || []).forEach(task => {
      const assignedTo = task.assignedTo?._id || task.assignedTo;
      const targetUserId = userId.toString();
      const isAssignedToUser = assignedTo?.toString() === targetUserId
        || (!taskManagementScope && (task.assignedUsers || []).some(user => String(user?._id || user) === targetUserId));
      if (!isAssignedToUser) return;

      const projectStatus = normalizeProjectTaskStatus(task.status);
      const displayStatus = projectStatus;
      const assignedBy = getProjectTaskAssignedBy(task, project);

      let projectTrackedSeconds = Number(task.timeSpent || task.workTime?.seconds || task.timeTracking?.totalSeconds || 0);
      if (projectTrackedSeconds === 0 && (projectStatus === 'completed' || task.completionDate || task.completedAt)) {
        const compDate = task.completionDate ? new Date(task.completionDate) : (task.completedAt ? new Date(task.completedAt) : null);
        if (compDate && !isNaN(compDate.getTime())) {
          const logs = Array.isArray(task.activityLogs) ? task.activityLogs : [];
          const startLog = logs.find(l => {
            const desc = String(l.description || l.details || l.remark || l.remarks || '').toLowerCase();
            return desc.includes('start') || desc.includes('working') || desc.includes('progress');
          });
          const startDate = (startLog ? new Date(startLog.performedAt || startLog.createdAt || 0) : null) || (task.createdAt ? new Date(task.createdAt) : null);
          if (startDate && !isNaN(startDate.getTime()) && compDate.getTime() > startDate.getTime()) {
            projectTrackedSeconds = Math.max(0, Math.floor((compDate.getTime() - startDate.getTime()) / 1000));
          }
        }
      }

      projectFormatted.push({
        _id: task._id,
        projectId: project._id,
        timeSpent: projectTrackedSeconds,
        workTime: {
          seconds: projectTrackedSeconds,
          label: `${Math.floor(projectTrackedSeconds / 3600)}h ${Math.floor((projectTrackedSeconds % 3600) / 60)}m`
        },
        timeTracking: { totalSeconds: projectTrackedSeconds },
        title: task.title || 'Untitled Project Task',
        description: task.description || project.description || '',
        dueDate: task.dueDate,
        dueDateTime: task.dueDate,
        priority: String(task.priority || 'medium').toLowerCase(),
        status: displayStatus,
        userStatus: projectStatus,
        completionDate: task.completionDate || null,
        completedAt: task.completedAt || task.completionDate || (task.activityLogs
          ?.filter(log => normalizeTaskStatus(log?.newValue || log?.newValues?.status || log?.status) === 'completed')
          ?.sort((a, b) => new Date(b?.performedAt || b?.createdAt || 0) - new Date(a?.performedAt || a?.createdAt || 0))?.[0]?.performedAt || null),
        projectName: project.projectName,
        projectTaskId: task._id,
        createdBy: assignedBy,
        assignedTo: task.assignedTo,
        assignedBy,
        assignedByName: assignedBy?.name || assignedBy?.email || 'Unknown',
        assignedToName: task.assignedTo?.name || 'Unknown',
        assignedToEmail: task.assignedTo?.email || '',
        checkpoints: task.checkpoints || [],
        reminderSettings: task.reminderSettings,
        files: task.pdfFile?.path ? [{
          filename: task.pdfFile.filename,
          originalName: task.pdfFile.filename,
          path: task.pdfFile.path
        }] : [],
        remarks: task.remarks || [],
        activityLogs: task.activityLogs || [],
        createdAt: task.createdAt || project.createdAt,
        updatedAt: task.updatedAt || project.updatedAt,
        lastActivityAt: task.updatedAt || task.createdAt || project.updatedAt || project.createdAt,
        source: 'project',
        taskSource: 'project',
        __taskSource: 'project'
      });
    });
  });

  return [...personalFormatted, ...clientFormatted, ...projectFormatted];
};

const getTaskFilterType = (task) => {
  const source = String(task?.__taskSource || task?.taskSource || task?.source || '').toLowerCase();
  if (source === 'self' || source === 'personal') return 'personal';
  if (source === 'project') return 'project';
  if (source === 'client') return 'client';
  return 'work';
};

const getTaskProjectName = (task) => String(task?.projectName || task?.project?.name || task?.project?.title || task?.project || '').trim();

const getTaskClientName = (task) => String(task?.clientName || task?.client?.name || task?.client?.companyName || task?.clientId?.client || task?.clientId?.name || task?.clientId?.company || '').trim();

const filterUserTasks = (tasks, query) => {
  const { period, search, status, priority, taskType, project, client } = query;
  const fromDate = query.fromDate || query.startDate;
  const toDate = query.toDate || query.endDate;
  const taskManagementScope = query.scope === 'task-management';
  const resolveRange = taskManagementScope ? getTaskManagementDateRange : getCleanTaskDateRange;
  const range = resolveRange({ period: fromDate || toDate ? 'all' : period, fromDate, toDate });
  const scopedStatuses = taskManagementScope && status && status !== 'all'
    ? new Set(String(status).split(',').map(normalizeTaskStatus))
    : null;

  return tasks.filter(t => {

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const textToSearch = [
        t.title,
        t.description,
        t.clientName,
        t.projectName,
        t._id?.toString()
      ].map(v => String(v || '').toLowerCase()).join(' ');

      if (!textToSearch.includes(q)) return false;
    }


    if (status && status !== 'all') {
      const queryStatus = normalizeTaskStatus(status);
      if (scopedStatuses) {
        if (!scopedStatuses.has(getCleanTaskStatus(t))) return false;
      } else if (getCleanTaskStatus(t) !== queryStatus) return false;
    }


    if (priority && priority !== 'all') {
      if (t.priority !== priority.toLowerCase()) return false;
    }

    if (project && project !== 'all') {
      if (getTaskProjectName(t) !== String(project).trim()) return false;
    }

    if (client && client !== 'all') {
      if (getTaskClientName(t) !== String(client).trim()) return false;
    }

    if (taskType && taskType !== 'all') {
      const requestedType = String(taskType).toLowerCase().trim();
      const actualType = getTaskFilterType(t);
      if (requestedType === 'personal' && actualType !== 'personal') return false;
      if (requestedType === 'project' && actualType !== 'project') return false;
      if (requestedType === 'client' && actualType !== 'client') return false;
      if (requestedType === 'work' && actualType === 'personal') return false;
    }


    if (range) {
      const field = String(query.dateField || '').trim().toLowerCase();
      if (field === 'createdat' || field === 'createddate') {
        const d = t.createdAt ? new Date(t.createdAt) : null;
        if (!d || isNaN(d.getTime())) return false;
        if (range.$gte && d < range.$gte) return false;
        if (range.$lte && d > range.$lte) return false;
        return true;
      }
      if (field === 'duedate' || field === 'duedatetime') {
        const d = (t.dueDateTime || t.dueDate) ? new Date(t.dueDateTime || t.dueDate) : null;
        if (!d || isNaN(d.getTime())) return false;
        if (range.$gte && d < range.$gte) return false;
        if (range.$lte && d > range.$lte) return false;
        return true;
      }
      if (field === 'completedat' || field === 'completiondate') {
        const d = (t.completionDate || t.completedAt) ? new Date(t.completionDate || t.completedAt) : null;
        if (!d || isNaN(d.getTime())) return false;
        if (range.$gte && d < range.$gte) return false;
        if (range.$lte && d > range.$lte) return false;
        return true;
      }

      const reportDate = getTaskReportDate(t);
      const reportDateValue = reportDate ? new Date(reportDate) : null;
      const hasMatchingDate = reportDateValue && !isNaN(reportDateValue.getTime()) &&
        (!range.$gte || reportDateValue >= range.$gte) &&
        (!range.$lte || reportDateValue <= range.$lte);

      if (!hasMatchingDate) {
        return false;
      }
    }

    return true;
  });
};

exports.getUserTaskStats = async (req, res) => {
  try {
    const { userId } = req.params;
    const targetUser = await loadTargetUserInRequestCompany(userId, req, '_id company companyCode');
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found in this company' });
    }
    const allTasks = await queryAllUserTasks(userId, req, req.query);
    const filtered = filterUserTasks(allTasks, req.query);

    const counts = {
      total: filtered.length,
      pending: 0,
      'in-progress': 0,
      completed: 0,
      overdue: 0,
      onhold: 0
    };

    filtered.forEach(task => {
      const status = normalizeTaskStatus(task.userStatus || task.status);
      const overdue = isTaskOverdueForStatus(task.dueDateTime || task.dueDate, status, task);
      // A task belongs to exactly one dashboard bucket.  Counting an overdue
      // pending/in-progress task in both buckets makes the breakdown exceed
      // the total and produces percentages above 100%.
      if (overdue) {
        counts.overdue += 1;
      } else if (status !== 'overdue' && counts[status] !== undefined) {
        counts[status] += 1;
      } else if (status === 'pending') {
        counts.pending += 1;
      }
    });

    const total = filtered.length;
    const toStat = (count) => ({
      count,
      percentage: total > 0 ? Math.round((count / total) * 100) : 0
    });

    const statusCounts = {
      total: total,
      pending: toStat(counts.pending),
      inProgress: toStat(counts['in-progress']),
      completed: toStat(counts.completed),
      overdue: toStat(counts.overdue),
      onhold: toStat(counts.onhold)
    };

    res.json({ success: true, userId, statusCounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getUsersWithTaskCounts = async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id).lean();
    const users = await User.find({ isActive: true, company: currentUser.company }).select('name email role employeeType company companyCode').lean();


    const companyCode = req.user.companyCode;
    const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
    const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

    const usersWithCounts = await Promise.all(
      users.map(async (u) => {
        const groups = await Group.find({ members: u._id, isActive: true }).select('_id').lean();
        const groupIds = groups.map(g => g._id);

        const tasks = await Task.find({
          isActive: true,
          companyCode: companyFilter,
          $or: [{ assignedUsers: u._id }, { assignedGroups: { $in: groupIds } }, { createdBy: u._id }]
        }).lean();

        const stats = calculateUnifiedTaskStats(tasks, u._id);

        return {
          ...u,
          taskStats: {
            total: stats.total,
            pending: stats.pending.count,
            inProgress: stats.inProgress.count,
            completed: stats.completed.count,
            completionRate: stats.completed.percentage
          }
        };
      })
    );

    res.json({
      success: true,
      users: usersWithCounts,
      summary: {
        totalUsers: usersWithCounts.length,
        totalTasks: usersWithCounts.reduce((sum, item) => sum + item.taskStats.total, 0),
        averageCompletionRate: Math.round(usersWithCounts.reduce((sum, item) => sum + item.taskStats.completionRate, 0) / Math.max(usersWithCounts.length, 1))
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getDepartmentUsersWithTaskCounts = async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id).lean();
    const users = await User.find({ isActive: true, company: currentUser.company, department: currentUser.department }).select('name email role employeeType company department companyCode').lean();


    const companyCode = req.user.companyCode;
    const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
    const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

    const usersWithCounts = await Promise.all(
      users.map(async (u) => {
        const groups = await Group.find({ members: u._id, isActive: true }).select('_id').lean();
        const groupIds = groups.map(g => g._id);

        const tasks = await Task.find({
          isActive: true,
          companyCode: companyFilter,
          $or: [{ assignedUsers: u._id }, { assignedGroups: { $in: groupIds } }, { createdBy: u._id }]
        }).lean();

        const stats = calculateUnifiedTaskStats(tasks, u._id);

        return {
          ...u,
          taskStats: {
            total: stats.total,
            pending: stats.pending.count,
            inProgress: stats.inProgress.count,
            completed: stats.completed.count,
            completionRate: stats.completed.percentage
          }
        };
      })
    );

    res.json({ success: true, users: usersWithCounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getUserTasks = async (req, res) => {
  try {
    const { userId } = req.params;
    const groups = await Group.find({ members: userId, isActive: true }).select('_id').lean();
    const groupIds = groups.map(g => g._id);

    const tasks = await Task.find({
      isActive: true,
      $or: [{ assignedUsers: userId }, { assignedGroups: { $in: groupIds } }, { createdBy: userId }]
    })
      .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .sort({ createdAt: -1 })
      .lean();

    const enhanced = tasks.map(t => {
      const userStatus = t.statusByUser?.find(s => s.user?.toString() === userId);
      return {
        ...t,
        userStatus: userStatus?.status || 'pending',
        userStatusRemarks: userStatus?.remarks,
        userStatusUpdatedAt: userStatus?.updatedAt
      };
    });

    res.json({ success: true, userId, tasks: enhanced, total: enhanced.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

const enrichTasksWithActivityAndRemarks = async (tasks) => {
  if (!Array.isArray(tasks) || tasks.length === 0) return tasks;

  const personalTaskIds = tasks
    .filter(t => !t.source || t.source === 'personal' || t.source === 'assigned' || t.source === 'self')
    .map(t => t._id)
    .filter(Boolean);

  let activityLogsByTaskId = {};
  if (personalTaskIds.length > 0) {
    try {
      const dbLogs = await ActivityLog.find({ task: { $in: personalTaskIds } })
        .populate('user', 'name role email')
        .sort({ createdAt: -1 })
        .lean();

      dbLogs.forEach(log => {
        const tId = log.task?.toString();
        if (!activityLogsByTaskId[tId]) activityLogsByTaskId[tId] = [];
        activityLogsByTaskId[tId].push({
          _id: log._id,
          action: log.action || 'update',
          user: log.user,
          userName: log.user?.name || log.userName || 'User',
          description: log.description || 'Task activity',
          oldValues: log.oldValues,
          newValues: log.newValues,
          createdAt: log.createdAt
        });
      });
    } catch (logErr) {
      console.error('Error fetching ActivityLogs for tasks:', logErr);
    }
  }

  return tasks.map(task => {
    let activityLogs = [];

    if (task.source === 'client') {
      activityLogs = (Array.isArray(task.activityLogs) ? task.activityLogs : []).map(log => ({
        _id: log._id,
        action: log.action || 'update',
        user: log.user,
        userName: log.userName || log.user?.name || 'User',
        description: log.description || 'Task activity',
        oldValues: log.oldValues,
        newValues: log.newValues,
        createdAt: log.createdAt || task.updatedAt
      }));
      if (activityLogs.length === 0 && task.createdAt) {
        activityLogs.push({
          _id: `create_${task._id}`,
          action: 'task_created',
          userName: task.assigneeName || 'System',
          description: `Task created for client ${task.clientName || 'Client'}`,
          createdAt: task.createdAt
        });
      }
    } else if (task.source === 'project') {
      activityLogs = (Array.isArray(task.activityLogs) ? task.activityLogs : []).map(log => ({
        _id: log._id,
        action: log.type || log.action || 'update',
        user: log.performedBy || log.user,
        userName: log.performedBy?.name || log.userName || 'User',
        description: log.remarks || log.description || 'Project task activity',
        createdAt: log.performedAt || log.createdAt || task.updatedAt
      }));
      if (activityLogs.length === 0 && task.createdAt) {
        activityLogs.push({
          _id: `create_${task._id}`,
          action: 'task_created',
          userName: task.assignedByName || 'System',
          description: `Project task created for ${task.projectName || 'Project'}`,
          createdAt: task.createdAt
        });
      }
    } else {
      const tId = task._id?.toString();
      const logs = activityLogsByTaskId[tId] || [];
      if (logs.length > 0) {
        activityLogs = logs;
      } else {
        const fallback = [];
        if (Array.isArray(task.statusHistory) && task.statusHistory.length > 0) {
          task.statusHistory.forEach(sh => {
            fallback.push({
              _id: `sh_${sh._id || Math.random()}`,
              action: 'status_updated',
              user: sh.changedBy,
              userName: sh.changedBy?.name || 'User',
              description: sh.remarks || `Status changed to ${sh.status}`,
              createdAt: sh.changedAt || task.updatedAt
            });
          });
        }
        if (task.createdAt) {
          fallback.push({
            _id: `create_${task._id}`,
            action: task.taskFor === 'self' ? 'self_task_created' : 'task_created',
            user: task.createdBy,
            userName: task.createdBy?.name || 'User',
            description: `Task created: ${task.title || 'Task'}`,
            createdAt: task.createdAt
          });
        }
        activityLogs = fallback;
      }
    }

    activityLogs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    return {
      ...task,
      activityLogs,
      remarks: Array.isArray(task.remarks) ? task.remarks : []
    };
  });
};

// Company All Task > employee page > "Assigned to others": tasks this employee created for
// other people. Inherits the Company All Task page and company branch scope.
exports.getUserAssignedByTasks = async (req, res) => {
  try {
    const { userId } = req.params;
    const { hasPageAccess, isClientLogin } = require('../../middleware/pageAccess');
    if (isClientLogin(req.user)) return res.status(403).json({ success: false, error: 'Access denied' });
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ success: false, error: 'Invalid user' });
    }
    const targetUser = await User.findById(userId).select('name email company companyCode').lean();
    if (!isUserInRequestCompany(targetUser, req)) {
      return res.status(404).json({ success: false, error: 'User not found in this company' });
    }
    const isSelf = String(req.user._id || req.user.id) === String(userId);
    if (!isSelf) {
      const allowed = await hasPageAccess(req.user, { paths: ['/ciisUser/company-all-task'], action: 'view' });
      if (!allowed) return res.status(403).json({ success: false, error: 'Access denied' });
      const { scopedUserIds } = require('../../utils/branchScope');
      const scopedIds = await scopedUserIds(req.user);
      if (scopedIds && !scopedIds.some(id => String(id) === String(userId))) {
        return res.status(403).json({ success: false, error: 'Employee is outside your branch scope' });
      }
    }

    const companyCode = getRequestCompanyCode(req);
    if (!companyCode) return res.status(403).json({ success: false, error: 'Company context is required' });
    const filter = {
      companyCode: getTaskManagementCompanyFilter(companyCode),
      createdBy: targetUser._id,
      taskFor: 'others',
      isActive: true,
    };
    const fromDate = req.query.fromDate || req.query.startDate;
    const toDate = req.query.toDate || req.query.endDate;
    const window = getCleanTaskDateRange({ period: fromDate || toDate ? 'all' : req.query.period || 'all', fromDate, toDate });
    if (window) filter.$or = [{ createdAt: window }, { dueDateTime: window }, { dueDate: window }];
    if (req.query.search) {
      const pattern = new RegExp(escapeRegex(String(req.query.search).trim().slice(0, 200)), 'i');
      filter.$and = [{ $or: [{ title: pattern }, { description: pattern }] }];
    }

    const tasks = await Task.find(filter)
      .select('title description priority overallStatus statusByUser dueDateTime dueDate createdAt assignedUsers assignedGroups createdBy serialNo assignedSerialNo onHoldReleasedAt')
      .populate('assignedUsers', 'name email')
      .populate('assignedGroups', 'name')
      .sort({ createdAt: -1, _id: -1 })
      .lean();

    const mapped = tasks.map(task => {
      const status = normalizeTaskStatus(task.overallStatus);
      const due = task.dueDateTime || task.dueDate;
      const overdue = status === 'overdue' || isTaskOverdueForStatus(due, status, task);
      return { ...task, status, isOverdue: overdue };
    });
    const matches = (task, status) => {
      if (status === 'overdue') return task.isOverdue || task.status === 'overdue';
      if (status === 'completed') return ['completed', 'approved'].includes(task.status);
      return task.status === status && !task.isOverdue;
    };
    const wanted = String(req.query.status || 'all').toLowerCase();
    const filtered = wanted === 'all' ? mapped : mapped.filter(task => matches(task, wanted));

    const stats = { total: mapped.length, pending: 0, inProgress: 0, completed: 0, overdue: 0 };
    mapped.forEach(task => {
      if (matches(task, 'overdue')) stats.overdue += 1;
      else if (matches(task, 'completed')) stats.completed += 1;
      else if (matches(task, 'in-progress')) stats.inProgress += 1;
      else if (matches(task, 'pending')) stats.pending += 1;
    });

    const { tasks: pageTasks, ...pagination } = paginateTasks(filtered, req);
    return res.json({ success: true, tasks: pageTasks, stats, pagination, total: pagination.total });
  } catch (err) {
    console.error('getUserAssignedByTasks error:', err);
    return res.status(500).json({ success: false, error: 'Could not load assigned tasks' });
  }
};

exports.getUserAllTasksPaginated = async (req, res) => {
  try {
    const { userId } = req.params;
    const isExport = req.query.export === 'true' || req.query.all === 'true';
    const page = parsePositiveInt(req.query.page, 1);
    const limit = isExport
      ? parsePositiveInt(req.query.limit, 5000, 10000)
      : parsePositiveInt(req.query.limit, 10, 50);

    const [targetUserRecord, allTasks] = await Promise.all([
      User.findById(userId).select('name email phone role jobRole companyRole department company companyCode employeeId dateOfJoining createdAt').lean(),
      queryAllUserTasks(userId, req, req.query)
    ]);
    if (!isUserInRequestCompany(targetUserRecord, req)) {
      return res.status(404).json({ success: false, error: 'User not found in this company' });
    }

    // User.jobRole and User.department are legacy string fields; some records hold
    // ObjectId strings. Resolve those values before returning them to the UI.
    const taskRange = getTaskReportDateRange(req.query);
    const range = getAttendanceReportDateRange(req.query, taskRange);
    const [jobRoleRecord, departmentRecord, workWindow] = await Promise.all([
      mongoose.isValidObjectId(targetUserRecord?.jobRole)
        ? JobRole.findById(targetUserRecord.jobRole).select('name').lean()
        : null,
      mongoose.isValidObjectId(targetUserRecord?.department)
        ? Department.findById(targetUserRecord.department).select('name').lean()
        : null,
      getUserWorkWindow(userId, req.query, getRequestCompanyCode(req)),
    ]);
    const targetUser = targetUserRecord && {
      ...targetUserRecord,
      jobRole: jobRoleRecord?.name || targetUserRecord.jobRole,
      department: departmentRecord ? { _id: departmentRecord._id, name: departmentRecord.name } : targetUserRecord.department,
    };

    const allTasksWithWorkTime = allTasks.map(task => {
      const work = calculateTaskWork(task, workWindow, range, userId);
      const breakDeductedSeconds = Number(work.breakDeductedSeconds || 0);
      return {
        ...task,
        trackingUserId: userId,
        workTime: {
          seconds: work.seconds,
          label: secondsToDurationLabel(work.seconds),
          breakDeductedSeconds,
          breakDeductedMinutes: Math.round(breakDeductedSeconds / 60)
        },
        __workIntervals: work.intervals
      };
    });

    const statsQuery = { ...req.query, status: 'all' };
    const statsBaseTasks = filterUserTasks(allTasksWithWorkTime, statsQuery);
    const filtered = filterUserTasks(allTasksWithWorkTime, req.query);
    const allIntervals = statsBaseTasks.flatMap(task => task.__workIntervals || []);
    const dayTrackedTaskSeconds = getMergedIntervalSeconds(allIntervals);
    const totalClockedSeconds = workWindow.summary.totalClockedSeconds || 0;
    const untrackedSeconds = Math.max(0, totalClockedSeconds - dayTrackedTaskSeconds);

    const counts = {
      total: statsBaseTasks.length,
      pending: 0,
      'in-progress': 0,
      completed: 0,
      overdue: 0,
      onhold: 0,
      reopen: 0,
      rejected: 0,
      cancelled: 0
    };

    if (req.query.scope !== 'task-management') {
      statsBaseTasks.forEach(task => {
        const status = normalizeTaskStatus(task.userStatus || task.status);
        const overdue = isTaskOverdueForStatus(task.dueDateTime || task.dueDate, status, task);
        if (overdue) {
          counts.overdue += 1;
        } else if (status !== 'overdue' && counts[status] !== undefined) {
          counts[status] += 1;
        } else {
          counts.pending += 1;
        }
      });
    }

    let personalCount = 0;
    let projectCount = 0;
    let clientCount = 0;
    let workCount = 0;
    statsBaseTasks.forEach(task => {
      const type = getTaskFilterType(task);
      if (type === 'personal') {
        personalCount += 1;
      } else if (type === 'project') {
        projectCount += 1;
        workCount += 1;
      } else if (type === 'client') {
        clientCount += 1;
        workCount += 1;
      } else {
        workCount += 1;
      }
    });

    const toStat = (count) => ({
      count,
      percentage: counts.total > 0 ? Math.round((count / counts.total) * 100) : 0
    });

    const statusCounts = req.query.scope === 'task-management'
      ? calculateTaskManagementStats(statsBaseTasks)
      : {
        total: counts.total,
        pending: toStat(counts.pending),
        inProgress: toStat(counts['in-progress']),
        completed: toStat(counts.completed),
        overdue: toStat(counts.overdue),
        onHold: toStat(counts.onhold),
        reopen: toStat(counts.reopen),
        rejected: toStat(counts.rejected),
        cancelled: toStat(counts.cancelled)
      };
    const calculatedStats = {
      ...statusCounts,
      onhold: statusCounts.onHold,
      personal: toStat(personalCount),
      project: toStat(projectCount),
      client: toStat(clientCount),
      work: toStat(workCount)
    };

    const sortedFiltered = sortTasksNewestFirst(filtered);

    const completedWithDeadline = allTasksWithWorkTime.filter(task => {
      const status = normalizeTaskStatus(task.userStatus || task.status);
      return status === 'completed' && task.completedAt && (task.dueDateTime || task.dueDate);
    });
    const deliveredOnTime = completedWithDeadline.filter(task => {
      const completedAt = new Date(task.completedAt);
      const rawDueDate = task.dueDateTime || task.dueDate;
      const dueDate = new Date(rawDueDate);
      if (Number.isNaN(completedAt.getTime()) || Number.isNaN(dueDate.getTime())) return false;
      // A date-only deadline remains valid through the end of that day.
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(rawDueDate))) dueDate.setHours(23, 59, 59, 999);
      return completedAt <= dueDate;
    });
    const performance = {
      completedWithDueDate: completedWithDeadline.length,
      deliveredOnTime: deliveredOnTime.length,
      onTimeRate: completedWithDeadline.length
        ? Math.round((deliveredOnTime.length / completedWithDeadline.length) * 100)
        : null
    };

    const total = sortedFiltered.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const start = (safePage - 1) * limit;
    const paginatedTasks = sortedFiltered.slice(start, start + limit);
    const cleanTasks = paginatedTasks.map(({ __workIntervals, ...task }) => task);
    const enrichedTasks = await enrichTasksWithActivityAndRemarks(cleanTasks);
    // Keep the filter choices independent of the current page.  This was
    // previously referenced in the response without being declared, which
    // threw a ReferenceError and turned otherwise successful requests into 500s.
    const uniqueSortedValues = values => [...new Set(values.filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
    const filterOptions = {
      projects: uniqueSortedValues(allTasks.map(getTaskProjectName)),
      clients: uniqueSortedValues(allTasks.map(getTaskClientName))
    };

    // Calculate the whole week from the same task set and report-date rules as
    // the task list, independently of the currently selected day or page.
    const weekStart = moment().utcOffset(330).startOf('isoWeek');
    const todayKey = moment().utcOffset(330).format('YYYY-MM-DD');
    const weeklyProductivity = Array.from({ length: 6 }, (_, index) => {
      const date = weekStart.clone().add(index, 'days').format('YYYY-MM-DD');
      if (date > todayKey) return { date, future: true, total: 0, completed: 0, percentage: null };
      const dayTasks = filterUserTasks(allTasks, { scope: 'task-management', fromDate: date, toDate: date });
      const completed = dayTasks.filter(task => getCleanTaskStatus(task) === 'completed').length;
      return { date, future: false, total: dayTasks.length, completed, percentage: dayTasks.length ? Math.round(completed * 100 / dayTasks.length) : null };
    });

    res.json({
      success: true,
      userId,
      user: targetUser ? {
        _id: targetUser._id,
        name: targetUser.name,
        email: targetUser.email,
        phone: targetUser.phone || '',
        role: targetUser.jobRole || targetUser.companyRole || targetUser.role,
        jobRole: targetUser.jobRole,
        department: typeof targetUser.department === 'object' && targetUser.department !== null
          ? (targetUser.department.name || targetUser.department._id || '')
          : (targetUser.department || ''),
        employeeId: targetUser.employeeId,
        dateOfJoining: targetUser.dateOfJoining || null,
        createdAt: targetUser.createdAt || null
      } : null,
      tasks: enrichedTasks,
      weeklyProductivity,
      filterOptions,
      workSummary: {
        ...workWindow.summary,
        workedSeconds: dayTrackedTaskSeconds,
        workedLabel: secondsToDurationLabel(dayTrackedTaskSeconds),
        trackedTaskSeconds: dayTrackedTaskSeconds,
        trackedTaskLabel: secondsToDurationLabel(dayTrackedTaskSeconds),
        untrackedSeconds,
        untrackedLabel: secondsToDurationLabel(untrackedSeconds)
      },
      pagination: {
        page: safePage,
        limit,
        total,
        pages,
        hasNext: safePage * limit < total,
        hasPrev: safePage > 1
      },
      statusCounts: calculatedStats,
      typeCounts: { personal: personalCount, work: workCount },
      performance
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getOverdueTasks = async (req, res) => {
  try {
    const list = await fetchAssignedToMeTaskList(req);
    const overdue = list.filter(t => isTaskOverdueForStatus(t.dueDateTime, t.status, t));
    res.json({ success: true, overdueTasks: groupTasksByDate(overdue, 'dueDateTime', 'overdueSerialNo'), count: overdue.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getUserOverdueTasks = async (req, res) => {
  try {
    const { userId } = req.params;
    const groups = await Group.find({ members: userId, isActive: true }).select('_id').lean();
    const groupIds = groups.map(g => g._id);

    const tasks = await Task.find({
      isActive: true,
      dueDateTime: { $lt: new Date() },
      $or: [{ assignedUsers: userId }, { assignedGroups: { $in: groupIds } }, { createdBy: userId }]
    })
      .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .sort({ dueDateTime: 1 })
      .lean();

    const overdueTasks = tasks.filter(t => {
      const userStatus = t.statusByUser?.find(item => item.user?.toString() === userId.toString())?.status || t.overallStatus || 'pending';
      return isTaskOverdueForStatus(t.dueDateTime || t.dueDate, userStatus, t);
    });

    res.json({ success: true, userId, overdueTasks: groupTasksByDate(overdueTasks, 'dueDateTime', 'overdueSerialNo'), count: overdueTasks.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.markTaskAsOverdue = async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const userStatus = task.statusByUser?.find(
      item => item.user?.toString() === req.user._id.toString()
    )?.status;
    const currentStatus = normalizeTaskStatus(userStatus || task.overallStatus || 'pending');
    if (['onhold', 'completed', 'approved', 'rejected', 'cancelled'].includes(currentStatus)) {
      return res.status(400).json({ success: false, error: 'This task status cannot be marked as overdue' });
    }

    task.overallStatus = 'overdue';
    task.markedOverdueAt = new Date();
    task.statusHistory.push({ status: 'overdue', changedBy: req.user._id, remarks: 'Manually marked overdue' });
    await task.save();

    res.json({ success: true, message: 'Task marked as overdue successfully', task });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateAllOverdueTasks = async (req, res) => {
  try {
    const result = await Task.updateAllOverdueTasks();
    res.json({ success: true, message: `Updated overdue tasks`, count: result.updated, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getOverdueSummary = async (req, res) => {
  try {
    const userId = req.params.userId || req.user._id;
    const groups = await Group.find({ members: userId, isActive: true }).select('_id').lean();
    const groupIds = groups.map(g => g._id);

    const tasks = await Task.find({
      isActive: true,
      dueDateTime: { $lt: new Date() },
      overallStatus: 'overdue',
      $or: [{ assignedUsers: userId }, { assignedGroups: { $in: groupIds } }, { createdBy: userId }]
    }).lean();

    res.json({
      success: true,
      userId,
      summary: {
        total: tasks.length,
        alreadyOverdue: tasks.length,
        potentialOverdue: 0,
        byPriority: {
          high: tasks.filter(t => t.priority === 'high').length,
          medium: tasks.filter(t => t.priority === 'medium').length,
          low: tasks.filter(t => t.priority === 'low').length
        }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.quickStatusUpdate = async (req, res) => {
  req.body.remarks = 'Quick status update';
  return exports.updateStatus(req, res);
};

exports.getTaskStatistics = exports.getTaskStatusCounts;

exports.snoozeTask = async (req, res) => {
  try {
    const { taskId } = req.params;
    const { snoozeUntil } = req.body;

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    task.snoozedUntil = new Date(snoozeUntil);
    task.isSnoozed = true;
    await task.save();

    res.json({ success: true, message: 'Task snoozed successfully', snoozedUntil: task.snoozedUntil });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateCreatorStatus = async (req, res) => {
  try {
    const { taskId } = req.params;
    const { status } = req.body;

    if (!['pending', 'completed'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status value. Must be pending or completed.' });
    }

    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    if (task.createdBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, error: 'Not authorized to change admin status' });
    }

    if (isOverdueStatus(task.overallStatus) || task.statusByUser?.some(entry => isOverdueStatus(entry.status)) ||
      isTaskOverdueForStatus(task.dueDateTime || task.dueDate, task.overallStatus, task)) {
      return res.status(409).json({ success: false, error: OVERDUE_STATUS_MESSAGE });
    }

    task.$where = { updatedAt: task.updatedAt ?? null };

    const oldCreatorStatus = (task.creatorStatus && typeof task.creatorStatus === 'object')
      ? task.creatorStatus.status
      : (typeof task.creatorStatus === 'string' ? task.creatorStatus : 'pending');
    task.creatorStatus = {
      status: status,
      updatedAt: new Date()
    };

    task.statusHistory.push({
      status: status,
      changedBy: req.user._id,
      remarks: `Admin status changed from ${oldCreatorStatus} to ${status}`
    });

    await task.save();

    res.json({
      success: true,
      message: 'Admin status updated successfully',
      task
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateTaskReminder = async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const currentUserId = (req.user._id || req.user.id).toString();
    const isCreator = task.createdBy && task.createdBy.toString() === currentUserId;
    const isAssigned = (task.assignedUsers || []).some(u => String(u._id || u.id || u) === currentUserId);
    const allowCompanyAllEdit = await canManageTaskFromCompanyAll(req, task);

    if (!isCreator && !isAssigned && !allowCompanyAllEdit) {
      return res.status(403).json({ success: false, error: 'Not authorized to update reminder on this task' });
    }

    task.reminderSettings = normalizeTaskReminderSettings(req.body);
    await task.save();

    return res.json({ success: true, message: 'Reminder updated successfully', task });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Shared with dashboardController so Dashboard Productivity matches Company All Task Performance 1:1.
const computeUserPerformanceSnapshot = async ({ userId, req, fromDate, toDate, period }) => {
  const queryOpts = {
    scope: 'task-management',
    all: 'true',
    performanceOnly: 'true',
    period: period === 'today' ? 'today' : (fromDate || toDate ? 'custom' : 'all'),
    fromDate,
    toDate,
    startDate: fromDate,
    endDate: toDate,
  };

  const allTasks = await queryAllUserTasks(userId, req, queryOpts);
  const taskRange = getTaskReportDateRange(queryOpts);
  const range = getAttendanceReportDateRange(queryOpts, taskRange);
  const workWindow = await getUserWorkWindow(userId, queryOpts, getRequestCompanyCode(req));

  const allTasksWithWorkTime = allTasks.map(task => {
    const work = calculateTaskWork(task, workWindow, range, userId);
    return {
      ...task,
      __workIntervals: work.intervals,
    };
  });

  const statsBaseTasks = filterUserTasks(allTasksWithWorkTime, { ...queryOpts, status: 'all' });
  const dayTrackedTaskSeconds = getMergedIntervalSeconds(statsBaseTasks.flatMap(t => t.__workIntervals || []));
  const totalClockedSeconds = workWindow.summary.totalClockedSeconds || 0;
  const statusCounts = calculateTaskManagementStats(statsBaseTasks);

  const completedWithDeadline = allTasksWithWorkTime.filter(task => {
    const st = normalizeTaskStatus(task.userStatus || task.status);
    return st === 'completed' && task.completedAt && (task.dueDateTime || task.dueDate);
  });
  const deliveredOnTime = completedWithDeadline.filter(task => {
    const completedAt = new Date(task.completedAt);
    const rawDueDate = task.dueDateTime || task.dueDate;
    const dueDate = new Date(rawDueDate);
    if (Number.isNaN(completedAt.getTime()) || Number.isNaN(dueDate.getTime())) return false;
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(rawDueDate))) dueDate.setHours(23, 59, 59, 999);
    return completedAt <= dueDate;
  });

  return {
    allTasks: allTasksWithWorkTime,
    statsTasks: statsBaseTasks,
    statusCounts,
    onTimeRate: completedWithDeadline.length
      ? Math.round((deliveredOnTime.length / completedWithDeadline.length) * 100)
      : null,
    workSummary: {
      ...workWindow.summary,
      totalClockedSeconds,
      trackedTaskSeconds: dayTrackedTaskSeconds,
      untrackedSeconds: Math.max(0, totalClockedSeconds - dayTrackedTaskSeconds),
    },
  };
};

exports.getAdminTaskPageScope = getAdminTaskPageScope;
// Shared with assignedTaskController so both status APIs follow the same rules.
exports.canManageTaskFromCompanyAll = canManageTaskFromCompanyAll;
exports.computeUserPerformanceSnapshot = computeUserPerformanceSnapshot;
exports.filterUserTasksForPerformance = filterUserTasks;
exports.calculateTaskManagementStatsForPerformance = calculateTaskManagementStats;
exports.normalizeTaskStatusForPerformance = normalizeTaskStatus;

module.exports = exports;
void 0;

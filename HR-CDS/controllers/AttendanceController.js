const Attendance = require("../models/Attendance");
const OvertimeRequest = require("../models/OvertimeRequest");
const WeekOffRequest = require("../models/WeekOffRequest");
const Leave = require("../models/Leave");
const Holiday = require("../models/Holiday");
const User = require("../../models/User");
const Company = require("../../models/Company");
const Branch = require("../../models/Branch");
const Department = require("../../models/Department");
const JobRole = require("../../models/JobRole");
const PagePermission = require("../../models/PagePermission");
const mongoose = require("mongoose");
const {notifyPageUsers, getCompanyId} = require("../utils/systemNotificationService");
const {isOffDayFor, weekStartKeyOf, effectiveWorkingDays: getEffectiveWorkingDays} = require("../utils/weekOff");
const {weeklyOffUserIdsForDate} = require("../utils/attendanceWeekOffSummary");
const {breakTotalsFor, closeOpenBreaks, resolveBreakPolicy, netWorkedMs} = require("../utils/breaks");
const {policyForUser: breakPolicyForUser, buildCompanyPolicyResolver, broadcastBreakPresence} = require("./breakController");
const { getPaginationOptions, buildPaginationMeta } = require("../../utils/pagination");
const { runAutoClockOutSweepIfStale } = require("../cron/forceClockOut");
const { cleanRecurringTasksForAbsentUser, generateRecurringTasksOnClockIn } = require("../cron/recurringTasks");
const { isPresentAttendance } = require("../utils/taskAttendance");
const { isOvertimeApprovedForUserDate } = require("./overtimeController");

const syncRecurringTasksForAttendance = async (record) => {
  if (!record?.user) return;
  const status = String(record.status || '').trim().toUpperCase();
  if (['ABSENT', 'UNINFORMED LEAVE', 'UNINFORMEDLEAVE'].includes(status)) {
    await cleanRecurringTasksForAbsentUser(record.user, record.date);
    return;
  }
  if (isPresentAttendance(record)) {
    await generateRecurringTasksOnClockIn(record.user, new Date());
  }
};


const formatDuration = (ms) => {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
};

const ATTENDANCE_TIME_ZONE = 'Asia/Kolkata';
const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const toValidDate = value => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() === 0) return null;
  return date;
};

const getIndiaDateParts = (value = new Date()) => {
  const date = toValidDate(value) || new Date();
  const shifted = new Date(date.getTime() + INDIA_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    monthIndex: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
};

const normalizeIdList = (value) => {
  const input = Array.isArray(value) ? value : value ? [value] : [];
  return [...new Set(input
    .map(item => {
      if (!item) return '';
      if (typeof item === 'object') return String(item._id || item.id || item.value || '').trim();
      return String(item).trim();
    })
    .filter(Boolean)
  )];
};

const canViewAllBranchData = (user = {}) => {
  const roleText = String(user.companyRole || user.jobRole || user.role || '').trim().toLowerCase();
  return ['owner', 'company_owner', 'companyowner', 'super_admin', 'superadmin'].includes(roleText);
};

const isPrivilegedAttendanceUser = (user = {}, allowManager = true) => {
  if (user.isSuperAdmin === true || user.superAdmin === true) return true;
  const roles = [user.jobRole, user.companyRole, user.role, user.userType]
    .filter(Boolean)
    .map(r => String(r).trim().toLowerCase().replace(/[\s_-]+/g, '_'));
  const allowed = allowManager
    ? ['super_admin', 'superadmin', 'owner', 'company_owner', 'admin', 'hr', 'manager']
    : ['super_admin', 'superadmin', 'owner', 'company_owner', 'admin', 'hr'];
  return roles.some(r => allowed.includes(r));
};

// Page Management is the source of truth for explicitly granted attendance
// access. Role-based access remains the fallback for administrators.
const hasAttendancePageAccess = async (user = {}, accessType = 'edit') => {
  if (isPrivilegedAttendanceUser(user, accessType !== 'delete')) return true;

  const userId = String(user._id || user.id || '').trim();
  const companyId = String(user.company?._id || user.company?.id || user.company || user.companyId || '').trim();
  const companyCode = String(user.companyCode || user.company?.companyCode || '').trim();
  if (!userId || (!companyId && !companyCode)) return false;

  const companyScope = [];
  if (mongoose.Types.ObjectId.isValid(companyId)) companyScope.push({ company: companyId });
  if (companyCode) companyScope.push({ companyCode });
  const page = await PagePermission.findOne({
    path: '/ciisUser/emp-attendance',
    ...(companyScope.length === 1 ? companyScope[0] : { $or: companyScope })
  }).select('viewUsers editUsers deleteUsers approvers').lean();
  if (!page) return false;

  const fields = accessType === 'delete'
    ? ['deleteUsers']
    : accessType === 'view'
      ? ['viewUsers', 'editUsers', 'approvers']
      : ['editUsers'];
  return fields.some(field => (page[field] || []).some(entry =>
    String(entry?.user?._id || entry?.user?.id || entry?.user || '') === userId
  ));
};

const getUserBranchIds = (user = {}) => normalizeIdList([
  user.branch,
  user.branchId,
  user.branchDetails,
  ...(Array.isArray(user.assignedBranches) ? user.assignedBranches : [])
]);

const isWorkFromHomeEmployee = (user = {}) => {
  if (user.workFromHome === true || user.isWorkFromHome === true || user.isRemote === true) {
    return true;
  }

  const values = [
    user.employeeType,
    user.workLocation,
    user.attendanceType,
    user.workMode,
  ].map(value => String(value || '').trim().toLowerCase());

  return values.some(value => {
    const compact = value.replace(/[\s_-]+/g, '');
    return ['workfromhome', 'wfh', 'remote', 'remotework', 'home'].includes(compact) ||
      value.includes('work from home') ||
      value.includes('work-from-home') ||
      value.includes('remote');
  });
};

// The sweep reads every clocked-in record of every company, so requests no longer wait on it:
// it runs in the background (the per-minute cron keeps the status at most a minute stale).
const refreshAutoClockOuts = async () => {
  runAutoClockOutSweepIfStale().catch(error => {
    console.error("[AutoClockOut] refresh failed:", error.message);
  });
};

const getBranchScopedUserIds = async (req, companyCode) => {
  const requestedBranch = req.query?.branch || req.query?.branchId;
  const accessibleBranchIds = getUserBranchIds(req.user || {});

  if (!requestedBranch || !isValidObjectId(requestedBranch)) {
    if (!canViewAllBranchData(req.user) && accessibleBranchIds.length > 0) {
      const users = await User.find({
        companyCode,
        $or: [
          { branch: { $in: accessibleBranchIds } },
          { assignedBranches: { $in: accessibleBranchIds } }
        ]
      }).select('_id').lean();
      return users.map(user => user._id);
    }
    return null;
  }

  const requestedBranchId = String(requestedBranch);
  if (!canViewAllBranchData(req.user) && !accessibleBranchIds.includes(requestedBranchId)) {
    return [];
  }

  const users = await User.find({
    companyCode,
    $or: [
      { branch: requestedBranchId },
      { assignedBranches: requestedBranchId }
    ]
  }).select('_id').lean();

  return users.map(user => user._id);
};

const indiaDateTimeToUtc = (year, monthIndex, day, hour = 0, minute = 0, second = 0, millisecond = 0) =>
  new Date(Date.UTC(year, monthIndex, day, hour, minute, second, millisecond) - INDIA_OFFSET_MS);

const getIndiaDayStart = (value = new Date()) => {
  const {year, monthIndex, day} = getIndiaDateParts(value);
  return indiaDateTimeToUtc(year, monthIndex, day);
};

const getIndiaDayEnd = (value = new Date()) => {
  const {year, monthIndex, day} = getIndiaDateParts(value);
  return indiaDateTimeToUtc(year, monthIndex, day, 23, 59, 59, 999);
};

// Weekly offs are per employee now: their own weekday(s) when set, plus any approved swap for that
// week, and otherwise the department's end-of-week pattern. The rules live in HR-CDS/utils/weekOff.js
// so attendance and payroll agree. Build the context once per employee, then ask it per date.
const buildWeekOffContext = async (user, department) => {
  const userId = user?._id || user?.id || null;
  let swaps = [];
  if (userId) {
    try {
      swaps = await WeekOffRequest.find({ user: userId, status: 'Approved' })
        .select('weekStartKey fromDateKey toDateKey status')
        .lean();
    } catch (error) {
      console.error('Could not load approved week off swaps:', error.message);
      swaps = [];
    }
  }
  return { department: department || null, weekOffDays: user?.weekOffDays || [], swaps };
};

const isWeekOffDay = (context, date) => (context ? isOffDayFor(context, date) : false);

const resolveUserDepartmentDoc = async (user = {}) => {
  const dept = user?.department;
  if (dept && typeof dept === 'object' && (dept.workingDays !== undefined || Array.isArray(dept.workingDayHistory))) {
    return dept;
  }
  const companyId = user?.company?._id || user?.company;
  const companyCode = user?.companyCode || user?.company?.companyCode;
  const rawDept = typeof dept === 'object' ? (dept._id || dept.id || dept.name) : (dept || user?.departmentName);
  if (!rawDept) return null;

  const deptStr = String(rawDept).trim();
  if (mongoose.Types.ObjectId.isValid(deptStr)) {
    const foundById = await Department.findById(deptStr).select('name workingDays workingDayHistory').lean();
    if (foundById) return foundById;
  }
  const filter = {
    name: { $regex: new RegExp(`^${deptStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
  };
  if (companyId && mongoose.Types.ObjectId.isValid(String(companyId))) {
    filter.company = companyId;
  } else if (companyCode) {
    filter.companyCode = companyCode;
  }
  return Department.findOne(filter).select('name workingDays workingDayHistory').lean();
};

const getIndiaDayRange = value => ({
  start: getIndiaDayStart(value),
  end: getIndiaDayEnd(value),
});

const parseIndiaDateOnly = value => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number);
      return indiaDateTimeToUtc(y, m - 1, d);
    }
  }
  return getIndiaDayStart(value);
};

const getIndiaThreshold = (value, hour, minute = 0) => {
  const {year, monthIndex, day} = getIndiaDateParts(value);
  return indiaDateTimeToUtc(year, monthIndex, day, hour, minute);
};

const parseTimeToMinutes = (value, fallback = "00:00") => {
  const [rawHour, rawMinute] = String(value || fallback).split(":");
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    return parseTimeToMinutes(fallback, "00:00");
  }
  return ((hour % 24) * 60) + Math.max(0, Math.min(59, minute));
};

const getShiftTime = (shiftSettings, key, fallback) => {
  const value = shiftSettings?.[key];
  return typeof value === "string" && /^\d{1,2}:\d{2}$/.test(value.trim())
    ? value.trim()
    : fallback;
};

const formatMinutesAsTime = minutes => {
  const normalized = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
};

const buildShiftSchedule = (referenceDate, shiftSettings = {}) => {
  const shiftStartStr = getShiftTime(shiftSettings, "shiftStart", "09:00");
  const shiftEndStr = getShiftTime(shiftSettings, "shiftEnd", "19:00");
  const earlyClockInStartStr = getShiftTime(shiftSettings, "earlyClockInStart", "08:30");
  const lateGraceLimitStr = getShiftTime(shiftSettings, "lateGraceLimit", "09:10");
  // Half-day is an automatic attendance policy: two hours after this
  // employee's assigned shift starts. It does not depend on a UI input.
  const halfDayLateLimitStr = formatMinutesAsTime(parseTimeToMinutes(shiftStartStr) + 120);
  const shortLeaveEarlyLimitStr = getShiftTime(shiftSettings, "shortLeaveEarlyLimit", "18:30");
  const halfDayEarlyLimitStr = getShiftTime(shiftSettings, "halfDayEarlyLimit", "15:00");

  const startMinutes = parseTimeToMinutes(shiftStartStr);
  const endMinutes = parseTimeToMinutes(shiftEndStr);
  const isOvernight = endMinutes <= startMinutes;
  const referenceMinutes = getIndiaMinutesSinceMidnight(referenceDate);
  const anchorReference = isOvernight && referenceMinutes <= endMinutes
    ? addIndiaDays(referenceDate, -1)
    : referenceDate;

  const { year, monthIndex, day } = getIndiaDateParts(anchorReference);
  const atMinutes = minutes => indiaDateTimeToUtc(
    year,
    monthIndex,
    day,
    Math.floor(minutes / 60),
    minutes % 60
  );
  const addDayIfBeforeStart = date => date < atMinutes(startMinutes) ? addIndiaDays(date, 1) : date;

  let shiftStart = atMinutes(startMinutes);
  let shiftEnd = atMinutes(endMinutes);
  if (isOvernight) shiftEnd = addIndiaDays(shiftEnd, 1);

  const earlyClockInStart = atMinutes(parseTimeToMinutes(earlyClockInStartStr));
  const lateGraceLimit = addDayIfBeforeStart(atMinutes(parseTimeToMinutes(lateGraceLimitStr)));
  const halfDayLateLimit = addDayIfBeforeStart(atMinutes(parseTimeToMinutes(halfDayLateLimitStr)));
  const shortLeaveEarlyLimit = addDayIfBeforeStart(atMinutes(parseTimeToMinutes(shortLeaveEarlyLimitStr)));
  const halfDayEarlyLimit = addDayIfBeforeStart(atMinutes(parseTimeToMinutes(halfDayEarlyLimitStr)));

  return {
    shiftStartStr,
    shiftEndStr,
    earlyClockInStartStr,
    lateGraceLimitStr,
    halfDayLateLimitStr,
    shortLeaveEarlyLimitStr,
    halfDayEarlyLimitStr,
    shiftStart,
    shiftEnd,
    earlyClockInStart,
    lateGraceLimit,
    halfDayLateLimit,
    shortLeaveEarlyLimit,
    halfDayEarlyLimit,
    dateStart: getIndiaDayStart(shiftStart),
    dateEnd: getIndiaDayEnd(shiftStart),
  };
};

const formatTime12h = (timeStr) => {
  if (!timeStr) return "";
  if (/\b(AM|PM|am|pm)\b/.test(timeStr)) return timeStr;
  const [rawH, rawM] = String(timeStr).split(":");
  const h = parseInt(rawH, 10);
  const m = parseInt(rawM, 10);
  if (isNaN(h) || isNaN(m)) return timeStr;
  const period = h >= 12 ? "PM" : "AM";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${period}`;
};

const formatShiftTimeWindow = (shiftStart, shiftEnd) => {
  if (!shiftStart || !shiftEnd) return "";
  return `${formatTime12h(shiftStart)} - ${formatTime12h(shiftEnd)}`;
};

const buildShiftSnapshot = (shiftSettings = {}, schedule) => {
  const source = shiftSettings || {};
  return {
    shiftId: String(source.shiftId || source.id || source._id || ""),
    shiftName: source.shiftName || source.name || "General Shift",
    shiftType: source.shiftType || "general",
    shiftStart: schedule.shiftStartStr,
    shiftEnd: schedule.shiftEndStr,
    shiftTime: formatShiftTimeWindow(schedule.shiftStartStr, schedule.shiftEndStr),
    earlyClockInStart: schedule.earlyClockInStartStr,
    lateGraceLimit: schedule.lateGraceLimitStr,
    halfDayLateLimit: schedule.halfDayLateLimitStr,
    shortLeaveEarlyLimit: schedule.shortLeaveEarlyLimitStr,
    halfDayEarlyLimit: schedule.halfDayEarlyLimitStr,
    shiftWindow: {
      start: schedule.shiftStart,
      end: schedule.shiftEnd
    }
  };
};

const applyShiftSnapshot = (record, snapshot = {}) => {
  record.shiftId = snapshot.shiftId;
  record.shiftName = snapshot.shiftName;
  record.shiftType = snapshot.shiftType;
  record.shiftStart = snapshot.shiftStart;
  record.shiftEnd = snapshot.shiftEnd;
  record.shiftTime = snapshot.shiftTime || formatShiftTimeWindow(snapshot.shiftStart, snapshot.shiftEnd);
  record.earlyClockInStart = snapshot.earlyClockInStart;
  record.lateGraceLimit = snapshot.lateGraceLimit;
  record.halfDayLateLimit = snapshot.halfDayLateLimit;
  record.shortLeaveEarlyLimit = snapshot.shortLeaveEarlyLimit;
  record.halfDayEarlyLimit = snapshot.halfDayEarlyLimit;
  record.shiftWindow = snapshot.shiftWindow;
};

const getRecordShiftSettings = (record) => ({
  shiftId: record.shiftId,
  shiftName: record.shiftName,
  shiftType: record.shiftType,
  shiftStart: record.shiftStart || "09:00",
  shiftEnd: record.shiftEnd || "19:00",
  earlyClockInStart: record.earlyClockInStart || record.shiftStart || "09:00",
  lateGraceLimit: record.lateGraceLimit || record.shiftStart || "09:00",
  halfDayLateLimit: record.halfDayLateLimit || record.shiftStart || "09:00",
  shortLeaveEarlyLimit: record.shortLeaveEarlyLimit || record.shiftEnd || "19:00",
  halfDayEarlyLimit: record.halfDayEarlyLimit || record.shiftEnd || "19:00"
});

const normalizeClockOutMode = (value) => {
  const mode = String(value || '').trim().toUpperCase();
  return mode === 'AUTO' ? 'AUTO' : 'MANUAL';
};

const normalizeAttendanceStatusForSave = (value, fallback = "") => {
  const compact = String(value || fallback || "").trim().toUpperCase().replace(/[\s_-]+/g, "");
  const statusMap = {
    PRESENT: "PRESENT",
    LATE: "LATE",
    HALFDAY: "HALF DAY",
    ABSENT: "ABSENT",
    UNINFORMEDLEAVE: "UNINFORMED LEAVE",
    HOLIDAY: "HOLIDAY",
    WEEKEND: "WEEKEND",
    SHORTLEAVE: "SHORT LEAVE"
  };
  return statusMap[compact] || fallback || "ABSENT";
};

// Break time is taken out of the working time, never out of the status rules: a long lunch must not
// turn a full day into a half day. So totalTime is net of breaks while the half-day / short-leave
// thresholds keep looking at the clock-in to clock-out span, exactly as before.
const calculateAttendanceByShift = ({ inTime, outTime, shiftSettings, currentStatus, hasOvertimeApproved = false, breakMs = 0 }) => {
  if (!inTime) {
    return {
      status: currentStatus || "ABSENT",
      lateBy: "00:00:00",
      earlyLeave: "00:00:00",
      overTime: "00:00:00",
      totalTime: "00:00:00"
    };
  }

  const schedule = buildShiftSchedule(inTime, shiftSettings);
  const lateBy = inTime > schedule.lateGraceLimit ? formatDuration(inTime - schedule.shiftStart) : "00:00:00";
  let status = "PRESENT";

  if (inTime >= schedule.halfDayLateLimit) {
    status = "HALF DAY";
  } else if (inTime > schedule.lateGraceLimit && inTime < schedule.halfDayLateLimit) {
    status = "LATE";
  }

  if (!outTime) {
    return {
      status,
      lateBy,
      earlyLeave: "00:00:00",
      overTime: "00:00:00",
      totalTime: "00:00:00"
    };
  }

  const totalMs = outTime - inTime;
  let finalStatus = status;
  // Half day needs at least half of the assigned shift hours worked.
  // Anything shorter (for example a 2 minute punch) is not a half day.
  // Preserve a late clock-in classification during clock-out recalculation.
  // Early clock-out rules apply only to employees who clocked in on time;
  // otherwise a valid LATE record (for example, 10:00 for a 09:00 shift)
  // was incorrectly overwritten as HALF DAY.
  const halfShiftMs = Math.max(schedule.shiftEnd - schedule.shiftStart, 0) / 2;
  if (totalMs < halfShiftMs) {
    finalStatus = "ABSENT";
  } else if (finalStatus === "PRESENT") {
    if (outTime < schedule.halfDayEarlyLimit) {
      finalStatus = "HALF DAY";
    } else if (outTime < schedule.shortLeaveEarlyLimit) {
      finalStatus = "SHORT LEAVE";
    }
  }

  return {
    status: finalStatus,
    lateBy,
    earlyLeave: outTime < schedule.shiftEnd ? formatDuration(schedule.shiftEnd - outTime) : "00:00:00",
    overTime: (hasOvertimeApproved && outTime > schedule.shiftEnd) ? formatDuration(outTime - schedule.shiftEnd) : "00:00:00",
    grossTime: formatDuration(Math.max(totalMs, 0)),
    breakMs,
    totalTime: formatDuration(netWorkedMs(Math.max(totalMs, 0), breakMs))
  };
};

const getIndiaMinutesSinceMidnight = value => {
  const {hour, minute} = getIndiaDateParts(value);
  return (hour * 60) + minute;
};

const formatIndiaDateKey = value => {
  const {year, monthIndex, day} = getIndiaDateParts(value);
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

const addIndiaDays = (value, days) => new Date(value.getTime() + (days * DAY_MS));

const getLeaveCoverageDateKeys = async ({ userId, companyCode, startDate, endDate }) => {
  if (!userId || !companyCode || !startDate || !endDate) return new Set();

  const leaves = await Leave.find({
    user: userId,
    companyCode,
    status: "Approved",
    startDate: { $lte: endDate },
    endDate: { $gte: startDate }
  }).select("startDate endDate").lean();

  const coveredDates = new Set();
  leaves.forEach(leave => {
    const rangeStart = getIndiaDayStart(leave.startDate);
    const rangeEnd = getIndiaDayEnd(leave.endDate);
    for (let cursor = rangeStart; cursor <= rangeEnd; cursor = addIndiaDays(cursor, 1)) {
      coveredDates.add(formatIndiaDateKey(cursor));
    }
  });

  return coveredDates;
};


const formatTime = (date) => {
  const validDate = toValidDate(date);
  return validDate
    ? validDate.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: ATTENDANCE_TIME_ZONE,
    })
    : "";
};

const getAttendanceRecordScore = (record = {}) => {
  const status = String(record.status || "").trim().toUpperCase();
  const hasInTime = Boolean(record.inTime);
  const hasOutTime = Boolean(record.outTime);
  let score = 0;

  if (hasInTime) score += 1000;
  if (hasOutTime) score += 1000;
  if (hasInTime && hasOutTime) score += 500;
  if (!["ABSENT", "WEEKEND"].includes(status)) score += 100;
  if (String(record.companyCode || "").trim() && String(record.companyCode || "").trim().toUpperCase() !== "UNKNOWN") score += 50;
  if (record.clockOutMode) score += 20;
  if (String(record.totalTime || "00:00:00") !== "00:00:00") score += 10;
  if (record.updatedAt) {
    const updatedAt = new Date(record.updatedAt);
    if (!Number.isNaN(updatedAt.getTime())) {
      score += Math.min(Math.floor(updatedAt.getTime() / 1000), 1000);
    }
  }

  return score;
};

const pickBestAttendanceRecord = (records = []) => {
  return records.reduce((best, candidate) => {
    if (!best) return candidate;

    const bestScore = getAttendanceRecordScore(best);
    const candidateScore = getAttendanceRecordScore(candidate);
    if (candidateScore !== bestScore) {
      return candidateScore > bestScore ? candidate : best;
    }

    const candidateUpdatedAt = new Date(candidate.updatedAt || candidate.createdAt || 0).getTime();
    const bestUpdatedAt = new Date(best.updatedAt || best.createdAt || 0).getTime();
    if (candidateUpdatedAt !== bestUpdatedAt) {
      return candidateUpdatedAt > bestUpdatedAt ? candidate : best;
    }

    return best;
  }, null);
};

const dedupeAttendanceRecordsByIndiaDate = (records = []) => {
  const grouped = new Map();

  for (const record of records) {
    const dateKey = formatIndiaDateKey(record.date);
    const bucket = grouped.get(dateKey) || [];
    bucket.push(record);
    grouped.set(dateKey, bucket);
  }

  return [...grouped.entries()].map(([dateKey, bucket]) => ({
    dateKey,
    record: pickBestAttendanceRecord(bucket),
    records: bucket,
  }));
};

const buildLocationPayload = ({ latitude, longitude, accuracy, distanceFromOfficeMeters, address, placeName, branchName }) => {
  if (latitude === undefined || longitude === undefined) return null;

  const location = {
    latitude: Number(latitude),
    longitude: Number(longitude),
  };

  if (accuracy !== undefined && accuracy !== null && accuracy !== "") {
    location.accuracy = Number(accuracy);
  }

  if (distanceFromOfficeMeters !== undefined && distanceFromOfficeMeters !== null && Number.isFinite(Number(distanceFromOfficeMeters))) {
    location.distanceFromOfficeMeters = Math.round(Number(distanceFromOfficeMeters));
  }

  if (address && typeof address === 'string') {
    location.address = address.trim();
  }
  if (placeName && typeof placeName === 'string') {
    location.placeName = placeName.trim();
  } else if (location.address) {
    location.placeName = location.address;
  }
  if (branchName && typeof branchName === 'string') {
    location.branchName = branchName.trim();
  }

  return location;
};

const toFiniteCoordinate = value => {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
};

const enrichLocationWithBranchDistance = (location, branchOfficeLoc, defaultBranchName) => {
  if (!location || toFiniteCoordinate(location.latitude) === null || toFiniteCoordinate(location.longitude) === null) {
    return location;
  }
  const enriched = { ...location };
  if (!enriched.branchName && defaultBranchName) {
    enriched.branchName = defaultBranchName;
  }
  if (enriched.distanceFromOfficeMeters == null && branchOfficeLoc && toFiniteCoordinate(branchOfficeLoc.latitude) !== null && toFiniteCoordinate(branchOfficeLoc.longitude) !== null) {
    enriched.distanceFromOfficeMeters = Math.round(calculateDistanceMeters(
      Number(branchOfficeLoc.latitude),
      Number(branchOfficeLoc.longitude),
      Number(enriched.latitude),
      Number(enriched.longitude)
    ));
  }
  return enriched;
};

const calculateDistanceMeters = (lat1, lon1, lat2, lon2) => {
  const earthRadiusMeters = 6371000;
  const toRadians = degrees => degrees * (Math.PI / 180);
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const startLat = toRadians(lat1);
  const endLat = toRadians(lat2);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(startLat) * Math.cos(endLat) * Math.sin(dLon / 2) ** 2;
  return earthRadiusMeters * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

const validateCompanyLocationRange = ({ company, latitude, longitude, actionLabel }) => {
  const officeLatitude = toFiniteCoordinate(company?.officeLocation?.latitude);
  const officeLongitude = toFiniteCoordinate(company?.officeLocation?.longitude);
  const userLatitude = toFiniteCoordinate(latitude);
  const userLongitude = toFiniteCoordinate(longitude);
  const allowedRadiusEnabled = company?.officeLocation?.allowedRadiusEnabled !== false;
  const allowedRadiusMeters = Number(company?.officeLocation?.allowedRadiusMeters || 100);

  if (userLatitude === null || userLongitude === null) {
    return {
      ok: false,
      status: 400,
      message: "Valid location coordinates are required for attendance."
    };
  }

  if (!allowedRadiusEnabled) {
    return {
      ok: true,
      distanceMeters: null,
      allowedRadiusMeters: null,
      allowedRadiusEnabled: false
    };
  }

  if (officeLatitude === null || officeLongitude === null) {
    return {
      ok: false,
      status: 400,
      message: "Company office location is not configured. Please add latitude and longitude in company settings."
    };
  }

  const distanceMeters = calculateDistanceMeters(officeLatitude, officeLongitude, userLatitude, userLongitude);

  if (distanceMeters > allowedRadiusMeters) {
    return {
      ok: false,
      status: 403,
      distanceMeters,
      allowedRadiusMeters,
      message: `You are outside the allowed office area. ${actionLabel} is allowed within ${Math.round(allowedRadiusMeters)} meters. Your distance is ${Math.round(distanceMeters)} meters.`
    };
  }

  return {
    ok: true,
    distanceMeters,
    allowedRadiusMeters
  };
};

const getAttendanceSettingsContext = async ({ companyCode, userId }) => {
  const [company, userObj] = await Promise.all([
    Company.findOne({ companyCode }),
    User.findById(userId),
  ]);
  let branchId = userObj?.branch || userObj?.branchId;
  let branch = null;
  if (branchId) {
    branch = await Branch.findById(branchId).select("name branchCode dashboardConfig officeLocation address");
  } else if (userObj?.branchCode) {
    branch = await Branch.findOne({ companyCode, branchCode: userObj.branchCode }).select("name branchCode dashboardConfig officeLocation address");
  }
  if (!branch && companyCode) {
    branch = await Branch.findOne({ companyCode, "officeLocation.latitude": { $ne: null } }).select("name branchCode dashboardConfig officeLocation address");
  }

  return {
    company,
    userObj,
    branch,
    attendanceSettings: branch || company,
  };
};

const attendanceModeForSettings = (settings, fallbackSettings = null) => {
  const mode = settings?.dashboardConfig?.find(item => item.componentId === 'clock-in')?.settings?.attendanceMode;
  if (mode && mode !== 'normal' && ['location', 'image', 'both'].includes(mode)) {
    return mode;
  }
  const fallbackMode = fallbackSettings?.dashboardConfig?.find(item => item.componentId === 'clock-in')?.settings?.attendanceMode;
  if (fallbackMode && ['normal', 'location', 'image', 'both'].includes(fallbackMode)) {
    return fallbackMode;
  }
  return ['normal', 'location', 'image', 'both'].includes(mode) ? mode : 'normal';
};

const reportBreakFields = (record, policy, now) => {
  const isOpen = record.inTime && !record.outTime && record.isClockedIn !== false;
  const live = isOpen && breakTotalsFor({ policy, breaks: record.breaks, inTime: record.inTime, now });
  const grossMs = isOpen ? Math.max(0, now - new Date(record.inTime)) : 0;
  return {
    breakMode: record.breakMode || policy.mode,
    scheduledBreaks: record.scheduledBreaks ?? (policy.mode === 'FIXED' && record.inTime ? policy.fixedBreaks : []),
    scheduledBreaksFromCurrentPolicy: !record.scheduledBreaks,
    autoBreaks: live ? live.autoBreaks : record.autoBreaks,
    ...(live ? {
      breakMinutes: live.totalMinutes,
      grossTime: formatDuration(grossMs),
      totalTime: formatDuration(netWorkedMs(grossMs, live.totalMs)),
    } : {}),
  };
};

const resolveSelectedShiftSettings = async (userObj) => {
  if (!userObj?.jobRole) return null;

  let jobRoleDoc = null;
  const jobRoleValue = String(userObj.jobRole);
  const companyScope = userObj.company
    ? { company: userObj.company }
    : (userObj.companyCode ? { companyCode: userObj.companyCode } : {});

  if (mongoose.Types.ObjectId.isValid(jobRoleValue)) {
    jobRoleDoc = await JobRole.findOne({
      _id: jobRoleValue,
      ...companyScope,
      isActive: true
    });
  }

  if (!jobRoleDoc) {
    jobRoleDoc = await JobRole.findOne({
      name: { $regex: new RegExp(`^${jobRoleValue}$`, 'i') },
      ...companyScope,
      isActive: true
    });
  }

  if (!jobRoleDoc) return null;

  const shifts = Array.isArray(jobRoleDoc.shifts) && jobRoleDoc.shifts.length > 0
    ? jobRoleDoc.shifts
    : (jobRoleDoc.shiftSettings ? [jobRoleDoc.shiftSettings] : []);

  return shifts.find(shift => String(shift.shiftId || shift._id || shift.id) === String(userObj.shiftId))
    || jobRoleDoc.shiftSettings
    || shifts[0]
    || null;
};


const isValidObjectId = (id) => {
  return mongoose.Types.ObjectId.isValid(id);
}; 


const findAttendanceRecord = async (id, updateData = {}) => {
  if (isValidObjectId(id)) {
    return await Attendance.findById(id);
  }
  
  if (id.startsWith('absent_')) {
    const parts = id.split('_');
    if (parts.length < 3) {
      throw new Error("Invalid absent record ID format");
    }
    
    const userId = parts[1];
    const dateStr = parts[2];
    
    const user = await User.findById(userId).select('companyCode').lean();
    if (!user) {
      throw new Error("User not found");
    }
    
    const searchDate = parseIndiaDateOnly(dateStr);
    const endOfDay = getIndiaDayEnd(searchDate);
    
    let record = await Attendance.findOne({
      user: userId,
      date: { $gte: searchDate, $lte: endOfDay }
    }).populate("user", "name email employeeType companyCode jobRole jobRoleName department departmentName branch branchName");
    
    if (!record) {
      record = await Attendance.findOne({
        user: userId,
        date: searchDate
      }).populate("user", "name email employeeType companyCode jobRole jobRoleName department departmentName branch branchName");
    }

    if (!record) {
      try {
        record = new Attendance({
          user: userId,
          date: searchDate,
          companyCode: user.companyCode,
          inTime: null,
          outTime: null,
          status: "ABSENT",
          lateBy: "00:00:00",
          earlyLeave: "00:00:00",
          overTime: "00:00:00",
          totalTime: "00:00:00",
          isClockedIn: false
        });
        
        await record.save();
        record = await Attendance.findById(record._id).populate("user", "name email employeeType companyCode jobRole jobRoleName department departmentName branch branchName");
      } catch (err) {
        if (err.code === 11000) {
          record = await Attendance.findOne({
            user: userId,
            date: { $gte: searchDate, $lte: endOfDay }
          }).populate("user", "name email employeeType companyCode jobRole jobRoleName department departmentName branch branchName");
          if (!record) {
            record = await Attendance.findOne({
              user: userId,
              date: searchDate
            }).populate("user", "name email employeeType companyCode jobRole jobRoleName department departmentName branch branchName");
          }
        } else {
          throw err;
        }
      }
    }
    
    return record;
  }
  
  return null;
};


const getUserCompanyCode = async (userId) => {
  try {
    const user = await User.findById(userId).select('companyCode company');
    if (user) {
      return user.companyCode || (user.company ? user.company.companyCode : null);
    }
    return null;
  } catch (error) {
    console.error("Error getting user company code:", error);
    return null;
  }
};


const canAccessAttendance = (requestingUser, targetCompanyCode) => {
  const userCompanyCode = requestingUser.companyCode || (requestingUser.company ? requestingUser.company.companyCode : null);
  
  
  return userCompanyCode === targetCompanyCode;
};

const notifyEmployeeAttendancePage = async ({
  req,
  userId,
  type,
  title,
  message,
  attendanceId,
  status,
  time,
  extraData = {},
}) => {
  try {
    const companyId = getCompanyId(req.user);
    void 0;

    await notifyPageUsers({
      companyId,
      targetPath: '/ciisUser/emp-attendance',
      targetScreen: 'Employee Attendance',
      excludeUserIds: [userId],
      privilegedOnly: true,
      type,
      title,
      message,
      actor: userId,
      data: {
        attendanceId,
        userId,
        userName: req.user.name,
        status,
        time,
        targetPath: '/ciisUser/emp-attendance',
        targetScreen: 'Employee Attendance',
        ...extraData,
      },
      priority: 'medium',
    });

    void 0;
  } catch (error) {
    console.error('[ATTENDANCE NOTIFICATION] failed', {
      at: new Date().toISOString(),
      message: error.message,
      stack: error.stack,
    });
  }
};


const clockIn = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "User company code not found. Please contact admin." 
      });
    }

    // 1. Fetch branch-scoped settings to read attendance mode
    const { attendanceSettings, userObj, branch, company } = await getAttendanceSettingsContext({ companyCode: userCompanyCode, userId });
    
    if (!userObj) {
      return res.status(404).json({ message: "User not found" });
    }

    if (userObj.companyCode && userCompanyCode && userObj.companyCode !== userCompanyCode) {
      return res.status(403).json({ message: "Access denied. Cross-company attendance is forbidden." });
    }

    const attendanceMode = attendanceModeForSettings(attendanceSettings, company);

    const { latitude, longitude, accuracy, selfieUrl } = req.body;

    // 2. Validate Geolocation/Selfie based on company requirements (WFH determined strictly by user's DB record)
    let locationRange = null;
    const isWfh = isWorkFromHomeEmployee(userObj) || isWorkFromHomeEmployee(req.user);
    const shouldEnforceLocation =
      (attendanceMode === 'location' || attendanceMode === 'both') && !isWfh;
    if (shouldEnforceLocation) {
      if (latitude === undefined || longitude === undefined) {
        return res.status(400).json({
          message: "Location coordinates (latitude and longitude) are required for attendance."
        });
      }

      locationRange = validateCompanyLocationRange({
        company: attendanceSettings,
        latitude,
        longitude,
        actionLabel: "Clock-in"
      });

      if (!locationRange.ok) {
        return res.status(locationRange.status).json({
          message: locationRange.message,
          distanceMeters: locationRange.distanceMeters ? Math.round(locationRange.distanceMeters) : undefined,
          allowedRadiusMeters: locationRange.allowedRadiusMeters
        });
      }
    }

    if (attendanceMode === 'image' || attendanceMode === 'both') {
      if (!selfieUrl) {
        return res.status(400).json({
          message: "Selfie/Live image upload is required for attendance."
        });
      }
    }
    
    const now = new Date();
    // 3. Fetch selected JobRole shift timing configuration
    const shiftSettings = await resolveSelectedShiftSettings(userObj);

    const schedule = buildShiftSchedule(now, shiftSettings);
    const shiftSnapshot = buildShiftSnapshot(shiftSettings, schedule);

    // 4. Validate Early Clock-In
    if (now < schedule.earlyClockInStart) {
      return res.status(400).json({
        message: `You cannot clock in too early. Clock-in for ${shiftSnapshot.shiftName} is allowed from ${schedule.earlyClockInStartStr}.`
      });
    }

    if (now > schedule.shiftEnd) {
      return res.status(400).json({
        message: `Your ${shiftSnapshot.shiftName} window is over. Clock-in was allowed between ${schedule.earlyClockInStartStr} and ${schedule.shiftEndStr}.`
      });
    }

    const existingRecord = await Attendance.findOne({
      user: userId,
      date: { $gte: schedule.dateStart, $lte: schedule.dateEnd }
    });

    const isAbsentPlaceholder = existingRecord
      && !existingRecord.inTime
      && !existingRecord.outTime
      && !existingRecord.isClockedIn;

    if (existingRecord && !isAbsentPlaceholder) {
      return res.status(400).json({
        message: "✅ You've already logged your attendance for this shift."
      });
    }

    // The shift has a grace window: do not record/display lateness until the
    // configured grace threshold has actually passed.
    const lateBy = now > schedule.lateGraceLimit ? formatDuration(now - schedule.shiftStart) : "00:00:00";

    // 5. Determine dynamic status
    let status = "PRESENT";
    if (now >= schedule.halfDayLateLimit) {
      status = "HALF DAY";
    } else if (now > schedule.lateGraceLimit && now < schedule.halfDayLateLimit) {
      status = "LATE";
    }

    const attendanceRecord = existingRecord || new Attendance({ user: userId });
    attendanceRecord.date = schedule.dateStart;
    attendanceRecord.inTime = now;
    attendanceRecord.inAttendanceMode = attendanceMode;
    attendanceRecord.outTime = null;
    attendanceRecord.lateBy = lateBy;
    attendanceRecord.status = status;
    attendanceRecord.isClockedIn = true;
    attendanceRecord.totalTime = "00:00:00";
    attendanceRecord.overTime = "00:00:00";
    attendanceRecord.earlyLeave = "00:00:00";
    attendanceRecord.companyCode = userCompanyCode;
    applyShiftSnapshot(attendanceRecord, shiftSnapshot);

    // Save Location & Selfie
    if (latitude !== undefined && longitude !== undefined) {
      const officeLat = toFiniteCoordinate(attendanceSettings?.officeLocation?.latitude ?? company?.officeLocation?.latitude);
      const officeLon = toFiniteCoordinate(attendanceSettings?.officeLocation?.longitude ?? company?.officeLocation?.longitude);
      const userLat = toFiniteCoordinate(latitude);
      const userLon = toFiniteCoordinate(longitude);
      let calculatedDistance = locationRange?.distanceMeters;
      if (calculatedDistance == null && officeLat !== null && officeLon !== null && userLat !== null && userLon !== null) {
        calculatedDistance = calculateDistanceMeters(officeLat, officeLon, userLat, userLon);
      }

      const branchName = branch?.name || userObj?.branchName || company?.companyName || 'Branch';

      attendanceRecord.inLocation = buildLocationPayload({
        latitude,
        longitude,
        accuracy,
        distanceFromOfficeMeters: calculatedDistance,
        address: req.body.address,
        placeName: req.body.placeName || req.body.address,
        branchName
      });
    }
    if (selfieUrl) {
      attendanceRecord.inSelfieUrl = selfieUrl;
    }

    if (isAbsentPlaceholder) {
      attendanceRecord.notes = "Clocked in after the automatic absent mark";
    }

    await attendanceRecord.save();

    try {
      await generateRecurringTasksOnClockIn(userId, now);
    } catch (recErr) {
      console.error('Recurring task generation on clock-in failed:', recErr.message);
    }

    const populatedRecord = await Attendance.findById(attendanceRecord._id)
      .populate({
        path: "user",
        select: "name email employeeId employeeType companyCode jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName",
        populate: {
          path: "company",
          select: "companyCode companyName"
        }
      });

    notifyEmployeeAttendancePage({
      req,
      userId,
      type: 'attendance_clock_in',
      title: 'Employee Clock In',
      message: `${req.user.name || 'An employee'} clocked in at ${formatTime(now)}`,
      attendanceId: attendanceRecord._id,
      status,
      time: now,
    });

    res.status(200).json({
      message: "Clocked in successfully",
      data: {
        ...populatedRecord.toObject(),
        login: formatTime(populatedRecord.inTime),
        status: populatedRecord.status
      }
    });
  } catch (err) {
    console.error("Clock In Error:", err.message);
    res.status(500).json({ 
      message: "Server error while clocking in",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const clockOut = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    // 1. Fetch branch-scoped settings to read attendance mode requirements
    const { attendanceSettings, userObj, branch, company } = await getAttendanceSettingsContext({ companyCode: userCompanyCode, userId });

    if (!userObj) {
      return res.status(404).json({ message: "User not found" });
    }

    if (userObj.companyCode && userCompanyCode && userObj.companyCode !== userCompanyCode) {
      return res.status(403).json({ message: "Access denied. Cross-company attendance is forbidden." });
    }

    const attendanceMode = attendanceModeForSettings(attendanceSettings, company);

    const { latitude, longitude, accuracy, selfieUrl } = req.body;

    // 2. Validate Geolocation/Selfie based on company requirements (WFH determined strictly by user's DB record)
    let locationRange = null;
    const isWfh = isWorkFromHomeEmployee(userObj) || isWorkFromHomeEmployee(req.user);
    const shouldEnforceLocation =
      (attendanceMode === 'location' || attendanceMode === 'both') && !isWfh;
    if (shouldEnforceLocation) {
      if (latitude === undefined || longitude === undefined) {
        return res.status(400).json({
          message: "Location coordinates (latitude and longitude) are required to clock out."
        });
      }

      locationRange = validateCompanyLocationRange({
        company: attendanceSettings,
        latitude,
        longitude,
        actionLabel: "Clock-out"
      });

      if (!locationRange.ok) {
        return res.status(locationRange.status).json({
          message: locationRange.message,
          distanceMeters: locationRange.distanceMeters ? Math.round(locationRange.distanceMeters) : undefined,
          allowedRadiusMeters: locationRange.allowedRadiusMeters
        });
      }
    }

    if (attendanceMode === 'image' || attendanceMode === 'both') {
      if (!selfieUrl) {
        return res.status(400).json({
          message: "Selfie/Live image upload is required to clock out."
        });
      }
    }

    const now = new Date();
    const {start: todayStart, end: todayEnd} = getIndiaDayRange(now);

    let record = await Attendance.findOne({
      user: userId,
      date: { $gte: todayStart, $lte: todayEnd },
      isClockedIn: true
    });

    if (!record) {
      record = await Attendance.findOne({
        user: userId,
        isClockedIn: true,
        inTime: { $gte: addIndiaDays(todayStart, -1), $lte: now }
      }).sort({ inTime: -1 });
    }

    if (!record || record.outTime) {
      return res.status(400).json({ 
        message: "Not clocked in or already clocked out" 
      });
    }

    // 3. Fetch selected JobRole shift settings
    const shiftSettings = record.shiftStart && record.shiftEnd
      ? getRecordShiftSettings(record)
      : await resolveSelectedShiftSettings(userObj);
    const schedule = buildShiftSchedule(record.inTime || now, shiftSettings);
    const shiftSnapshot = buildShiftSnapshot(shiftSettings, schedule);

    if (now > addIndiaDays(schedule.shiftEnd, 1)) {
      return res.status(400).json({
        message: `Clock-out for ${shiftSnapshot.shiftName} is no longer available. Please contact HR to update this attendance.`
      });
    }

    const totalMs = now - new Date(record.inTime);

    // Clocking out while still on a break ends that break at the same moment.
    const {policy: breakPolicy} = await breakPolicyForUser(userObj || req.user);
    const { breaks: closedBreaks, closedCount: closedBreakCount } = closeOpenBreaks(record.breaks || [], now);
    record.breaks = closedBreaks;
    const breakTotals = breakTotalsFor({
      policy: breakPolicy,
      breaks: record.breaks || [],
      inTime: record.inTime,
      outTime: now,
      now,
    });
    record.breakMinutes = breakTotals.totalMinutes;
    record.breakMode = breakPolicy.mode;
    record.autoBreaks = breakTotals.autoBreaks;
    record.scheduledBreaks = breakPolicy.mode === 'FIXED' ? breakPolicy.fixedBreaks : [];
    record.onBreak = false;

    record.outTime = now;
    record.clockOutMode = 'MANUAL';
    record.outAttendanceMode = attendanceMode;
    record.isClockedIn = false;
    record.grossTime = formatDuration(totalMs);
    record.totalTime = formatDuration(netWorkedMs(totalMs, breakTotals.totalMs));

    // Check overtime approval status
    const hasApprovedOvertime = record.hasOvertimeApproved || (await isOvertimeApprovedForUserDate(userId, record.inTime || record.date || now));
    record.hasOvertimeApproved = Boolean(hasApprovedOvertime);

    let calculatedOverTime = "00:00:00";
    let calculatedOverTimeMinutes = 0;
    if (hasApprovedOvertime && now > schedule.shiftEnd) {
      const otMs = Math.max(0, now - schedule.shiftEnd);
      calculatedOverTime = formatDuration(otMs);
      calculatedOverTimeMinutes = Math.floor(otMs / (60 * 1000));
    }

    record.overTime = calculatedOverTime;
    record.overTimeMinutes = calculatedOverTimeMinutes;
    record.earlyLeave = now < schedule.shiftEnd ? formatDuration(schedule.shiftEnd - now) : "00:00:00";
    applyShiftSnapshot(record, shiftSnapshot);

    const shiftCalc = calculateAttendanceByShift({
      inTime: new Date(record.inTime),
      outTime: now,
      shiftSettings,
      currentStatus: record.status,
      hasOvertimeApproved: Boolean(hasApprovedOvertime),
      breakMs: breakTotals.totalMs
    });

    record.status = shiftCalc.status;
    record.lateBy = shiftCalc.lateBy;
    record.earlyLeave = shiftCalc.earlyLeave;
    record.overTime = calculatedOverTime;
    record.overTimeMinutes = calculatedOverTimeMinutes;

    // Save Location & Selfie
    if (latitude !== undefined && longitude !== undefined) {
      const officeLat = toFiniteCoordinate(attendanceSettings?.officeLocation?.latitude ?? company?.officeLocation?.latitude);
      const officeLon = toFiniteCoordinate(attendanceSettings?.officeLocation?.longitude ?? company?.officeLocation?.longitude);
      const userLat = toFiniteCoordinate(latitude);
      const userLon = toFiniteCoordinate(longitude);
      let calculatedDistance = locationRange?.distanceMeters;
      if (calculatedDistance == null && officeLat !== null && officeLon !== null && userLat !== null && userLon !== null) {
        calculatedDistance = calculateDistanceMeters(officeLat, officeLon, userLat, userLon);
      }

      const branchName = branch?.name || userObj?.branchName || company?.companyName || 'Branch';

      record.outLocation = buildLocationPayload({
        latitude,
        longitude,
        accuracy,
        distanceFromOfficeMeters: calculatedDistance,
        address: req.body.address,
        placeName: req.body.placeName || req.body.address,
        branchName
      });
    }
    if (selfieUrl) {
      record.outSelfieUrl = selfieUrl;
    }

    if (!record.companyCode && userCompanyCode) {
      record.companyCode = userCompanyCode;
    }

    await record.save();

    if (closedBreakCount > 0) {
      broadcastBreakPresence({
        user: userObj || req.user,
        companyId: getCompanyId(userObj || req.user),
        onBreak: false,
        entry: null,
      });
    }

    const populatedRecord = await Attendance.findById(record._id)
      .populate({
        path: "user",
        select: "name email employeeId employeeType companyCode jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName",
        populate: {
          path: "company",
          select: "companyCode companyName"
        }
      });

    notifyEmployeeAttendancePage({
      req,
      userId,
      type: 'attendance_clock_out',
      title: 'Employee Clock Out',
      message: `${req.user.name || 'An employee'} clocked out at ${formatTime(now)}`,
      attendanceId: record._id,
      status: record.status,
      time: now,
      extraData: {
        totalTime: record.totalTime,
      },
    });

    res.status(200).json({
      message: "Clocked out successfully",
      data: {
        ...populatedRecord.toObject(),
        login: formatTime(populatedRecord.inTime),
        logout: formatTime(populatedRecord.outTime),
        status: populatedRecord.status
      }
    });
  } catch (err) {
    console.error("Clock Out Error:", err.message);
    res.status(500).json({ 
      message: "Server error while clocking out",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const getTodayStatus = async (req, res) => {
  try {
    await refreshAutoClockOuts();

    const userId = req.user._id || req.user.id;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    const now = new Date();
    const {start: todayStart, end: todayEnd} = getIndiaDayRange(now);

    let today = await Attendance.findOne({ 
      user: userId, 
      date: { $gte: todayStart, $lte: todayEnd } 
    });

    if (!today) {
      today = await Attendance.findOne({
        user: userId,
        isClockedIn: true,
        inTime: { $gte: addIndiaDays(todayStart, -1), $lte: now }
      }).sort({ inTime: -1 });
    }

    if (!today) {
      const { userObj } = await getAttendanceSettingsContext({ companyCode: userCompanyCode, userId });
      const shiftSettings = await resolveSelectedShiftSettings(userObj);
      const schedule = buildShiftSchedule(now, shiftSettings);
      const deptDoc = await resolveUserDepartmentDoc(userObj || req.user);
      const todayKey = formatIndiaDateKey(now);
      const leaveKeys = await getLeaveCoverageDateKeys({
        userId,
        companyCode: userCompanyCode,
        startDate: todayStart,
        endDate: todayEnd
      });
      const holidayDoc = await Holiday.findOne({
        $or: [
          { companyCode: userCompanyCode },
          ...(req.user?.company ? [{ company: req.user.company?._id || req.user.company }] : [])
        ],
        isActive: { $ne: false },
        date: { $gte: todayStart, $lte: todayEnd }
      }).select('title').lean();

      const isLeaveToday = leaveKeys.has(todayKey);
      const isHolidayToday = Boolean(holidayDoc);
      const weekOffContext = await buildWeekOffContext(userObj || req.user, deptDoc);
      const isWeekendToday = isWeekOffDay(weekOffContext, now);

      if (isLeaveToday || isHolidayToday || isWeekendToday) {
        const offStatus = isHolidayToday ? "HOLIDAY" : isLeaveToday ? "LEAVE" : "WEEKEND";
        return res.status(200).json({
          isClockedIn: false,
          status: offStatus,
          holidayName: holidayDoc?.title,
          shiftId: shiftSettings?.shiftId,
          shiftName: shiftSettings?.shiftName,
          shiftStart: schedule.shiftStartStr,
          shiftEnd: schedule.shiftEndStr,
          shiftTime: formatShiftTimeWindow(schedule.shiftStartStr, schedule.shiftEndStr),
          message: isHolidayToday
            ? `Holiday: ${holidayDoc?.title || 'Company Holiday'}`
            : isLeaveToday
              ? "On Approved Leave"
              : "Weekly Off"
        });
      }
      
      if (now > schedule.shiftEnd) {
        return res.status(200).json({
          isClockedIn: false,
          status: "ABSENT",
          shiftId: shiftSettings?.shiftId,
          shiftName: shiftSettings?.shiftName,
          shiftStart: schedule.shiftStartStr,
          shiftEnd: schedule.shiftEndStr,
          shiftTime: formatShiftTimeWindow(schedule.shiftStartStr, schedule.shiftEndStr),
          message: "No attendance recorded for your shift"
        });
      }
      
      return res.status(200).json({ 
        isClockedIn: false,
        shiftId: shiftSettings?.shiftId,
        shiftName: shiftSettings?.shiftName,
        shiftStart: schedule.shiftStartStr,
        shiftEnd: schedule.shiftEndStr,
        shiftTime: formatShiftTimeWindow(schedule.shiftStartStr, schedule.shiftEndStr),
        message: "No attendance recorded yet"
      });
    }

    const isClockedInNow = today.isClockedIn === true || (!today.outTime && Boolean(today.inTime));
    const formattedLogin = today.inTime ? formatTime(today.inTime) : "";
    const formattedLogout = (!isClockedInNow && today.outTime) ? formatTime(today.outTime) : "";

    let shiftStart = today.shiftStart;
    let shiftEnd = today.shiftEnd;
    let shiftName = today.shiftName;
    let shiftId = today.shiftId;
    let shiftType = today.shiftType;

    if (!shiftStart || !shiftEnd) {
      const { userObj } = await getAttendanceSettingsContext({ companyCode: userCompanyCode, userId });
      const shiftSettings = await resolveSelectedShiftSettings(userObj);
      if (shiftSettings) {
        shiftStart = shiftStart || shiftSettings.shiftStart;
        shiftEnd = shiftEnd || shiftSettings.shiftEnd;
        shiftName = shiftName || shiftSettings.shiftName;
        shiftId = shiftId || shiftSettings.shiftId;
        shiftType = shiftType || shiftSettings.shiftType;
      }
    }

    const shiftTime = formatShiftTimeWindow(shiftStart, shiftEnd);

    // Break state, so the working-time timer can stop while a break is running.
    const {userObj: breakUserObj, attendanceSettings, company} = await getAttendanceSettingsContext({companyCode: userCompanyCode, userId});
    const {policy: breakPolicy} = await breakPolicyForUser(breakUserObj || req.user);
    const liveBreaks = breakTotalsFor({
      policy: breakPolicy,
      breaks: today.breaks || [],
      inTime: today.inTime,
      outTime: isClockedInNow ? null : today.outTime,
      now,
    });
    const liveGrossMs = today.inTime
      ? Math.max(0, (isClockedInNow ? now.getTime() : new Date(today.outTime || now).getTime()) - new Date(today.inTime).getTime())
      : 0;
    const runningBreak = isClockedInNow
      ? (today.breaks || []).find(entry => entry?.start && !entry.end) || null
      : null;

    res.status(200).json({
      ...today.toObject(),
      shiftId,
      shiftName,
      shiftType,
      shiftStart,
      shiftEnd,
      shiftTime,
      login: formattedLogin,
      logout: formattedLogout,
      outTime: isClockedInNow ? null : today.outTime,
      isClockedIn: isClockedInNow,
      status: today.status,
      attendanceMode: attendanceModeForSettings(attendanceSettings, company),
      breakMode: today.breakMode || breakPolicy.mode,
      scheduledBreaks: today.scheduledBreaks ?? (breakPolicy.mode === 'FIXED' && today.inTime ? breakPolicy.fixedBreaks : []),
      scheduledBreaksFromCurrentPolicy: !today.scheduledBreaks,
      autoBreaks: isClockedInNow ? liveBreaks.autoBreaks : today.autoBreaks,
      onBreak: Boolean(runningBreak),
      breakStartedAt: runningBreak?.start || null,
      breakLabel: runningBreak?.label || '',
      breakMinutes: liveBreaks.totalMinutes,
      grossTime: formatDuration(liveGrossMs),
      workingTime: formatDuration(netWorkedMs(liveGrossMs, liveBreaks.totalMs)),
      workingSeconds: Math.floor(netWorkedMs(liveGrossMs, liveBreaks.totalMs) / 1000)
    });
  } catch (err) {
    console.error("Get Today Status Error:", err.message);
    res.status(500).json({ 
      message: "Server error while checking status",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const getAttendanceList = async (req, res) => {
  try {
    await refreshAutoClockOuts();

    const userId = req.user._id || req.user.id;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    const { month, year } = req.query;
    
    
    const targetUserId = req.params.userId || userId;
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "User company code not found" 
      });
    }
    
    
    const targetUser = await User.findById(targetUserId)
      .select('name email employeeType companyCode company jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName weekOffDays createdAt')
      .populate('department', 'name workingDays workingDayHistory');
    if (!targetUser || targetUser.companyCode !== userCompanyCode) {
      return res.status(403).json({ 
        message: "Access denied. User belongs to different company." 
      });
    }
    const resolvedTargetDept = await resolveUserDepartmentDoc(targetUser);
    const targetWeekOffContext = await buildWeekOffContext(targetUser, resolvedTargetDept);
    
    let query = { 
      user: targetUserId,
      companyCode: userCompanyCode
    };
    
    let allDates = [];
    let isAllTime = false;
    let startDate, endDate;
    
    
    if (month === undefined || year === undefined || month === 'all' || year === 'all') {
      isAllTime = true;
      
      
      const user = await User.findById(targetUserId).select('createdAt');
      const userJoinDate = user?.createdAt || new Date(2020, 0, 1);
      
      startDate = getIndiaDayStart(userJoinDate);
      endDate = getIndiaDayEnd(new Date());
      
      query.date = { $gte: startDate, $lte: endDate };
      
      void 0;
    } else {
      
      const queryMonth = parseInt(month);
      const queryYear = parseInt(year);
      const todayEnd = getIndiaDayEnd(new Date());
      
      startDate = indiaDateTimeToUtc(queryYear, queryMonth, 1);
      endDate = indiaDateTimeToUtc(queryYear, queryMonth + 1, 0, 23, 59, 59, 999);
      if (endDate > todayEnd) {
        endDate = todayEnd;
      }
      
      query.date = { $gte: startDate, $lte: endDate };
    }

    
    let currentDate = new Date(startDate);
    while (currentDate <= endDate) {
      allDates.push(new Date(currentDate));
      currentDate = addIndiaDays(currentDate, 1);
    }

    void 0;

    
    const [targetShiftSettings, { policy: targetBreakPolicy }, { attendanceSettings, company }] = await Promise.all([
      resolveSelectedShiftSettings(targetUser),
      breakPolicyForUser(targetUser),
      getAttendanceSettingsContext({ companyCode: userCompanyCode, userId: targetUserId }),
    ]);
    const attendanceMode = attendanceModeForSettings(attendanceSettings, company);
    const reportNow = new Date();
    const leaveCoverageDateKeys = await getLeaveCoverageDateKeys({
      userId: targetUserId,
      companyCode: userCompanyCode,
      startDate,
      endDate
    });

    const list = await Attendance.find(query)
      .populate({
        path: "user",
        select: "name email employeeId employeeType companyCode jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName",
        populate: {
          path: "company",
          select: "companyCode companyName"
        }
      })
      .sort({ date: 1 })
      .lean();

    
    const approvedOtRequests = await OvertimeRequest.find({
      user: targetUserId,
      status: 'Approved'
    }).select('requestType dateKeys month calculationType requestedHours').lean();

    const approvedOtDateMap = new Map();
    approvedOtRequests.forEach(req => {
      const isFullDay = req.calculationType === 'FULL_DAY_PRESENT';
      if (req.requestType === 'FULL_MONTH' && req.month) {
        const [y, m] = req.month.split('-').map(Number);
        const daysInM = new Date(y, m, 0).getDate();
        for (let d = 1; d <= daysInM; d++) {
          approvedOtDateMap.set(
            `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
            { calculationType: req.calculationType, requestedHours: req.requestedHours, isFullDay }
          );
        }
      } else if (Array.isArray(req.dateKeys)) {
        req.dateKeys.forEach(k => {
          approvedOtDateMap.set(k, { calculationType: req.calculationType, requestedHours: req.requestedHours, isFullDay });
        });
      }
    });

    const holidayQuery = {
      $or: [
        { companyCode: userCompanyCode },
        ...(targetUser.company ? [{ company: targetUser.company }] : [])
      ],
      isActive: { $ne: false },
      date: { $gte: startDate, $lte: endDate }
    };
    const holidays = await Holiday.find(holidayQuery).select('title date description').lean();
    const holidayDateMap = new Map();
    holidays.forEach(h => {
      const hDateKey = formatIndiaDateKey(h.date);
      holidayDateMap.set(hDateKey, h.title || 'Holiday');
    });

    const existingRecordsMap = {};
    dedupeAttendanceRecordsByIndiaDate(list).forEach(({ dateKey, record }) => {
      existingRecordsMap[dateKey] = record;
    });

    
    const completeList = allDates.map(date => {
      const dateKey = formatIndiaDateKey(date);

      if (existingRecordsMap[dateKey]) {
        
        const record = existingRecordsMap[dateKey];
        const recordObject = record.toObject ? record.toObject() : record;
        const fallbackSchedule = buildShiftSchedule(record.date, targetShiftSettings);
        const fallbackShift = buildShiftSnapshot(targetShiftSettings || {}, fallbackSchedule);
        const hasPunch = Boolean(recordObject.inTime || recordObject.outTime);
        const isLeaveCoveredDay = leaveCoverageDateKeys.has(dateKey) && !hasPunch;
        const isHolidayDay = holidayDateMap.has(dateKey) && !hasPunch;
        const isWeekendDay = isWeekOffDay(targetWeekOffContext, date);
        const isClockedIn = recordObject.isClockedIn === true || (!recordObject.outTime && Boolean(recordObject.inTime));
        const formattedLogin = recordObject.inTime ? formatTime(recordObject.inTime) : "";
        const formattedLogout = (!isClockedIn && recordObject.outTime) ? formatTime(recordObject.outTime) : "";

        const effectiveShiftStart = recordObject.shiftStart || fallbackShift.shiftStart;
        const effectiveShiftEnd = recordObject.shiftEnd || fallbackShift.shiftEnd;
        const effectiveShiftName = recordObject.shiftName || fallbackShift.shiftName;
        const effectiveShiftTime = recordObject.shiftTime || formatShiftTimeWindow(effectiveShiftStart, effectiveShiftEnd);

        const approvedOtInfo = approvedOtDateMap.get(dateKey);
        const effectiveHasOvertimeApproved = Boolean(approvedOtInfo);
        const isFullDayOt = Boolean(approvedOtInfo?.isFullDay);
        let effectiveOverTime = "00:00:00";
        let effectiveOverTimeMinutes = 0;

        if (effectiveHasOvertimeApproved) {
          if (isFullDayOt) {
            effectiveOverTime = "Full Day";
            effectiveOverTimeMinutes = 540;
          } else if (recordObject.clockOutMode !== 'AUTO') {
            if (recordObject.overTime && recordObject.overTime !== '00:00:00' && recordObject.overTime !== 'Full Day') {
              effectiveOverTime = recordObject.overTime;
              effectiveOverTimeMinutes = recordObject.overTimeMinutes || 0;
            } else if (recordObject.outTime && recordObject.shiftEnd) {
              const outD = new Date(recordObject.outTime);
              const shiftEndD = new Date(recordObject.shiftEnd);
              if (outD > shiftEndD) {
                const otMs = Math.max(0, outD - shiftEndD);
                effectiveOverTime = formatDuration(otMs);
                effectiveOverTimeMinutes = Math.floor(otMs / (60 * 1000));
              } else if (Number(approvedOtInfo?.requestedHours || 0) > 0) {
                effectiveOverTime = formatDuration(Number(approvedOtInfo.requestedHours) * 3600 * 1000);
                effectiveOverTimeMinutes = Number(approvedOtInfo.requestedHours) * 60;
              }
            } else if (Number(approvedOtInfo?.requestedHours || 0) > 0) {
              effectiveOverTime = formatDuration(Number(approvedOtInfo.requestedHours) * 3600 * 1000);
              effectiveOverTimeMinutes = Number(approvedOtInfo.requestedHours) * 60;
            }
          }
        }

        let resolvedStatus = record.status || 'ABSENT';
        if (isFullDayOt) {
          resolvedStatus = 'PRESENT';
        } else if (isLeaveCoveredDay) {
          resolvedStatus = 'LEAVE';
        } else if (isHolidayDay) {
          resolvedStatus = 'HOLIDAY';
        } else if (isWeekendDay && !hasPunch) {
          resolvedStatus = 'WEEKEND';
        } else if (isWeekendDay && hasPunch && ['HALF DAY', 'SHORT LEAVE', 'LATE'].includes(String(resolvedStatus).toUpperCase())) {
          // Do not penalize weekend extra work as Half Day / Late (ATT-03)
          resolvedStatus = 'PRESENT';
        } else if (isWeekendDay && hasPunch && String(resolvedStatus).toUpperCase() === 'ABSENT') {
          // A too-short punch on a weekly off stays a weekly off, not absent
          resolvedStatus = 'WEEKEND';
        }

        return {
          ...recordObject,
          ...reportBreakFields(recordObject, targetBreakPolicy, reportNow),
          attendanceMode,
          isWeeklyOff: isWeekendDay,
          dateKey,
          hasOvertimeApproved: effectiveHasOvertimeApproved,
          overtimeCalculationType: approvedOtInfo?.calculationType || 'BY_HOURS',
          isFullDayOt,
          overTime: effectiveOverTime,
          overTimeMinutes: effectiveOverTimeMinutes,
          shiftId: recordObject.shiftId || fallbackShift.shiftId,
          shiftName: effectiveShiftName,
          shiftType: recordObject.shiftType || fallbackShift.shiftType,
          shiftStart: effectiveShiftStart,
          shiftEnd: effectiveShiftEnd,
          shiftTime: effectiveShiftTime,
          earlyClockInStart: recordObject.earlyClockInStart || fallbackShift.earlyClockInStart,
          lateGraceLimit: recordObject.lateGraceLimit || fallbackShift.lateGraceLimit,
          halfDayLateLimit: recordObject.halfDayLateLimit || fallbackShift.halfDayLateLimit,
          shortLeaveEarlyLimit: recordObject.shortLeaveEarlyLimit || fallbackShift.shortLeaveEarlyLimit,
          halfDayEarlyLimit: recordObject.halfDayEarlyLimit || fallbackShift.halfDayEarlyLimit,
          shiftWindow: recordObject.shiftWindow || fallbackShift.shiftWindow,
          login: formattedLogin,
          logout: formattedLogout,
          inTime: recordObject.inTime || null,
          outTime: isClockedIn ? null : (recordObject.outTime || null),
          status: resolvedStatus,
          holidayName: isHolidayDay ? holidayDateMap.get(dateKey) : undefined
        };
      } else {
        const isHoliday = holidayDateMap.has(dateKey);
        const isWeekend = isWeekOffDay(targetWeekOffContext, date);
        const fallbackSchedule = buildShiftSchedule(date, targetShiftSettings);
        const fallbackShift = buildShiftSnapshot(targetShiftSettings || {}, fallbackSchedule);
        const fallbackShiftTime = fallbackShift.shiftTime || formatShiftTimeWindow(fallbackShift.shiftStart, fallbackShift.shiftEnd);
        const isLeaveCoveredDay = leaveCoverageDateKeys.has(dateKey);

        const status = isHoliday
          ? "HOLIDAY"
          : isWeekend
            ? "WEEKEND"
            : isLeaveCoveredDay
              ? "LEAVE"
              : "ABSENT";

        return {
          _id: `${status.toLowerCase()}_${targetUserId}_${dateKey}`,
          dateKey,
          user: {
            _id: targetUserId,
            name: targetUser?.name || 'User',
            email: targetUser?.email,
            employeeType: targetUser?.employeeType,
            companyCode: userCompanyCode
          },
          date: date,
          inTime: null,
          outTime: null,
          status,
          attendanceMode,
          isWeeklyOff: isWeekend,
          holidayName: isHoliday ? holidayDateMap.get(dateKey) : undefined,
          lateBy: "00:00:00",
          earlyLeave: "00:00:00",
          overTime: "00:00:00",
          totalTime: "00:00:00",
          isClockedIn: false,
          companyCode: userCompanyCode,
          shiftId: fallbackShift.shiftId,
          shiftName: fallbackShift.shiftName,
          shiftType: fallbackShift.shiftType,
          shiftStart: fallbackShift.shiftStart,
          shiftEnd: fallbackShift.shiftEnd,
          shiftTime: fallbackShiftTime,
          earlyClockInStart: fallbackShift.earlyClockInStart,
          lateGraceLimit: fallbackShift.lateGraceLimit,
          halfDayLateLimit: fallbackShift.halfDayLateLimit,
          shortLeaveEarlyLimit: fallbackShift.shortLeaveEarlyLimit,
          halfDayEarlyLimit: fallbackShift.halfDayEarlyLimit,
          shiftWindow: fallbackShift.shiftWindow,
          notes: isWeekend ? "Weekend" : (isLeaveCoveredDay ? "On leave" : "No attendance recorded"),
          createdAt: date,
          updatedAt: date,
          login: "",
          logout: ""
        };
      }
    });

    
    completeList.sort((a, b) => new Date(b.date) - new Date(a.date));

    res.status(200).json({
      message: isAllTime 
        ? `All time attendance records fetched successfully from ${formatIndiaDateKey(startDate)} to ${formatIndiaDateKey(endDate)}` 
        : `Attendance records fetched for ${indiaDateTimeToUtc(parseInt(year), parseInt(month), 1).toLocaleString('default', { month: 'long', year: 'numeric', timeZone: ATTENDANCE_TIME_ZONE })}`,
      data: completeList
    });

  } catch (err) {
    console.error("Get Attendance List Error:", err.message);
    res.status(500).json({ 
      message: "Server error while fetching attendance",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const getAllUsersAttendance = async (req, res) => {
  try {
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    const { date, userId } = req.query;
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 31, maxLimit: 1000 });
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "Company code not found" 
      });
    }
    
    let filter = { companyCode: userCompanyCode };
    const branchUserIds = await getBranchScopedUserIds(req, userCompanyCode);
    if (branchUserIds) {
      if (branchUserIds.length === 0) {
        return res.status(200).json({
          message: "All attendance records fetched successfully",
          data: [],
          count: 0,
          total: 0,
          pagination: buildPaginationMeta({ page, limit, total: 0 })
        });
      }
      filter.user = { $in: branchUserIds };
    }
    
    
    if (userId && isValidObjectId(userId)) {
      if (filter.user?.$in) {
        filter.user = filter.user.$in.some(id => String(id) === String(userId)) ? userId : null;
      } else {
        filter.user = userId;
      }
    }

    if (date) {
      const {start, end} = getIndiaDayRange(parseIndiaDateOnly(date));
      filter.date = { $gte: start, $lte: end };
    }

    // Return schedule metadata even for employees with no persisted attendance row.
    // Keep it on page 1 so paginated exports do not repeat these company-scoped queries.
    let weeklyOffUserIds, approvedLeaveUserIds, holidayName;
    if (date && page === 1) {
      const userFilter = { companyCode: userCompanyCode };
      if (filter.user !== undefined) userFilter._id = filter.user;
      const users = await User.find(userFilter).select('_id department departmentName weekOffDays').lean();
      const [departments, swaps, leaves, holiday] = await Promise.all([
        Department.find({ companyCode: userCompanyCode }).select('name workingDays workingDayHistory').lean(),
        WeekOffRequest.find({
          user: { $in: users.map(user => user._id) },
          status: 'Approved',
          weekStartKey: weekStartKeyOf(date),
        }).select('user weekStartKey fromDateKey toDateKey status').lean(),
        Leave.find({
          user: { $in: users.map(user => user._id) },
          companyCode: userCompanyCode,
          status: 'Approved',
          startDate: { $lte: filter.date.$lte },
          endDate: { $gte: filter.date.$gte },
        }).select('user').lean(),
        Holiday.findOne({
          $or: [
            { companyCode: userCompanyCode },
            ...(req.user.company ? [{ company: req.user.company._id || req.user.company }] : []),
          ],
          isActive: { $ne: false },
          date: filter.date,
        }).select('title').lean(),
      ]);
      weeklyOffUserIds = weeklyOffUserIdsForDate(users, departments, swaps, date);
      approvedLeaveUserIds = [...new Set(leaves.map(leave => String(leave.user)))];
      holidayName = holiday && (holiday.title || 'Holiday');
    }

    const [records, total, reportPolicies, companyDoc, allBranches] = await Promise.all([
      Attendance.find(filter)
        .populate({
          path: "user",
          select: "name email employeeId employeeType companyCode jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName",
          populate: [
            {
              path: "company",
              select: "companyCode companyName officeLocation"
            },
            {
              path: "branch",
              select: "name branchCode officeLocation address"
            }
          ]
        })
        .sort({ date: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Attendance.countDocuments(filter),
      buildCompanyPolicyResolver({ company: req.user.company?._id || req.user.company || req.user.companyId, companyCode: userCompanyCode }),
      Company.findOne({ companyCode: userCompanyCode }).select('companyCode companyName officeLocation').lean(),
      Branch.find({ companyCode: userCompanyCode }).select('name branchCode officeLocation address').lean(),
    ]);

    const branchMap = new Map();
    if (Array.isArray(allBranches)) {
      for (const b of allBranches) {
        branchMap.set(String(b._id), b);
        if (b.branchCode) branchMap.set(String(b.branchCode).toUpperCase(), b);
      }
    }

    const userIdsInRecords = [...new Set(records.map(r => String(r.user?._id || r.user)).filter(Boolean))];
    const approvedOtRequests = await OvertimeRequest.find({
      user: { $in: userIdsInRecords },
      status: 'Approved'
    }).select('user requestType dateKeys month calculationType requestedHours').lean();

    const userApprovedOtMap = new Map();
    approvedOtRequests.forEach(req => {
      const uId = String(req.user);
      if (!userApprovedOtMap.has(uId)) userApprovedOtMap.set(uId, new Map());
      const userMap = userApprovedOtMap.get(uId);
      const isFullDay = req.calculationType === 'FULL_DAY_PRESENT';

      if (req.requestType === 'FULL_MONTH' && req.month) {
        const [y, m] = req.month.split('-').map(Number);
        const daysInM = new Date(y, m, 0).getDate();
        for (let d = 1; d <= daysInM; d++) {
          userMap.set(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, {
            calculationType: req.calculationType,
            requestedHours: req.requestedHours,
            isFullDay
          });
        }
      } else if (Array.isArray(req.dateKeys)) {
        req.dateKeys.forEach(k => {
          userMap.set(k, {
            calculationType: req.calculationType,
            requestedHours: req.requestedHours,
            isFullDay
          });
        });
      }
    });

    const reportNow = new Date();
    res.status(200).json({ 
      message: "All attendance records fetched successfully",
      data: records.map(record => {
        const uId = String(record.user?._id || record.user);
        const dKey = formatIndiaDateKey(record.date);
        const otInfo = userApprovedOtMap.get(uId)?.get(dKey);
        const effectiveHasOvertimeApproved = Boolean(otInfo);
        const isFullDayOt = Boolean(otInfo?.isFullDay);
        let effectiveOverTime = "00:00:00";
        let effectiveOverTimeMinutes = 0;

        if (effectiveHasOvertimeApproved) {
          if (isFullDayOt) {
            effectiveOverTime = "Full Day";
            effectiveOverTimeMinutes = 540;
          } else if (record.clockOutMode !== 'AUTO') {
            if (record.overTime && record.overTime !== '00:00:00' && record.overTime !== 'Full Day') {
              effectiveOverTime = record.overTime;
              effectiveOverTimeMinutes = record.overTimeMinutes || 0;
            } else if (record.outTime && record.shiftEnd) {
              const outD = new Date(record.outTime);
              const shiftEndD = new Date(record.shiftEnd);
              if (outD > shiftEndD) {
                const otMs = Math.max(0, outD - shiftEndD);
                effectiveOverTime = formatDuration(otMs);
                effectiveOverTimeMinutes = Math.floor(otMs / (60 * 1000));
              } else if (Number(otInfo?.requestedHours || 0) > 0) {
                effectiveOverTime = formatDuration(Number(otInfo.requestedHours) * 3600 * 1000);
                effectiveOverTimeMinutes = Number(otInfo.requestedHours) * 60;
              }
            } else if (Number(otInfo?.requestedHours || 0) > 0) {
              effectiveOverTime = formatDuration(Number(otInfo.requestedHours) * 3600 * 1000);
              effectiveOverTimeMinutes = Number(otInfo.requestedHours) * 60;
            }
          }
        }

        const uBranchId = String(record.user?.branch?._id || record.user?.branch || '');
        const uBranchCode = String(record.user?.branchCode || '').toUpperCase();
        const branchObj = (record.user?.branch && typeof record.user.branch === 'object' && record.user.branch.officeLocation)
          ? record.user.branch
          : (branchMap.get(uBranchId) || (uBranchCode ? branchMap.get(uBranchCode) : null) || (Array.isArray(allBranches) ? allBranches[0] : null));

        const officeLoc = (toFiniteCoordinate(branchObj?.officeLocation?.latitude) !== null && toFiniteCoordinate(branchObj?.officeLocation?.longitude) !== null)
          ? branchObj.officeLocation
          : (toFiniteCoordinate(companyDoc?.officeLocation?.latitude) !== null && toFiniteCoordinate(companyDoc?.officeLocation?.longitude) !== null ? companyDoc.officeLocation : null);

        const branchName = branchObj?.name || record.user?.branchName || companyDoc?.companyName || 'Branch';

        const inLocation = enrichLocationWithBranchDistance(record.inLocation, officeLoc, branchName);
        const outLocation = enrichLocationWithBranchDistance(record.outLocation, officeLoc, branchName);

        return {
          ...record,
          inLocation,
          outLocation,
          ...reportBreakFields(record, reportPolicies.policyFor(record.user || {}), reportNow),
          attendanceMode: reportPolicies.attendanceModeFor(record.user),
          hasOvertimeApproved: effectiveHasOvertimeApproved,
          overtimeCalculationType: otInfo?.calculationType || 'BY_HOURS',
          isFullDayOt,
          overTime: effectiveOverTime,
          overTimeMinutes: effectiveOverTimeMinutes,
          status: isFullDayOt ? 'PRESENT' : (record.status || 'ABSENT')
        };
      }),
      ...(weeklyOffUserIds ? { weeklyOffUserIds, approvedLeaveUserIds, holidayName } : {}),
      count: records.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total })
    });
  } catch (err) {
    console.error("Get All Users Attendance Error:", err.message);
    res.status(500).json({ 
      message: "Failed to fetch all attendance records",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const updateAttendanceRecord = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = req.body;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    void 0;
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "Company code not found" 
      });
    }

    if (!(await hasAttendancePageAccess(req.user, 'edit'))) {
      return res.status(403).json({
        message: "Access denied. You need Edit permission for the Employee Attendance page."
      });
    }
    
    let record = await findAttendanceRecord(id, updateData);
    
    if (!record) {
      return res.status(404).json({ 
        message: "Attendance record not found",
        id: id
      });
    }
    
    if (record.companyCode && record.companyCode !== userCompanyCode) {
      return res.status(403).json({ 
        message: "Access denied. Record belongs to different company." 
      });
    }
    
    
    
    let dateChanged = false;
    let targetDate = null;
    if (updateData.date !== undefined && updateData.date !== null && String(updateData.date).trim() !== '') {
      targetDate = parseIndiaDateOnly(updateData.date);
      const currentDateStart = getIndiaDayStart(record.date);
      dateChanged = targetDate.getTime() !== currentDateStart.getTime();
      if (dateChanged) {
        const existingConflict = await Attendance.findOne({
          _id: { $ne: record._id },
          user: record.user,
          date: { $gte: targetDate, $lte: getIndiaDayEnd(targetDate) }
        });
        if (existingConflict) {
          const formattedTarget = formatIndiaDateKey(targetDate);
          return res.status(409).json({
            success: false,
            message: `An attendance record already exists for this employee on ${formattedTarget}. Cannot move record to that date.`
          });
        }
        record.date = targetDate;
      }
    }

    const attendanceUser = await User.findById(record.user).select('company jobRole shiftId shiftName shiftType');
    const shiftSettings = record.shiftStart && record.shiftEnd
      ? getRecordShiftSettings(record)
      : await resolveSelectedShiftSettings(attendanceUser);
    const schedule = buildShiftSchedule(record.inTime || record.date, shiftSettings);
    applyShiftSnapshot(record, buildShiftSnapshot(shiftSettings || {}, schedule));

    if (updateData.inTime !== undefined) {
      record.inTime = updateData.inTime ? new Date(updateData.inTime) : null;
    }
    
    if (updateData.outTime !== undefined) {
      record.outTime = updateData.outTime ? new Date(updateData.outTime) : null;
      if (record.outTime) {
        record.clockOutMode = normalizeClockOutMode(updateData.clockOutMode || 'MANUAL');
        record.isClockedIn = false;
      }
    }
    
    const rawStatus = updateData.status !== undefined && String(updateData.status).trim() !== ''
      ? String(updateData.status).trim()
      : null;
    const explicitStatus = rawStatus ? normalizeAttendanceStatusForSave(rawStatus) : null;
    const isAbsentType = explicitStatus && ['ABSENT', 'UNINFORMED LEAVE', 'HOLIDAY', 'WEEKEND'].includes(explicitStatus);

    let adminClosedBreakCount = 0;
    if (isAbsentType) {
      const { breaks: closedBreaks, closedCount } = closeOpenBreaks(record.breaks || [], new Date());
      adminClosedBreakCount = closedCount;
      record.breaks = closedBreaks;
      record.onBreak = false;
      record.breakMinutes = 0;
      record.status = explicitStatus;
      record.inTime = null;
      record.outTime = null;
      record.isClockedIn = false;
      record.lateBy = "00:00:00";
      record.earlyLeave = "00:00:00";
      record.overTime = "00:00:00";
      record.totalTime = "00:00:00";
    } else {
      if (record.outTime && (record.onBreak || (record.breaks || []).some(entry => entry?.start && !entry?.end))) {
        const { breaks: closedBreaks, closedCount } = closeOpenBreaks(record.breaks || [], record.outTime);
        adminClosedBreakCount = closedCount;
        record.breaks = closedBreaks;
        record.onBreak = false;
        const { policy: editBreakPolicy } = await breakPolicyForUser(attendanceUser || { _id: record.user, company: record.company });
        const editBreakTotals = breakTotalsFor({
          policy: editBreakPolicy,
          breaks: record.breaks,
          inTime: record.inTime,
          outTime: record.outTime,
          now: record.outTime,
        });
        record.breakMinutes = editBreakTotals.totalMinutes;
      }

      const recalculated = calculateAttendanceByShift({
        inTime: record.inTime,
        outTime: record.outTime,
        shiftSettings,
        currentStatus: explicitStatus || record.status,
        hasOvertimeApproved: Boolean(record.hasOvertimeApproved),
        // Keep the break time this day already has, so an admin editing the in/out time does not
        // silently give back the lunch break.
        breakMs: Math.max(0, Number(record.breakMinutes) || 0) * 60 * 1000
      });

      record.status = explicitStatus || recalculated.status;

      if (updateData.manualOverride === true) {
        if (updateData.lateBy !== undefined) record.lateBy = updateData.lateBy;
        if (updateData.earlyLeave !== undefined) record.earlyLeave = updateData.earlyLeave;
        if (updateData.overTime !== undefined) record.overTime = updateData.overTime;
      } else {
        record.lateBy = recalculated.lateBy;
        record.earlyLeave = recalculated.earlyLeave;
        record.overTime = recalculated.overTime;
      }
      record.totalTime = recalculated.totalTime;
      record.grossTime = recalculated.grossTime || record.grossTime;
    }

    if (updateData.notes !== undefined) {
      record.notes = updateData.notes;
    }
    
    if (!record.companyCode) {
      record.companyCode = userCompanyCode;
    }
    
    try {
      await record.save();
      if (adminClosedBreakCount > 0) {
        broadcastBreakPresence({
          user: attendanceUser || { _id: record.user },
          companyId: getCompanyId(attendanceUser || req.user),
          onBreak: false,
          entry: null,
        });
      }
    } catch (err) {
      if (err.code === 11000) {
        if (dateChanged) {
          const formattedTarget = formatIndiaDateKey(targetDate);
          return res.status(409).json({
            success: false,
            message: `An attendance record already exists for this employee on ${formattedTarget}. Cannot move record to that date.`
          });
        }
        const searchDate = record.date;
        const existingRecord = await Attendance.findOne({
          _id: { $ne: record._id },
          user: record.user,
          date: searchDate
        }) || await Attendance.findOne({
          _id: { $ne: record._id },
          user: record.user,
          date: { $gte: searchDate, $lte: getIndiaDayEnd(searchDate) }
        });

        if (existingRecord) {
          existingRecord.inTime = record.inTime;
          existingRecord.outTime = record.outTime;
          existingRecord.status = record.status;
          existingRecord.lateBy = record.lateBy;
          existingRecord.earlyLeave = record.earlyLeave;
          existingRecord.overTime = record.overTime;
          existingRecord.totalTime = record.totalTime;
          if (updateData.notes !== undefined) existingRecord.notes = updateData.notes;
          existingRecord.companyCode = userCompanyCode;
          await existingRecord.save();
          record = existingRecord;
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
    
    syncRecurringTasksForAttendance(record).catch(() => {});

    const populatedRecord = await Attendance.findById(record._id)
      .populate({
        path: "user",
        select: "name email employeeId employeeType companyCode jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName",
        populate: {
          path: "company",
          select: "companyCode companyName"
        }
      });
    
    res.status(200).json({ 
      message: "Attendance updated successfully", 
      data: {
        ...populatedRecord.toObject(),
        status: populatedRecord.status || 'ABSENT'
      }
    });
  } catch (err) {
    console.error("Update Attendance Error:", err.message);
    res.status(500).json({ 
      message: "Server error while updating attendance",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const createManualAttendance = async (req, res) => {
  try {
    const { user, date, inTime, outTime, status, lateBy, earlyLeave, overTime, notes, clockOutMode } = req.body;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    void 0;
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "Company code not found" 
      });
    }

    if (!(await hasAttendancePageAccess(req.user, 'edit'))) {
      return res.status(403).json({
        message: "Access denied. You need Edit permission for the Employee Attendance page."
      });
    }
    
    if (!user || !date) {
      return res.status(400).json({ 
        message: "User and date are required fields" 
      });
    }
    
    const userExists = await User.findById(user);
    if (!userExists) {
      return res.status(404).json({ 
        message: "User not found" 
      });
    }
    
    
    if (userExists.companyCode !== userCompanyCode) {
      return res.status(403).json({ 
        message: "Cannot create attendance for user from different company" 
      });
    }

    const shiftSettings = await resolveSelectedShiftSettings(userExists);
    const scheduleReference = inTime ? new Date(inTime) : parseIndiaDateOnly(date);
    const schedule = buildShiftSchedule(scheduleReference, shiftSettings);
    const shiftSnapshot = buildShiftSnapshot(shiftSettings || {}, schedule);

    const normStatus = status ? normalizeAttendanceStatusForSave(status) : null;
    const isAbsentType = normStatus && ['ABSENT', 'UNINFORMED LEAVE', 'HOLIDAY', 'WEEKEND'].includes(normStatus);

    const parsedInTime = isAbsentType ? null : (inTime ? new Date(inTime) : null);
    const parsedOutTime = isAbsentType ? null : (outTime ? new Date(outTime) : null);

    let calculated = {
      status: normStatus || "ABSENT",
      lateBy: "00:00:00",
      earlyLeave: "00:00:00",
      overTime: "00:00:00",
      totalTime: "00:00:00"
    };

    if (!isAbsentType) {
      calculated = calculateAttendanceByShift({
        inTime: parsedInTime,
        outTime: parsedOutTime,
        shiftSettings,
        currentStatus: normStatus
      });
    }

    const finalStatus = normStatus || calculated.status;
    const finalLateBy = (req.body.manualOverride && lateBy !== undefined) ? lateBy : calculated.lateBy;
    const finalEarlyLeave = (req.body.manualOverride && earlyLeave !== undefined) ? earlyLeave : calculated.earlyLeave;
    const finalOverTime = (req.body.manualOverride && overTime !== undefined) ? overTime : calculated.overTime;
    const finalTotalTime = calculated.totalTime;
    
    const existingDate = parseIndiaDateOnly(date);
    const endOfDay = getIndiaDayEnd(existingDate);
    
    const existingAttendance = await Attendance.findOne({
      user,
      date: { $gte: existingDate, $lte: endOfDay }
    });
    
    if (existingAttendance) {
      existingAttendance.status = finalStatus;
      existingAttendance.inTime = parsedInTime;
      existingAttendance.outTime = parsedOutTime;
      existingAttendance.isClockedIn = parsedOutTime || isAbsentType ? false : existingAttendance.isClockedIn;
      existingAttendance.clockOutMode = parsedOutTime
        ? normalizeClockOutMode(clockOutMode || existingAttendance.clockOutMode || 'MANUAL')
        : (isAbsentType ? null : existingAttendance.clockOutMode);
      existingAttendance.lateBy = finalLateBy;
      existingAttendance.earlyLeave = finalEarlyLeave;
      existingAttendance.overTime = finalOverTime;
      existingAttendance.totalTime = finalTotalTime;
      existingAttendance.notes = notes || existingAttendance.notes;
      existingAttendance.companyCode = userCompanyCode;
      applyShiftSnapshot(existingAttendance, shiftSnapshot);

      await existingAttendance.save();

      syncRecurringTasksForAttendance(existingAttendance).catch(() => {});

      return res.status(200).json({
        message: "Attendance updated successfully",
        data: existingAttendance
      });
    }
    
    const attendance = new Attendance({
      user,
      date: existingDate,
      inTime: parsedInTime,
      outTime: parsedOutTime,
      clockOutMode: parsedOutTime ? normalizeClockOutMode(clockOutMode || 'MANUAL') : null,
      status: finalStatus,
      lateBy: finalLateBy,
      earlyLeave: finalEarlyLeave,
      overTime: finalOverTime,
      totalTime: finalTotalTime,
      notes: notes || "",
      isClockedIn: Boolean(parsedInTime && !parsedOutTime && !isAbsentType),
      companyCode: userCompanyCode
    });
    applyShiftSnapshot(attendance, shiftSnapshot);
    
    try {
      await attendance.save();
    } catch (err) {
      if (err.code === 11000) {
        const existingRecord = await Attendance.findOne({
          user,
          date: { $gte: existingDate, $lte: endOfDay }
        });
        if (existingRecord) {
          existingRecord.status = finalStatus;
          existingRecord.inTime = parsedInTime;
          existingRecord.outTime = parsedOutTime;
          existingRecord.lateBy = finalLateBy;
          existingRecord.earlyLeave = finalEarlyLeave;
          existingRecord.overTime = finalOverTime;
          existingRecord.totalTime = finalTotalTime;
          existingRecord.notes = notes || existingRecord.notes;
          existingRecord.companyCode = userCompanyCode;
          await existingRecord.save();

          syncRecurringTasksForAttendance(existingRecord).catch(() => {});

          return res.status(200).json({
            message: "Attendance updated successfully",
            data: existingRecord
          });
        }
      }
      throw err;
    }
    
    syncRecurringTasksForAttendance(attendance).catch(() => {});

    const populatedAttendance = await Attendance.findById(attendance._id)
      .populate({
        path: "user",
        select: "name email employeeId employeeType companyCode jobRole jobRoleName shiftId shiftName shiftType department departmentName branch branchName",
        populate: {
          path: "company",
          select: "companyCode companyName"
        }
      });
    
    res.status(201).json({
      message: "Attendance created successfully",
      data: {
        ...populatedAttendance.toObject(),
        status: populatedAttendance.status || 'ABSENT'
      }
    });
  } catch (err) {
    console.error("Create Manual Attendance Error:", err.message);
    res.status(500).json({ 
      message: "Server error while creating attendance",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const deleteAttendanceRecord = async (req, res) => {
  try {
    const { id } = req.params;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    void 0;
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "Company code not found" 
      });
    }

    if (!(await hasAttendancePageAccess(req.user, 'delete'))) {
      return res.status(403).json({
        message: "Access denied. You need Delete permission for the Employee Attendance page."
      });
    }
    
    if (isValidObjectId(id)) {
      const record = await Attendance.findById(id);
      
      if (!record) {
        return res.status(404).json({ 
          message: "Attendance record not found" 
        });
      }
      
      if (record.companyCode && record.companyCode !== userCompanyCode) {
        return res.status(403).json({ 
          message: "Cannot delete attendance from different company" 
        });
      }
      
      
      await Attendance.findByIdAndDelete(id);
      
      return res.status(200).json({ 
        message: "Attendance record deleted successfully" 
      });
    }
    
    if (id.startsWith('absent_')) {
      return res.status(400).json({ 
        message: "Cannot delete absent record - it doesn't exist in database",
        note: "This was a placeholder record created by the frontend"
      });
    }
    
    return res.status(400).json({ 
      message: "Invalid attendance ID" 
    });
  } catch (err) {
    console.error("Delete Attendance Error:", err.message);
    res.status(500).json({ 
      message: "Delete failed",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const getAttendanceByUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { date, month, year, startDate, endDate, includePunchDetails } = req.query;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "Company code not found" 
      });
    }
    
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ 
        message: "Invalid user ID" 
      });
    }
    
    const user = await User.findById(userId).populate('department', 'name workingDays workingDayHistory');
    if (!user) {
      return res.status(404).json({ 
        message: "User not found" 
      });
    }
    const resolvedUserDept = await resolveUserDepartmentDoc(user);
    const userWeekOffContext = await buildWeekOffContext(user, resolvedUserDept);

    const isSelf = String(req.user._id || req.user.id) === String(userId);
    const withPunchDetails = includePunchDetails === 'true';
    if (!isSelf && !(withPunchDetails
      ? await hasAttendancePageAccess(req.user, 'view')
      : isPrivilegedAttendanceUser(req.user, true))) {
      return res.status(403).json({
        message: "Access denied. You can only view your own attendance."
      });
    }
    
    if (user.companyCode !== userCompanyCode) {
      return res.status(403).json({ 
        message: "Cannot access attendance for user from different company" 
      });
    }
    
    if (!isSelf && withPunchDetails) {
      const branchUserIds = await getBranchScopedUserIds(req, userCompanyCode);
      if (branchUserIds && !branchUserIds.some(id => String(id) === String(userId))) {
        return res.status(403).json({ message: "Access denied for this employee's branch." });
      }
    }

    const details = withPunchDetails ? await buildCompanyPolicyResolver({
      company: req.user.company?._id || req.user.company || req.user.companyId,
      companyCode: userCompanyCode,
    }) : null;
    const reportNow = new Date();
    const attendanceMode = details?.attendanceModeFor(user);
    const breakPolicy = details?.policyFor(user);

    let userOfficeLoc = null;
    let userBranchName = user?.branchName || 'Branch';
    if (withPunchDetails) {
      const uBranchId = user?.branch || user?.branchId;
      const [uBranch, uCompany] = await Promise.all([
        uBranchId ? Branch.findById(uBranchId).select('name branchCode officeLocation address').lean() : null,
        Company.findOne({ companyCode: userCompanyCode }).select('companyName officeLocation').lean(),
      ]);
      userOfficeLoc = (toFiniteCoordinate(uBranch?.officeLocation?.latitude) !== null && toFiniteCoordinate(uBranch?.officeLocation?.longitude) !== null)
        ? uBranch.officeLocation
        : (toFiniteCoordinate(uCompany?.officeLocation?.latitude) !== null && toFiniteCoordinate(uCompany?.officeLocation?.longitude) !== null ? uCompany.officeLocation : null);
      userBranchName = uBranch?.name || user?.branchName || uCompany?.companyName || 'Branch';
    }

    // Attendance records created by older absent-marking jobs may have been
    // saved with companyCode "UNKNOWN". The user is already constrained by
    // their authenticated company above, so include only that user's legacy
    // records as well; otherwise Performance incorrectly reports 0 absents.
    let query = {
      user: userId,
      $or: [
        { companyCode: userCompanyCode },
        { companyCode: 'UNKNOWN' },
        { companyCode: '' },
        { companyCode: { $exists: false } },
      ]
    };
    
    if (month !== undefined || year !== undefined) {
      const queryMonth = Number(month);
      const queryYear = Number(year);
      if (!Number.isInteger(queryMonth) || queryMonth < 0 || queryMonth > 11 ||
          !Number.isInteger(queryYear) || queryYear < 2000 || queryYear > 2100) {
        return res.status(400).json({ message: "Month must be 0-11 and year must be valid" });
      }
      query.date = {
        $gte: indiaDateTimeToUtc(queryYear, queryMonth, 1),
        $lte: indiaDateTimeToUtc(queryYear, queryMonth + 1, 0, 23, 59, 59, 999)
      };
    } else if (date) {
      const {start, end} = getIndiaDayRange(parseIndiaDateOnly(date));
      query.date = { $gte: start, $lte: end };
    } else if (startDate || endDate) {
      const start = startDate ? getIndiaDayRange(parseIndiaDateOnly(startDate)).start : null;
      const end = endDate ? getIndiaDayRange(parseIndiaDateOnly(endDate)).end : null;
      if ((startDate && !start) || (endDate && !end)) {
        return res.status(400).json({ message: 'Invalid attendance date range' });
      }
      query.date = {
        ...(start ? { $gte: start } : {}),
        ...(end ? { $lte: end } : {})
      };
    }
    
    const rawRecords = await Attendance.find(query)
      .select('date status inTime outTime totalTime lateBy earlyLeave overTime notes clockOutMode' +
        (withPunchDetails ? ' inLocation outLocation inSelfieUrl outSelfieUrl inAttendanceMode outAttendanceMode breaks scheduledBreaks autoBreaks breakMode breakMinutes grossTime isClockedIn' : ''))
      .sort({ date: -1 })
      .lean();

    // Historical absent sweeps occasionally created an ABSENT placeholder for a
    // date that already had a real punch record. Count one attendance outcome
    // per India calendar day and always prefer the record containing a punch.
    // Without this, Performance can show duplicate absences (e.g. 6 instead of
    // the actual 3 days absent).
    const recordRank = (record) => {
      if (record?.inTime || record?.outTime) return 3;
      const status = String(record?.status || '').trim().toUpperCase();
      return status === 'ABSENT' ? 1 : 2;
    };
    const recordsByIndiaDate = new Map();
    rawRecords.forEach((record) => {
      const key = formatIndiaDateKey(record.date);
      const existing = recordsByIndiaDate.get(key);
      if (!existing || recordRank(record) > recordRank(existing)) {
        recordsByIndiaDate.set(key, record);
      }
    });
    const records = Array.from(recordsByIndiaDate.values())
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const holidayDateMap = new Map();
    if (query.date?.$gte && query.date?.$lte) {
      const holidays = await Holiday.find({
        $or: [
          { companyCode: userCompanyCode },
          ...(user.company ? [{ company: user.company }] : [])
        ],
        isActive: { $ne: false },
        date: query.date
      }).select('title date').lean();
      holidays.forEach(h => {
        holidayDateMap.set(formatIndiaDateKey(h.date), h.title || 'Holiday');
      });
    }

    let responseRecords = records;
    if (month !== undefined && year !== undefined) {
      const queryMonth = Number(month);
      const queryYear = Number(year);
      const recordsByDate = new Map(records.map(record => [formatIndiaDateKey(record.date), record]));
      const daysInMonth = new Date(queryYear, queryMonth + 1, 0).getDate();
      const todayKey = formatIndiaDateKey(new Date());

      responseRecords = Array.from({ length: daysInMonth }, (_, index) => {
        const day = index + 1;
        const date = indiaDateTimeToUtc(queryYear, queryMonth, day);
        const dateKey = formatIndiaDateKey(date);
        const savedRecord = recordsByDate.get(dateKey);
        if (savedRecord) return savedRecord;

        const isHol = holidayDateMap.has(dateKey);
        const isWknd = isWeekOffDay(userWeekOffContext, date);
        return {
          _id: `calendar-${dateKey}`,
          date,
          status: isHol ? 'HOLIDAY' : isWknd ? 'WEEKEND' : (dateKey > todayKey ? 'UPCOMING' : 'NO RECORD'),
          holidayName: isHol ? holidayDateMap.get(dateKey) : undefined,
          isGenerated: true
        };
      });
    }
    
    const leaveCoverageKeysForRange = await getLeaveCoverageDateKeys({
      userId,
      companyCode: userCompanyCode,
      startDate: query.date?.$gte || (records[0]?.date ? getIndiaDayStart(records[0].date) : null),
      endDate: query.date?.$lte || (records[0]?.date ? getIndiaDayEnd(records[0].date) : null)
    });

    res.status(200).json({ 
      message: "Attendance records fetched successfully", 
      data: responseRecords.map(record => {
        const dateKey = formatIndiaDateKey(record.date);
        const hasPunch = Boolean(record.inTime || record.outTime);
        const isLeave = leaveCoverageKeysForRange.has(dateKey) && !hasPunch;
        const isHol = holidayDateMap.has(dateKey) && !hasPunch;
        const isWknd = isWeekOffDay(userWeekOffContext, record.date);
        let finalStatus = record.status || 'ABSENT';
        if (isLeave) {
          finalStatus = 'LEAVE';
        } else if (isHol) {
          finalStatus = 'HOLIDAY';
        } else if (isWknd && !hasPunch) {
          finalStatus = 'WEEKEND';
        } else if (isWknd && hasPunch && ['HALF DAY', 'SHORT LEAVE', 'LATE'].includes(String(finalStatus).toUpperCase())) {
          finalStatus = 'PRESENT';
        } else if (isWknd && hasPunch && String(finalStatus).toUpperCase() === 'ABSENT') {
          finalStatus = 'WEEKEND';
        }
        const inLocation = withPunchDetails ? enrichLocationWithBranchDistance(record.inLocation, userOfficeLoc, userBranchName) : record.inLocation;
        const outLocation = withPunchDetails ? enrichLocationWithBranchDistance(record.outLocation, userOfficeLoc, userBranchName) : record.outLocation;

        return {
          ...record,
          inLocation,
          outLocation,
          ...(details ? {
            ...reportBreakFields(record, breakPolicy, reportNow),
            attendanceMode,
            isWeeklyOff: isWknd,
          } : {}),
          status: finalStatus,
          holidayName: isHol ? holidayDateMap.get(dateKey) : record.holidayName
        };
      })
    });
  } catch (err) {
    console.error("Get Attendance by User Error:", err.message);
    res.status(500).json({ 
      message: "Failed to fetch attendance records",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};


const markDailyAbsent = async () => {
  try {
    const now = new Date();
    const companies = await Company.find({ isActive: true }).select('companyCode companyName').lean();
    
    for (const company of companies) {
      const companyUsers = await User.find({ 
        companyCode: company.companyCode,
        isActive: true 
      }).populate('department');
      
      for (const user of companyUsers) {
        // 1. Check if user is currently clocked in (e.g. night shift in progress)
        const activeClockIn = await Attendance.findOne({
          user: user._id,
          isClockedIn: true,
          outTime: null
        });
        if (activeClockIn) {
          continue;
        }

        const shiftSettings = await resolveSelectedShiftSettings(user);
        const schedule = buildShiftSchedule(now, shiftSettings);
        const absentThreshold = schedule.shiftEnd;

        // If current time is before the employee's shift end, DO NOT mark absent!
        // This protects night shift employees and evening shift employees from premature morning sweeps!
        if (now < absentThreshold) {
          continue;
        }

        const targetDate = schedule.dateStart;
        const targetDateStart = getIndiaDayStart(targetDate);
        const targetDateEnd = getIndiaDayEnd(targetDate);

        const existingAttendance = await Attendance.findOne({
          user: user._id,
          date: { $gte: targetDateStart, $lte: targetDateEnd }
        });
        
        if (!existingAttendance) {
          // 2. Skip the employee's own weekly off (their day, or an approved swap, or the
          // department's default pattern) — marking that absent is exactly the old bug.
          const sweepWeekOffContext = await buildWeekOffContext(user, user.department);
          if (isWeekOffDay(sweepWeekOffContext, targetDate)) {
            continue;
          }

          // 3. Check if target date is an active company holiday
          const isHoliday = await Holiday.exists({
            companyCode: company.companyCode,
            isActive: true,
            date: { $gte: targetDateStart, $lte: targetDateEnd }
          });
          if (isHoliday) {
            continue;
          }

          // 4. Check if user has an approved leave for this date
          const isApprovedLeave = await Leave.exists({
            user: user._id,
            status: 'Approved',
            startDate: { $lte: targetDateEnd },
            endDate: { $gte: targetDateStart }
          });
          if (isApprovedLeave) {
            continue;
          }

          const absentRecord = new Attendance({
            user: user._id,
            date: targetDate,
            status: "ABSENT",
            isClockedIn: false,
            companyCode: company.companyCode,
            notes: "Auto-marked absent (shift ended without clock-in)"
          });
          applyShiftSnapshot(absentRecord, buildShiftSnapshot(shiftSettings || {}, schedule));
          
          await absentRecord.save();
          await cleanRecurringTasksForAbsentUser(user._id, targetDate).catch(() => {});

          if (global.io) {
            global.io.to(`user:${user._id}`).emit('attendance:marked', {
              type: 'attendance_absent',
              message: 'You have been marked absent for today',
              data: {
                date: targetDate,
                status: 'ABSENT'
              }
            });
          }
        }
      }
    }
  } catch (err) {
    console.error("Mark Daily Absent Error:", err.message);
  }
};


const getAttendanceStats = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const userCompanyCode = req.user.companyCode || (req.user.company ? req.user.company.companyCode : null);
    
    if (!userCompanyCode) {
      return res.status(400).json({ 
        message: "Company code not found" 
      });
    }
    
    let matchStage = { companyCode: userCompanyCode };
    const branchUserIds = await getBranchScopedUserIds(req, userCompanyCode);
    if (branchUserIds) {
      if (branchUserIds.length === 0) {
        return res.status(200).json({
          message: "Attendance statistics fetched successfully",
          data: { total: 0, present: 0, late: 0, halfDay: 0, absent: 0, uninformedLeave: 0, holiday: 0 }
        });
      }
      matchStage.user = { $in: branchUserIds };
    }
    
    if (startDate && endDate) {
      const start = parseIndiaDateOnly(startDate);
      const end = getIndiaDayEnd(parseIndiaDateOnly(endDate));
      
      matchStage.date = { $gte: start, $lte: end };
    }
    
    const stats = await Attendance.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          present: {
            $sum: {
              $cond: [{ $eq: ["$status", "PRESENT"] }, 1, 0]
            }
          },
          late: {
            $sum: {
              $cond: [{ $eq: ["$status", "LATE"] }, 1, 0]
            }
          },
          halfDay: {
            $sum: {
              $cond: [{ $in: ["$status", ["HALF DAY", "HALFDAY"]] }, 1, 0]
            }
          },
          absent: {
            $sum: {
              $cond: [{ $eq: ["$status", "ABSENT"] }, 1, 0]
            }
          },
          uninformedLeave: {
            $sum: {
              $cond: [{ $in: ["$status", ["UNINFORMED LEAVE", "UNINFORMEDLEAVE"]] }, 1, 0]
            }
          },
          holiday: {
            $sum: {
              $cond: [{ $eq: ["$status", "HOLIDAY"] }, 1, 0]
            }
          }
        }
      }
    ]);
    
    const result = stats[0] || {
      total: 0,
      present: 0,
      late: 0,
      halfDay: 0,
      absent: 0,
      uninformedLeave: 0,
      holiday: 0
    };
    
    res.status(200).json({
      message: "Attendance statistics fetched successfully",
      data: result
    });
  } catch (err) {
    console.error("Get Attendance Stats Error:", err.message);
    res.status(500).json({ 
      message: "Failed to fetch attendance statistics",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};

const previewAttendance = async (req, res) => {
  try {
    const { userId, user, date, inTime, outTime, status } = req.body;
    const targetUserId = userId || user || req.user.id || req.user._id;
    const userDoc = await User.findById(targetUserId).select('company companyCode jobRole shiftId shiftName shiftType');
    if (!userDoc) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const shiftSettings = await resolveSelectedShiftSettings(userDoc);
    const scheduleReference = inTime ? new Date(inTime) : (date ? parseIndiaDateOnly(date) : new Date());
    const schedule = buildShiftSchedule(scheduleReference, shiftSettings);

    const normStatus = status ? normalizeAttendanceStatusForSave(status) : null;
    const isAbsentType = normStatus && ['ABSENT', 'UNINFORMED LEAVE', 'HOLIDAY', 'WEEKEND'].includes(normStatus);

    if (isAbsentType) {
      return res.status(200).json({
        success: true,
        data: {
          lateBy: '00:00:00',
          earlyLeave: '00:00:00',
          overTime: '00:00:00',
          workingHours: '00:00:00',
          suggestedStatus: normStatus,
          shiftSettings: {
            shiftStart: schedule.shiftStartStr,
            shiftEnd: schedule.shiftEndStr,
            lateGraceLimit: schedule.lateGraceLimitStr,
            halfDayLateLimit: schedule.halfDayLateLimitStr,
            halfDayEarlyLimit: schedule.halfDayEarlyLimitStr,
          }
        }
      });
    }

    const calculated = calculateAttendanceByShift({
      inTime: inTime ? new Date(inTime) : null,
      outTime: outTime ? new Date(outTime) : null,
      shiftSettings,
      currentStatus: normStatus
    });

    return res.status(200).json({
      success: true,
      data: {
        lateBy: calculated.lateBy,
        earlyLeave: calculated.earlyLeave,
        overTime: calculated.overTime,
        workingHours: calculated.totalTime,
        suggestedStatus: calculated.status,
        shiftSettings: {
          shiftStart: schedule.shiftStartStr,
          shiftEnd: schedule.shiftEndStr,
          lateGraceLimit: schedule.lateGraceLimitStr,
          halfDayLateLimit: schedule.halfDayLateLimitStr,
          halfDayEarlyLimit: schedule.halfDayEarlyLimitStr,
        }
      }
    });
  } catch (error) {
    console.error('Attendance preview error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate attendance preview' });
  }
};

module.exports = {
  clockIn,
  clockOut,
  getAttendanceList,
  getTodayStatus,
  getAllUsersAttendance,
  updateAttendanceRecord,
  deleteAttendanceRecord,
  createManualAttendance,
  getAttendanceByUser,
  markDailyAbsent,
  getAttendanceStats,
  previewAttendance,
  parseIndiaDateOnly,
  normalizeAttendanceStatusForSave
};

void 0;

const mongoose = require("mongoose");
const Attendance = require("../models/Attendance");
const Leave = require("../models/Leave");
const AssetRequest = require("../models/AssetRequest");
const Task = require("../models/ClientTask");
const EmployeeTask = require("../models/Task");
const {Project} = require("../models/Project");
const Meeting = require("../models/Meeting");
const Holiday = require("../models/Holiday");
const User = require("../../models/User");
const Company = require("../../models/Company");
const Branch = require("../../models/Branch");
const JobRole = require("../../models/JobRole");
const {
  computeUserPerformanceSnapshot,
  filterUserTasksForPerformance,
  calculateTaskManagementStatsForPerformance,
  normalizeTaskStatusForPerformance,
} = require("./taskController");
const {
  getTaskCompletionDate: getUnifiedTaskCompletionDate,
} = require("./taskHelper");

const formatIndiaTime = value => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata",
  });
};

const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const getTodayRange = (value = new Date()) => {
  const indiaTime = new Date(value.getTime() + INDIA_OFFSET_MS);
  const indiaYear = indiaTime.getUTCFullYear();
  const indiaMonth = indiaTime.getUTCMonth();
  const indiaDate = indiaTime.getUTCDate();
  const start = new Date(Date.UTC(indiaYear, indiaMonth, indiaDate) - INDIA_OFFSET_MS);
  const end = new Date(start.getTime() + (24 * 60 * 60 * 1000) - 1);
  return {start, end};
};

const getScopedCompanyId = user => {
  const company = user?.company;
  return company?._id || company || user?.companyId || null;
};

const getScopedBranchId = user => {
  const branch = user?.branch || user?.branchId;
  return branch?._id || branch || null;
};

const normalizeRoleForDashboard = role => ({
  _id: role._id || role.id || "employee",
  roleName: role.roleName || role.name || role.jobRole || role.title || "Employee",
  roleNumber: role.roleNumber || role.roleNo || role.code || "N/A",
  shifts: role.shifts || [],
  shiftSettings: role.shiftSettings,
});

const normalizeShiftForDashboard = shift => {
  if (!shift) return null;
  return {
    shiftId: String(shift.shiftId || shift._id || shift.id || ""),
    shiftName: shift.shiftName || shift.name || "Assigned Shift",
    shiftType: shift.shiftType || "custom",
    shiftStart: shift.shiftStart || "09:00",
    shiftEnd: shift.shiftEnd || "19:00",
  };
};

const mapTaskActivity = task => ({
  type: "task",
  title: task.title || task.name || "Task",
  date: task.updatedAt || task.createdAt || task.dueDateTime,
  assignedTo: task.assignedUsers?.map(user => user.name).filter(Boolean).join(", ") || "",
  status: task.overallStatus || task.status || task.creatorStatus?.status || "pending",
});

const normalizeDashboardTaskStatus = (task, userId) => {
  const userStatus = (task.statusByUser || []).find(item => String(item.user) === String(userId));
  return normalizeProductivityStatus(userStatus?.status || task.overallStatus || task.status || task.creatorStatus?.status || "pending");
};

const buildDashboardTaskStats = (tasks, userId, todayStart, todayEnd) => {
  const stats = {total: 0, completed: 0, inProgress: 0, pending: 0, overdue: 0, onHold: 0, cancelled: 0};
  const today = {total: 0, completed: 0, inProgress: 0};
  const now = new Date();

  tasks.forEach(task => {
    const status = normalizeDashboardTaskStatus(task, userId);
    // Cancelled/rejected tasks are part of the Task Management total, so they are counted here too
    // (in their own bucket) instead of being dropped; that gap made 14 vs 17 (QA B04).
    if (excludedTaskStatuses.has(status)) {
      stats.total += 1;
      stats.cancelled += 1;
      return;
    }

    const rawDue = task.dueDateTime || task.dueDate;
    const dueDate = rawDue ? new Date(rawDue) : null;
    const updatedAt = (task.updatedAt || task.statusChangedAt) ? new Date(task.updatedAt || task.statusChangedAt) : null;
    const createdAt = task.createdAt ? new Date(task.createdAt) : null;

    stats.total += 1;
    if (completedStatuses.has(status)) stats.completed += 1;
    else if (["in-progress", "inprogress", "reopen"].includes(status)) stats.inProgress += 1;
    else if (["on-hold", "onhold", "hold"].includes(status)) stats.onHold += 1;
    else if (status === "overdue" || (dueDate && dueDate < now && !completedStatuses.has(status))) stats.overdue += 1;
    else stats.pending += 1;

    const isDueToday = dueDate && dueDate >= todayStart && dueDate <= todayEnd;

    if (isDueToday) {
      today.total += 1;
      if (completedStatuses.has(status)) today.completed += 1;
      else if (["in-progress", "inprogress", "reopen"].includes(status)) today.inProgress += 1;
    }
  });

  const focusStats = {
    dueToday: today.total,
    inProgress: today.inProgress,
    completedToday: today.completed,
    dailyProgress: today.total
      ? Math.min(100, Math.round(((today.completed + (today.inProgress * 0.5)) / today.total) * 100))
      : (today.completed > 0 ? 100 : (today.inProgress > 0 ? 50 : 0)),
  };

  return {taskStats: stats, focusStats};
};

const buildUpcomingMeetings = (meetings = []) => {
  const now = new Date();
  return meetings
    .map(meeting => ({
      ...meeting,
      // meeting.date is a Date (IST midnight); string-joining it with the time gave an Invalid Date.
      scheduledAt: (() => {
        const date = new Date(meeting.date);
        if (Number.isNaN(date.getTime())) return date;
        const {year, month, day} = toIndiaParts(date);
        const [hours = 0, minutes = 0] = String(meeting.time || "00:00").split(":").map(value => Number(value) || 0);
        return indiaDate(year, month, day, hours, minutes);
      })(),
    }))
    .filter(meeting => !Number.isNaN(meeting.scheduledAt.getTime()) && meeting.scheduledAt >= now && String(meeting.status || "").toLowerCase() !== "cancelled")
    .sort((a, b) => a.scheduledAt - b.scheduledAt)
    .slice(0, 5);
};

const getDashboardAttendanceStatus = status => {
  const compact = String(status || "").trim().toUpperCase().replace(/[\s_-]+/g, "");
  const statusMap = {
    PRESENT: "present",
    LATE: "late",
    HALFDAY: "halfday",
    SHORTLEAVE: "shortleave",
    ABSENT: "absent",
  };
  return statusMap[compact] || null;
};

const isSameCalendarMonth = (value, reference) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const valueParts = toIndiaParts(date);
  const referenceParts = toIndiaParts(reference);
  return valueParts.month === referenceParts.month && valueParts.year === referenceParts.year;
};

const getLeaveDatesInMonth = (leaves, reference) => {
  const dates = new Set();
  leaves.forEach(leave => {
    const status = String(leave.status || "").trim().toUpperCase();
    if (status !== "APPROVED") return;
    const cursor = startOfDay(leave.startDate);
    const end = endOfDay(leave.endDate);
    if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return;
    for (let date = cursor; date <= end; date = new Date(date.getTime() + DAY_MS)) {
      if (isSameCalendarMonth(date, reference)) dates.add(dateKey(date));
    }
  });
  return dates.size;
};

const DAY_MS = 24 * 60 * 60 * 1000;
// Dashboard days are India calendar days. Attendance is stored at IST midnight, so bucketing by
// the server's own clock (UTC in production) moved every chart point one day back (QA B01).
const toIndiaParts = value => {
  const shifted = new Date(new Date(value).getTime() + INDIA_OFFSET_MS);
  return {year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate(), hour: shifted.getUTCHours()};
};
const indiaDate = (year, month, day, hour = 0, minute = 0, second = 0, ms = 0) =>
  new Date(Date.UTC(year, month, day, hour, minute, second, ms) - INDIA_OFFSET_MS);
const startOfDay = value => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return date;
  const {year, month, day} = toIndiaParts(date);
  return indiaDate(year, month, day);
};
const endOfDay = value => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return date;
  const {year, month, day} = toIndiaParts(date);
  return indiaDate(year, month, day, 23, 59, 59, 999);
};
const dateKey = value => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const {year, month, day} = toIndiaParts(date);
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};
const indiaLabel = (value, options) => new Date(value).toLocaleDateString("en-US", {...options, timeZone: "Asia/Kolkata"});
const normalizeProductivityStatus = value => String(value || "").trim().toLowerCase().replace(/[_ ]+/g, "-");
const completedStatuses = new Set(["completed", "approved", "done"]);
const excludedTaskStatuses = new Set(["cancelled", "rejected"]);

const getProductivityRange = query => {
  const today = startOfDay(new Date());
  const rawPeriod = String(query.period || "today");
  const period = rawPeriod === "weekly" ? "week" : rawPeriod === "monthly" ? "month" : rawPeriod;
  let start;
  let end = endOfDay(today);
  if (period === "custom") {
    start = startOfDay(query.from);
    end = endOfDay(query.to);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error("Please select a valid from and to date");
  } else if (period === "today") {
    start = startOfDay(today);
    end = new Date();
  } else if (period === "week") {
    const dow = new Date(today.getTime() + INDIA_OFFSET_MS).getUTCDay();
    const diff = dow === 0 ? 6 : dow - 1;
    start = new Date(today.getTime() - (diff * DAY_MS));
  } else if (period === "month") {
    const {year, month} = toIndiaParts(today);
    start = indiaDate(year, month, 1);
  } else if (period === "sixMonths") {
    const {year, month, day} = toIndiaParts(today);
    start = indiaDate(year, month - 6, day);
  } else if (period === "yearly") {
    const {year, month} = toIndiaParts(today);
    start = indiaDate(year, month - 11, 1);
  } else {
    start = startOfDay(today);
    end = new Date();
  }
  if (start > end) throw new Error("From date cannot be after to date");
  if (end > endOfDay(today)) end = endOfDay(today);
  if ((end - start) / DAY_MS > 366) throw new Error("Date range cannot exceed 366 days");
  return {start, end, period};
};

// Exact mirror of CompanyAllTaskTasks.jsx detailedPerformance + attendanceController deduplication.
const computeDetailedPerformanceScore = ({
  tasks = [],
  statusCounts = {},
  onTimeRate = null,
  workSummary = null,
  attendanceRecords = [],
}) => {
  const totalTasks = Number(statusCounts?.total?.count ?? statusCounts?.total ?? tasks.length ?? 0);
  const completedTasks = Number(statusCounts?.completed?.count ?? statusCounts?.completed ?? 0);
  const inProgressTasks = Number(statusCounts?.inProgress?.count ?? statusCounts?.inProgress ?? statusCounts?.["in-progress"]?.count ?? 0);
  const overdueTasks = Number(statusCounts?.overdue?.count ?? statusCounts?.overdue ?? 0);
  const pendingTasks = Number(statusCounts?.pending?.count ?? statusCounts?.pending ?? Math.max(0, totalTasks - completedTasks - inProgressTasks - overdueTasks));

  // 1. Task Completion Rate (0-100) * 0.40
  const taskCompRate = totalTasks > 0 ? Math.min(100, Math.round((completedTasks / totalTasks) * 100)) : 0;
  const taskCompPts = Number((taskCompRate * 0.40).toFixed(1));

  // 2. On-Time Delivery Rate (0-100) * 0.25
  let onTimeVal = 0;
  if (totalTasks === 0) {
    onTimeVal = 0;
  } else if (Number.isFinite(onTimeRate)) {
    onTimeVal = onTimeRate;
  } else if (overdueTasks > 0) {
    onTimeVal = Math.max(0, 100 - Math.round((overdueTasks / totalTasks) * 100));
  } else {
    const completedWithDueDate = tasks.filter(
      t => normalizeTaskStatusForPerformance(t.userStatus || t.status) === "completed" && (t.dueDate || t.dueDateTime)
    );
    if (completedWithDueDate.length > 0) {
      const completedOnTime = completedWithDueDate.filter(t => {
        const due = new Date(t.dueDate || t.dueDateTime);
        const comp = new Date(t.completionDate || t.completedAt || t.updatedAt || t.createdAt);
        return !Number.isNaN(due.getTime()) && !Number.isNaN(comp.getTime()) && comp <= due;
      });
      onTimeVal = Math.round((completedOnTime.length / completedWithDueDate.length) * 100);
    } else {
      onTimeVal = 0;
    }
  }
  const onTimePts = Number((onTimeVal * 0.25).toFixed(1));

  // 3. Attendance Discipline (0-100) * 0.20 (1 record per India calendar day)
  const recordRank = record => {
    if (record?.inTime || record?.outTime) return 3;
    const st = String(record?.status || "").trim().toUpperCase();
    return st === "ABSENT" ? 1 : 2;
  };
  const dedupedByDay = new Map();
  (Array.isArray(attendanceRecords) ? attendanceRecords : []).forEach(record => {
    const key = dateKey(record?.date || record?.inTime || record?.createdAt);
    if (!key) return;
    const existing = dedupedByDay.get(key);
    if (!existing || recordRank(record) > recordRank(existing)) {
      dedupedByDay.set(key, record);
    }
  });

  let presentCount = 0;
  let lateCount = 0;
  let halfdayCount = 0;
  let absentCount = 0;
  dedupedByDay.forEach(record => {
    const st = String(record?.status || "").trim().toUpperCase();
    const lateBy = String(record?.lateBy || "").trim();
    const hasLatePunch = lateBy && lateBy !== "00:00:00" && lateBy !== "0:00:00";
    if (st === "PRESENT") {
      if (hasLatePunch) lateCount += 1;
      else presentCount += 1;
    } else if (st === "LATE" || st === "SHORT LEAVE") {
      lateCount += 1;
    } else if (st === "HALF DAY" || st === "HALFDAY") {
      halfdayCount += 1;
    } else if (st === "ABSENT" || st === "UNINFORMED LEAVE" || st === "UNINFORMEDLEAVE") {
      absentCount += 1;
    }
  });
  const totalWorkingDays = presentCount + lateCount + halfdayCount + absentCount;
  const disciplineRate = totalWorkingDays > 0
    ? Math.round(((presentCount * 1.0 + lateCount * 0.70 + halfdayCount * 0.50) / totalWorkingDays) * 100)
    : 0;
  const attPts = Number((disciplineRate * 0.20).toFixed(1));

  // 4. Time Utilization Rate (0-100) * 0.15
  let timeUtilRate = 0;
  if (workSummary?.productivity) {
    const p = parseInt(String(workSummary.productivity).replace("%", ""), 10);
    if (!Number.isNaN(p)) timeUtilRate = Math.min(100, Math.max(0, p));
  } else if (workSummary?.trackedTaskSeconds && workSummary?.totalClockedSeconds && workSummary.totalClockedSeconds > 0) {
    timeUtilRate = Math.min(100, Math.round((workSummary.trackedTaskSeconds / workSummary.totalClockedSeconds) * 100));
  } else if (totalTasks > 0) {
    timeUtilRate = taskCompRate;
  } else {
    timeUtilRate = 0;
  }
  const timeUtilPts = Number((timeUtilRate * 0.15).toFixed(1));

  // 5. Overdue Penalty
  const overdueRatio = totalTasks > 0 ? (overdueTasks / totalTasks) : 0;
  const overduePenalty = overdueRatio > 0 ? Math.min(10, Math.round(overdueRatio * 20)) : 0;

  // Final Aggregate Score (0 to 100)
  const rawTotal = taskCompPts + onTimePts + attPts + timeUtilPts - overduePenalty;
  const finalScore = Math.min(100, Math.max(0, Math.round(rawTotal)));

  let tier = "Needs Improvement";
  let grade = "C";
  let tone = finalScore >= 40 ? "warning" : "danger";
  if (finalScore >= 90) {
    tier = "Top Performer";
    grade = "A+";
    tone = "high";
  } else if (finalScore >= 75) {
    tier = "Strong Performer";
    grade = "A";
    tone = "high";
  } else if (finalScore >= 60) {
    tier = "Satisfactory";
    grade = "B";
    tone = "good";
  }

  return {
    finalScore,
    tier,
    grade,
    tone,
    totalTasks,
    completedTasks,
    inProgressTasks,
    overdueTasks,
    pendingTasks,
    taskCompRate,
    onTimeVal,
    disciplineRate,
    timeUtilRate,
    overduePenalty,
    totalWorkingDays,
    hasData: totalTasks > 0 || totalWorkingDays > 0,
  };
};

// Computes Dashboard Productivity using the exact same Performance dataset & formula as Company All Task.
const buildSyncedTaskProductivity = async ({
  userId,
  req,
  start,
  end,
  period,
  attendance,
}) => {
  const fromDate = dateKey(start);
  const toDate = dateKey(end);
  const snapshot = await computeUserPerformanceSnapshot({
    userId,
    req,
    fromDate,
    toDate,
    period,
  });

  const periodAttendance = (Array.isArray(attendance) ? attendance : []).filter(record => {
    const recKey = dateKey(record?.date || record?.inTime || record?.createdAt);
    return recKey && recKey >= fromDate && recKey <= toDate;
  });

  const overallPerf = computeDetailedPerformanceScore({
    tasks: snapshot.statsTasks,
    statusCounts: snapshot.statusCounts,
    onTimeRate: snapshot.onTimeRate,
    workSummary: snapshot.workSummary,
    attendanceRecords: periodAttendance,
  });

  const { buckets, granularity } = buildProductivityBuckets(start, end, period);
  const series = buckets.map(bucket => {
    const bucketFrom = dateKey(bucket.start);
    const bucketTo = dateKey(bucket.end);
    const bucketAttendance = (Array.isArray(attendance) ? attendance : []).filter(record => {
      const recKey = dateKey(record?.date || record?.inTime || record?.createdAt);
      return recKey && recKey >= bucketFrom && recKey <= bucketTo;
    });

    if (period === "today") {
      const tasksCompletedByBucket = snapshot.statsTasks.filter(task => {
        const rawStatus = task.userStatus || task.status || task.overallStatus || "pending";
        if (normalizeTaskStatusForPerformance(rawStatus) !== "completed") return false;
        const doneAt = getUnifiedTaskCompletionDate(task) || task.updatedAt;
        if (!doneAt) return true;
        const doneTime = new Date(doneAt);
        return Number.isNaN(doneTime.getTime()) || doneTime <= bucket.end;
      });
      const bucketCounts = {
        total: overallPerf.totalTasks,
        completed: tasksCompletedByBucket.length,
        overdue: overallPerf.overdueTasks,
      };
      const bucketPerf = computeDetailedPerformanceScore({
        tasks: snapshot.statsTasks,
        statusCounts: bucketCounts,
        onTimeRate: tasksCompletedByBucket.length === overallPerf.completedTasks ? snapshot.onTimeRate : undefined,
        workSummary: snapshot.workSummary,
        attendanceRecords: bucketAttendance,
      });
      return {
        date: granularity === "hourly" ? bucket.end : bucket.start,
        label: bucket.label,
        score: bucketPerf.finalScore,
        hasData: overallPerf.hasData,
        breakdown: {
          taskCompletion: bucketPerf.totalTasks > 0 ? bucketPerf.taskCompRate : null,
          onTimeDelivery: bucketPerf.totalTasks > 0 ? bucketPerf.onTimeVal : null,
          attendance: bucketPerf.totalWorkingDays > 0 ? bucketPerf.disciplineRate : null,
          timeUtilization: bucketPerf.timeUtilRate,
        },
        counts: {
          tasks: overallPerf.totalTasks,
          completed: tasksCompletedByBucket.length,
          attendanceDays: bucketPerf.totalWorkingDays,
        },
      };
    }

    const bucketTasks = filterUserTasksForPerformance(snapshot.allTasks, {
      scope: "task-management",
      fromDate: bucketFrom,
      toDate: bucketTo,
    });
    const bucketCounts = calculateTaskManagementStatsForPerformance(bucketTasks);
    const bucketPerf = computeDetailedPerformanceScore({
      tasks: bucketTasks,
      statusCounts: bucketCounts,
      workSummary: null,
      attendanceRecords: bucketAttendance,
    });
    return {
      date: granularity === "hourly" ? bucket.end : bucket.start,
      label: bucket.label,
      score: bucketPerf.finalScore,
      hasData: bucketPerf.hasData,
      breakdown: {
        taskCompletion: bucketPerf.totalTasks > 0 ? bucketPerf.taskCompRate : null,
        onTimeDelivery: bucketPerf.totalTasks > 0 ? bucketPerf.onTimeVal : null,
        attendance: bucketPerf.totalWorkingDays > 0 ? bucketPerf.disciplineRate : null,
        timeUtilization: bucketPerf.timeUtilRate,
      },
      counts: {
        tasks: bucketPerf.totalTasks,
        completed: bucketPerf.completedTasks,
        attendanceDays: bucketPerf.totalWorkingDays,
      },
    };
  });

  return {
    period,
    from: fromDate,
    to: toDate,
    granularity,
    score: overallPerf.finalScore,
    label: overallPerf.hasData ? overallPerf.tier : "No data",
    grade: overallPerf.grade,
    tone: overallPerf.hasData ? overallPerf.tone : "muted",
    hasData: overallPerf.hasData,
    limitedData: !overallPerf.hasData,
    breakdown: {
      taskCompletion: overallPerf.totalTasks > 0 ? overallPerf.taskCompRate : null,
      onTimeDelivery: overallPerf.totalTasks > 0 ? overallPerf.onTimeVal : null,
      attendance: overallPerf.totalWorkingDays > 0 ? overallPerf.disciplineRate : null,
      timeUtilization: overallPerf.timeUtilRate,
      overduePenalty: overallPerf.overduePenalty,
    },
    counts: {
      tasks: overallPerf.totalTasks,
      completed: overallPerf.completedTasks,
      pending: overallPerf.pendingTasks,
      inProgress: overallPerf.inProgressTasks,
      overdue: overallPerf.overdueTasks,
      attendanceDays: overallPerf.totalWorkingDays,
    },
    series,
  };
};

const buildProductivityBuckets = (start, end, period) => {
  const days = Math.floor((endOfDay(end) - startOfDay(start)) / DAY_MS) + 1;
  const buckets = [];
  if (period === "today") {
    const dayStart = startOfDay(start);
    const workdayStartHour = 9;
    const currentHour = toIndiaParts(end).hour;
    if (currentHour < workdayStartHour) {
      return { buckets: [{ start: dayStart, end, label: "Now" }], granularity: "hourly" };
    }

    const workdayStart = new Date(dayStart.getTime() + workdayStartHour * 60 * 60 * 1000);
    const hourStep = Math.max(1, Math.ceil((currentHour - workdayStartHour + 1) / 7));
    for (let hour = workdayStartHour; hour <= currentHour; hour += hourStep) {
      const pointEnd = new Date(dayStart.getTime() + ((hour + 1) * 60 * 60 * 1000) - 1);
      const displayHour = hour % 12 || 12;
      buckets.push({start: workdayStart, end: pointEnd > end ? end : pointEnd, label: `${displayHour} ${hour < 12 ? "AM" : "PM"}`});
    }
    if (!buckets.length || buckets[buckets.length - 1].end < end) {
      const displayHour = currentHour % 12 || 12;
      buckets.push({start: workdayStart, end, label: `${displayHour} ${currentHour < 12 ? "AM" : "PM"}`});
    }
    return {buckets, granularity: "hourly"};
  }
  if (days <= 31) {
    for (let cursor = startOfDay(start); cursor <= end; cursor = new Date(cursor.getTime() + DAY_MS)) buckets.push({start: cursor, end: endOfDay(cursor), label: indiaLabel(cursor, {day: "numeric", month: "short"})});
  } else if (days <= 120) {
    for (let cursor = startOfDay(start); cursor <= end; cursor = new Date(cursor.getTime() + 7 * DAY_MS)) { const bucketEnd = endOfDay(new Date(Math.min(end.getTime(), cursor.getTime() + 6 * DAY_MS))); buckets.push({start: cursor, end: bucketEnd, label: indiaLabel(cursor, {day: "numeric", month: "short"})}); }
  } else {
    const first = toIndiaParts(start);
    for (let offset = 0, cursor = indiaDate(first.year, first.month, 1); cursor <= end; offset += 1, cursor = indiaDate(first.year, first.month + offset, 1)) { const bucketStart = cursor < start ? start : cursor; const parts = toIndiaParts(cursor); const monthEnd = indiaDate(parts.year, parts.month + 1, 0, 23, 59, 59, 999); buckets.push({start: bucketStart, end: monthEnd > end ? end : monthEnd, label: indiaLabel(cursor, {month: "short", year: "2-digit"})}); }
  }
  return {buckets, granularity: days <= 31 ? "daily" : days <= 120 ? "weekly" : "monthly"};
};

const getEmployeeProductivity = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const companyId = getScopedCompanyId(req.user);
    const companyCode = String(req.user.companyCode || req.user.company?.companyCode || "").trim();
    const {start, end, period} = getProductivityRange(req.query);
    const companyMatches = [
      ...(companyCode ? [{companyCode}, {companyCode: companyCode.toUpperCase()}] : []),
      ...(companyId ? [{company: companyId}] : []),
    ];
    const companyScope = companyMatches.length ? {$or: companyMatches} : {};

    const attendance = await Attendance.find({
      user: userId,
      ...companyScope,
      date: { $gte: startOfDay(start), $lte: endOfDay(end) },
    }).select("date status inTime outTime lateBy createdAt updatedAt").lean();

    const data = await buildSyncedTaskProductivity({
      userId,
      req,
      start,
      end,
      period,
      attendance,
    });
    return res.json({success: true, data});
  } catch (error) {
    const clientError = /date|range/i.test(error.message);
    return res.status(clientError ? 400 : 500).json({success: false, message: error.message || "Unable to calculate productivity"});
  }
};

const getEmployeeDashboardSummary = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const userObjectId = (userId && mongoose.Types.ObjectId.isValid(userId)) ? new mongoose.Types.ObjectId(userId) : null;
    const companyId = getScopedCompanyId(req.user);
    const branchId = getScopedBranchId(req.user);
    const companyCode = String(req.user.companyCode || req.user.company?.companyCode || "").trim();

    if (!userId || !companyCode) {
      return res.status(400).json({
        success: false,
        message: "User or company context missing",
      });
    }

    const {start: todayStart, end: todayEnd} = getTodayRange();
    const summaryStart = new Date(todayStart);
    summaryStart.setMonth(summaryStart.getMonth() - 11);
    summaryStart.setDate(1);
    summaryStart.setHours(0, 0, 0, 0);
    const summaryEnd = new Date(todayStart.getFullYear(), 11, 31, 23, 59, 59, 999);

    const [
      company,
      jobRoles,
      holidays,
      attendance,
      todayAttendance,
      leaves,
      recentTasks,
      dashboardTasks,
      meetings,
      projects,
      currentUser,
      branch,
    ] = await Promise.all([
      companyId ? Company.findById(companyId).select("dashboardConfig officeLocation").lean() : null,
      JobRole.find({
        isActive: true,
        $or: [
          ...(companyId ? [{company: companyId}] : []),
          ...(companyCode ? [{companyCode}, {companyCode: companyCode.toUpperCase()}] : []),
        ],
      }).select("_id name roleName roleNumber roleNo code jobRole title shiftSettings shifts department").lean(),
      Holiday.find({
        isActive: true,
        date: {$gte: summaryStart, $lte: summaryEnd},
        $or: [
          {companyCode},
          ...(companyCode ? [{companyCode: companyCode.toUpperCase()}] : []),
          ...(companyId ? [{company: companyId}] : []),
        ],
      }).select("name title date type description").sort({date: 1}).lean(),
      Attendance.find({
        user: userId,
        $or: [
          {companyCode},
          ...(companyCode ? [{companyCode: companyCode.toUpperCase()}] : []),
          ...(companyId ? [{company: companyId}] : []),
        ],
        date: {$gte: summaryStart, $lte: todayEnd}
      })
        .select("user date status inTime outTime lateBy isClockedIn totalTime duration hoursWorked shiftName shiftStart shiftEnd shiftWindow createdAt updatedAt")
        .sort({date: -1})
        .lean(),
      Attendance.findOne({
        user: userId,
        $or: [
          {companyCode},
          ...(companyCode ? [{companyCode: companyCode.toUpperCase()}] : []),
          ...(companyId ? [{company: companyId}] : []),
        ],
        date: {$gte: todayStart, $lte: todayEnd},
      })
        .select("user date status inTime outTime lateBy isClockedIn totalTime duration hoursWorked shiftName shiftStart shiftEnd shiftWindow createdAt updatedAt")
        .lean(),
      Leave.find({
        user: userId,
        startDate: {$lte: summaryEnd},
        endDate: {$gte: summaryStart},
      })
        .select("user startDate endDate status leaveType reason createdAt updatedAt")
        .sort({startDate: -1})
        .limit(60)
        .lean(),
      // These task queries had two $or keys, so the company $or was silently dropped; the
      // user's own tasks are what the dashboard shows, so only the user filter is kept.
      EmployeeTask.find({
        isActive: {$ne: false},
        ...(companyCode ? {companyCode} : {}),
        $or: [
          {createdBy: userId, taskFor: {$ne: "others"}},
          {assignedUsers: userId},
          {"statusByUser.user": userId},
        ],
      })
        .populate("assignedUsers", "name email")
        .sort({updatedAt: -1, createdAt: -1})
        .limit(8)
        .lean(),
      // Stats only read this user's statusByUser entry and the "completed" history entries; the
      // full arrays (every assignee, every status change) made this the heaviest query here.
      userObjectId ? EmployeeTask.aggregate([
        {$match: {
          isActive: {$ne: false},
          ...(companyCode ? {companyCode} : {}),
          $or: [
            {createdBy: {$in: [userObjectId, String(userId)]}, taskFor: {$ne: "others"}},
            {assignedUsers: {$in: [userObjectId, String(userId)]}},
            {"statusByUser.user": {$in: [userObjectId, String(userId)]}},
          ],
        }},
        {$project: {
          createdAt: 1, updatedAt: 1, dueDateTime: 1, completionDate: 1, overallStatus: 1, status: 1, creatorStatus: 1,
          statusByUser: {$filter: {
            input: {$ifNull: ["$statusByUser", []]},
            cond: {$in: ["$$this.user", [userObjectId, String(userId)]]},
          }},
          statusHistory: {$filter: {
            input: {$ifNull: ["$statusHistory", []]},
            cond: {$in: [{$toLower: {$trim: {input: {$toString: {$ifNull: ["$$this.status", ""]}}}}}, ["completed", "approved", "done"]]},
          }},
        }},
      ]) : EmployeeTask.find({
        isActive: {$ne: false},
        ...(companyCode ? {companyCode} : {}),
        $or: [
          {createdBy: userId, taskFor: {$ne: "others"}},
          {assignedUsers: userId},
          {"statusByUser.user": userId},
        ],
      })
        .select("createdAt updatedAt dueDateTime completionDate overallStatus status statusByUser statusHistory creatorStatus")
        .lean(),
      Meeting.find({
        $or: [
          {companyCode},
          ...(companyCode ? [{companyCode: companyCode.toUpperCase()}] : []),
          ...(companyId ? [{company: companyId}] : []),
        ],
        attendees: userId,
      })
        .sort({date: 1, time: 1})
        .limit(20)
        .populate("createdBy", "name email")
        .select("title subject agenda description date time status mode meetingLink link createdBy createdAt")
        .lean(),
      Project.find({
        $or: [
          { users: userId },
          { createdBy: userId },
          { "tasks.assignedTo": userId },
          { "tasks.assignedUsers": userId },
          ...(userObjectId ? [
            { users: userObjectId },
            { createdBy: userObjectId },
            { "tasks.assignedTo": userObjectId },
            { "tasks.assignedUsers": userObjectId },
          ] : []),
          // The company clauses used to sit inside this $or, which returned every project in
          // the company instead of the user's own.
        ]
      })
        .sort({updatedAt: -1, createdAt: -1})
        .limit(12)
        // The dashboard only counts each project's tasks and reads their status;
        // full tasks carry logs and remarks and made this response ~1 MB.
        .select("projectName name title status endDate updatedAt createdAt users createdBy tasks._id tasks.title tasks.status tasks.userStatus tasks.overallStatus tasks.assignedTo tasks.assignedUsers tasks.dueDate tasks.dueDateTime tasks.createdAt tasks.updatedAt tasks.completionDate tasks.statusChangedAt")
        .lean(),
      User.findById(userId)
        .select("_id name email employeeId jobRole department employeeType shiftId shiftName shiftType")
        .populate("department", "name workingDays workingDayHistory")
        .lean(),
      branchId ? Branch.findById(branchId).select("dashboardConfig officeLocation").lean() : null,
    ]);
    const branchClockMode = branch?.dashboardConfig?.find(item => item.componentId === 'clock-in')?.settings?.attendanceMode;
    const companyClockMode = company?.dashboardConfig?.find(item => item.componentId === 'clock-in')?.settings?.attendanceMode;
    const effectiveClockMode = (branchClockMode && branchClockMode !== 'normal') ? branchClockMode : (companyClockMode || branchClockMode || 'normal');

    let scopedDashboardConfig = (branch?.dashboardConfig?.length)
      ? branch.dashboardConfig
      : (company?.dashboardConfig?.length ? company.dashboardConfig : (branch?.dashboardConfig || []));

    if (scopedDashboardConfig?.length && effectiveClockMode !== 'normal') {
      scopedDashboardConfig = scopedDashboardConfig.map(comp => {
        if (comp.componentId === 'clock-in') {
          return {
            ...comp,
            settings: {
              ...(comp.settings || {}),
              attendanceMode: effectiveClockMode
            }
          };
        }
        return comp;
      });
    }

    const userJobRole = String(currentUser?.jobRole || req.user.jobRole || "");
    const matchedJobRole = jobRoles.find(role =>
      String(role._id || "") === userJobRole ||
      role.name === userJobRole ||
      role.roleName === userJobRole ||
      role.jobRole === userJobRole ||
      role.roleNumber === userJobRole ||
      role.roleNo === userJobRole ||
      role.code === userJobRole
    );
    const roleShifts = Array.isArray(matchedJobRole?.shifts) && matchedJobRole.shifts.length
      ? matchedJobRole.shifts
      : (matchedJobRole?.shiftSettings ? [matchedJobRole.shiftSettings] : []);
    const selectedShift = roleShifts.find(shift =>
      String(shift.shiftId || shift._id || shift.id) === String(currentUser?.shiftId || req.user.shiftId || "")
    );
    const dashboardShift = normalizeShiftForDashboard(selectedShift)
      || (currentUser?.shiftName ? normalizeShiftForDashboard({
        shiftId: currentUser.shiftId,
        shiftName: currentUser.shiftName,
        shiftType: currentUser.shiftType,
      }) : null)
      || normalizeShiftForDashboard(roleShifts[0]);

    const attendanceStatus = todayAttendance
      ? {
          ...todayAttendance,
          login: formatIndiaTime(todayAttendance.inTime),
          logout: formatIndiaTime(todayAttendance.outTime),
          status: todayAttendance.status,
          isClockedIn: Boolean(todayAttendance.isClockedIn),
        }
      : {
          isClockedIn: false,
          message: "No attendance recorded yet",
        };
    const monthReference = new Date(todayStart);
    const monthlyAttendanceCounts = attendance.reduce((counts, record) => {
      const status = getDashboardAttendanceStatus(record.status);
      if (status && isSameCalendarMonth(record.date || record.inTime || record.createdAt, monthReference)) {
        counts[status] = (counts[status] || 0) + 1;
      }
      return counts;
    }, {});

    const userDepartment = currentUser?.department;
    const rawWorkingDays = Number(userDepartment?.workingDays);
    const departmentWorkingDays = Number.isInteger(rawWorkingDays) && rawWorkingDays >= 1 && rawWorkingDays <= 7 ? rawWorkingDays : 5;

    const attendedDateKeys = new Set(
      attendance
        .filter(record => isSameCalendarMonth(record.date || record.inTime || record.createdAt, monthReference))
        .map(record => {
          return dateKey(record.date || record.inTime || record.createdAt);
        })
    );
    const holidayDateKeys = new Set(
      holidays
        .filter(h => isSameCalendarMonth(h.date, monthReference))
        .map(h => {
          return dateKey(h.date);
        })
    );
    const leaveDateKeys = new Set();
    leaves.forEach(leave => {
      const status = String(leave.status || "").trim().toUpperCase();
      if (status !== "APPROVED") return;
      const end = endOfDay(leave.endDate);
      for (let cur = startOfDay(leave.startDate); cur <= end; cur = new Date(cur.getTime() + DAY_MS)) {
        if (isSameCalendarMonth(cur, monthReference)) leaveDateKeys.add(dateKey(cur));
      }
    });

    let calculatedAbsentDays = monthlyAttendanceCounts.absent || 0;
    const referenceParts = toIndiaParts(monthReference);
    const currentMonthDays = new Date(Date.UTC(referenceParts.year, referenceParts.month + 1, 0)).getUTCDate();
    for (let day = 1; day <= currentMonthDays; day++) {
      const dayDate = indiaDate(referenceParts.year, referenceParts.month, day);
      if (dayDate >= todayStart) break;
      const key = dateKey(dayDate);
      const dayOfWeek = new Date(Date.UTC(referenceParts.year, referenceParts.month, day)).getUTCDay();
      const mondayBasedDay = dayOfWeek === 0 ? 7 : dayOfWeek;
      const isWeekend = mondayBasedDay > departmentWorkingDays;
      if (!isWeekend && !attendedDateKeys.has(key) && !holidayDateKeys.has(key) && !leaveDateKeys.has(key)) {
        calculatedAbsentDays++;
      }
    }

    const monthlyStats = {
      presentDays: monthlyAttendanceCounts.present || 0,
      lateDays: monthlyAttendanceCounts.late || 0,
      halfDays: monthlyAttendanceCounts.halfday || 0,
      shortLeaveDays: monthlyAttendanceCounts.shortleave || 0,
      absentDays: calculatedAbsentDays,
      leavesTaken: getLeaveDatesInMonth(leaves, monthReference),
      holidayDays: holidays.filter(holiday => isSameCalendarMonth(holiday.date, monthReference)).length,
    };
    const projectTasksForUser = (Array.isArray(projects) ? projects : []).flatMap(project => (project.tasks || [])
      .filter(task => {
        const assigned = (task.assignedUsers || []).map(u => String(u?._id || u));
        return assigned.includes(String(userId)) ||
               String(task.assignedTo?._id || task.assignedTo || "") === String(userId);
      })
      .map(task => ({
        _id: task._id,
        title: task.title,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        statusChangedAt: task.statusChangedAt,
        dueDateTime: task.dueDateTime || task.dueDate,
        dueDate: task.dueDate || task.dueDateTime,
        overallStatus: task.status || task.overallStatus || task.userStatus,
        status: task.status || task.overallStatus || task.userStatus,
        completionDate: task.completionDate || (completedStatuses.has(normalizeProductivityStatus(task.status)) ? task.updatedAt : null),
        statusByUser: [],
        statusHistory: [],
        isProjectTask: true,
      })));
    const allUserDashboardTasks = [...dashboardTasks, ...projectTasksForUser];
    const {taskStats, focusStats} = buildDashboardTaskStats(allUserDashboardTasks, userId, todayStart, todayEnd);
    const upcomingMeetings = buildUpcomingMeetings(meetings);
    const productivityNow = new Date();
    const productivityStart = todayStart;

    let productivityResult = {
      period: "today",
      from: dateKey(productivityStart),
      to: dateKey(productivityNow),
      granularity: "hourly",
      score: 0,
      label: "No tasks",
      tone: "muted",
      hasData: false,
      limitedData: true,
      breakdown: { taskCompletion: null, onTimeDelivery: null, attendance: null },
      counts: { attendanceDays: 0, tasks: 0, completed: 0, pending: 0, inProgress: 0, overdue: 0 },
      series: [],
    };

    try {
      productivityResult = await buildSyncedTaskProductivity({
        userId,
        req,
        start: productivityStart,
        end: productivityNow,
        period: "today",
        attendance,
      });
    } catch (prodCalcErr) {
      console.warn("Productivity calculation skipped due to error:", prodCalcErr.message);
    }

    const sortedProjects = (projects || []).sort((a, b) => {
      const aInvolved = (a.users || []).some(id => String(id) === String(userId)) ||
        String(a.createdBy) === String(userId) ||
        (a.tasks || []).some(t => String(t.assignedTo) === String(userId) || (t.assignedUsers || []).some(id => String(id) === String(userId)));
      const bInvolved = (b.users || []).some(id => String(id) === String(userId)) ||
        String(b.createdBy) === String(userId) ||
        (b.tasks || []).some(t => String(t.assignedTo) === String(userId) || (t.assignedUsers || []).some(id => String(id) === String(userId)));
      if (aInvolved && !bInvolved) return -1;
      if (!aInvolved && bInvolved) return 1;
      return new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0);
    });

    return res.status(200).json({
      success: true,
      data: {
        monthlyStats,
        focusStats,
        taskStats,
        productivity: productivityResult,
        dashboardConfig: scopedDashboardConfig,
        jobRoles: jobRoles.map(normalizeRoleForDashboard),
        currentUser: {
          ...(currentUser || {}),
          shift: dashboardShift,
        },
        holidays,
        attendance,
        attendanceStatus,
        leaves,
        recentTasks: [...recentTasks, ...projectTasksForUser]
          .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0))
          .slice(0, 8),
        // Project tasks are most of the day-to-day work, so leaving them out made "Recent" weeks old (QA B10).
        recentActivity: [
          ...recentTasks.map(task => ({...mapTaskActivity(task), taskId: task._id, targetPath: "/ciisUser/task-management"})),
          ...projectTasksForUser.map(task => ({...mapTaskActivity(task), type: "project-task", taskId: task._id, targetPath: "/ciisUser/project"})),
        ]
          .filter(item => item.date && !Number.isNaN(new Date(item.date).getTime()))
          .sort((a, b) => new Date(b.date) - new Date(a.date))
          .slice(0, 10),
        upcomingMeetings,
        projects: sortedProjects,
      },
    });
  } catch (error) {
    console.error("Employee dashboard summary error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard summary",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

const getDashboardActivity = async (req, res) => {
  try {
    
    const { companyRole: role, _id: userId, companyCode } = req.user;

    void 0;

    if (!companyCode) {
      return res.status(400).json({
        success: false,
        message: "Company code not found for user",
      });
    }

    let responseData = {};

    
    const userRole = (role || "").toLowerCase();
    
    if (userRole === "employee") {
      void 0;
      responseData = await getEmployeeDashboard(userId, companyCode);
    } else if (userRole === "owner") {
      void 0;
      responseData = await getOwnerDashboard(companyCode, userId);
    } else if (userRole === "client") {
      void 0;
      responseData = await getClientDashboard(userId, companyCode);
    } else {
      void 0;
      return res.status(403).json({
        success: false,
        message: `Invalid user role: ${role}. Valid roles: employee, owner, client`,
      });
    }

    res.status(200).json({
      success: true,
      role: role,
      data: responseData,
    });
  } catch (error) {
    console.error("Dashboard activity error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard activity",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

const getEmployeeDashboard = async (userId, companyCode) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    
    const [leaveCount, taskCount, assetCount] = await Promise.all([
      Leave.countDocuments({
        user: userId,
        companyCode: companyCode
      }),
      Task.countDocuments({
        assigneeId: userId,
        companyCode: companyCode
      }),
      AssetRequest.countDocuments({
        user: userId,
        companyCode: companyCode
      }),
    ]);
    
    void 0;

    const [
      todayAttendance,
      leaveRequests,
      assetRequests,
      assignedTasks,
      meetings,
    ] = await Promise.all([
      Attendance.findOne({
        user: userId,
        companyCode: companyCode,
        date: { $gte: todayStart, $lte: todayEnd },
      })
        .select("status date inTime outTime")
        .lean(),

      Leave.find({
        user: userId,
        companyCode: companyCode,
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("user", "name email employeeId")
        .select("user startDate endDate type status reason createdAt")
        .lean(),

      AssetRequest.find({
        user: userId,
        companyCode: companyCode,
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("user", "name email employeeId")
        .select("user assetName requestType status reason adminComments createdAt")
        .lean(),

      Task.find({
        assignedUsers: userId,
        companyCode: companyCode,
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("assignedUsers", "name email")
        .populate("createdBy", "name email")
        .select("name description priority status dueDate createdAt assigneeId createdBy")
        .lean(),

      Meeting.find({
        companyCode: companyCode,
        attendees: userId,
      })
        .sort({ date: -1, time: -1 })
        .limit(10)
        .populate("createdBy", "name email")
        .select("title description date time status createdBy createdAt")
        .lean(),
    ]);

    void 0;

    const attendanceStatus = todayAttendance
      ? {
          status: todayAttendance.status,
          date: todayAttendance.date,
          inTime: todayAttendance.inTime,
          outTime: todayAttendance.outTime,
        }
      : {
          status: "NOT_CLOCKED_IN",
          date: new Date(),
          message: "No attendance record for today",
        };

    const recentActivity = formatEmployeeActivities(
      attendanceStatus,
      leaveRequests,
      assetRequests,
      assignedTasks,
      meetings
    );

    return {
      attendance: attendanceStatus,
      leaves: leaveRequests,
      assets: assetRequests,
      tasks: assignedTasks,
      meetings: meetings,
      recentActivity: recentActivity.slice(0, 10),
    };
  } catch (error) {
    console.error("Employee dashboard error:", error);
    throw error;
  }
};

const getOwnerDashboard = async (companyCode, ownerId) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const monthEnd = new Date();
    monthEnd.setMonth(monthEnd.getMonth() + 1);
    monthEnd.setDate(0);
    monthEnd.setHours(23, 59, 59, 999);

    // Only counts are shown, so count in the database instead of loading every employee and
    // every attendance record of the day.
    const [
      totalEmployees,
      todayAttendanceCounts,
      monthlyAttendance,
      leaveRequests,
      assetRequests,
      ownerTasks,
      meetings
    ] = await Promise.all([
      User.countDocuments({
        companyCode: companyCode,
        companyRole: "employee",
        isActive: true,
      }),

      Attendance.aggregate([
        { $match: { companyCode: companyCode, date: { $gte: todayStart, $lte: todayEnd } } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),

      Attendance.aggregate([
        {
          $match: {
            companyCode: companyCode,
            date: { $gte: monthStart, $lte: monthEnd },
          },
        },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
          },
        },
      ]),

      
      Leave.find({
        companyCode: companyCode,
        
      })
      .sort({ createdAt: -1 })
      .limit(10)
      .populate("user", "name email employeeId")
      .select("user startDate endDate type status reason createdAt approvedBy remarks")
      .lean(),

      
      AssetRequest.find({
        companyCode: companyCode,
        status: "pending"
      })
      .sort({ createdAt: -1 })
      .limit(10)
      .populate("user", "name email employeeId")
      .populate("approvedBy", "name email")
      .select("user assetName asset assetType requestType status reason adminComments createdAt approvedBy")
      .lean(),

      
      Task.find({
        companyCode: companyCode,
        $or: [
          { createdBy: ownerId },
          { assignedUsers: ownerId }
        ]
      })
      .sort({ createdAt: -1 })
      .limit(10)
      .populate("assignedUsers", "name email")
      .populate("createdBy", "name email")
      .select("name description priority status dueDate assigneeId createdBy createdAt")
      .lean(),

      Meeting.find({
        companyCode: companyCode,
      })
      .sort({ date: -1, createdAt: -1 })
      .limit(10)
      .populate("createdBy", "name email")
      .populate("attendees", "name email")
      .select("title description date time status createdBy attendees createdAt")
      .lean(),
    ]);

    const todayCount = statuses => todayAttendanceCounts
      .filter((item) => statuses.includes(item._id))
      .reduce((total, item) => total + item.count, 0);
    const presentCount = todayCount(["PRESENT"]);
    const lateCount = todayCount(["LATE"]);
    const absentCount = todayCount(["ABSENT"]);
    const halfDayCount = todayCount(["HALF DAY", "HALFDAY"]);

    const monthlyStats = {
      present: monthlyAttendance.find((m) => m._id === "PRESENT")?.count || 0,
      late: monthlyAttendance.find((m) => m._id === "LATE")?.count || 0,
      absent: monthlyAttendance.find((m) => m._id === "ABSENT")?.count || 0,
      halfDay: monthlyAttendance
        .filter((m) => ["HALF DAY", "HALFDAY"].includes(m._id))
        .reduce((total, item) => total + item.count, 0),
    };

    const attendanceSummary = {
      totalEmployees,
      today: {
        present: presentCount,
        late: lateCount,
        absent: absentCount,
        halfDay: halfDayCount,
        notClockedIn: totalEmployees - (presentCount + lateCount + absentCount + halfDayCount),
      },
      monthly: monthlyStats,
    };

    void 0;

    const recentActivity = formatOwnerActivities(
      leaveRequests,
      assetRequests,
      ownerTasks,
      meetings
    );

    return {
      attendanceSummary,
      leaves: leaveRequests,
      assets: assetRequests,
      tasks: ownerTasks,
      meetings: meetings,
      recentActivity: recentActivity.slice(0, 10),
    };
  } catch (error) {
    console.error("Owner dashboard error:", error);
    throw error;
  }
};

const getClientDashboard = async (userId, companyCode) => {
  try {
    const clientTasks = await Task.find({
      clientId: userId,
      companyCode: companyCode,
    })
      .sort({ updatedAt: -1 })
      .limit(10)
      .populate("createdBy", "name email")
      .populate("assignedUsers", "name email")
      .select(
        "name description priority status dueDate updatedAt createdAt createdBy assigneeId"
      )
      .lean();

    const recentActivity = clientTasks.map((task) => ({
      type: "task_update",
      title: task.name,
      status: task.status,
      priority: task.priority,
      date: task.updatedAt || task.createdAt,
      description: task.description,
      createdBy: task.createdBy?.name,
      assignee: task.assigneeId?.name,
    }));

    return {
      tasks: clientTasks,
      recentActivity: recentActivity.slice(0, 10),
    };
  } catch (error) {
    console.error("Client dashboard error:", error);
    throw error;
  }
};

const formatEmployeeActivities = (
  attendance,
  leaves,
  assets,
  tasks,
  meetings
) => {
  const activities = [];

  if (attendance && attendance.status !== "NOT_CLOCKED_IN") {
    activities.push({
      type: "attendance",
      title: `Attendance: ${attendance.status}`,
      status: attendance.status,
      date: attendance.date,
      details: attendance.inTime
        ? `Clocked in at ${formatIndiaTime(attendance.inTime)}`
        : null,
    });
  }

  leaves.forEach((leave) => {
    if (leave.user) {
      activities.push({
        type: "leave",
        title: `Leave Request ${leave.status}`,
        status: leave.status,
        date: leave.createdAt,
        userName: leave.user.name,
        userEmail: leave.user.email,
        employeeId: leave.user.employeeId,
        details: `${leave.type} leave from ${new Date(
          leave.startDate
        ).toLocaleDateString()} to ${new Date(leave.endDate).toLocaleDateString()}`,
        reason: leave.reason,
      });
    }
  });

  assets.forEach((asset) => {
    if (asset.user) {
      activities.push({
        type: "asset",
        title: `Asset Request ${asset.status}`,
        status: asset.status,
        date: asset.createdAt,
        userName: asset.user.name,
        userEmail: asset.user.email,
        employeeId: asset.user.employeeId,
        details: `${asset.assetName} (${asset.requestType})`,
        reason: asset.reason,
      });
    }
  });

  tasks.forEach((task) => {
    activities.push({
      type: "task",
      title: `Task: ${task.name}`,
      status: task.status,
      priority: task.priority,
      date: task.updatedAt || task.createdAt,
      details: `Due: ${
        task.dueDate ? new Date(task.dueDate).toLocaleDateString() : "No due date"
      }`,
      assignedTo: task.assignedUsers?.map(u => u.name).join(", "),
      createdBy: task.createdBy?.name,
    });
  });

  meetings.forEach((meeting) => {
    activities.push({
      type: "meeting",
      title: `Meeting: ${meeting.title}`,
      date: meeting.date || meeting.createdAt,
      details: `${meeting.time}`,
      createdBy: meeting.createdBy?.name,
    });
  });

  return activities.sort((a, b) => new Date(b.date) - new Date(a.date));
};

const formatOwnerActivities = (leaves, assets, tasks, meetings) => {
  const activities = [];

  leaves.forEach((leave) => {
    if (leave.user) {
      activities.push({
        type: "leave_request",
        title: `Leave Request - ${leave.status}`,
        userName: leave.user.name,
        userEmail: leave.user.email,
        employeeId: leave.user.employeeId,
        status: leave.status,
        date: leave.createdAt,
        details: `${leave.type} leave from ${new Date(
          leave.startDate
        ).toLocaleDateString()} to ${new Date(leave.endDate).toLocaleDateString()}`,
        reason: leave.reason,
      });
    }
  });

  assets.forEach((asset) => {
    if (asset.user) {
      activities.push({
        type: "asset_request",
        title: `Asset Request - ${asset.status}`,
        userName: asset.user.name,
        userEmail: asset.user.email,
        employeeId: asset.user.employeeId,
        status: asset.status,
        date: asset.createdAt,
        details: `${asset.assetName} (${asset.requestType})`,
        reason: asset.reason,
      });
    }
  });

  tasks.forEach((task) => {

  
  activities.push({
    type: "task",
    title: `Task: ${task.name}`,
    status: task.status,
    priority: task.priority,
    date: task.updatedAt || task.createdAt,   
    details: `Due: ${
      task.dueDate ? new Date(task.dueDate).toLocaleDateString() : "No due date"
    }`,
    assignedTo: task.assignedUsers?.map(u => u.name).join(", "),
    createdBy: task.createdBy?.name,
  });

  
  if (task.statusHistory && task.statusHistory.length > 0) {
    task.statusHistory.forEach((history) => {
      activities.push({
        type: "task_status",
        title: `Status Changed`,
        status: history.status,
        date: history.changedAt || history.createdAt,
        details: history.remarks || `Status changed to ${history.status}`,
      });
    });
  }

});

  meetings.forEach((meeting) => {
    activities.push({
      type: "meeting",
      title: `Meeting: ${meeting.title}`,
      createdBy: meeting.createdBy?.name || "Unknown",
      date: meeting.date || meeting.createdAt,
      details: `${meeting.time}`,
    });
  });

  return activities.sort((a, b) => new Date(b.date) - new Date(a.date));
};

module.exports = {
  getDashboardActivity,
  getEmployeeDashboardSummary,
  getEmployeeProductivity,
};

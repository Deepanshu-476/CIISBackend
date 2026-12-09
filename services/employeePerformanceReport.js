const mongoose = require('mongoose');
const User = require('../models/User');
const Department = require('../models/Department');
const JobRole = require('../models/JobRole');
const Task = require('../HR-CDS/models/Task');
const taskController = require('../HR-CDS/controllers/taskController');
const Attendance = require('../HR-CDS/models/Attendance');
const Holiday = require('../HR-CDS/models/Holiday');
const Leave = require('../HR-CDS/models/Leave');
const WeekOffRequest = require('../HR-CDS/models/WeekOffRequest');
const { resolveOffDayKeys } = require('../HR-CDS/utils/weekOff');
const { estimateTaskEffort } = require('../HR-CDS/utils/taskEffort');
const { resolveSelectedShiftSettings } = require('../HR-CDS/utils/shiftSchedule');

const MAX_TASKS_PER_WINDOW = 10000;
const normalizeStatus = value => String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
const isDone = value => ['completed', 'approved'].includes(normalizeStatus(value));

const THEME_RULES = [
  ['AI & LLM Integration', /\b(ai|llm|groq|prompt|agent|voice|stt|tts|bot)\b/i],
  ['UI & Frontend Development', /\b(ui|frontend|react|css|page|dashboard|card|layout|component)\b/i],
  ['Backend & API Engineering', /\b(api|backend|database|schema|migration|endpoint|controller|node|webhook)\b/i],
  ['Testing & QA Verification', /\b(test|testing|qa|bug|fix|debug|regression)\b/i],
  ['Reporting & Data Ops', /\b(export|csv|lead|report|excel|analytics|sheet|data)\b/i],
  ['Client & Operations Support', /\b(client|support|review|call|campaign|ads|meeting|followup|onboarding)\b/i],
];

function classifyTaskThemes(text = '') {
  const matched = [];
  THEME_RULES.forEach(([label, rx]) => {
    if (rx.test(String(text || ''))) matched.push(label);
  });
  return matched;
}

const getIstDateKey = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date).reduce((out, part) => {
    if (part.type !== 'literal') out[part.type] = part.value;
    return out;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day}`;
};

const keyToUtcDate = key => new Date(`${key}T00:00:00.000Z`);
const utcDateToKey = date => date.toISOString().slice(0, 10);
const addDays = (key, count) => {
  const date = keyToUtcDate(key);
  date.setUTCDate(date.getUTCDate() + count);
  return utcDateToKey(date);
};
const startOfMonth = key => `${key.slice(0, 7)}-01`;
const daysInMonth = key => new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)).getUTCDate();
const effortPoints = { small: 1, medium: 2, large: 3 };
const PILLAR_WEIGHTS = { effortDelivery: 40, deadlineReliability: 25, attendance: 20, quality: 15 };

function getPerformanceWindows(period = 'today', now = new Date(), custom = {}) {
  const today = getIstDateKey(now);
  if (period === 'custom') {
    const from = String(custom.fromDate || '').slice(0, 10);
    const to = String(custom.toDate || from).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      throw new Error('Valid custom fromDate and toDate are required.');
    }
    const length = Math.floor((keyToUtcDate(to) - keyToUtcDate(from)) / 86400000) + 1;
    return { period, current: { from, to }, previous: { from: addDays(from, -length), to: addDays(from, -1) } };
  }
  if (period === 'today' || period === 'yesterday') {
    const current = period === 'yesterday' ? addDays(today, -1) : today;
    return { period, current: { from: current, to: current }, previous: { from: addDays(current, -1), to: addDays(current, -1) } };
  }
  if (period === 'sixMonths') {
    const fromDate = keyToUtcDate(today);
    fromDate.setUTCMonth(fromDate.getUTCMonth() - 6);
    const from = utcDateToKey(fromDate);
    const span = Math.floor((keyToUtcDate(today) - keyToUtcDate(from)) / 86400000) + 1;
    return { period, current: { from, to: today }, previous: { from: addDays(from, -span), to: addDays(from, -1) } };
  }
  if (period === 'week' || period === 'month') {
    if (period === 'week') {
      const weekday = keyToUtcDate(today).getUTCDay();
      const offsetFromMonday = (weekday + 6) % 7;
      const from = addDays(today, -offsetFromMonday);
      const previousFrom = addDays(from, -7);
      return {
        period,
        current: { from, to: today },
        previous: { from: previousFrom, to: addDays(previousFrom, offsetFromMonday) },
      };
    }
    const from = startOfMonth(today);
    const dayOfMonth = Number(today.slice(8, 10));
    const monthStart = keyToUtcDate(from);
    monthStart.setUTCMonth(monthStart.getUTCMonth() - 1);
    const previousFrom = utcDateToKey(monthStart);
    const previousDay = Math.min(dayOfMonth, daysInMonth(previousFrom));
    return {
      period,
      current: { from, to: today },
      previous: { from: previousFrom, to: `${previousFrom.slice(0, 8)}${String(previousDay).padStart(2, '0')}` },
    };
  }
  throw new Error('Period must be today, week, month, sixMonths, or custom.');
}

const getTaskStatus = task => task?.userStatus || task?.status || task?.overallStatus || 'pending';
const dateValue = value => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};
const dateOnlyEnd = value => {
  const raw = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return dateValue(value);
  return new Date(`${raw}T23:59:59.999+05:30`);
};
const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function summarizeTaskWindow(tasks, workSummary, window, now = new Date()) {
  const rangeStart = dateValue(`${window.from}T00:00:00.000+05:30`);
  const rangeEnd = dateOnlyEnd(window.to);
  const currentNow = dateValue(now) || new Date();
  const overdueCutoff = rangeEnd && currentNow < rangeEnd ? currentNow : rangeEnd;
  const overdueDayStart = overdueCutoff ? dateValue(`${getIstDateKey(overdueCutoff)}T00:00:00.000+05:30`) : null;
  const eligible = Array.isArray(tasks) ? tasks : [];
  let completed = 0;
  let pending = 0;
  let inProgress = 0;
  let overdue = 0;
  let onTime = 0;
  let completedWithDeadline = 0;
  let createdInPeriod = 0;
  let completedInPeriod = 0;
  let projectTasks = 0;
  let clientTasks = 0;
  let personalAndAssignedTasks = 0;
  const turnaroundHours = [];
  let dueEffortPoints = 0;
  let completedDueEffortPoints = 0;
  let estimatedDueTasks = 0;
  let dueTasks = 0;
  let deadlineSuccesses = 0;
  let deadlineSamples = 0;
  let reviewPasses = 0;
  let reviewRework = 0;
  let reviewSamples = 0;
  let reviewedCompletedTasks = 0;
  let completedLate = 0;
  let completedWithoutDeadline = 0;
  let sameDayCompletedCount = 0;
  const taskSignals = [];

  const createBucket = () => ({
    dueTasks: 0,
    completedInPeriod: 0,
    duePoints: 0,
    completedPoints: 0,
    completedWithDeadline: 0,
    onTimeCompleted: 0,
    _turnaroundSum: 0,
    _turnaroundCount: 0,
  });
  const effortBuckets = {
    small: createBucket(),
    medium: createBucket(),
    large: createBucket(),
    unestimated: createBucket(),
  };
  const createSourceBucket = () => ({
    total: 0,
    completedInPeriod: 0,
    overdue: 0,
    dueEffortPoints: 0,
    completedDueEffortPoints: 0,
  });
  const sourceStats = {
    personalAndAssigned: createSourceBucket(),
    project: createSourceBucket(),
    client: createSourceBucket(),
  };
  const projectMap = new Map();
  const themeCounts = new Map();
  const themePerfMap = new Map();
  const addTheme = (label) => themeCounts.set(label, (themeCounts.get(label) || 0) + 1);
  const ensureThemePerf = (label) => {
    if (!themePerfMap.has(label)) {
      themePerfMap.set(label, {
        theme: label,
        total: 0,
        completed: 0,
        dueWithDeadline: 0,
        onTimeCount: 0,
        overdueCount: 0,
        reworkCount: 0,
        turnaroundSum: 0,
        turnaroundSamples: 0,
      });
    }
    return themePerfMap.get(label);
  };
  let unclockedCompletedCount = 0;
  let staleCarryOverCount = 0;
  let multiStepWithCpTotal = 0;
  let multiStepWithCpDelayed = 0;
  let multiStepNoCpTotal = 0;
  let multiStepNoCpDelayed = 0;
  let quickTotal = 0;
  let nonCancelledTotal = 0;

  for (const task of eligible) {
    const status = normalizeStatus(getTaskStatus(task));
    if (isDone(status)) completed += 1;
    else if (status === 'in-progress') inProgress += 1;
    else if (status !== 'overdue' && status !== 'onhold' && status !== 'on-hold') pending += 1;

    const createdAt = dateValue(task.createdAt);
    if (createdAt && rangeStart && rangeEnd && createdAt >= rangeStart && createdAt <= rangeEnd) createdInPeriod += 1;
    const finishedAt = dateValue(task.completedAt || task.completionDate);
    const completedInWindow = Boolean(finishedAt && rangeStart && rangeEnd && finishedAt >= rangeStart && finishedAt <= rangeEnd);
    const dueAt = dateOnlyEnd(task.dueDateTime || task.dueDate);

    // Infer complexity automatically from task title, description, checkpoints & priority (no manual selection needed).
    const rawEffort = String(task.effortSize || '').toLowerCase();
    const autoEstimate = estimateTaskEffort({
      title: task.title || task.name || '',
      description: task.description || '',
      checkpoints: Array.isArray(task.checkpoints) ? task.checkpoints : [],
      priority: task.priority || 'medium',
      dueDateTime: dueAt,
      startDateTime: createdAt,
      repeatPattern: task.repeatPattern || 'none',
    });
    const resolvedTier = Object.prototype.hasOwnProperty.call(effortPoints, rawEffort) ? rawEffort : autoEstimate.effortSize;
    const points = effortPoints[resolvedTier] || 2;
    const effortBucket = effortBuckets[resolvedTier];

    const sourceRaw = String(task.source || task.taskSource || '').toLowerCase();
    const sourceKey = sourceRaw === 'project' ? 'project' : sourceRaw === 'client' ? 'client' : 'personalAndAssigned';
    if (sourceKey === 'project') projectTasks += 1;
    else if (sourceKey === 'client') clientTasks += 1;
    else personalAndAssignedTasks += 1;
    const sourceBucket = sourceStats[sourceKey];
    sourceBucket.total += 1;

    let elapsedTurnaroundHours = null;
    if (completedInWindow) {
      completedInPeriod += 1;
      effortBucket.completedInPeriod += 1;
      sourceBucket.completedInPeriod += 1;
      if (createdAt && finishedAt >= createdAt) {
        const hours = (finishedAt - createdAt) / 3600000;
        elapsedTurnaroundHours = Number(hours.toFixed(2));
        turnaroundHours.push(hours);
        effortBucket._turnaroundSum += hours;
        effortBucket._turnaroundCount += 1;
        if (getIstDateKey(createdAt) === getIstDateKey(finishedAt)) sameDayCompletedCount += 1;
      }
      if (dueAt) {
        completedWithDeadline += 1;
        effortBucket.completedWithDeadline += 1;
        if (finishedAt <= dueAt) {
          onTime += 1;
          effortBucket.onTimeCompleted += 1;
        } else {
          completedLate += 1;
        }
      } else {
        completedWithoutDeadline += 1;
      }
    } else if (status === 'in-progress' && createdAt) {
      const openHours = Math.max(0, (Date.now() - createdAt.getTime()) / 3600000);
      elapsedTurnaroundHours = Number(openHours.toFixed(1));
    }

    const dueInWindow = Boolean(dueAt && rangeStart && rangeEnd && dueAt >= rangeStart && dueAt <= rangeEnd);
    const isCancelled = ['cancelled', 'canceled'].includes(status);
    if (dueInWindow && !isCancelled) {
      dueTasks += 1;
      effortBucket.dueTasks += 1;
      dueEffortPoints += points;
      estimatedDueTasks += 1;
      effortBucket.duePoints += points;
      sourceBucket.dueEffortPoints += points;
      if (isDone(status) && completedInWindow) {
        completedDueEffortPoints += points;
        effortBucket.completedPoints += points;
        sourceBucket.completedDueEffortPoints += points;
      }
      deadlineSamples += 1;
      if (isDone(status) && finishedAt && finishedAt <= dueAt) {
        deadlineSuccesses += 1;
      }
    } else if (completedInWindow && dueAt && !isCancelled) {
      // Early completion still contributes to the deadline and effort evidence.
      deadlineSamples += 1;
      if (finishedAt && finishedAt <= dueAt) deadlineSuccesses += 1;
      if (isDone(status)) {
        effortBucket.completedPoints += points;
      }
    }
    let taskReviewedInWindow = false;
    if (Array.isArray(task.qualityReviews)) {
      task.qualityReviews.forEach(review => {
        const reviewedAt = dateValue(review.reviewedAt);
        if (!reviewedAt || !rangeStart || !rangeEnd || reviewedAt < rangeStart || reviewedAt > rangeEnd) return;
        reviewSamples += 1;
        taskReviewedInWindow = true;
        if (review.outcome === 'pass') reviewPasses += 1;
        else if (review.outcome === 'needs-rework') reviewRework += 1;
      });
    }
    if (taskReviewedInWindow && isDone(status)) {
      reviewedCompletedTasks += 1;
    }
    // Ongoing in-progress work due today or later must not be marked overdue; only count past-due items as overdue.
    const dueBeforeTodayStart = Boolean(dueAt && overdueDayStart && dueAt < overdueDayStart);
    const taskIsOverdue = Boolean(
      !isDone(status)
      && dueAt
      && overdueCutoff
      && dueAt <= overdueCutoff
      && (status !== 'in-progress' || dueBeforeTodayStart)
    );
    if (taskIsOverdue) {
      overdue += 1;
      sourceBucket.overdue += 1;
    }

    if (!isCancelled) {
      const taskTitle = String(task.title || task.name || 'Untitled Task').trim().slice(0, 120);
      const taskDesc = String(task.description || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      const projName = String(task.projectName || '').trim().slice(0, 80);
      if (projName) {
        const pBucket = projectMap.get(projName) || { project: projName, total: 0, completed: 0, active: 0 };
        pBucket.total += 1;
        if (isDone(status)) pBucket.completed += 1;
        else pBucket.active += 1;
        projectMap.set(projName, pBucket);
      }
      const themeText = `${taskTitle} ${taskDesc} ${projName}`;
      const matchedThemes = classifyTaskThemes(themeText);
      matchedThemes.forEach(addTheme);

      const checkpointsList = Array.isArray(task.checkpoints) ? task.checkpoints : [];
      const activeSeconds = Number(task.workTime?.seconds || task.timeTracking?.totalSeconds || task.timeSpent || 0);
      const activeTrackedMinutes = Math.round(activeSeconds / 60);
      const activeTrackedHours = Number((activeSeconds / 3600).toFixed(2));
      const breakDeductedSeconds = Number(task.workTime?.breakDeductedSeconds || 0);
      const breakDeductedMinutes = Number(task.workTime?.breakDeductedMinutes ?? Math.round(breakDeductedSeconds / 60));
      const complexityBand = resolvedTier === 'large' ? 'complex' : (resolvedTier === 'small' ? 'quick' : 'standard');
      const expectedHoursRange = complexityBand === 'complex' ? '3-8h' : (complexityBand === 'quick' ? '0.25-1h' : '1-3h');

      nonCancelledTotal += 1;
      if (complexityBand === 'quick') quickTotal += 1;
      if (isDone(status) && activeSeconds <= 0) unclockedCompletedCount += 1;
      if (!isDone(status) && createdAt && rangeStart && createdAt < rangeStart) staleCarryOverCount += 1;
      const isDelayedOrMissed = Boolean(taskIsOverdue || (completedInWindow && dueAt && finishedAt > dueAt));
      if (complexityBand !== 'quick') {
        if (checkpointsList.length > 0) {
          multiStepWithCpTotal += 1;
          if (isDelayedOrMissed) multiStepWithCpDelayed += 1;
        } else {
          multiStepNoCpTotal += 1;
          if (isDelayedOrMissed) multiStepNoCpDelayed += 1;
        }
      }
      const themeBuckets = matchedThemes.length ? matchedThemes : ['General Execution'];
      const hasTaskRework = Array.isArray(task.qualityReviews) && task.qualityReviews.some(r => r?.outcome === 'needs-rework');
      themeBuckets.forEach(label => {
        const tp = ensureThemePerf(label);
        tp.total += 1;
        if (isDone(status)) tp.completed += 1;
        if (taskIsOverdue) tp.overdueCount += 1;
        if (hasTaskRework) tp.reworkCount += 1;
        if (completedInWindow && dueAt) {
          tp.dueWithDeadline += 1;
          if (finishedAt <= dueAt) tp.onTimeCount += 1;
        }
        if (elapsedTurnaroundHours != null && isDone(status)) {
          tp.turnaroundSum += elapsedTurnaroundHours;
          tp.turnaroundSamples += 1;
        }
      });
      const checkpointTitles = checkpointsList
        .slice(0, 5)
        .map(cp => `${cp?.completed ? '[done] ' : ''}${String(cp?.title || cp?.name || '').trim()}`)
        .filter(Boolean);
      const recentRemarks = (Array.isArray(task.remarks) ? task.remarks : [])
        .slice(-3)
        .map(r => String(r?.text || r?.remark || r?.message || '').replace(/\s+/g, ' ').trim().slice(0, 100))
        .filter(Boolean);
      taskSignals.push({
        title: String(task.title || task.name || 'Untitled Task').trim().slice(0, 120),
        description: String(task.description || '').replace(/\s+/g, ' ').trim().slice(0, 220),
        projectName: String(task.projectName || '').trim().slice(0, 80) || null,
        priority: String(task.priority || 'medium').toLowerCase(),
        status,
        source: sourceKey === 'personalAndAssigned' ? (sourceRaw || 'task') : sourceKey,
        activeTrackedMinutes,
        activeTrackedHours,
        breakDeductedMinutes,
        elapsedTurnaroundHours,
        checkpointsTotal: checkpointsList.length,
        checkpointsDone: checkpointsList.filter(cp => Boolean(cp?.completed)).length,
        checkpointTitles,
        recentRemarks,
        dueAt: dueAt ? dueAt.toISOString() : null,
        metDeadline: completedInWindow && dueAt ? finishedAt <= dueAt : null,
        isOverdue: taskIsOverdue,
        complexityBand,
        expectedHoursRange,
      });
    }
  }

  // Prioritize active/overdue/tracked tasks first so AI sees the most actionable work items cleanly.
  const statusRank = { 'in-progress': 0, pending: 1, completed: 2, approved: 2 };
  const sortedTaskSignals = taskSignals
    .sort((a, b) => {
      if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
      if (b.activeTrackedMinutes !== a.activeTrackedMinutes) return b.activeTrackedMinutes - a.activeTrackedMinutes;
      return (statusRank[a.status] ?? 3) - (statusRank[b.status] ?? 3);
    })
    .slice(0, 30);

  const finalizeBucket = bucket => ({
    dueTasks: bucket.dueTasks,
    completedInPeriod: bucket.completedInPeriod,
    duePoints: bucket.duePoints,
    completedPoints: bucket.completedPoints,
    onTimeRate: bucket.completedWithDeadline ? Math.round((bucket.onTimeCompleted / bucket.completedWithDeadline) * 100) : null,
    averageTurnaroundHours: bucket._turnaroundCount
      ? Number((bucket._turnaroundSum / bucket._turnaroundCount).toFixed(1))
      : null,
  });

  const averageTurnaroundHours = turnaroundHours.length
    ? Number((turnaroundHours.reduce((sum, value) => sum + value, 0) / turnaroundHours.length).toFixed(1))
    : null;
  const medianTurnaroundHours = median(turnaroundHours);
  const completedCount = eligible.filter(task => isDone(getTaskStatus(task))).length;
  const trackedWorkSeconds = Number(workSummary?.trackedTaskSeconds || 0);
  const trackedWorkHours = Number((trackedWorkSeconds / 3600).toFixed(1));
  const trackedHoursPerCompletedPoint = trackedWorkSeconds > 0 && completedDueEffortPoints > 0
    ? Number((trackedWorkHours / completedDueEffortPoints).toFixed(2))
    : null;
  return {
    window,
    tasksInScope: eligible.length,
    createdInPeriod,
    completed,
    completedInPeriod,
    pending,
    inProgress,
    overdueAtPeriodEnd: overdue,
    completionRate: eligible.length ? Math.round((completedCount / eligible.length) * 100) : null,
    onTimeRate: completedWithDeadline ? Math.round((onTime / completedWithDeadline) * 100) : null,
    onTimeCompleted: onTime,
    completedLate,
    completedWithoutDeadline,
    completedWithDeadline,
    averageTurnaroundHours,
    medianTurnaroundHours: medianTurnaroundHours === null ? null : Number(medianTurnaroundHours.toFixed(1)),
    turnaroundSampleCount: turnaroundHours.length,
    trackedWorkSeconds,
    trackedWorkHours,
    trackedWorkLabel: String(workSummary?.trackedTaskLabel || '0m'),
    trackedHoursPerCompletedPoint,
    sameDayCompletedCount,
    taskTypes: { personalAndAssigned: personalAndAssignedTasks, project: projectTasks, client: clientTasks },
    sourceBreakdown: sourceStats,
    workProfile: {
      topProjects: [...projectMap.values()].sort((a, b) => b.total - a.total).slice(0, 5),
      workThemes: [...themeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([theme, count]) => `${theme} (${count})`),
      deepPatterns: (() => {
        const themePerformance = [...themePerfMap.values()]
          .filter(t => t.theme !== 'General Execution' || themePerfMap.size === 1)
          .map(t => ({
            theme: t.theme,
            total: t.total,
            completed: t.completed,
            completionRate: t.total ? Math.round((t.completed / t.total) * 100) : null,
            onTimeRate: t.dueWithDeadline ? Math.round((t.onTimeCount / t.dueWithDeadline) * 100) : null,
            overdueCount: t.overdueCount,
            reworkCount: t.reworkCount,
            avgHours: t.turnaroundSamples ? Number((t.turnaroundSum / t.turnaroundSamples).toFixed(1)) : null,
          }))
          .sort((a, b) => b.total - a.total)
          .slice(0, 6);
        const domainCandidates = themePerformance.filter(t => t.theme !== 'General Execution' && t.completed >= 2);
        const bestTheme = domainCandidates
          .slice()
          .sort((a, b) => ((b.onTimeRate ?? 80) + b.completed * 3) - ((a.onTimeRate ?? 80) + a.completed * 3))[0] || null;
        const weakCandidates = themePerformance.filter(
          t => t.theme !== 'General Execution' && (t.overdueCount > 0 || t.reworkCount > 0 || (t.onTimeRate !== null && t.onTimeRate < 85) || (t.total >= 2 && t.completed === 0))
        );
        const weakTheme = weakCandidates
          .slice()
          .sort((a, b) => (b.overdueCount * 4 + b.reworkCount * 3 - (b.onTimeRate ?? 70)) - (a.overdueCount * 4 + a.reworkCount * 3 - (a.onTimeRate ?? 70)))[0] || null;
        return {
          themePerformance,
          bestTheme: bestTheme ? bestTheme.theme : null,
          weakTheme: weakTheme && (!bestTheme || weakTheme.theme !== bestTheme.theme || weakTheme.overdueCount > 0) ? weakTheme.theme : null,
          hiddenSignals: {
            unclockedCompletedCount,
            unclockedCompletedPct: completed > 0 ? Math.round((unclockedCompletedCount / completed) * 100) : 0,
            staleCarryOverCount,
            routineSharePct: nonCancelledTotal >= 3 ? Math.round((quickTotal / nonCancelledTotal) * 100) : null,
            multiStepNoCpTotal,
            multiStepNoCpDelayed,
            multiStepWithCpTotal,
            multiStepWithCpDelayed,
          },
        };
      })(),
    },
    taskSignals: sortedTaskSignals,
    effort: {
      dueTasks,
      estimatedDueTasks,
      dueEffortPoints,
      completedDueEffortPoints,
      unestimatedCompletedInPeriod: effortBuckets.unestimated.completedInPeriod,
      coverageRate: dueTasks ? Math.round((estimatedDueTasks / dueTasks) * 100) : null,
      bySize: {
        quick: finalizeBucket(effortBuckets.small),
        standard: finalizeBucket(effortBuckets.medium),
        complex: finalizeBucket(effortBuckets.large),
      },
    },
    quality: {
      reviewSamples,
      reviewedCompletedTasks,
      reviewCoverageRate: completedInPeriod > 0 ? Math.min(100, Math.round((reviewedCompletedTasks / completedInPeriod) * 100)) : null,
      passes: reviewPasses,
      needsRework: reviewRework,
      passRate: reviewSamples > 0 ? Math.round((reviewPasses / reviewSamples) * 100) : null,
      reworkRate: reviewSamples > 0 ? Math.round((reviewRework / reviewSamples) * 100) : null,
    },
    scoreInputs: {
      deadlineSamples,
      deadlineSuccesses,
    },
    evidence: {
      taskCount: eligible.length,
      completedWithValidDuration: turnaroundHours.length,
      completedWithDeadline,
      hasTrackedWorkTime: Number(workSummary?.trackedTaskSeconds || 0) > 0,
    },
  };
}

const parseDurationMinutes = value => {
  const match = String(value || '').match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]) + (Number(match[3] || 0) >= 30 ? 1 : 0);
};

// Length of a shift such as "10:00"-"19:00" in minutes (overnight shifts wrap past midnight).
const shiftLengthMinutes = (startStr, endStr) => {
  const parse = value => {
    const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    return match ? (Number(match[1]) % 24) * 60 + Math.min(59, Number(match[2])) : null;
  };
  const start = parse(startStr);
  const end = parse(endStr);
  if (start === null || end === null || start === end) return 0;
  return end > start ? end - start : end + 1440 - start;
};

const formatMinutesLabel = minutes => {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
};

// Shift hours vs hours actually worked vs tasks completed, for one period.
function buildShiftSummary(taskSummary = {}, attendance = {}) {
  const shiftMinutes = Number(attendance.shiftMinutes || 0);
  const workedMinutes = Number(attendance.recordedWorkMinutes || 0);
  const trackedTaskMinutes = Math.round(Number(taskSummary.trackedWorkSeconds || 0) / 60);
  const completedTasks = Number(taskSummary.completedInPeriod || 0);
  return {
    shiftPerDayMinutes: Number(attendance.shiftPerDayMinutes || 0),
    shiftPerDayLabel: formatMinutesLabel(attendance.shiftPerDayMinutes),
    shiftDays: Number(attendance.shiftDays || 0),
    shiftMinutes,
    shiftHours: Number((shiftMinutes / 60).toFixed(1)),
    shiftLabel: formatMinutesLabel(shiftMinutes),
    workedMinutes,
    workedHours: Number((workedMinutes / 60).toFixed(1)),
    workedLabel: formatMinutesLabel(workedMinutes),
    workVsShiftRate: shiftMinutes > 0 ? Math.round((workedMinutes / shiftMinutes) * 100) : null,
    shortfallMinutes: Math.max(0, shiftMinutes - workedMinutes),
    shortfallLabel: formatMinutesLabel(Math.max(0, shiftMinutes - workedMinutes)),
    extraMinutes: Math.max(0, workedMinutes - shiftMinutes),
    extraLabel: formatMinutesLabel(Math.max(0, workedMinutes - shiftMinutes)),
    trackedTaskMinutes,
    trackedTaskLabel: formatMinutesLabel(trackedTaskMinutes),
    // Share of the worked time that was logged on tasks.
    taskTimeRate: workedMinutes > 0 ? Math.min(100, Math.round((trackedTaskMinutes / workedMinutes) * 100)) : null,
    completedTasks,
    tasksPerShiftDay: attendance.shiftDays ? Number((completedTasks / attendance.shiftDays).toFixed(1)) : null,
  };
}

async function summarizeAttendanceWindow({ employee, companyCode, window, now = new Date() }) {
  const start = dateValue(`${window.from}T00:00:00.000+05:30`);
  const end = dateOnlyEnd(window.to);
  if (!start || !end) return { scheduledDays: 0, score: null, coverage: 0, days: {} };
  const userId = employee._id;
  const [freshEmployee, records, holidays, approvedLeaves, swaps] = await Promise.all([
    User.findOne({ _id: userId, companyCode }).select('_id weekOffDays department company companyCode jobRole shiftId').populate('department', 'workingDays workingDayHistory').lean(),
    Attendance.find({ user: userId, companyCode, date: { $gte: start, $lte: end } })
      .select('date inTime outTime status lateBy earlyLeave totalTime shiftStart shiftEnd shiftWindow isClockedIn breaks autoBreaks breakMinutes').lean(),
    Holiday.find({ companyCode, isActive: true, date: { $gte: start, $lte: end } }).select('date').lean(),
    Leave.find({ user: userId, status: 'Approved', startDate: { $lte: end }, endDate: { $gte: start } }).select('startDate endDate days').lean(),
    WeekOffRequest.find({ user: userId, companyCode, status: 'Approved', weekStartKey: { $gte: addDays(window.from, -7), $lte: window.to } }).select('weekStartKey fromDateKey toDateKey status').lean(),
  ]);
  const employeeSchedule = freshEmployee || employee;
  // The employee's current shift (from their job role), used for days with no attendance record.
  let defaultShiftMinutes = 0;
  try {
    const shiftSettings = await resolveSelectedShiftSettings(employeeSchedule);
    defaultShiftMinutes = shiftLengthMinutes(shiftSettings?.shiftStart, shiftSettings?.shiftEnd);
  } catch {}
  const department = employeeSchedule.department && typeof employeeSchedule.department === 'object' ? employeeSchedule.department : null;
  const offDays = resolveOffDayKeys({
    department,
    weekOffDays: employeeSchedule.weekOffDays || [],
    swaps,
    from: window.from,
    to: window.to,
  });
  const holidayKeys = new Set(holidays.map(item => getIstDateKey(item.date)));
  const leaveKeys = new Set();
  approvedLeaves.forEach(leave => {
    let day = getIstDateKey(leave.startDate);
    const last = getIstDateKey(leave.endDate);
    while (day && day <= last) {
      leaveKeys.add(day);
      day = addDays(day, 1);
    }
  });
  const byDate = new Map();
  records.forEach(record => {
    const key = getIstDateKey(record.date || record.inTime);
    if (key) byDate.set(key, record);
  });
  const today = getIstDateKey(now);
  const currentDayEnd = dateOnlyEnd(today);
  const todayShiftPending = today >= window.from && today <= window.to && currentDayEnd > now;
  let scheduledDays = 0;
  let observedDays = 0;
  let present = 0;
  let late = 0;
  let halfDay = 0;
  let absent = 0;
  let lateMinutes = 0;
  let earlyLeaveMinutes = 0;
  let recordedWorkMinutes = 0;
  let totalBreakMinutes = 0;
  const breakReasons = {};
  let scoredPoints = 0;
  let shiftMinutes = 0;
  let shiftDays = 0;
  const shiftLengths = new Map();
  const addShift = minutes => {
    if (!(minutes > 0)) return;
    shiftMinutes += minutes;
    shiftDays += 1;
    shiftLengths.set(minutes, (shiftLengths.get(minutes) || 0) + 1);
  };
  let date = window.from;
  while (date <= window.to) {
    if (offDays.has(date) || holidayKeys.has(date) || leaveKeys.has(date)) {
      date = addDays(date, 1);
      continue;
    }
    const record = byDate.get(date);
    // Do not treat today's unelapsed shift as an absence before it has ended.
    if (date === today && todayShiftPending && !record) {
      date = addDays(date, 1);
      continue;
    }
    scheduledDays += 1;
    if (!record) {
      absent += 1;
      observedDays += 1;
      // A missed day still had a shift to work.
      addShift(defaultShiftMinutes);
      date = addDays(date, 1);
      continue;
    }
    const status = String(record.status || '').toUpperCase();
    if (status === 'HOLIDAY' || status === 'WEEKEND') {
      scheduledDays -= 1;
      date = addDays(date, 1);
      continue;
    }
    observedDays += 1;
    const dayShiftMinutes = shiftLengthMinutes(record.shiftStart, record.shiftEnd) || defaultShiftMinutes;
    const stillClockedIn = date === today && record.inTime && !record.outTime;
    const shiftStartAt = dateValue(record.shiftWindow?.start);
    // Today's shift counts only up to now while it is still running.
    addShift(stillClockedIn && shiftStartAt
      ? Math.min(dayShiftMinutes, Math.max(0, Math.round((now - shiftStartAt) / 60000)))
      : dayShiftMinutes);
    if (status === 'LATE' || status === 'SHORT LEAVE' || (status === 'PRESENT' && parseDurationMinutes(record.lateBy) > 0)) {
      late += 1;
      lateMinutes += parseDurationMinutes(record.lateBy);
      scoredPoints += 0.7;
    } else if (status === 'HALF DAY' || status === 'HALFDAY') {
      halfDay += 1;
      scoredPoints += 0.5;
    } else if (status === 'ABSENT' || status === 'UNINFORMED LEAVE' || status === 'UNINFORMEDLEAVE') {
      absent += 1;
    } else if (['PRESENT', 'SHORT LEAVE'].includes(status)) {
      present += 1;
      scoredPoints += 1;
    }
    earlyLeaveMinutes += parseDurationMinutes(record.earlyLeave);
    let dayWorkMinutes = parseDurationMinutes(record.totalTime);
    const clockedInAt = dateValue(record.inTime);
    if (!dayWorkMinutes && stillClockedIn && clockedInAt) {
      // totalTime is written at clock-out; while clocked in, count time so far minus breaks.
      dayWorkMinutes = Math.max(0, Math.round((now - clockedInAt) / 60000) - Number(record.breakMinutes || 0));
    }
    recordedWorkMinutes += dayWorkMinutes;
    const punchedBreaks = Array.isArray(record.breaks) ? record.breaks : [];
    const fixedBreaks = Array.isArray(record.autoBreaks) ? record.autoBreaks : [];
    let dayBreakMins = 0;
    punchedBreaks.forEach(entry => {
      if (!entry?.start) return;
      const startMs = new Date(entry.start).getTime();
      const endMs = entry.end ? new Date(entry.end).getTime() : Math.min(now.getTime(), currentDayEnd?.getTime() || now.getTime());
      const mins = Number(entry.minutes) > 0 ? Number(entry.minutes) : Math.max(0, Math.round((endMs - startMs) / 60000));
      if (mins <= 0) return;
      dayBreakMins += mins;
      const reason = String(entry.reason || entry.label || 'Break').trim();
      breakReasons[reason] = (breakReasons[reason] || 0) + mins;
    });
    fixedBreaks.forEach(entry => {
      const mins = Number(entry?.minutes || 0);
      if (mins <= 0) return;
      dayBreakMins += mins;
      const reason = String(entry.label || 'Scheduled Break').trim();
      breakReasons[reason] = (breakReasons[reason] || 0) + mins;
    });
    totalBreakMinutes += Math.max(dayBreakMins, Number(record.breakMinutes || 0));
    date = addDays(date, 1);
  }
  const score = scheduledDays ? Math.round((scoredPoints / scheduledDays) * 100) : null;
  const todayRec = byDate.get(today) || null;
  return {
    scheduledDays,
    observedDays,
    coverageRate: scheduledDays ? Math.round((observedDays / scheduledDays) * 100) : 0,
    present,
    late,
    halfDay,
    absent,
    lateMinutes,
    lateAverageMinutes: late > 0 ? Math.round(lateMinutes / late) : 0,
    earlyLeaveMinutes,
    recordedWorkMinutes,
    recordedWorkHours: Number((recordedWorkMinutes / 60).toFixed(1)),
    shiftMinutes,
    shiftHours: Number((shiftMinutes / 60).toFixed(1)),
    shiftDays,
    // The usual shift length in this period (falls back to the current job-role shift).
    shiftPerDayMinutes: [...shiftLengths.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || defaultShiftMinutes,
    totalBreakMinutes,
    breakReasons,
    todayInTime: todayRec?.inTime || null,
    todayOutTime: todayRec?.outTime || null,
    todayShiftWindow: todayRec?.shiftWindow || null,
    score,
    scoreRules: { present: 1, late: 0.7, halfDay: 0.5, absent: 0 },
    excluded: { approvedLeaveDays: leaveKeys.size, holidays: holidayKeys.size, weeklyOffs: offDays.size },
  };
}

function buildPerformanceScore(taskSummary, attendance) {
  const candidates = [
    {
      key: 'effortDelivery', label: 'AI-weighted task delivery', weight: PILLAR_WEIGHTS.effortDelivery,
      score: taskSummary.effort?.dueEffortPoints > 0
        ? Math.min(100, Math.round(taskSummary.effort.completedDueEffortPoints / taskSummary.effort.dueEffortPoints * 100))
        : null,
      sample: `${taskSummary.effort?.completedDueEffortPoints || 0}/${taskSummary.effort?.dueEffortPoints || 0} complexity points delivered`,
    },
    {
      key: 'deadlineReliability', label: 'Deadline reliability', weight: PILLAR_WEIGHTS.deadlineReliability,
      score: taskSummary.scoreInputs?.deadlineSamples > 0
        ? Math.round(taskSummary.scoreInputs.deadlineSuccesses / taskSummary.scoreInputs.deadlineSamples * 100)
        : null,
      sample: `${taskSummary.scoreInputs?.deadlineSamples || 0} deadline task(s)`,
    },
    {
      key: 'attendance', label: 'Scheduled-day attendance', weight: PILLAR_WEIGHTS.attendance,
      score: attendance.score,
      sample: `${attendance.observedDays || 0}/${attendance.scheduledDays || 0} scheduled day(s) observed`,
    },
    {
      key: 'quality', label: 'Manager-reviewed quality', weight: PILLAR_WEIGHTS.quality,
      score: taskSummary.quality?.reviewSamples > 0
        ? Math.round(taskSummary.quality.passes / taskSummary.quality.reviewSamples * 100)
        : null,
      sample: `${taskSummary.quality?.reviewSamples || 0} review(s)`,
    },
  ];
  const available = candidates.filter(pillar => Number.isFinite(pillar.score));
  const availableWeight = available.reduce((sum, pillar) => sum + pillar.weight, 0);
  const score = availableWeight
    ? Math.round(available.reduce((sum, pillar) => sum + pillar.score * pillar.weight, 0) / availableWeight)
    : null;
  return {
    value: score,
    label: score === null ? 'Insufficient data' : (availableWeight < 100 ? 'Provisional' : 'Measured'),
    availableWeight,
    provisional: availableWeight < 100,
    pillars: candidates,
    weights: PILLAR_WEIGHTS,
  };
}

async function invokeTaskPageReport(req, employeeId, window, now = new Date()) {
  let statusCode = 200;
  let body = null;
  const internalReq = {
    ...req,
    params: { ...(req.params || {}), userId: employeeId },
    query: {
      scope: 'task-management',
      all: 'true',
      export: 'true',
      page: '1',
      limit: String(MAX_TASKS_PER_WINDOW),
      status: 'all',
      taskType: 'all',
      fromDate: window.from,
      toDate: window.to,
      startDate: window.from,
      endDate: window.to,
    },
  };
  const response = {
    status(code) { statusCode = code; return this; },
    json(value) { body = value; return this; },
  };
  await taskController.getUserAllTasksPaginated(internalReq, response);
  if (statusCode >= 400 || !body?.success) throw new Error(body?.error || body?.message || 'Could not load employee tasks.');
  return {
    summary: summarizeTaskWindow(body.tasks || [], body.workSummary, window, now),
    truncated: Number(body.pagination?.total || 0) > (body.tasks || []).length,
    totalAvailable: Number(body.pagination?.total || (body.tasks || []).length),
  };
}

function getRoleFlags(user = {}) {
  const roles = [user.companyRole, user.role, user.jobRole, user.jobRoleName]
    .filter(Boolean)
    .map(value => String(value).toLowerCase().replace(/[\s_-]/g, ''));
  return {
    // `jobRole: super_admin` is also used by company owners. Only the explicit
    // platform-owner flags may select a different company.
    isSuperAdmin: user.isSuperAdmin === true || user.superAdmin === true,
    canViewTeam: user.isSuperAdmin === true || user.superAdmin === true || roles.some(role =>
      ['owner', 'admin', 'companyadmin', 'hr', 'manager', 'director', 'superadmin'].includes(role)),
  };
}

async function resolveEmployee({ req, employeeId, employeeNameOrEmail, selectedCompanyCode }) {
  const requester = req?.user || {};
  const flags = getRoleFlags(requester);
  const requesterId = String(requester._id || requester.id || '');
  const companyCode = String(flags.isSuperAdmin
    ? (selectedCompanyCode || requester.companyCode || requester.company?.companyCode || '')
    : (requester.companyCode || requester.company?.companyCode || '')).trim().toUpperCase();
  if (!companyCode) throw new Error('Company scope is required to load this report.');
  if (!flags.canViewTeam && employeeId && String(employeeId) !== requesterId) {
    const error = new Error('Employees can view their own performance report only.');
    error.statusCode = 403;
    throw error;
  }

  const userSelect = '_id name companyCode department departmentName jobRole jobRoleName employeeType experienceType';
  let targetUser;
  if (!flags.canViewTeam) {
    targetUser = await User.findOne({ _id: requesterId, companyCode }).select(userSelect).lean();
  } else if (employeeId && mongoose.Types.ObjectId.isValid(String(employeeId))) {
    targetUser = await User.findOne({ _id: employeeId, companyCode }).select(userSelect).lean();
  } else if (employeeNameOrEmail) {
    const queryText = String(employeeNameOrEmail).trim().slice(0, 120);
    const exact = new RegExp(`^${queryText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    targetUser = await User.findOne({ companyCode, $or: [{ email: exact }, { name: exact }] }).select(userSelect).lean();
  } else {
    targetUser = await User.findOne({ _id: requesterId, companyCode }).select(userSelect).lean();
  }
  if (!targetUser) throw new Error('Employee not found in the selected company.');

  let roleLabel = String(targetUser.jobRoleName || targetUser.jobRole || '').trim();
  let deptLabel = String(targetUser.departmentName || targetUser.department || '').trim();
  try {
    const [jobDoc, deptDoc] = await Promise.all([
      mongoose.Types.ObjectId.isValid(String(targetUser.jobRole || '')) && !targetUser.jobRoleName
        ? JobRole.findById(targetUser.jobRole).select('name title').lean()
        : null,
      mongoose.Types.ObjectId.isValid(String(targetUser.department || '')) && !targetUser.departmentName
        ? Department.findById(targetUser.department).select('name departmentName').lean()
        : null,
    ]);
    if (jobDoc) roleLabel = String(jobDoc.name || jobDoc.title || roleLabel).trim();
    if (deptDoc) deptLabel = String(deptDoc.name || deptDoc.departmentName || deptLabel).trim();
  } catch {}

  const employeeProfile = {
    role: roleLabel || 'Employee',
    department: deptLabel || 'General',
    rawJobRole: String(targetUser.jobRole || '').trim() || null,
    rawDepartment: String(targetUser.department || '').trim() || null,
    employeeType: String(targetUser.employeeType || '').trim() || null,
    experienceType: String(targetUser.experienceType || '').trim() || null,
  };
  return { targetUser, companyCode, requester, flags, employeeProfile };
}

const normalizeOrgToken = (value = '') => String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
const isHexId = (value = '') => /^[a-f0-9]{24}$/i.test(String(value || '').trim());

function isSameDeptAndRolePeer(peer = {}, targetSpec = {}) {
  const peerDeptRaw = normalizeOrgToken(peer.department);
  const peerDeptName = normalizeOrgToken(peer.resolvedDepartmentName || peer.departmentName || (!isHexId(peer.department) ? peer.department : ''));
  const targetDeptRaw = normalizeOrgToken(targetSpec.department);
  const targetDeptName = normalizeOrgToken(targetSpec.departmentName || (!isHexId(targetSpec.department) ? targetSpec.department : ''));

  // Must match BOTH department AND job role strictly; never guess matches from empty values.
  let sameDept = false;
  if (peerDeptName && targetDeptName) {
    sameDept = peerDeptName === targetDeptName;
  } else if (peerDeptRaw && targetDeptRaw) {
    sameDept = peerDeptRaw === targetDeptRaw;
  }
  if (!sameDept) return false;

  const peerRoleRaw = normalizeOrgToken(peer.jobRole);
  const peerRoleName = normalizeOrgToken(peer.resolvedRoleName || peer.jobRoleName || (!isHexId(peer.jobRole) ? peer.jobRole : ''));
  const targetRoleRaw = normalizeOrgToken(targetSpec.jobRole);
  const targetRoleName = normalizeOrgToken(targetSpec.jobRoleName || (!isHexId(targetSpec.jobRole) ? targetSpec.jobRole : ''));

  if (peerRoleName && targetRoleName) {
    return peerRoleName === targetRoleName;
  }
  if (peerRoleRaw && targetRoleRaw) {
    return peerRoleRaw === targetRoleRaw;
  }
  return false;
}

function computePeerBenchmarksFromRows({
  peers = [],
  tasks = [],
  targetUserId = '',
  targetDepartment = '',
  targetDepartmentName = '',
  targetJobRole = '',
  targetJobRoleName = '',
  empBestTheme = null,
  empWeakTheme = null,
} = {}) {
  const enforceStrictDeptAndRole = Boolean(targetDepartment || targetDepartmentName || targetJobRole || targetJobRoleName);
  const targetSpec = {
    department: targetDepartment,
    departmentName: targetDepartmentName,
    jobRole: targetJobRole,
    jobRoleName: targetJobRoleName,
  };
  const peerMap = new Map();
  peers.forEach(p => {
    const id = String(p?._id || p?.id || '').trim();
    const name = String(p?.name || '').trim();
    if (!id || !name || id === String(targetUserId)) return;
    if (enforceStrictDeptAndRole && !isSameDeptAndRolePeer(p, targetSpec)) return;
    peerMap.set(id, {
      userId: id,
      name,
      role: String(p.resolvedRoleName || p.jobRoleName || (!isHexId(p.jobRole) ? p.jobRole : '') || 'Team Member').trim(),
      department: String(p.resolvedDepartmentName || p.departmentName || (!isHexId(p.department) ? p.department : '') || 'General').trim(),
      themes: new Map(),
      overallCompleted: 0,
      overallDueWithDeadline: 0,
      overallOnTime: 0,
      overallOverdue: 0,
    });
  });
  if (peerMap.size === 0 || !Array.isArray(tasks) || tasks.length === 0) {
    return {
      weakAreaHelpers: [],
      mentorTargets: [],
      sampledPeers: peerMap.size,
      peerScopeNote: peerMap.size === 0 ? 'no_same_dept_role_peers' : 'matched_same_dept_and_role',
    };
  }

  for (const task of tasks) {
    const text = `${task?.title || ''} ${task?.description || ''}`;
    const themes = classifyTaskThemes(text);
    const bucketNames = themes.length ? themes : ['General Execution'];
    const dueAt = dateOnlyEnd(task?.dueDateTime || task?.dueDate);
    const finishedAt = dateValue(task?.completionDate || task?.completedAt);
    const statusByUser = Array.isArray(task?.statusByUser) ? task.statusByUser : [];
    const seenUserIds = new Set();

    const recordUserOutcome = (uid, statusRaw, userUpdatedAt) => {
      const id = String(uid || '');
      if (!id || seenUserIds.has(id) || !peerMap.has(id)) return;
      seenUserIds.add(id);
      const peer = peerMap.get(id);
      const status = normalizeStatus(statusRaw || task?.overallStatus || 'pending');
      if (['cancelled', 'canceled', 'rejected'].includes(status)) return;
      const done = isDone(status);
      const doneAt = finishedAt || dateValue(userUpdatedAt) || dateValue(task?.updatedAt);
      const isLate = !done && status === 'overdue';
      const metDeadline = done && dueAt && doneAt ? doneAt <= dueAt : null;
      if (done) peer.overallCompleted += 1;
      if (isLate) peer.overallOverdue += 1;
      if (metDeadline !== null) {
        peer.overallDueWithDeadline += 1;
        if (metDeadline) peer.overallOnTime += 1;
      }
      bucketNames.forEach(theme => {
        const tb = peer.themes.get(theme) || { theme, total: 0, completed: 0, dueWithDeadline: 0, onTimeCount: 0, overdueCount: 0 };
        tb.total += 1;
        if (done) tb.completed += 1;
        if (isLate) tb.overdueCount += 1;
        if (metDeadline !== null) {
          tb.dueWithDeadline += 1;
          if (metDeadline) tb.onTimeCount += 1;
        }
        peer.themes.set(theme, tb);
      });
    };

    statusByUser.forEach(entry => recordUserOutcome(entry?.user, entry?.status, entry?.updatedAt || entry?.statusChangedAt));
    (Array.isArray(task?.assignedUsers) ? task.assignedUsers : []).forEach(uid => recordUserOutcome(uid, task?.overallStatus, task?.updatedAt));
  }

  let nextPeerIndex = 1;
  const weakAreaHelpers = [];
  const targetWeak = empWeakTheme && empWeakTheme !== 'General Execution' ? empWeakTheme : null;
  for (const peer of peerMap.values()) {
    const bucket = targetWeak ? peer.themes.get(targetWeak) : null;
    if (bucket && bucket.completed >= 2) {
      const onTimeRate = bucket.dueWithDeadline > 0 ? Math.round((bucket.onTimeCount / bucket.dueWithDeadline) * 100) : 85;
      if (onTimeRate >= 70 && bucket.overdueCount <= bucket.completed) {
        weakAreaHelpers.push({
          userId: peer.userId,
          name: peer.name,
          role: peer.role,
          department: peer.department,
          theme: targetWeak,
          completed: bucket.completed,
          onTimeRate,
          score: onTimeRate * 0.65 + Math.min(bucket.completed, 20) * 2,
        });
      }
    }
  }
  weakAreaHelpers.sort((a, b) => b.score - a.score);

  const mentorTargets = [];
  if (empBestTheme && empBestTheme !== 'General Execution') {
    for (const peer of peerMap.values()) {
      const bucket = peer.themes.get(empBestTheme);
      if (!bucket || bucket.total < 2) continue;
      const onTimeRate = bucket.dueWithDeadline > 0 ? Math.round((bucket.onTimeCount / bucket.dueWithDeadline) * 100) : null;
      if (bucket.overdueCount >= 1 || (onTimeRate !== null && onTimeRate < 75) || bucket.completed === 0) {
        mentorTargets.push({
          userId: peer.userId,
          name: peer.name,
          role: peer.role,
          department: peer.department,
          theme: empBestTheme,
          total: bucket.total,
          overdueCount: bucket.overdueCount,
          onTimeRate,
        });
      }
    }
    mentorTargets.sort((a, b) => b.overdueCount - a.overdueCount || b.total - a.total);
  }

  const assignKey = (item) => ({
    peerKey: `__PEER_${nextPeerIndex++}__`,
    ...item,
  });

  return {
    sampledPeers: peerMap.size,
    peerScopeNote: 'matched_same_dept_and_role',
    weakAreaHelpers: weakAreaHelpers.slice(0, 2).map(assignKey),
    mentorTargets: mentorTargets.slice(0, 2).map(assignKey),
  };
}

async function buildCompanyPeerSkillMatrix({
  companyCode,
  targetUserId,
  targetDepartment = '',
  targetDepartmentName = '',
  targetJobRole = '',
  targetJobRoleName = '',
  empBestTheme,
  empWeakTheme,
  now = new Date(),
}) {
  if (!companyCode || !targetUserId || mongoose.connection?.readyState !== 1) return null;
  try {
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const [rawPeers, tasks, jobRoles, departments] = await Promise.all([
      User.find({ companyCode, isActive: { $ne: false }, _id: { $ne: targetUserId } })
        .select('_id name jobRoleName jobRole departmentName department')
        .limit(120)
        .lean(),
      Task.find({
        companyCode,
        isActive: { $ne: false },
        lastActivityAt: { $gte: thirtyDaysAgo },
      })
        .sort({ lastActivityAt: -1 })
        .limit(1200)
        .select('title description assignedUsers statusByUser overallStatus dueDateTime completionDate updatedAt')
        .lean(),
      JobRole.find({ $or: [{ companyCode }, { companyCode: { $exists: false } }] }).select('_id name title').limit(200).lean().catch(() => []),
      Department.find({ $or: [{ companyCode }, { companyCode: { $exists: false } }] }).select('_id name departmentName').limit(200).lean().catch(() => []),
    ]);
    const roleById = new Map((jobRoles || []).map(r => [String(r._id), String(r.name || r.title || '').trim()]));
    const deptById = new Map((departments || []).map(d => [String(d._id), String(d.name || d.departmentName || '').trim()]));
    const peers = (rawPeers || []).map(p => ({
      ...p,
      resolvedRoleName: p.jobRoleName || roleById.get(String(p.jobRole || '')) || '',
      resolvedDepartmentName: p.departmentName || deptById.get(String(p.department || '')) || '',
    }));
    return computePeerBenchmarksFromRows({
      peers,
      tasks,
      targetUserId: String(targetUserId),
      targetDepartment,
      targetDepartmentName,
      targetJobRole,
      targetJobRoleName,
      empBestTheme,
      empWeakTheme,
    });
  } catch {
    return null;
  }
}

async function getEmployeePerformanceReport({ req, employeeId, employeeNameOrEmail, selectedCompanyCode, period = 'today', fromDate, toDate, now = new Date() }) {
  const windows = getPerformanceWindows(period, now, { fromDate, toDate });
  const { targetUser, companyCode, requester, employeeProfile } = await resolveEmployee({ req, employeeId, employeeNameOrEmail, selectedCompanyCode });
  const requesterRole = getRoleFlags(requester);
  const taskPageRequest = {
    user: {
      ...requester,
      _id: requester._id || requester.id,
      companyCode,
      ...(requester.company ? {} : { company: requester.companyId || requester.company }),
    },
    companyCode,
    params: {},
    query: {},
  };
  const todayIst = getIstDateKey(now);
  const needsMonthProfile = windows.period === 'today' || windows.period === 'yesterday';
  const monthWindow = { from: addDays(todayIst, -30), to: todayIst };
  const [currentResult, previousResult, currentAttendance, previousAttendance, monthProfileResult] = await Promise.all([
    invokeTaskPageReport(taskPageRequest, String(targetUser._id), windows.current, now),
    invokeTaskPageReport(taskPageRequest, String(targetUser._id), windows.previous, now),
    summarizeAttendanceWindow({ employee: targetUser, companyCode, window: windows.current, now }),
    summarizeAttendanceWindow({ employee: targetUser, companyCode, window: windows.previous, now }),
    needsMonthProfile
      ? invokeTaskPageReport(taskPageRequest, String(targetUser._id), monthWindow, now).catch(() => null)
      : Promise.resolve(null),
  ]);
  const current = currentResult.summary;
  const previous = previousResult.summary;
  current.attendance = currentAttendance;
  previous.attendance = previousAttendance;
  current.score = buildPerformanceScore(current, currentAttendance);
  previous.score = buildPerformanceScore(previous, previousAttendance);
  current.shiftSummary = buildShiftSummary(current, currentAttendance);
  previous.shiftSummary = buildShiftSummary(previous, previousAttendance);
  const delta = (field) => current[field] === null || previous[field] === null
    ? null
    : Number((current[field] - previous[field]).toFixed(1));
  const monthWorkProfile = monthProfileResult?.summary?.workProfile || null;
  const mergedDeepPatterns = monthWorkProfile?.deepPatterns || current.workProfile?.deepPatterns || null;
  const mergedWorkProfile = {
    topProjects: (monthWorkProfile?.topProjects?.length ? monthWorkProfile.topProjects : current.workProfile?.topProjects) || [],
    workThemes: (monthWorkProfile?.workThemes?.length ? monthWorkProfile.workThemes : current.workProfile?.workThemes) || [],
    deepPatterns: mergedDeepPatterns,
    completedLast30Days: monthProfileResult?.summary?.completedInPeriod ?? null,
    onTimeRateLast30Days: monthProfileResult?.summary?.onTimeRate ?? null,
  };
  const teamBenchmarks = await buildCompanyPeerSkillMatrix({
    companyCode,
    targetUserId: String(targetUser._id),
    targetDepartment: employeeProfile.rawDepartment || '',
    targetDepartmentName: employeeProfile.department || '',
    targetJobRole: employeeProfile.rawJobRole || '',
    targetJobRoleName: employeeProfile.role || '',
    empBestTheme: mergedDeepPatterns?.bestTheme || null,
    empWeakTheme: mergedDeepPatterns?.weakTheme || null,
    now,
  });

  const currentTimeIst = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(now);
  const istParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = Number(p.value);
    return acc;
  }, {});
  const istHoursDecimal = (istParts.hour || 0) + (istParts.minute || 0) / 60;
  const shiftStartMs = currentAttendance.todayInTime
    ? new Date(currentAttendance.todayInTime).getTime()
    : new Date(`${todayIst}T09:30:00.000+05:30`).getTime();
  const isShiftClosedToday = Boolean(currentAttendance.todayOutTime) || istHoursDecimal >= 19;
  const isLiveDayInProgress = windows.current.to === todayIst && !isShiftClosedToday;
  const elapsedShiftHoursToday = windows.current.to === todayIst
    ? Math.max(0, Number(((now.getTime() - shiftStartMs) / 3600000).toFixed(1)))
    : null;
  const clockedInAtIst = currentAttendance.todayInTime
    ? new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(new Date(currentAttendance.todayInTime))
    : null;

  const report = {
    period: windows.period,
    timezone: 'Asia/Kolkata',
    shiftContext: {
      currentDateIst: todayIst,
      currentTimeIst,
      isLiveDayInProgress,
      clockedInAtIst,
      elapsedShiftHoursToday,
      standardShift: '09:30 AM - 07:00 PM IST',
    },
    employee: { id: String(targetUser._id), name: targetUser.name || 'Employee' },
    employeeProfile,
    workProfile: mergedWorkProfile,
    teamBenchmarks,
    current,
    previous,
    comparison: {
      tasksInScope: delta('tasksInScope'),
      completed: delta('completed'),
      completedInPeriod: delta('completedInPeriod'),
      completionRatePoints: delta('completionRate'),
      onTimeRatePoints: delta('onTimeRate'),
      averageTurnaroundHours: delta('averageTurnaroundHours'),
      overdueAtPeriodEnd: delta('overdueAtPeriodEnd'),
      scorePoints: current.score.value === null || previous.score.value === null ? null : current.score.value - previous.score.value,
      attendancePoints: currentAttendance.score === null || previousAttendance.score === null ? null : currentAttendance.score - previousAttendance.score,
      effortPointsCompleted: current.effort.completedDueEffortPoints - previous.effort.completedDueEffortPoints,
      dueEffortPointsDelta: current.effort.dueEffortPoints - previous.effort.dueEffortPoints,
      trackedWorkHoursDelta: Number((current.trackedWorkHours - previous.trackedWorkHours).toFixed(1)),
      qualityPassRatePoints: current.quality.passRate === null || previous.quality.passRate === null ? null : current.quality.passRate - previous.quality.passRate,
    },
    coverage: {
      currentTasksTruncated: currentResult.truncated,
      previousTasksTruncated: previousResult.truncated,
      currentTasksAvailable: currentResult.totalAvailable,
      previousTasksAvailable: previousResult.totalAvailable,
      sufficientForNarrative: !currentResult.truncated && !previousResult.truncated && current.tasksInScope > 0,
    },
    access: { canViewTeam: requesterRole.canViewTeam, isSuperAdmin: requesterRole.isSuperAdmin },
  };
  report.insights = buildEvidenceInsights(report);
  return report;
}

function buildEvidenceInsights(report) {
  const current = report.current;
  const previous = report.previous;
  const comparison = report.comparison;
  const positives = [];
  const improvements = [];
  if (current.score?.value !== null && current.score?.value !== undefined) {
    const point = {
      key: 'composite_score',
      metric: current.score.value,
      evidence: `Composite score: ${current.score.value}/100 (${current.score.label}); ${current.score.availableWeight}% of weighted pillars had data.`,
    };
    (current.score.value >= 75 ? positives : improvements).push(point);
  }
  if (current.effort?.dueEffortPoints > 0) {
    const rate = Math.round(current.effort.completedDueEffortPoints / current.effort.dueEffortPoints * 100);
    (rate >= 80 ? positives : improvements).push({
      key: 'effort_delivery', metric: rate,
      evidence: `${current.effort.completedDueEffortPoints} of ${current.effort.dueEffortPoints} weighted workload points due in the period were delivered (${rate}%).`,
    });
  } else if (current.effort?.dueTasks > 0) {
    improvements.push({
      key: 'effort_coverage', metric: current.effort.coverageRate,
      evidence: `${current.effort.dueTasks} due task(s) evaluated in this period.`,
    });
  }
  if (current.attendance?.score !== null && current.attendance?.score !== undefined) {
    const attendancePoint = {
      key: 'attendance', metric: current.attendance.score,
      evidence: `Scheduled-day attendance score: ${current.attendance.score}% from ${current.attendance.present} present, ${current.attendance.late} late, ${current.attendance.halfDay} half-day and ${current.attendance.absent} absent day(s); ${current.attendance.excluded.approvedLeaveDays} approved leave day(s), holidays and weekly offs are excluded.`,
    };
    (current.attendance.score >= 90 ? positives : improvements).push(attendancePoint);
  }
  if (current.quality?.reviewSamples > 0) {
    const qualityRate = Math.round(current.quality.passes / current.quality.reviewSamples * 100);
    (qualityRate >= 80 ? positives : improvements).push({
      key: 'quality', metric: qualityRate,
      evidence: `${current.quality.passes} of ${current.quality.reviewSamples} optional manager review(s) passed (${qualityRate}%); ${current.quality.needsRework} marked needs rework.`,
    });
  }
  if (current.completedInPeriod > 0) positives.push({ key: 'completed', metric: current.completedInPeriod, evidence: `${current.completedInPeriod} task(s) completed in the period.` });
  if (current.onTimeRate !== null && current.completedWithDeadline > 0 && current.onTimeRate >= 80) positives.push({ key: 'on_time', metric: current.onTimeRate, sample: current.completedWithDeadline, evidence: `${current.onTimeCompleted} of ${current.completedWithDeadline} completed tasks with deadlines were on time (${current.onTimeRate}%).` });
  if (comparison.completedInPeriod !== null && comparison.completedInPeriod > 0) positives.push({ key: 'more_completed', metric: comparison.completedInPeriod, evidence: `${comparison.completedInPeriod} more task(s) were completed than in the comparison period.` });
  if (comparison.completionRatePoints !== null && comparison.completionRatePoints > 0) positives.push({ key: 'completion_rate_up', metric: comparison.completionRatePoints, evidence: `Completion rate improved by ${comparison.completionRatePoints} percentage point(s) compared with the previous period.` });
  if (comparison.averageTurnaroundHours !== null && comparison.averageTurnaroundHours < 0 && current.turnaroundSampleCount > 0 && previous.turnaroundSampleCount > 0) positives.push({ key: 'turnaround_down', metric: Math.abs(comparison.averageTurnaroundHours), evidence: `Average completion turnaround decreased by ${Math.abs(comparison.averageTurnaroundHours)} hour(s) versus the previous period.` });

  if (current.overdueAtPeriodEnd > 0) improvements.push({ key: 'overdue', metric: current.overdueAtPeriodEnd, evidence: `${current.overdueAtPeriodEnd} task(s) were overdue at the end of the period.` });
  if (comparison.attendancePoints !== null && comparison.attendancePoints > 0) positives.push({ key: 'attendance_up', metric: comparison.attendancePoints, evidence: `Scheduled-day attendance score increased by ${comparison.attendancePoints} percentage point(s) compared with the previous period.` });
  if (comparison.attendancePoints !== null && comparison.attendancePoints < 0) improvements.push({ key: 'attendance_down', metric: Math.abs(comparison.attendancePoints), evidence: `Scheduled-day attendance score decreased by ${Math.abs(comparison.attendancePoints)} percentage point(s) compared with the previous period.` });
  if (current.onTimeRate !== null && current.completedWithDeadline > 0 && current.onTimeRate < 80) improvements.push({ key: 'on_time_rate', metric: current.onTimeRate, sample: current.completedWithDeadline, evidence: `${current.onTimeRate}% of ${current.completedWithDeadline} deadline-tracked completed tasks were on time.` });
  if (comparison.completionRatePoints !== null && comparison.completionRatePoints < 0) improvements.push({ key: 'completion_rate_down', metric: Math.abs(comparison.completionRatePoints), evidence: `Completion rate decreased by ${Math.abs(comparison.completionRatePoints)} percentage point(s) compared with the previous period.` });
  if (comparison.averageTurnaroundHours !== null && comparison.averageTurnaroundHours > 0 && current.turnaroundSampleCount > 0 && previous.turnaroundSampleCount > 0) improvements.push({ key: 'turnaround_up', metric: comparison.averageTurnaroundHours, evidence: `Average completion turnaround increased by ${comparison.averageTurnaroundHours} hour(s) versus the previous period.` });

  return {
    positives: positives.slice(0, 5),
    improvements: improvements.slice(0, 5),
    note: positives.length === 0 && improvements.length === 0
      ? 'Not enough measured activity to identify evidence-backed strengths or improvement points.'
      : null,
  };
}

module.exports = {
  getPerformanceWindows,
  summarizeTaskWindow,
  summarizeAttendanceWindow,
  buildPerformanceScore,
  buildShiftSummary,
  shiftLengthMinutes,
  buildEvidenceInsights,
  resolveEmployee,
  getRoleFlags,
  getEmployeePerformanceReport,
  classifyTaskThemes,
  computePeerBenchmarksFromRows,
};

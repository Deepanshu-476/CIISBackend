const { callPerformanceLlmChat, trackGroqTokenUsage } = require('./groqCrmHelper');

function buildPeerPlaceholderMap(teamBenchmarks = null) {
  if (!teamBenchmarks || typeof teamBenchmarks !== 'object') {
    return { map: new Map(), safeTeamBenchmarks: null };
  }
  const map = new Map();
  const sanitizeList = (list = [], includeStats = 'helper') => (
    Array.isArray(list)
      ? list.slice(0, 2).map((item, idx) => {
          const peerKey = String(item?.peerKey || `__PEER_${idx + 1}__`).trim();
          const label = [item?.name, item?.role ? `(${item.role})` : ''].filter(Boolean).join(' ').trim();
          if (peerKey && label) map.set(peerKey.toUpperCase(), label);
          return includeStats === 'helper'
            ? {
                peerKey,
                role: item?.role || 'Team Member',
                department: item?.department || 'General',
                theme: item?.theme || null,
                completed: Number(item?.completed || 0),
                onTimeRate: item?.onTimeRate ?? null,
              }
            : {
                peerKey,
                role: item?.role || 'Team Member',
                department: item?.department || 'General',
                theme: item?.theme || null,
                total: Number(item?.total || 0),
                overdueCount: Number(item?.overdueCount || 0),
                onTimeRate: item?.onTimeRate ?? null,
              };
        })
      : []
  );
  const weakAreaHelpers = sanitizeList(teamBenchmarks.weakAreaHelpers, 'helper');
  const mentorTargets = sanitizeList(teamBenchmarks.mentorTargets, 'target');
  const peerScopeNote = teamBenchmarks.peerScopeNote || (weakAreaHelpers.length === 0 && mentorTargets.length === 0 ? 'no_same_dept_role_peers' : 'matched_same_dept_and_role');
  if (weakAreaHelpers.length === 0 && mentorTargets.length === 0) {
    return {
      map,
      safeTeamBenchmarks: {
        sampledPeers: Number(teamBenchmarks.sampledPeers || 0),
        peerScopeNote,
        weakAreaHelpers: [],
        mentorTargets: [],
      },
    };
  }
  return {
    map,
    safeTeamBenchmarks: {
      sampledPeers: Number(teamBenchmarks.sampledPeers || 0),
      peerScopeNote,
      weakAreaHelpers,
      mentorTargets,
    },
  };
}

const buildSearchResourceUrl = (type = 'google', query = '') => {
  const q = String(query || '').trim();
  if (!q) return '';
  if (type === 'youtube') {
    return `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(q)}`;
};

function buildDefaultTopicResources({ theme = '', taskTitle = '', role = '' } = {}) {
  const ctx = `${theme} ${taskTitle} ${role}`.toLowerCase();
  if (/\b(ui|frontend|react|css|modal|page|layout|dashboard)\b/.test(ctx)) {
    return [
      { type: 'youtube', label: 'YouTube: React & CSS Layout Debugging', query: `React CSS responsive layout debugging DevTools tutorial` },
      { type: 'google', label: 'Google Guide: React UI Performance Docs', query: `react.dev render performance layout debugging guide` },
    ];
  }
  if (/\b(api|backend|database|mongo|node|schema|endpoint|query)\b/.test(ctx)) {
    return [
      { type: 'youtube', label: 'YouTube: Node.js & MongoDB Optimization', query: `Node.js MongoDB indexing slow query optimization tutorial` },
      { type: 'google', label: 'Google Guide: MongoDB Query Performance', query: `MongoDB query optimization aggregation indexing best practices` },
    ];
  }
  if (/\b(ai|llm|groq|gemini|prompt|agent|voice)\b/.test(ctx)) {
    return [
      { type: 'youtube', label: 'YouTube: LLM Prompt & JSON Schema Tuning', query: `LLM structured JSON output prompt engineering tutorial` },
      { type: 'google', label: 'Google Guide: Reliable Prompt Engineering', query: `structured JSON prompt engineering reliability best practices` },
    ];
  }
  if (/\b(test|qa|bug|debug|regression)\b/.test(ctx)) {
    return [
      { type: 'youtube', label: 'YouTube: Fast QA & Regression Workflows', query: `QA verification checklist Playwright regression testing tutorial` },
      { type: 'google', label: 'Google Guide: Bug Triage & QA Templates', query: `software QA regression checklist bug reproduction guide` },
    ];
  }
  if (/\b(export|csv|lead|report|excel|sheet|data)\b/.test(ctx)) {
    return [
      { type: 'youtube', label: 'YouTube: Fast Excel & Data Reporting', query: `CRM Excel CSV export automation reporting workflow tutorial` },
      { type: 'google', label: 'Google Guide: Data Reporting Checklist', query: `CRM lead reporting cleanup automation best practices` },
    ];
  }
  const cleanTopic = String(taskTitle || theme || role || 'task workflow').replace(/["']/g, '').trim().slice(0, 60);
  return [
    { type: 'youtube', label: `YouTube: ${cleanTopic} Workflow`, query: `${cleanTopic} ${role || ''} faster workflow tutorial`.trim() },
    { type: 'google', label: `Google Guide: ${cleanTopic}`, query: `${cleanTopic} best practices checklist guide`.trim() },
  ];
}

function sanitizeResourceLinks(rawResources = [], fallbackContext = {}) {
  const candidates = Array.isArray(rawResources) && rawResources.length > 0
    ? rawResources
    : buildDefaultTopicResources(fallbackContext);
  const out = [];
  const seen = new Set();
  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').toLowerCase() === 'youtube' ? 'youtube' : 'google';
    const query = String(item.query || item.searchQuery || item.label || '').trim().slice(0, 110);
    if (!query) continue;
    const url = buildSearchResourceUrl(type, query);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const labelPrefix = type === 'youtube' ? 'YouTube' : 'Google';
    const rawLabel = String(item.label || query).trim().slice(0, 65);
    const label = rawLabel.toLowerCase().startsWith(labelPrefix.toLowerCase()) ? rawLabel : `${labelPrefix}: ${rawLabel}`;
    out.push({ type, label, url });
    if (out.length >= 3) break;
  }
  return out;
}

function hydratePeerPlaceholders(text = '', peerMap = new Map()) {
  let out = String(text || '').trim();
  if (!out || !peerMap || peerMap.size === 0) return out;
  peerMap.forEach((label, key) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), label);
  });
  return out;
}

const compactTaskSignal = (t = {}) => {
  const out = {
    title: String(t.title || '').trim().slice(0, 100),
    status: t.status,
  };
  if (t.description) out.description = String(t.description).slice(0, 120);
  if (t.projectName) out.projectName = t.projectName;
  if (t.priority && t.priority !== 'medium') out.priority = t.priority;
  if (Number(t.activeTrackedHours || 0) > 0) out.activeTrackedHours = t.activeTrackedHours;
  if (Number(t.breakDeductedMinutes || 0) > 0) out.breakDeductedMinutes = t.breakDeductedMinutes;
  if (t.status !== 'in-progress' && t.elapsedTurnaroundHours != null) out.elapsedTurnaroundHours = t.elapsedTurnaroundHours;
  if (Number(t.checkpointsTotal || 0) > 0) {
    out.checkpoints = `${t.checkpointsDone || 0}/${t.checkpointsTotal}`;
    if (Array.isArray(t.checkpointTitles) && t.checkpointTitles.length) {
      out.checkpointTitles = t.checkpointTitles.slice(0, 4);
    }
  }
  if (Array.isArray(t.recentRemarks) && t.recentRemarks.length) {
    out.recentRemarks = t.recentRemarks.slice(-2).map(r => String(r).slice(0, 80));
  }
  if (t.dueAt) out.dueAt = t.dueAt;
  if (t.metDeadline !== null && t.metDeadline !== undefined) out.metDeadline = t.metDeadline;
  if (t.isOverdue) out.isOverdue = true;
  return out;
};

const sanitizePerformanceReportForModel = (report = {}) => {
  const cur = report.current || {};
  const prev = report.previous || {};
  const comp = report.comparison || {};
  const shiftCtx = report.shiftContext || null;
  const isLiveToday = Boolean(shiftCtx?.isLiveDayInProgress && report.period === 'today');

  const compactCurrent = {
    tasksInScope: cur.tasksInScope,
    completedInPeriod: cur.completedInPeriod,
    sameDayCompletedCount: cur.sameDayCompletedCount,
    inProgress: cur.inProgress,
    overdueAtPeriodEnd: cur.overdueAtPeriodEnd,
    onTimeRate: cur.onTimeRate,
    onTimeCompleted: cur.onTimeCompleted,
    completedWithDeadline: cur.completedWithDeadline,
    trackedWorkHours: cur.trackedWorkHours,
    trackedWorkLabel: cur.trackedWorkLabel,
    effort: cur.effort ? {
      dueTasks: cur.effort.dueTasks,
      dueEffortPoints: cur.effort.dueEffortPoints,
      completedDueEffortPoints: cur.effort.completedDueEffortPoints,
    } : undefined,
    attendance: cur.attendance ? {
      scheduledDays: cur.attendance.scheduledDays,
      present: cur.attendance.present,
      late: cur.attendance.late,
      halfDay: cur.attendance.halfDay,
      absent: cur.attendance.absent,
      score: cur.attendance.score,
      ...(Number(cur.attendance.totalBreakMinutes || 0) > 0 ? {
        totalBreakMinutes: cur.attendance.totalBreakMinutes,
        breakReasons: cur.attendance.breakReasons,
      } : {}),
    } : undefined,
    quality: Number(cur.quality?.reviewSamples || 0) > 0 ? cur.quality : undefined,
    score: cur.score ? {
      value: cur.score.value,
      label: cur.score.label,
      provisional: cur.score.provisional,
      availableWeight: cur.score.availableWeight,
    } : undefined,
    taskSignals: Array.isArray(cur.taskSignals) ? cur.taskSignals.slice(0, 10).map(compactTaskSignal) : [],
  };

  const { map: peerMap, safeTeamBenchmarks } = buildPeerPlaceholderMap(report.teamBenchmarks);
  void peerMap;

  return {
    period: report.period,
    timezone: report.timezone,
    ...(shiftCtx ? { shiftContext: shiftCtx } : {}),
    ...(report.employeeProfile ? { employeeProfile: report.employeeProfile } : {}),
    ...(report.workProfile ? {
      workProfile: {
        topProjects: report.workProfile.topProjects,
        workThemes: report.workProfile.workThemes,
        completedLast30Days: report.workProfile.completedLast30Days,
        onTimeRateLast30Days: report.workProfile.onTimeRateLast30Days,
        ...(report.workProfile.deepPatterns ? { deepPatterns: report.workProfile.deepPatterns } : {}),
      },
    } : {}),
    ...(safeTeamBenchmarks ? { teamBenchmarks: safeTeamBenchmarks } : {}),
    current: compactCurrent,
    // Omit yesterday's task list and full-day hour deltas during a live in-progress workday so AI never complains "1.8h < 9.4h".
    previous: {
      completedInPeriod: prev.completedInPeriod,
      onTimeRate: prev.onTimeRate,
      score: prev.score?.value ?? null,
      ...(isLiveToday ? {} : { trackedWorkHours: prev.trackedWorkHours }),
    },
    comparison: {
      scorePoints: comp.scorePoints,
      onTimeRatePoints: comp.onTimeRatePoints,
      attendancePoints: comp.attendancePoints,
      ...(isLiveToday ? {} : { trackedWorkHoursDelta: comp.trackedWorkHoursDelta }),
    },
  };
};

const sanitizeStringArray = (items, max = 5) => (
  Array.isArray(items)
    ? items.map(item => String(item || '').trim()).filter(Boolean).slice(0, max)
    : []
);

const applyEmployeeName = (value, employeeName = 'Employee') => {
  const safeName = String(employeeName || 'Employee').trim() || 'Employee';
  return String(value || '')
    .replace(/__EMPLOYEE_NAME__|\[EMPLOYEE(?:_NAME)?\]|\{\{\s*employee(?:_name)?\s*\}\}/gi, safeName)
    .trim();
};

const applyEmployeeNameArray = (items, employeeName) => (
  (Array.isArray(items) ? items : []).map(item => applyEmployeeName(item, employeeName))
);

const EMPLOYEE_DIRECTED_RX = /\b(?:abhi\s+inform\s+karein|inform\s+karein\s+taaki|team\s+support\s+de\s+sake|(?:complete|finish)\s+karne\s+par\s+focus\s+karein|apne\s+(?:kaam|work|tasks?|timer)\b|checkpoints\s+add\s+karein|timer\s+on\s+karein|senior\s+se\s+(?:help|push)\s+lein|ask\s+a\s+senior)\b/i;

function rewriteEmployeeDirectiveForAdmin(text = '', employeeName = 'Employee') {
  const safeName = String(employeeName || 'Employee').trim() || 'Employee';
  const clean = applyEmployeeName(text, safeName);
  if (!clean) return '';
  if (!EMPLOYEE_DIRECTED_RX.test(clean)) return clean;
  const quoted = clean.match(/['"]([^'"]{2,80})['"]/);
  if (quoted) {
    return `${safeName} se "${quoted[1]}" task par quick check-in karein ki koi technical blocker toh nahi hai aur expected completion timeline confirm karein.`;
  }
  if (/blocker|inform|support/i.test(clean)) {
    return `${safeName} se ek quick sync karke confirm karein ki unhe kisi task mein technical blocker ya team support ki zaroorat toh nahi hai.`;
  }
  return `${safeName} ke saath active deliverables par ek brief check-in karke priority aur checkpoints align karwa dein.`;
}

function isTaskVolumeDropComplaint(text = '') {
  const value = String(text || '').trim();
  if (!value) return false;
  // Task count varies naturally by task complexity and deep work time; do not penalize fewer tasks.
  const mentionsTaskVolumeOrCount = /\b(?:task\s*(?:volume|count|quantity|numbers?)|fewer\s+task(?:\(s\)|s)?|less\s+task(?:\(s\)|s)?|sirf\s+\d+\s+tasks?|\d+\s+(?:fewer|kam)\s+task(?:\(s\)|s)?)\b/i.test(value);
  const comparesLowerTaskCount = /(?:pich[lh]e|previous|comparison|yesterday|kal\s+(?:se|ke)).*\b(?:kam|fewer|less|lower|drop(?:ped)?|down|sirf\s+\d+\s+tasks?)\b/i.test(value)
    && /\btasks?\b/i.test(value)
    && !/\b(?:on[- ]?time|deadline|completion\s+rate|attendance|score|turnaround)\b/i.test(value);
  return mentionsTaskVolumeOrCount || comparesLowerTaskCount;
}

const filterVolumeDropComplaints = (items, max = 5) => (
  sanitizeStringArray(items, max * 2)
    .filter(item => !isTaskVolumeDropComplaint(item))
    .slice(0, max)
);

function isPartialDayHoursComplaint(text = '', isLiveDay = false) {
  if (!isLiveDay) return false;
  const value = String(text || '').trim();
  if (!value) return false;
  const mentionsPrevHours = /(?:previous|yesterday|pich[lh]e|kal)\b.*\b(?:\d+(?:\.\d+)?\s*(?:h|hr|hrs|hours?)|tracked\s+work\s*hours?)\b.*\b(?:kam|less|lower|low|significan|drop|short)\b/i.test(value)
    || /\btotal\s+tracked\s+(?:work\s+)?hours?\b.*\b(?:previous|yesterday|pich[lh]e|kal)\b.*\b(?:kam|less|lower|low|drop)\b/i.test(value)
    || /\b(?:low\s+volume|workload\s+depth\s+reduced|work\s+hours\s+reduced)\b/i.test(value);
  return mentionsPrevHours;
}

function stripVolumeDropSentences(text = '', fallback = '', { isLiveDay = false } = {}) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return fallback;
  const kept = cleaned
    .split(/(?<=[.!?।])\s+/)
    .map(part => part.trim())
    .filter(part => part && !isTaskVolumeDropComplaint(part) && !isPartialDayHoursComplaint(part, isLiveDay));
  return (kept.join(' ').trim() || fallback).trim();
}

const ALLOWED_PACING = new Set(['Fast', 'On Track', 'Taking Longer', 'Overdue / Stuck']);

function sanitizeTaskInsights(items, fallback = [], taskSignals = []) {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  const signalByTitle = new Map(
    (Array.isArray(taskSignals) ? taskSignals : []).map(s => [String(s?.title || '').trim().toLowerCase(), s])
  );
  const cleaned = items
    .filter(item => item && typeof item === 'object' && item.taskTitle)
    .slice(0, 6)
    .map(item => {
      const titleKey = String(item.taskTitle || '').trim().toLowerCase();
      const matched = signalByTitle.get(titleKey);
      const status = String(item.status || matched?.status || '').trim().slice(0, 40);
      let pacing = ALLOWED_PACING.has(item.pacing) ? item.pacing : 'On Track';
      // Ongoing non-overdue in-progress work must never be stamped "Overdue / Stuck".
      if (pacing === 'Overdue / Stuck' && status.toLowerCase() === 'in-progress' && (!matched || !matched.isOverdue)) {
        pacing = 'On Track';
      }
      return {
        taskTitle: String(item.taskTitle || '').trim().slice(0, 120),
        status,
        timeSpent: String(item.timeSpent || 'Not tracked').trim().slice(0, 50),
        aiExpectedNorm: String(item.aiExpectedNorm || 'Standard').trim().slice(0, 50),
        pacing,
        coachingTip: String(item.coachingTip || '').trim().slice(0, 320),
      };
    })
    .filter(item => item.coachingTip);
  return cleaned.length > 0 ? cleaned : fallback;
}

function estimateFallbackTaskNorm(t = {}) {
  const text = `${t.title || ''} ${t.description || ''}`.trim();
  const cpCount = Number(t.checkpointsTotal || 0);
  const remarkCount = Array.isArray(t.recentRemarks) ? t.recentRemarks.length : 0;
  if (cpCount >= 5 || (t.description?.length || 0) >= 200 || /\b(architecture|migration|redesign|rebuild|overhaul|full[- ]stack|end[- ]to[- ]end)\b/i.test(text)) {
    return { min: 3, max: 6, label: '3-6h' };
  }
  if (/\b(live|smoke|quick|check|verify|call|mail|email|reply|typo)\b/i.test(text) && cpCount <= 1 && (t.description?.length || 0) < 80) {
    return { min: 0.25, max: 1, label: '30m-1h' };
  }
  if (/\b(ui|bug|fix|fixing|tweak|section|card|button|align|style|css)\b/i.test(text) && cpCount <= 2 && remarkCount === 0) {
    return { min: 0.75, max: 2, label: '1-2h' };
  }
  if (cpCount >= 2 || remarkCount >= 1 || /\b(agent|integration|pipeline|feature|module|report|performance|testing)\b/i.test(text)) {
    return { min: 1.5, max: 3.5, label: '1.5-3.5h' };
  }
  if (t.expectedHoursRange && t.expectedHoursRange !== '3-8h') {
    const isQ = t.complexityBand === 'quick';
    return { min: isQ ? 0.25 : 1, max: isQ ? 1 : 3, label: t.expectedHoursRange };
  }
  return { min: 0.75, max: 2.5, label: '1-2.5h' };
}

function buildTaskInsightsFromSignals(taskSignals = [], { audience = 'self', employeeName = 'Employee' } = {}) {
  const isAdmin = audience === 'admin';
  const emp = String(employeeName || 'Employee').trim() || 'Employee';
  return (Array.isArray(taskSignals) ? taskSignals : []).slice(0, 6).map(t => {
    const activeH = Number(t.activeTrackedHours || 0);
    const turnaroundH = t.elapsedTurnaroundHours != null ? Number(t.elapsedTurnaroundHours) : null;
    const breakMins = Number(t.breakDeductedMinutes || 0);
    const breakNote = breakMins > 0 ? ` (${breakMins}m break excluded)` : '';
    const baseSpentLabel = activeH > 0
      ? `${activeH}h active`
      : (t.status === 'in-progress'
        ? 'In progress (active session)'
        : (turnaroundH !== null ? `${turnaroundH}h elapsed` : 'Timer not started'));
    const spentLabel = `${baseSpentLabel}${breakNote}`;
    const norm = estimateFallbackTaskNorm(t);
    const hasRichIteration = Number(t.checkpointsTotal || 0) > 0 || (Array.isArray(t.recentRemarks) && t.recentRemarks.length > 0);
    // Open non-overdue in-progress tasks should NOT be measured by raw wall-clock gap when activeH === 0.
    const observedHours = activeH > 0
      ? activeH
      : (t.status === 'in-progress' && !t.isOverdue ? null : turnaroundH);
    const thresholdFactor = (t.status === 'in-progress' && !t.isOverdue && hasRichIteration) ? 1.65 : 1.25;

    let pacing = 'On Track';
    let coachingTip = isAdmin
      ? `${emp} is progressing steadily matching expected scope.`
      : 'Steady execution matching task scope.';
    if (t.isOverdue) {
      pacing = 'Overdue / Stuck';
      coachingTip = isAdmin
        ? `Deadline crossed while ${emp} is still working (${t.status}). Ek baar check karein ki koi blocker toh nahi hai aur pending steps ko checkpoints mein split karwa dein.`
        : `Deadline crossed while still ${t.status}. Split pending work into clear checkpoints or escalate any blocker to a senior immediately.`;
    } else if (observedHours !== null && observedHours > norm.max * thresholdFactor) {
      pacing = 'Taking Longer';
      coachingTip = isAdmin
        ? `${emp} ko is task mein ${spentLabel} lag chuke hain (normal ${norm.label}). Ek baar inse check kar lein ki kyun time lag raha hai ya extra requirements add hui hain — agar extra kaam hai toh checkpoints/subtask mein track karwa dein.`
        : `${spentLabel} spent vs typical ${norm.label} norm for this scope. If extra work or fixes were added, log them as checkpoints or a separate subtask so delivery credit stays fair, or ask a senior for help if stuck.`;
    } else if (t.status === 'completed' && t.metDeadline && observedHours !== null && observedHours <= norm.min) {
      pacing = 'Fast';
      coachingTip = isAdmin
        ? `${emp} ne ye task expected time se jaldi (${spentLabel}) cleanly complete kiya — acchi speed hai.`
        : `Completed cleanly in ${spentLabel} before deadline — strong turnaround speed for this scope.`;
    } else if (t.status === 'completed' && t.metDeadline) {
      pacing = 'On Track';
      coachingTip = isAdmin
        ? `${emp} ne ye task deadline ke andar (${spentLabel}) sahi pace se deliver kiya.`
        : `Delivered on time (${spentLabel}) within expected scope.`;
    } else if (t.status === 'in-progress') {
      coachingTip = isAdmin
        ? (activeH > 0
          ? `${emp} abhi is task par actively kaam kar rahe hain (${spentLabel}, breaks excluded). Deadline se pehle on-track hai.`
          : `${emp} ka yeh task abhi in-progress hai; breaks aur off-shift hours automatically excluded hain.`)
        : (activeH > 0
          ? `Actively in progress (${spentLabel}, breaks/off-shift hours excluded). Keep adding fixes/updates in checkpoints or remarks so scope remains visible.`
          : 'Actively in progress; breaks and off-shift hours are excluded from active work calculation.');
    }

    return {
      taskTitle: t.title,
      status: t.status,
      timeSpent: spentLabel,
      aiExpectedNorm: norm.label,
      pacing,
      coachingTip,
    };
  });
}

function buildDeterministicAiAnalysis(report = {}, { audience = 'self' } = {}) {
  const isAdmin = audience === 'admin';
  const emp = String(report?.employee?.name || 'Employee').trim() || 'Employee';
  const current = report.current || {};
  const comparison = report.comparison || {};
  const score = current.score || {};
  const effort = current.effort || {};
  const attendance = current.attendance || {};
  const quality = current.quality || {};
  const insights = report.insights || {};
  const taskSignals = Array.isArray(current.taskSignals) ? current.taskSignals : [];
  const taskInsights = buildTaskInsightsFromSignals(taskSignals, { audience, employeeName: emp });

  let verdict = 'Insufficient Evidence';
  if (score.value !== null && score.value !== undefined) {
    if (score.value >= 88) verdict = 'Fast & High-Impact Execution';
    else if (score.value >= 75) verdict = 'Solid & Consistent Delivery';
    else if (score.value >= 60) verdict = 'Moderate Pace With Bottlenecks';
    else verdict = 'Needs Structured Attention';
  }

  let momentum = 'Insufficient Data';
  if (comparison.scorePoints !== null && comparison.scorePoints !== undefined) {
    if (comparison.scorePoints >= 4) momentum = 'Improving';
    else if (comparison.scorePoints <= -4) momentum = 'Declining';
    else momentum = 'Steady';
  } else if (comparison.completionRatePoints !== null && comparison.completionRatePoints !== undefined && current.tasksInScope > 0) {
    momentum = comparison.completionRatePoints >= 5 ? 'Improving' : (comparison.completionRatePoints <= -10 ? 'Declining' : 'Steady');
  } else if (current.tasksInScope > 0) {
    momentum = 'Steady';
  }

  const missingLabels = (score.pillars || []).filter(p => !Number.isFinite(p.score)).map(p => p.label);
  const confidence = score.value === null
    ? 'Low'
    : (score.provisional ? 'Provisional' : 'High');

  const headline = score.value === null
    ? (isAdmin ? `${emp}: Insufficient task or attendance data in this period` : 'Insufficient measured task or attendance data in this period for a composite rating.')
    : (isAdmin ? `${emp}: ${verdict} (${score.value}/100 ${score.label})` : `Composite score ${score.value}/100 (${score.label}) across ${score.availableWeight}% of weighted pillars.`);

  const summaryParts = [];
  if (current.tasksInScope > 0) {
    summaryParts.push(isAdmin
      ? `${emp} ne ${current.tasksInScope} active tasks mein se ${current.completedInPeriod || 0} task(s) complete kiye (${current.sameDayCompletedCount || 0} same-day done).`
      : `${current.completedInPeriod || 0} task(s) completed (${current.sameDayCompletedCount || 0} finished same day) out of ${current.tasksInScope} tasks in scope.`);
  }
  if (current.onTimeRate !== null) {
    summaryParts.push(isAdmin
      ? `Deadline adherence ${current.onTimeRate}% rahi (${current.onTimeCompleted}/${current.completedWithDeadline} deadlines time par meet hui).`
      : `Deadline adherence is ${current.onTimeRate}% (${current.onTimeCompleted}/${current.completedWithDeadline} deadlines met on time).`);
  }
  if (attendance.score !== null && attendance.score !== undefined) {
    summaryParts.push(isAdmin
      ? `Scheduled-day attendance ${attendance.score}% hai (${attendance.present} present, ${attendance.late} late, ${attendance.halfDay} half-day, ${attendance.absent} absent; leaves/holidays excluded).`
      : `Scheduled-day attendance stands at ${attendance.score}% (${attendance.present} present, ${attendance.late} late, ${attendance.halfDay} half-day, ${attendance.absent} absent; leaves/holidays/weekly offs excluded).`);
  }
  if (quality.reviewSamples > 0) {
    summaryParts.push(`Manager quality reviews show ${quality.passes}/${quality.reviewSamples} passed (${quality.passRate}%).`);
  }

  const slowTasks = taskInsights.filter(t => t.pacing === 'Taking Longer' || t.pacing === 'Overdue / Stuck');
  const fastTasks = taskInsights.filter(t => t.pacing === 'Fast');
  const patternParts = [];
  if (fastTasks.length > 0) {
    patternParts.push(isAdmin
      ? `${emp} ne fast delivery dikhayi: ${fastTasks.map(t => `"${t.taskTitle}" (${t.timeSpent})`).slice(0, 2).join(', ')}.`
      : `Fast deliveries: ${fastTasks.map(t => `"${t.taskTitle}" (${t.timeSpent})`).slice(0, 2).join(', ')}.`);
  }
  if (slowTasks.length > 0) {
    patternParts.push(isAdmin
      ? `Admin check-in recommended: ${slowTasks.map(t => `"${t.taskTitle}" (${t.timeSpent} vs ${t.aiExpectedNorm})`).slice(0, 2).join(', ')}.`
      : `Tasks needing pacing attention: ${slowTasks.map(t => `"${t.taskTitle}" (${t.timeSpent} vs ${t.aiExpectedNorm})`).slice(0, 2).join(', ')}.`);
  }
  if (current.trackedWorkHours > 0) {
    patternParts.push(`Total tracked active task time: ${current.trackedWorkLabel || `${current.trackedWorkHours}h`}.`);
  }
  if (comparison.scorePoints !== null && comparison.scorePoints !== undefined) {
    patternParts.push(`Composite score moved by ${comparison.scorePoints >= 0 ? `+${comparison.scorePoints}` : comparison.scorePoints} pts vs previous window.`);
  }

  const strengths = isAdmin
    ? applyEmployeeNameArray(
        sanitizeStringArray((insights.positives || []).map(p => p.evidence), 5).map(item =>
          `${emp}: ${item}`
        ),
        emp
      )
    : sanitizeStringArray((insights.positives || []).map(p => p.evidence), 5);
  const improvements = filterVolumeDropComplaints((insights.improvements || []).map(p => p.evidence), 5);
  const actionPlan = [];
  if (slowTasks.length > 0) {
    actionPlan.push(isAdmin
      ? `${emp} se "${slowTasks[0].taskTitle}" (${slowTasks[0].timeSpent}) ke baare mein ek baar check karein ki extra requirements ya koi blocker toh nahi hai — zaroorat ho toh checkpoints mein split karwa dein.`
      : `Review "${slowTasks[0].taskTitle}" (${slowTasks[0].timeSpent}): if extra requirements were added, log them as checkpoints or a separate task; otherwise ask a senior for help to unblock quickly.`);
  }
  if (current.overdueAtPeriodEnd > 0) {
    actionPlan.push(isAdmin
      ? `${emp} ke ${current.overdueAtPeriodEnd} overdue task(s) par priority align karein taaki naye tasks se pehle ye clear ho sakein.`
      : `Prioritize clearing ${current.overdueAtPeriodEnd} overdue task(s) first before picking up new work.`);
  }
  if ((attendance.late || 0) > 0) {
    actionPlan.push(isAdmin
      ? `${emp} ke ${attendance.late} late arrival(s) (${attendance.lateMinutes} min) par shift timing check-in kar lein.`
      : `Address ${attendance.late} late arrival(s) (${attendance.lateMinutes} late min) to maintain full attendance credit.`);
  }
  if (actionPlan.length === 0 && current.tasksInScope > 0) {
    actionPlan.push(isAdmin
      ? `${emp} ki acchi delivery speed aur consistency ke liye appreciate karein aur chal rahe in-progress tasks par shaam ko ek quick update lein.`
      : 'Keep logging task checkpoints and active work timers cleanly so pace and blockers stay visible.');
  }

  const limitations = [];
  if (score.provisional && missingLabels.length > 0) {
    limitations.push(`Score is provisional (${score.availableWeight}/100 weighted coverage); missing pillar(s): ${missingLabels.join(', ')}.`);
  }
  limitations.push('AI pacing evaluates task complexity, break-adjusted active time, and deadline reliability.');

  const executiveSummary = summaryParts.join(' ') || insights.note || 'Performance metrics are ready. Review task-level pacing and attendance below.';
  const voiceHiParts = [];
  if (current.tasksInScope > 0) {
    voiceHiParts.push(`${emp} ने इस पीरियड में ${current.tasksInScope} में से ${current.completedInPeriod || 0} टास्क पूरे किए हैं।`);
  }
  if (attendance.score !== null && attendance.score !== undefined) {
    voiceHiParts.push(`अटेंडेंस ${attendance.score} प्रतिशत रही${current.onTimeRate !== null ? ` और ऑन-टाइम डिलीवरी ${current.onTimeRate} प्रतिशत है` : ''}।`);
  }
  if (slowTasks.length > 0) {
    voiceHiParts.push(`आप "${slowTasks[0].taskTitle}" टास्क पर एक बार चेक कर लें कि कोई ब्लॉकर तो नहीं है।`);
  }
  const voiceSummaryHi = voiceHiParts.join(' ').trim() || `${emp} की परफॉर्मेंस रिपोर्ट तैयार है।`;
  const voiceSummaryEn = isAdmin
    ? `${emp} completed ${current.completedInPeriod || 0} of ${current.tasksInScope || 0} task(s)${current.onTimeRate !== null ? ` with ${current.onTimeRate}% on-time delivery` : ''}${attendance.score != null ? ` and ${attendance.score}% scheduled attendance` : ''}.${slowTasks.length > 0 ? ` Consider checking in on ${slowTasks[0].taskTitle} for any blockers.` : ''}`
    : executiveSummary;

  const workProfile = report.workProfile || current.workProfile || {};
  const empProfile = report.employeeProfile || {};
  const deep = workProfile.deepPatterns || {};
  const themePerf = Array.isArray(deep.themePerformance) ? deep.themePerformance : [];
  const bestStats = themePerf.find(t => t.theme === deep.bestTheme) || themePerf[0] || null;
  const weakStats = themePerf.find(t => t.theme === deep.weakTheme) || null;
  const hidden = deep.hiddenSignals || {};
  const peers = report.teamBenchmarks || {};
  const helperPeer = Array.isArray(peers.weakAreaHelpers) ? peers.weakAreaHelpers[0] : null;
  const mentorTargetPeer = Array.isArray(peers.mentorTargets) ? peers.mentorTargets[0] : null;

  const strategicRecommendations = [];

  // 1. High-Impact Domain Strength & Ownership (Peer mentoring optional)
  if (bestStats && bestStats.completed >= 2) {
    const mentorHint = mentorTargetPeer && mentorTargetPeer.overdueCount >= 2
      ? ` Optional: Same role (${mentorTargetPeer.role}) mein ${mentorTargetPeer.name} ke is area mein ${mentorTargetPeer.overdueCount} tasks stalled hain — zaroorat ho to review support pair kar sakte hain.`
      : ` Is mastery ke base par aap ${emp} ko complex architecture aur critical deliverables assign kar sakte hain.`;
    const detail = `${emp} ne "${bestStats.theme}" mein ${bestStats.completed} tasks (${bestStats.onTimeRate ?? 100}% on-time${bestStats.avgHours ? `, avg ${bestStats.avgHours}h` : ''}) deliver kiye hain.${mentorHint}`;
    strategicRecommendations.push({
      tag: 'Core Mastery',
      title: `High-Trust Ownership: ${bestStats.theme}`,
      detail,
      copyText: detail,
    });
  }

  // 2. Genuine Weak / Slow Friction Only (never fake weaknesses when 100% on-time)
  if (weakStats || slowTasks.length > 0) {
    const weakAreaLabel = weakStats?.theme || slowTasks[0]?.taskTitle || 'slow deliverables';
    const detail = helperPeer && (!mentorTargetPeer || helperPeer.userId !== mentorTargetPeer.userId)
      ? `${emp} ko "${weakAreaLabel}" par extra time/delays aa rahe hain${weakStats?.overdueCount ? ` (${weakStats.overdueCount} overdue)` : ''}. Same role (${helperPeer.role}) mein ${helperPeer.name} ka ${helperPeer.onTimeRate ?? 90}% on-time track record hai — technical blockers clear karne ke liye pair kar sakte hain.`
      : `${emp} ko "${weakAreaLabel}" par extra time lag raha hai${weakStats?.overdueCount ? ` (${weakStats.overdueCount} overdue)` : ''} — ek short requirement/scope review karke bottleneck clear karwayein.`;
    strategicRecommendations.push({
      tag: 'Bottleneck Fix',
      title: helperPeer ? `Targeted Support: ${weakAreaLabel}` : `Unblock Friction: ${weakAreaLabel}`,
      detail,
      copyText: detail,
    });
  }

  // 3. Outlier Elapsed-Time / Passive Wait Anomaly (e.g. Support/External dependency sitting 24h+)
  const outlierDomain = themePerf.find(t => t.theme !== bestStats?.theme && Number(t.avgHours || 0) >= 24 && t.total >= 2);
  if (outlierDomain) {
    const detail = `"${outlierDomain.theme}" mein average turnaround ${outlierDomain.avgHours}h dikh raha hai — check karein ki kya ${emp} external client dependency ya non-core follow-ups ke wait mein phanse hain jinhe hold/ops team par route kiya ja sake.`;
    strategicRecommendations.push({
      tag: 'Role & Scope',
      title: `Audit High Elapsed Wait: ${outlierDomain.theme}`,
      detail,
      copyText: detail,
    });
  }

  // 4. Curated Resources ONLY if real slow friction exists
  if (weakStats || slowTasks.length > 0) {
    const focusTopic = slowTasks[0]?.taskTitle || weakStats?.theme || empProfile.role || 'Engineering Workflow';
    const resources = sanitizeResourceLinks([], {
      theme: weakStats?.theme || '',
      taskTitle: focusTopic,
      role: empProfile.role || '',
    });
    const detail = `"${focusTopic}" mein turnaround fast karne ke liye ${emp} ko ye targeted technical references share kar sakte hain.`;
    const resourceLines = resources.map(r => `- ${r.label}: ${r.url}`).join('\n');
    strategicRecommendations.push({
      tag: 'Growth Resource',
      title: `Targeted Guides: ${focusTopic.slice(0, 42)}`,
      detail,
      resources,
      copyText: `${detail}\n\nHelpful Resources:\n${resourceLines}`,
    });
  }

  // 3. Hidden Behavioral Blind Spot (invisible in daily check-ins)
  if ((hidden.multiStepNoCpDelayed || 0) > (hidden.multiStepWithCpDelayed || 0) && (hidden.multiStepNoCpTotal || 0) >= 2) {
    const detail = `Hidden Pattern: ${emp} ke multi-step tasks bina checkpoints start karne par ${hidden.multiStepNoCpDelayed}/${hidden.multiStepNoCpTotal} delayed rahe, jabki checkpoints wale tasks zyada smooth rahe. Naye tasks assign karte waqt starting mein 2-3 clear checkpoints lock karwayein.`;
    strategicRecommendations.push({
      tag: 'Blind Spot',
      title: 'Checkpoint Skip Causes Hidden Delays',
      detail,
      copyText: detail,
    });
  } else if ((hidden.unclockedCompletedPct || 0) >= 40 && (current.completed || 0) >= 2) {
    const detail = `Hidden Bandwidth Gap: ${emp} ke ${hidden.unclockedCompletedCount}/${current.completed} completed tasks (${hidden.unclockedCompletedPct}%) par 0m timer tracked tha — matlab actual mehnat system hours mein miss ho rahi hai. True capacity dekhne ke liye sirf completion-before-timer check-in zaroori hai.`;
    strategicRecommendations.push({
      tag: 'Blind Spot',
      title: 'Shadow Work Missed by Timer',
      detail,
      copyText: detail,
    });
  } else if ((hidden.staleCarryOverCount || 0) >= 2) {
    const detail = `Hidden Carry-Over Drag: ${emp} ke board par ${hidden.staleCarryOverCount} purane carry-over tasks open hain jo naye daily deadlines se bandwidth kheench rahe hain. Purane stuck items ko ya toh re-scope karein ya kisi teammate ko transfer karein.`;
    strategicRecommendations.push({
      tag: 'Blind Spot',
      title: `${hidden.staleCarryOverCount} Stale Carry-Overs Draining Focus`,
      detail,
      copyText: detail,
    });
  }

  // 4. Role Leverage / Low-Value Dilution
  const isLeadOrSeniorRole = /manager|lead|senior|head|architect|developer/i.test(empProfile.role || '');
  if (isLeadOrSeniorRole && (hidden.routineSharePct || 0) >= 50) {
    const detail = `Capacity Leak: ${emp} (${empProfile.role}) ka ${hidden.routineSharePct}% task load chhote routine quick-tasks mein ja raha hai. Routine follow-ups/checks ko ek junior/coordinator ko delegate karne se high-impact delivery 2x badh sakti hai.`;
    strategicRecommendations.push({
      tag: 'Capacity Re-route',
      title: 'Free Senior Bandwidth from Routine Ops',
      detail,
      copyText: detail,
    });
  }

  // 5. Targeted Workflow Fix only when an actual slow task exists (no generic tag filler)
  if (slowTasks.length > 0 && strategicRecommendations.length < 5) {
    const topSlow = slowTasks[0];
    const detail = `"${topSlow.taskTitle}" (${topSlow.timeSpent} vs ${topSlow.aiExpectedNorm}) jaise tasks par milestone checkpoints pehle fix karne se rework aur review loops kam honge.`;
    strategicRecommendations.push({
      tag: 'Workflow Fix',
      title: 'Split High-Friction Deliverables Earlier',
      detail,
      copyText: detail,
    });
  }

  const recVoiceHiParts = [];
  if (bestStats && bestStats.completed >= 2) {
    recVoiceHiParts.push(`${emp} "${bestStats.theme}" काम में ${bestStats.onTimeRate ?? 100}% ऑन-टाइम डिलीवरी के साथ बहुत मजबूत हैं।`);
  }
  if (weakStats || slowTasks.length > 0) {
    const weakLabelHi = weakStats?.theme || slowTasks[0]?.taskTitle || 'मल्टी-स्टेप काम';
    recVoiceHiParts.push(helperPeer
      ? `"${weakLabelHi}" में स्पीड सुधारने के लिए आप सेम रोल वाले ${helperPeer.name} को सपोर्ट के लिए जोड़ सकते हैं।`
      : `"${weakLabelHi}" में स्कोप और चेकपॉइंट्स क्लियर करवाने की जरूरत है।`);
  } else if (outlierDomain) {
    recVoiceHiParts.push(`"${outlierDomain.theme}" में एवरेज ${outlierDomain.avgHours} घंटे दिख रहे हैं, चेक करें कि कहीं ये एक्सटर्नल वेट या स्कोप क्रीप की वजह से तो नहीं है।`);
  }
  if ((hidden.multiStepNoCpDelayed || 0) > (hidden.multiStepWithCpDelayed || 0) && (hidden.multiStepNoCpTotal || 0) >= 2) {
    recVoiceHiParts.push(`बिना चेकपॉइंट के ${hidden.multiStepNoCpDelayed} मल्टी-स्टेप टास्क डिले हुए हैं, इसलिए काम शुरू होते ही चेकपॉइंट बनवाएं।`);
  } else if ((hidden.unclockedCompletedPct || 0) >= 40 && (current.completed || 0) >= 2) {
    recVoiceHiParts.push(`${hidden.unclockedCompletedPct}% टास्क बिना टाइमर ऑन किए कम्प्लीट हुए हैं, सही कैपेसिटी जानने के लिए टाइमर ट्रैकिंग चेक करें।`);
  } else if ((hidden.staleCarryOverCount || 0) >= 2) {
    recVoiceHiParts.push(`बोर्ड पर ${hidden.staleCarryOverCount} पुराने पेंडिंग टास्क फोकस कम कर रहे हैं, इन्हें पहले क्लियर या री-असाइन कराएं।`);
  }
  if (isLeadOrSeniorRole && (hidden.routineSharePct || 0) >= 50) {
    recVoiceHiParts.push(`${emp} का ${hidden.routineSharePct}% समय छोटे रूटीन टास्क में जा रहा है, इन्हें जूनियर को डेलिगेट करें।`);
  }
  const finalStrategicRecs = strategicRecommendations.slice(0, 5);
  const recommendationsVoiceHi = recVoiceHiParts.join(' ').trim() || `${emp} के लिए मुख्य सुझाव स्क्रीन पर उपलब्ध हैं।`;
  const recommendationsVoiceEn = finalStrategicRecs.map(r => `${r.title}. ${r.detail}`).join(' ').trim() || voiceSummaryEn;

  return {
    headline,
    executiveSummary,
    voiceSummaryHi,
    voiceSummaryEn,
    recommendationsVoiceHi,
    recommendationsVoiceEn,
    qualitativeVerdict: verdict,
    momentum,
    confidence,
    patternInsight: patternParts.join(' ') || executiveSummary,
    taskInsights,
    strengths,
    improvements,
    actionPlan: actionPlan.slice(0, 3),
    strategicRecommendations: finalStrategicRecs,
    dataLimitations: limitations.join(' '),
  };
}

function extractPartialJsonStringField(raw, key) {
  const rx = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 's');
  const m = raw.match(rx);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').trim();
  }
}

function extractPartialJsonStringArray(raw, key) {
  const rx = new RegExp(`"${key}"\\s*:\\s*\\[(.*?)\\]`, 's');
  const m = raw.match(rx);
  if (!m) return [];
  try {
    const arr = JSON.parse(`[${m[1]}]`);
    return Array.isArray(arr) ? arr : [];
  } catch {
    const items = [];
    const itemRx = /"((?:[^"\\]|\\.)*)"/g;
    let match;
    while ((match = itemRx.exec(m[1])) !== null) {
      try {
        items.push(JSON.parse(`"${match[1]}"`));
      } catch {
        items.push(match[1]);
      }
    }
    return items;
  }
}

function extractPartialTaskInsights(raw) {
  const keyIdx = raw.indexOf('"taskInsights"');
  if (keyIdx < 0) return [];
  const arrStart = raw.indexOf('[', keyIdx);
  if (arrStart < 0) return [];
  const slice = raw.slice(arrStart + 1);
  const objects = [];
  const objRx = /\{[^{}]*"taskTitle"\s*:\s*"(?:[^"\\]|\\.)*"[^{}]*\}/g;
  let match;
  while ((match = objRx.exec(slice)) !== null) {
    try {
      const obj = JSON.parse(match[0]);
      if (obj && typeof obj === 'object') objects.push(obj);
    } catch {}
  }
  return objects;
}

function extractPartialStrategicRecommendations(raw) {
  const keyIdx = raw.indexOf('"strategicRecommendations"');
  if (keyIdx < 0) return [];
  const arrStart = raw.indexOf('[', keyIdx);
  if (arrStart < 0) return [];
  const slice = raw.slice(arrStart + 1);
  const objects = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && inStr) { escaped = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          const obj = JSON.parse(slice.slice(start, i + 1));
          if (obj && typeof obj === 'object' && (obj.detail || obj.title)) objects.push(obj);
        } catch {}
        start = -1;
      }
    } else if (ch === ']' && depth === 0) {
      break;
    }
  }
  return objects;
}

function parseStructuredAiJson(rawContent = '') {
  const cleaned = String(rawContent || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {}
    }

    // Salvage complete fields from truncated LLM JSON output (e.g. cut off mid-taskInsights)
    if (start >= 0) {
      const jsonPart = cleaned.slice(start);
      const headline = extractPartialJsonStringField(jsonPart, 'headline');
      const executiveSummary = extractPartialJsonStringField(jsonPart, 'executiveSummary');
      const strategicRecommendations = extractPartialStrategicRecommendations(jsonPart);
      if (headline || executiveSummary || strategicRecommendations.length > 0) {
        return {
          headline,
          executiveSummary,
          strategicRecommendations,
          recommendationsVoiceHi: extractPartialJsonStringField(jsonPart, 'recommendationsVoiceHi'),
          recommendationsVoiceEn: extractPartialJsonStringField(jsonPart, 'recommendationsVoiceEn'),
          qualitativeVerdict: extractPartialJsonStringField(jsonPart, 'qualitativeVerdict'),
          momentum: extractPartialJsonStringField(jsonPart, 'momentum'),
          confidence: extractPartialJsonStringField(jsonPart, 'confidence'),
          patternInsight: extractPartialJsonStringField(jsonPart, 'patternInsight'),
          taskInsights: extractPartialTaskInsights(jsonPart),
          voiceSummaryHi: extractPartialJsonStringField(jsonPart, 'voiceSummaryHi'),
          voiceSummaryEn: extractPartialJsonStringField(jsonPart, 'voiceSummaryEn'),
          strengths: extractPartialJsonStringArray(jsonPart, 'strengths'),
          improvements: extractPartialJsonStringArray(jsonPart, 'improvements'),
          actionPlan: extractPartialJsonStringArray(jsonPart, 'actionPlan'),
          dataLimitations: extractPartialJsonStringField(jsonPart, 'dataLimitations'),
        };
      }
    }
    return null;
  }
}

async function explainEmployeePerformance({ report, req, language = 'hinglish', audience = 'self', deps = {} }) {
  const employeeName = String(report?.employee?.name || 'Employee').trim() || 'Employee';
  const isAdmin = audience === 'admin';
  const safeMetrics = sanitizePerformanceReportForModel(report);
  const { map: peerMap } = buildPeerPlaceholderMap(report.teamBenchmarks);
  const fallbackAnalysis = buildDeterministicAiAnalysis(report, { audience });
  const perspectiveRule = isAdmin
    ? 'PERSPECTIVE — BRIEFING THE ADMIN ONLY (CRITICAL): Address the Admin/Manager reviewing __EMPLOYEE_NAME__ in third person across EVERY field (executiveSummary, strengths, improvements, strategicRecommendations, coachingTip). WRONG (talking to employee): "Task complete karne par focus karein", "Timer on karein". RIGHT (guiding Admin): "__EMPLOYEE_NAME__ se check karein ki \'Fixing UI\' mein koi blocker toh nahi hai".'
    : 'PERSPECTIVE: Speak encouragingly in second person to the employee.';
  const isLiveToday = Boolean(safeMetrics.shiftContext?.isLiveDayInProgress && report?.period === 'today');
  const systemPrompt = [
    'You are an independent, principal-level Engineering & Operations Strategist advising a Company Admin.',
    perspectiveRule,
    'TIME & SHIFT AWARENESS: Check shiftContext (currentTimeIst, clockedInAtIst, elapsedShiftHoursToday, isLiveDayInProgress, standardShift). When isLiveDayInProgress is true, NEVER say today hours/output are lower than yesterday full day! Compare pace against elapsedShiftHoursToday.',
    'ACTIVE TIME & BREAKS: activeTrackedHours excludes breaks and off-shift hours.',
    'TASK SIZING (estimate aiExpectedNorm yourself): Live/smoke check -> "30m-1h", UI section fix -> "1-2h", standard feature -> "1.5-3.5h", complex build -> "3-6h". For in-progress tasks with isOverdue=false, mark "On Track".',
    'NEVER criticize fewer tasks vs previous period and NEVER leak real names beyond __EMPLOYEE_NAME__ and provided __PEER_1__/__PEER_2__ keys.',
    'TRUE AGENTIC THINKING FOR strategicRecommendations (2 TO 5 ITEMS MAX — NO SCRIPTED TEMPLATE): Think deeply like a CTO/COO examining employeeProfile (actual role & department), workProfile (topProjects, deepPatterns), taskSignals (actual task titles, descriptions, remarks, checkpoints), and optional teamBenchmarks (strictly same-Dept & same-Role __PEER_k__ keys). Decide on YOUR OWN what 2 to 5 non-obvious strategic insights genuinely help the Admin right now: (a) ONLY highlight strengths & high-leverage work you actually observe — if they are a top performer (e.g. 100% on-time AI Developer), recommend architectural ownership, visibility/checkpoint risks on multi-step tasks, or anomalous long-wait outliers (like 100h+ elapsed client wait dragging role focus), NOT fake QA/Ops problems! (b) Peer suggestions (__PEER_k__) are STRICTLY OPTIONAL — only include a peer if genuinely helpful AND NEVER repeat the same __PEER_k__ in two different cards. (c) Only include "resources" ([{ "type": "youtube"|"google", "label": string, "query": string }]) when targeted technical upskilling, workflow tooling, or senior-level engineering growth genuinely helps this employee. (d) ZERO filler or basic nagging (never say "add Manager Quality tags", "manage time", "take notes", "use AI"). If 2 or 3 crisp insights tell the whole story, return 2 or 3 — do NOT pad.',
    'SPOKEN SUMMARIES: Include voiceSummaryHi (2 natural Devanagari Hindi sentences with everyday English terms for summary TTS), voiceSummaryEn (2 crisp English sentences), recommendationsVoiceHi (2-4 natural Devanagari Hindi sentences speaking your key strategicRecommendations for Indian female TTS using __EMPLOYEE_NAME__ and optional __PEER_k__), AND recommendationsVoiceEn (crisp English spoken summary of your recommendations).',
    'Output VALID JSON ONLY (no fences) matching this exact key order:',
    '{ "headline": string, "executiveSummary": string (2-3 sharp sentences), "voiceSummaryHi": string, "voiceSummaryEn": string, "strategicRecommendations": [{ "tag": string (2-3 words, e.g. "Core Mastery", "Engineering Risk", "Role & Scope", "Peer Support", "Growth Resource", "Wait Outlier"), "title": string (3-7 words), "detail": string (1-2 non-obvious analytical sentences), "resources": [{ "type": "youtube"|"google", "label": string, "query": string }] (optional, only when genuinely useful), "copyText": string }] (2 to 5 items MAX), "recommendationsVoiceHi": string, "recommendationsVoiceEn": string, "qualitativeVerdict": string (2-6 words), "momentum": "Improving"|"Steady"|"Declining"|"Insufficient Data", "confidence": "High"|"Provisional"|"Low", "taskInsights": [{ "taskTitle": string, "status": string, "timeSpent": string, "aiExpectedNorm": string, "pacing": "Fast"|"On Track"|"Taking Longer"|"Overdue / Stuck", "coachingTip": string }] (up to 6 tasks), "dataLimitations": string }',
  ].join(' ');
  const userPrompt = `Language: ${language === 'en' ? 'English' : language === 'hi' ? 'Hindi' : 'Hinglish'}.\nMetrics JSON:\n${JSON.stringify(safeMetrics)}`;
  const callFn = deps.callGroqChatFn || callPerformanceLlmChat;
  let result = null;
  try {
    result = await callFn({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      maxTokens: 2800,
      temperature: 0.3,
      timeoutMs: 22000,
      company: req?.company,
      strictDedicatedOnly: deps.strictDedicatedOnly !== false,
    });
  } catch (error) {
    return {
      narrative: fallbackAnalysis.executiveSummary,
      aiAnalysis: fallbackAnalysis,
      narrativeAvailable: false,
      model: null,
      tokens: 0,
      tokenUsage: null,
      error: error?.message || 'AI explanation unavailable.',
    };
  }

  const tokenCount = Number(result?.usage?.total_tokens || 0);
  const perfReq = req ? {
    ...req,
    _performanceKeySource: result?.dedicatedKeyUsed ? 'platform' : (req?.company?.aiApiKeySource || 'platform'),
  } : req;
  const tokenUsage = tokenCount > 0
    ? await (deps.trackTokenUsageFn || trackGroqTokenUsage)(perfReq, tokenCount, { ...deps, feature: 'performance_report' })
    : null;

  const rawContent = String(result?.content || '').trim();
  const parsed = parseStructuredAiJson(rawContent);
  if (!parsed || typeof parsed !== 'object') {
    const looksLikeRawJson = /^[\[{]/.test(rawContent) || /"executiveSummary"\s*:|"taskInsights"\s*:/.test(rawContent);
    const textNarrative = (!looksLikeRawJson && rawContent)
      ? rawContent.slice(0, 1400)
      : fallbackAnalysis.executiveSummary;
    return {
      narrative: textNarrative,
      aiAnalysis: {
        ...fallbackAnalysis,
        executiveSummary: textNarrative,
      },
      narrativeAvailable: Boolean(rawContent),
      model: result?.model || null,
      tokens: tokenCount,
      tokenUsage,
    };
  }

  const filteredImprovements = filterVolumeDropComplaints(parsed.improvements, 5)
    .filter(item => !isPartialDayHoursComplaint(item, isLiveToday));
  const filteredActionPlan = filterVolumeDropComplaints(parsed.actionPlan, 3)
    .filter(item => !isPartialDayHoursComplaint(item, isLiveToday));
  const cleanedHeadline = isPartialDayHoursComplaint(parsed.headline, isLiveToday)
    ? fallbackAnalysis.headline
    : (parsed.headline || fallbackAnalysis.headline);
  const cleanedVerdict = isPartialDayHoursComplaint(parsed.qualitativeVerdict, isLiveToday)
    ? fallbackAnalysis.qualitativeVerdict
    : (parsed.qualitativeVerdict || fallbackAnalysis.qualitativeVerdict);
  const cleanedSummary = stripVolumeDropSentences(
    parsed.executiveSummary || fallbackAnalysis.executiveSummary,
    fallbackAnalysis.executiveSummary,
    { isLiveDay: isLiveToday }
  );
  const cleanedPattern = stripVolumeDropSentences(
    parsed.patternInsight || fallbackAnalysis.patternInsight,
    fallbackAnalysis.patternInsight,
    { isLiveDay: isLiveToday }
  );

  const normalizeForAudience = (items) => applyEmployeeNameArray(items, employeeName)
    .map(item => hydratePeerPlaceholders(item, peerMap))
    .map(item => (isAdmin ? rewriteEmployeeDirectiveForAdmin(item, employeeName) : item));

  const empProfileCtx = report.employeeProfile || {};
  const deepWeakTheme = report.workProfile?.deepPatterns?.weakTheme || '';
  const firstSlowTitle = (fallbackAnalysis.taskInsights || []).find(t => t.pacing === 'Taking Longer' || t.pacing === 'Overdue / Stuck')?.taskTitle || '';
  const rawRecs = Array.isArray(parsed.strategicRecommendations) ? parsed.strategicRecommendations : [];
  const normalizedRecs = rawRecs
    .filter(item => item && typeof item === 'object' && (item.detail || item.title))
    .slice(0, 5)
    .map(item => {
      const detailText = hydratePeerPlaceholders(
        applyEmployeeName(stripVolumeDropSentences(item.detail || item.title, '', { isLiveDay: isLiveToday }), employeeName),
        peerMap
      ).slice(0, 420);
      if (!detailText || isTaskVolumeDropComplaint(detailText) || isPartialDayHoursComplaint(detailText, isLiveToday)) {
        return null;
      }
      const rawTag = String(item.tag || '').trim().slice(0, 32);
      const safeTag = rawTag || 'Strategic Insight';
      const titleText = hydratePeerPlaceholders(applyEmployeeName(item.title || 'Strategic Insight', employeeName), peerMap).slice(0, 90);
      const hasRawResources = Array.isArray(item.resources) && item.resources.length > 0;
      const resources = hasRawResources
        ? sanitizeResourceLinks(item.resources, {
            theme: deepWeakTheme,
            taskTitle: firstSlowTitle || titleText,
            role: empProfileCtx.role || '',
          })
        : [];
      let copyText = hydratePeerPlaceholders(applyEmployeeName(item.copyText || detailText, employeeName), peerMap).slice(0, 450);
      copyText = isAdmin ? rewriteEmployeeDirectiveForAdmin(copyText, employeeName) : copyText;
      if (resources.length > 0 && !/https?:\/\//i.test(copyText)) {
        const resLines = resources.map(r => `- ${r.label}: ${r.url}`).join('\n');
        copyText = `${copyText}\n\nHelpful Resources:\n${resLines}`.slice(0, 1200);
      }
      return {
        tag: safeTag,
        title: titleText,
        detail: isAdmin ? rewriteEmployeeDirectiveForAdmin(detailText, employeeName) : detailText,
        ...(resources.length > 0 ? { resources } : {}),
        copyText,
      };
    })
    .filter(Boolean);

  const strategicRecommendations = (normalizedRecs.length > 0
    ? normalizedRecs
    : (fallbackAnalysis.strategicRecommendations || [])
  ).slice(0, 5);

  const rawActionPlanProvided = Array.isArray(parsed.actionPlan) && parsed.actionPlan.length > 0;
  const resolvedActionPlan = rawActionPlanProvided
    ? normalizeForAudience(filteredActionPlan.length ? filteredActionPlan : fallbackAnalysis.actionPlan)
    : (filteredActionPlan.length ? normalizeForAudience(filteredActionPlan) : strategicRecommendations.slice(0, 3).map(r => r.detail));

  const aiAnalysis = {
    headline: applyEmployeeName(cleanedHeadline, employeeName).slice(0, 260),
    executiveSummary: applyEmployeeName(cleanedSummary, employeeName).slice(0, 1000),
    voiceSummaryHi: applyEmployeeName(parsed.voiceSummaryHi || fallbackAnalysis.voiceSummaryHi, employeeName).slice(0, 800),
    voiceSummaryEn: applyEmployeeName(parsed.voiceSummaryEn || fallbackAnalysis.voiceSummaryEn, employeeName).slice(0, 800),
    recommendationsVoiceHi: hydratePeerPlaceholders(
      applyEmployeeName(parsed.recommendationsVoiceHi || fallbackAnalysis.recommendationsVoiceHi, employeeName),
      peerMap
    ).slice(0, 1200),
    recommendationsVoiceEn: hydratePeerPlaceholders(
      applyEmployeeName(parsed.recommendationsVoiceEn || fallbackAnalysis.recommendationsVoiceEn, employeeName),
      peerMap
    ).slice(0, 1200),
    qualitativeVerdict: applyEmployeeName(cleanedVerdict, employeeName).slice(0, 220),
    momentum: ['Improving', 'Steady', 'Declining', 'Insufficient Data'].includes(parsed.momentum)
      ? parsed.momentum
      : fallbackAnalysis.momentum,
    confidence: ['High', 'Provisional', 'Low'].includes(parsed.confidence)
      ? parsed.confidence
      : fallbackAnalysis.confidence,
    patternInsight: applyEmployeeName(cleanedPattern, employeeName).slice(0, 800),
    taskInsights: sanitizeTaskInsights(parsed.taskInsights, fallbackAnalysis.taskInsights, report.current?.taskSignals)
      .map(item => ({
        ...item,
        coachingTip: isAdmin
          ? rewriteEmployeeDirectiveForAdmin(hydratePeerPlaceholders(item.coachingTip, peerMap), employeeName)
          : hydratePeerPlaceholders(applyEmployeeName(item.coachingTip, employeeName), peerMap),
      })),
    strengths: normalizeForAudience(
      sanitizeStringArray(parsed.strengths, 5).length ? sanitizeStringArray(parsed.strengths, 5) : fallbackAnalysis.strengths
    ),
    improvements: normalizeForAudience(
      filteredImprovements.length ? filteredImprovements : fallbackAnalysis.improvements
    ),
    actionPlan: resolvedActionPlan,
    strategicRecommendations,
    dataLimitations: String(parsed.dataLimitations || fallbackAnalysis.dataLimitations).trim().slice(0, 450),
  };

  return {
    narrative: `${aiAnalysis.headline} ${aiAnalysis.executiveSummary}`.trim().slice(0, 1400),
    aiAnalysis,
    narrativeAvailable: true,
    model: result?.model || null,
    tokens: tokenCount,
    tokenUsage,
  };
}

module.exports = {
  explainEmployeePerformance,
  sanitizePerformanceReportForModel,
  buildDeterministicAiAnalysis,
  parseStructuredAiJson,
  isTaskVolumeDropComplaint,
};

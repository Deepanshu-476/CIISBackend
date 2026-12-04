const { callGroqChat, trackGroqTokenUsage } = require('./groqCrmHelper');

const stripTaskNormAnchors = (taskSignals) => (
  Array.isArray(taskSignals)
    ? taskSignals.map(({ expectedHoursRange, complexityBand, ...rest }) => rest)
    : []
);

const sanitizePerformanceReportForModel = (report = {}) => ({
  period: report.period,
  timezone: report.timezone,
  current: report.current
    ? { ...report.current, taskSignals: stripTaskNormAnchors(report.current.taskSignals) }
    : report.current,
  previous: report.previous
    ? { ...report.previous, taskSignals: stripTaskNormAnchors(report.previous.taskSignals) }
    : report.previous,
  comparison: report.comparison,
  coverage: report.coverage,
  evidence: report.insights,
});

const sanitizeStringArray = (items, max = 5) => (
  Array.isArray(items)
    ? items.map(item => String(item || '').trim()).filter(Boolean).slice(0, max)
    : []
);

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

function stripVolumeDropSentences(text = '', fallback = '') {
  const cleaned = String(text || '').trim();
  if (!cleaned) return fallback;
  const kept = cleaned
    .split(/(?<=[.!?।])\s+/)
    .map(part => part.trim())
    .filter(part => part && !isTaskVolumeDropComplaint(part));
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

function buildTaskInsightsFromSignals(taskSignals = []) {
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
    let coachingTip = 'Steady execution matching task scope.';
    if (t.isOverdue) {
      pacing = 'Overdue / Stuck';
      coachingTip = `Deadline crossed while still ${t.status}. Split pending work into clear checkpoints or escalate any blocker to a senior immediately.`;
    } else if (observedHours !== null && observedHours > norm.max * thresholdFactor) {
      pacing = 'Taking Longer';
      coachingTip = `${spentLabel} spent vs typical ${norm.label} norm for this scope. If extra work or fixes were added, log them as checkpoints or a separate subtask so delivery credit stays fair, or ask a senior for help if stuck.`;
    } else if (t.status === 'completed' && t.metDeadline && observedHours !== null && observedHours <= norm.min) {
      pacing = 'Fast';
      coachingTip = `Completed cleanly in ${spentLabel} before deadline — strong turnaround speed for this scope.`;
    } else if (t.status === 'completed' && t.metDeadline) {
      pacing = 'On Track';
      coachingTip = `Delivered on time (${spentLabel}) within expected scope.`;
    } else if (t.status === 'in-progress') {
      coachingTip = activeH > 0
        ? `Actively in progress (${spentLabel}, breaks/off-shift hours excluded). Keep adding fixes/updates in checkpoints or remarks so scope remains visible.`
        : 'Actively in progress; breaks and off-shift hours are excluded from active work calculation.';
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

function buildDeterministicAiAnalysis(report = {}) {
  const current = report.current || {};
  const comparison = report.comparison || {};
  const score = current.score || {};
  const effort = current.effort || {};
  const attendance = current.attendance || {};
  const quality = current.quality || {};
  const insights = report.insights || {};
  const taskSignals = Array.isArray(current.taskSignals) ? current.taskSignals : [];
  const taskInsights = buildTaskInsightsFromSignals(taskSignals);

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
    ? 'Insufficient measured task or attendance data in this period for a composite rating.'
    : `Composite score ${score.value}/100 (${score.label}) across ${score.availableWeight}% of weighted pillars.`;

  const summaryParts = [];
  if (current.tasksInScope > 0) {
    summaryParts.push(`${current.completedInPeriod || 0} task(s) completed (${current.sameDayCompletedCount || 0} finished same day) out of ${current.tasksInScope} tasks in scope.`);
  }
  if (current.onTimeRate !== null) {
    summaryParts.push(`Deadline adherence is ${current.onTimeRate}% (${current.onTimeCompleted}/${current.completedWithDeadline} deadlines met on time).`);
  }
  if (attendance.score !== null && attendance.score !== undefined) {
    summaryParts.push(`Scheduled-day attendance stands at ${attendance.score}% (${attendance.present} present, ${attendance.late} late, ${attendance.halfDay} half-day, ${attendance.absent} absent; leaves/holidays/weekly offs excluded).`);
  }
  if (quality.reviewSamples > 0) {
    summaryParts.push(`Manager quality reviews show ${quality.passes}/${quality.reviewSamples} passed (${quality.passRate}%).`);
  }

  const slowTasks = taskInsights.filter(t => t.pacing === 'Taking Longer' || t.pacing === 'Overdue / Stuck');
  const fastTasks = taskInsights.filter(t => t.pacing === 'Fast');
  const patternParts = [];
  if (fastTasks.length > 0) {
    patternParts.push(`Fast deliveries: ${fastTasks.map(t => `"${t.taskTitle}" (${t.timeSpent})`).slice(0, 2).join(', ')}.`);
  }
  if (slowTasks.length > 0) {
    patternParts.push(`Tasks needing pacing attention: ${slowTasks.map(t => `"${t.taskTitle}" (${t.timeSpent} vs ${t.aiExpectedNorm})`).slice(0, 2).join(', ')}.`);
  }
  if (current.trackedWorkHours > 0) {
    patternParts.push(`Total tracked active task time: ${current.trackedWorkLabel || `${current.trackedWorkHours}h`}.`);
  }
  if (comparison.scorePoints !== null && comparison.scorePoints !== undefined) {
    patternParts.push(`Composite score moved by ${comparison.scorePoints >= 0 ? `+${comparison.scorePoints}` : comparison.scorePoints} pts vs previous window.`);
  }

  const strengths = sanitizeStringArray((insights.positives || []).map(p => p.evidence), 5);
  const improvements = filterVolumeDropComplaints((insights.improvements || []).map(p => p.evidence), 5);
  const actionPlan = [];
  if (slowTasks.length > 0) {
    actionPlan.push(`Review "${slowTasks[0].taskTitle}" (${slowTasks[0].timeSpent}): if extra requirements were added, log them as checkpoints or a separate task; otherwise ask a senior for help to unblock quickly.`);
  }
  if (current.overdueAtPeriodEnd > 0) {
    actionPlan.push(`Prioritize clearing ${current.overdueAtPeriodEnd} overdue task(s) first before picking up new work.`);
  }
  if ((attendance.late || 0) > 0) {
    actionPlan.push(`Address ${attendance.late} late arrival(s) (${attendance.lateMinutes} late min) to maintain full attendance credit.`);
  }
  if (actionPlan.length === 0 && current.tasksInScope > 0) {
    actionPlan.push('Keep logging task checkpoints and active work timers cleanly so pace and blockers stay visible.');
  }

  const limitations = [];
  if (score.provisional && missingLabels.length > 0) {
    limitations.push(`Score is provisional (${score.availableWeight}/100 weighted coverage); missing pillar(s): ${missingLabels.join(', ')}.`);
  }
  limitations.push('AI pacing compares task title/description complexity against active tracked time and elapsed turnaround.');

  const executiveSummary = summaryParts.join(' ') || insights.note || 'Performance metrics are ready. Review task-level pacing and attendance below.';
  return {
    headline,
    executiveSummary,
    qualitativeVerdict: verdict,
    momentum,
    confidence,
    patternInsight: patternParts.join(' ') || executiveSummary,
    taskInsights,
    strengths,
    improvements,
    actionPlan: actionPlan.slice(0, 3),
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
      if (headline || executiveSummary) {
        return {
          headline,
          executiveSummary,
          qualitativeVerdict: extractPartialJsonStringField(jsonPart, 'qualitativeVerdict'),
          momentum: extractPartialJsonStringField(jsonPart, 'momentum'),
          confidence: extractPartialJsonStringField(jsonPart, 'confidence'),
          patternInsight: extractPartialJsonStringField(jsonPart, 'patternInsight'),
          taskInsights: extractPartialTaskInsights(jsonPart),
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

async function explainEmployeePerformance({ report, req, language = 'hinglish', deps = {} }) {
  const safeMetrics = sanitizePerformanceReportForModel(report);
  const fallbackAnalysis = buildDeterministicAiAnalysis(report);
  const systemPrompt = [
    'You are an expert senior Engineering/Operations Manager & AI Performance Coach.',
    'Analyze the employee performance using: (a) each task in current.taskSignals (title, description, projectName, checkpointTitles, recentRemarks, priority, status, activeTrackedHours, breakDeductedMinutes, and elapsedTurnaroundHours), (b) full-day/period task delivery & deadline adherence, (c) scheduled-day attendance (present=100%, late=70%, halfDay=50%, absent=0%; holidays/leaves/weekly offs excluded; totalBreakMinutes/breakReasons shows Lunch/Tea/Personal break deductions), and (d) optional manager quality reviews.',
    'YOUR CORE JOB — THINK WITH FULL INTELLIGENCE, DO NOT GIVE GENERIC OR UNFAIR FILLER:',
    '1. BREAKS & ACTIVE TIME: activeTrackedHours ALREADY excludes employee Lunch, Tea, Personal, and scheduled fixed breaks (see breakDeductedMinutes per task & attendance.totalBreakMinutes) plus off-clock hours. NEVER assume break time was counted in activeTrackedHours, and NEVER treat wall-clock elapsedTurnaroundHours (which spans breaks and overnight gaps) as active work hours for an open in-progress task.',
    '2. USE YOUR OWN BRAIN FOR aiExpectedNorm (DO NOT USE ONE FIXED RANGE FOR ALL TASKS): Read each task title, description, projectName, checkpointTitles, and recentRemarks and use your own real-world judgment to estimate what that specific task generally takes on average. NEVER repeat "3-8h" or "0.25-1h" across unrelated tasks! Adapt to how much info is provided: (a) if minimal/short info is given (e.g. a focused live check like "Doing testing of live ciis ai" with no checkpoints -> "30m-1h"; a single UI section fix like "Fixing ui of performance section" -> "1-2h"; general app test -> "1-2.5h"; feature/agent build -> "2-4h"), estimate a realistic tailored average for that work; (b) if detailed specs, multiple checkpoints, or iterative remarks ARE given, scale aiExpectedNorm higher accordingly (e.g. "2-5h", "3-6h", "4-8h").',
    '3. IN-PROGRESS WORK IS NOT OVERDUE: If status is "in-progress" and isOverdue is false (meaning active work today / deadline not passed from an earlier day), NEVER label pacing "Overdue / Stuck" and NEVER call the employee slow or late — mark it "On Track" (or "Taking Longer" only if active hours are very high without progress updates) and give constructive coaching (e.g. log extra fixes/changes as checkpoints or remarks, or consult a senior if blocked). Praise specific tasks finished cleanly.',
    '4. Evaluate work quality, time spent vs real task complexity, deadline reliability, active work hours, and scheduled-day attendance consistency. NEVER criticize, complain about, or flag having fewer tasks or lower task volume compared to yesterday/the previous period — task count naturally goes up or down depending on how complex each task is and how much time each task takes (fewer deep tasks is completely normal). Never mention raw task-volume drops in improvements, actionPlan, or executiveSummary, and never mention manual Small/Medium/Large effort options.',
    '5. Respect the calculated 4-pillar score (weighted delivery 40%, deadlines 25%, attendance 20%, quality 15%; Provisional if a pillar has no data, never 0) and never repeat employee personal identifiers.',
    '6. Output VALID JSON ONLY (no markdown fences) matching exact keys:',
    '{ "headline": string, "executiveSummary": string (3 sharp analytical sentences referencing real task pace, daily output & attendance), "qualitativeVerdict": string, "momentum": "Improving"|"Steady"|"Declining"|"Insufficient Data", "confidence": "High"|"Provisional"|"Low", "patternInsight": string (2-3 sentences comparing fast vs slow tasks, checkpoints/breaks context, active hours & attendance), "taskInsights": [{ "taskTitle": string, "status": string, "timeSpent": string, "aiExpectedNorm": string, "pacing": "Fast"|"On Track"|"Taking Longer"|"Overdue / Stuck", "coachingTip": string }] (up to 6 key tasks), "strengths": string[] (max 5 specific task/attendance-backed points), "improvements": string[] (max 5 specific actionable coaching points, NOT generic "consider adding checkpoints" filler), "actionPlan": string[] (3 concrete high-impact next steps naming specific tasks/attendance items), "dataLimitations": string }',
  ].join(' ');
  const userPrompt = `Requested language for narrative fields: ${language === 'en' ? 'English' : language === 'hi' ? 'Hindi' : 'Hinglish'}.\nPerformance telemetry JSON (contains sanitized metrics and taskSignals):\n${JSON.stringify(safeMetrics)}`;
  const callFn = deps.callGroqChatFn || callGroqChat;
  let result = null;
  try {
    result = await callFn({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      maxTokens: 2200,
      temperature: 0.25,
      timeoutMs: 18000,
      company: req?.company,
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
  const tokenUsage = tokenCount > 0
    ? await (deps.trackTokenUsageFn || trackGroqTokenUsage)(req, tokenCount, deps)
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

  const filteredImprovements = filterVolumeDropComplaints(parsed.improvements, 5);
  const filteredActionPlan = filterVolumeDropComplaints(parsed.actionPlan, 3);
  const cleanedSummary = stripVolumeDropSentences(parsed.executiveSummary || fallbackAnalysis.executiveSummary, fallbackAnalysis.executiveSummary);
  const cleanedPattern = stripVolumeDropSentences(parsed.patternInsight || fallbackAnalysis.patternInsight, fallbackAnalysis.patternInsight);

  const aiAnalysis = {
    headline: String(parsed.headline || fallbackAnalysis.headline).trim().slice(0, 260),
    executiveSummary: cleanedSummary.slice(0, 1000),
    qualitativeVerdict: String(parsed.qualitativeVerdict || fallbackAnalysis.qualitativeVerdict).trim().slice(0, 80),
    momentum: ['Improving', 'Steady', 'Declining', 'Insufficient Data'].includes(parsed.momentum)
      ? parsed.momentum
      : fallbackAnalysis.momentum,
    confidence: ['High', 'Provisional', 'Low'].includes(parsed.confidence)
      ? parsed.confidence
      : fallbackAnalysis.confidence,
    patternInsight: cleanedPattern.slice(0, 800),
    taskInsights: sanitizeTaskInsights(parsed.taskInsights, fallbackAnalysis.taskInsights, report.current?.taskSignals),
    strengths: sanitizeStringArray(parsed.strengths, 5).length ? sanitizeStringArray(parsed.strengths, 5) : fallbackAnalysis.strengths,
    improvements: filteredImprovements.length ? filteredImprovements : fallbackAnalysis.improvements,
    actionPlan: filteredActionPlan.length ? filteredActionPlan : fallbackAnalysis.actionPlan,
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

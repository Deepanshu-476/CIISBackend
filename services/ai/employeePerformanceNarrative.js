const { callGroqChat, trackGroqTokenUsage } = require('./groqCrmHelper');

const sanitizePerformanceReportForModel = (report = {}) => ({
  period: report.period,
  timezone: report.timezone,
  current: report.current,
  previous: report.previous,
  comparison: report.comparison,
  coverage: report.coverage,
  evidence: report.insights,
});

const sanitizeStringArray = (items, max = 5) => (
  Array.isArray(items)
    ? items.map(item => String(item || '').trim()).filter(Boolean).slice(0, max)
    : []
);

const ALLOWED_PACING = new Set(['Fast', 'On Track', 'Taking Longer', 'Overdue / Stuck']);

function sanitizeTaskInsights(items, fallback = []) {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  const cleaned = items
    .filter(item => item && typeof item === 'object' && item.taskTitle)
    .slice(0, 6)
    .map(item => ({
      taskTitle: String(item.taskTitle || '').trim().slice(0, 120),
      status: String(item.status || '').trim().slice(0, 40),
      timeSpent: String(item.timeSpent || 'Not tracked').trim().slice(0, 50),
      aiExpectedNorm: String(item.aiExpectedNorm || 'Standard').trim().slice(0, 50),
      pacing: ALLOWED_PACING.has(item.pacing) ? item.pacing : 'On Track',
      coachingTip: String(item.coachingTip || '').trim().slice(0, 320),
    }))
    .filter(item => item.coachingTip);
  return cleaned.length > 0 ? cleaned : fallback;
}

function buildTaskInsightsFromSignals(taskSignals = []) {
  return (Array.isArray(taskSignals) ? taskSignals : []).slice(0, 6).map(t => {
    const activeH = Number(t.activeTrackedHours || 0);
    const turnaroundH = t.elapsedTurnaroundHours != null ? Number(t.elapsedTurnaroundHours) : null;
    const spentLabel = activeH > 0
      ? `${activeH}h active`
      : (turnaroundH !== null ? `${turnaroundH}h elapsed` : 'Timer not started');
    const normMax = t.complexityBand === 'complex' ? 8 : (t.complexityBand === 'quick' ? 1 : 3);
    const normMin = t.complexityBand === 'complex' ? 3 : (t.complexityBand === 'quick' ? 0.25 : 1);
    const observedHours = activeH > 0 ? activeH : turnaroundH;

    let pacing = 'On Track';
    let coachingTip = 'Steady execution matching task scope.';
    if (t.isOverdue) {
      pacing = 'Overdue / Stuck';
      coachingTip = `Deadline crossed while still ${t.status}. Split pending work into clear checkpoints or escalate any blocker to a senior immediately.`;
    } else if (observedHours !== null && observedHours > normMax * 1.25) {
      pacing = 'Taking Longer';
      coachingTip = `${spentLabel} spent vs typical ${t.expectedHoursRange} norm for this scope. If extra work was added, log it as checkpoints or a new task so delivery score stays fair, or ask a senior for help if stuck.`;
    } else if (t.status === 'completed' && t.metDeadline && observedHours !== null && observedHours <= normMin) {
      pacing = 'Fast';
      coachingTip = `Completed cleanly in ${spentLabel} before deadline — strong turnaround speed for this scope.`;
    } else if (t.status === 'completed' && t.metDeadline) {
      pacing = 'On Track';
      coachingTip = `Delivered on time (${spentLabel}) within expected scope.`;
    } else if (t.status === 'in-progress') {
      coachingTip = `Currently in progress (${spentLabel}, typical ${t.expectedHoursRange}). Keep checkpoints updated to track scope cleanly.`;
    }

    return {
      taskTitle: t.title,
      status: t.status,
      timeSpent: spentLabel,
      aiExpectedNorm: t.expectedHoursRange || '1-3h',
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
  } else if (comparison.completedInPeriod !== null && comparison.completedInPeriod !== undefined && current.tasksInScope > 0) {
    momentum = comparison.completedInPeriod > 0 ? 'Improving' : (comparison.completedInPeriod < 0 ? 'Declining' : 'Steady');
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
  const improvements = sanitizeStringArray((insights.improvements || []).map(p => p.evidence), 5);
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
    return null;
  }
}

async function explainEmployeePerformance({ report, req, language = 'hinglish', deps = {} }) {
  const safeMetrics = sanitizePerformanceReportForModel(report);
  const fallbackAnalysis = buildDeterministicAiAnalysis(report);
  const systemPrompt = [
    'You are an expert senior Engineering/Operations Manager & AI Performance Coach.',
    'Analyze the employee performance using: (a) each task in current.taskSignals (its actual title, description, checkpoints, priority, status, activeTrackedHours, and elapsedTurnaroundHours), (b) full-day/period task output & deadline adherence, (c) scheduled-day attendance (present=100%, late=70%, halfDay=50%, absent=0%; holidays/leaves/weekly offs excluded), and (d) optional manager quality reviews.',
    'YOUR CORE JOB — THINK WITH FULL INTELLIGENCE, DO NOT GIVE GENERIC FILLER:',
    '1. Look at each important task title + description and realistically estimate how long that kind of task normally takes (e.g. a small bug fix or UI tweak ~1-2h, full multi-step integration ~4-8h). Compare that normal time vs actual time spent (activeTrackedHours if > 0, otherwise elapsedTurnaroundHours for open/completed tasks).',
    '2. Praise specific tasks finished quickly/early cleanly (naming the exact taskTitle).',
    '3. Whenever any task is taking longer than expected OR stuck in-progress/overdue, give SPECIFIC, TOP-NOTCH coaching: e.g. state how much time it is taking vs what such work normally takes, advise adding extra unplanned scope into checkpoints or splitting into a new task so performance metrics stay fair, and advise taking a quick push/help from a senior if stuck on an issue.',
    '4. Connect full-day delivery volume and attendance consistency directly into your assessment. Never mention manual Small/Medium/Large effort options.',
    '5. Respect the calculated 4-pillar score (weighted delivery 40%, deadlines 25%, attendance 20%, quality 15%; Provisional if a pillar has no data, never 0) and never repeat employee personal identifiers.',
    '6. Output VALID JSON ONLY (no markdown fences) matching exact keys:',
    '{ "headline": string, "executiveSummary": string (3 sharp analytical sentences referencing real task pace, daily output & attendance), "qualitativeVerdict": string, "momentum": "Improving"|"Steady"|"Declining"|"Insufficient Data", "confidence": "High"|"Provisional"|"Low", "patternInsight": string (2-3 sentences comparing fast vs slow tasks, checkpoints usage, active hours & attendance), "taskInsights": [{ "taskTitle": string, "status": string, "timeSpent": string, "aiExpectedNorm": string, "pacing": "Fast"|"On Track"|"Taking Longer"|"Overdue / Stuck", "coachingTip": string }] (up to 6 key tasks), "strengths": string[] (max 5 specific task/attendance-backed points), "improvements": string[] (max 5 specific actionable coaching points, NOT generic "consider adding checkpoints" filler), "actionPlan": string[] (3 concrete high-impact next steps naming specific tasks/attendance items), "dataLimitations": string }',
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
      maxTokens: 1200,
      temperature: 0.25,
      timeoutMs: 16000,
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
    const textNarrative = rawContent.slice(0, 1400) || fallbackAnalysis.executiveSummary;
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

  const aiAnalysis = {
    headline: String(parsed.headline || fallbackAnalysis.headline).trim().slice(0, 260),
    executiveSummary: String(parsed.executiveSummary || fallbackAnalysis.executiveSummary).trim().slice(0, 1000),
    qualitativeVerdict: String(parsed.qualitativeVerdict || fallbackAnalysis.qualitativeVerdict).trim().slice(0, 80),
    momentum: ['Improving', 'Steady', 'Declining', 'Insufficient Data'].includes(parsed.momentum)
      ? parsed.momentum
      : fallbackAnalysis.momentum,
    confidence: ['High', 'Provisional', 'Low'].includes(parsed.confidence)
      ? parsed.confidence
      : fallbackAnalysis.confidence,
    patternInsight: String(parsed.patternInsight || fallbackAnalysis.patternInsight).trim().slice(0, 800),
    taskInsights: sanitizeTaskInsights(parsed.taskInsights, fallbackAnalysis.taskInsights),
    strengths: sanitizeStringArray(parsed.strengths, 5).length ? sanitizeStringArray(parsed.strengths, 5) : fallbackAnalysis.strengths,
    improvements: sanitizeStringArray(parsed.improvements, 5).length ? sanitizeStringArray(parsed.improvements, 5) : fallbackAnalysis.improvements,
    actionPlan: sanitizeStringArray(parsed.actionPlan, 3).length ? sanitizeStringArray(parsed.actionPlan, 3) : fallbackAnalysis.actionPlan,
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
};

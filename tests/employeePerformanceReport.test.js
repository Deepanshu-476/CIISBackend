const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getPerformanceWindows,
  summarizeTaskWindow,
  buildPerformanceScore,
  buildEvidenceInsights,
  getRoleFlags,
  computePeerBenchmarksFromRows,
} = require('../services/employeePerformanceReport');
const {
  sanitizePerformanceReportForModel,
  explainEmployeePerformance,
  buildDeterministicAiAnalysis,
  parseStructuredAiJson,
} = require('../services/ai/employeePerformanceNarrative');
const { estimateTaskEffort } = require('../HR-CDS/utils/taskEffort');

test('performance windows are IST date based and compare equal periods', () => {
  const now = new Date('2026-12-02T08:30:00.000Z'); // 14:00 IST
  const week = getPerformanceWindows('week', now);
  assert.deepEqual(week.current, { from: '2026-11-30', to: '2026-12-02' });
  assert.deepEqual(week.previous, { from: '2026-11-23', to: '2026-11-25' });

  const custom = getPerformanceWindows('custom', now, { fromDate: '2026-11-28', toDate: '2026-11-30' });
  assert.deepEqual(custom.previous, { from: '2026-11-25', to: '2026-11-27' });
  assert.throws(() => getPerformanceWindows('custom', now, { fromDate: '2026-12-03', toDate: '2026-12-01' }));
});

test('task summary counts period completions, deadline evidence, and elapsed turnaround', () => {
  const window = { from: '2026-12-01', to: '2026-12-02' };
  const summary = summarizeTaskWindow([
    {
      status: 'completed', createdAt: '2026-12-01T04:00:00Z', completedAt: '2026-12-01T06:00:00Z',
      dueDate: '2026-12-01', source: 'project',
    },
    {
      status: 'in-progress', createdAt: '2026-12-02T04:00:00Z', dueDate: '2026-12-02', source: 'client',
    },
  ], { trackedTaskSeconds: 1800, trackedTaskLabel: '30m' }, window);

  assert.equal(summary.tasksInScope, 2);
  assert.equal(summary.completedInPeriod, 1);
  assert.equal(summary.onTimeRate, 100);
  assert.equal(summary.averageTurnaroundHours, 2);
  assert.equal(summary.turnaroundSampleCount, 1);
  assert.equal(summary.taskTypes.project, 1);
  assert.equal(summary.taskTypes.client, 1);
  assert.equal(summary.trackedWorkSeconds, 1800);
});

test('evidence insights stay within observed metrics and role flags prevent owner cross-company scope', () => {
  const current = {
    completedInPeriod: 0, onTimeRate: null, completedWithDeadline: 0, onTimeCompleted: 0,
    overdueAtPeriodEnd: 0, turnaroundSampleCount: 0,
  };
  const report = {
    current, previous: { completedInPeriod: 0, turnaroundSampleCount: 0 },
    comparison: { completedInPeriod: 0, completionRatePoints: 0, averageTurnaroundHours: null },
  };
  assert.equal(buildEvidenceInsights(report).positives.length, 0);
  assert.ok(buildEvidenceInsights(report).note);
  assert.deepEqual(getRoleFlags({ jobRole: 'super_admin', companyCode: 'C1' }), { isSuperAdmin: false, canViewTeam: true });
  assert.equal(getRoleFlags({ companyRole: 'employee', jobRole: 'Manager' }).canViewTeam, true);
  assert.equal(getRoleFlags({ superAdmin: true }).isSuperAdmin, true);
});

test('LLM input excludes personal employee identity while keeping taskSignals for AI analysis', () => {
  const safe = sanitizePerformanceReportForModel({
    period: 'week',
    employee: { id: 'private-id', name: 'Private Person' },
    current: {
      completedInPeriod: 2,
      taskSignals: [{ title: 'Fix login bug', status: 'in-progress', activeTrackedHours: 4 }],
    },
    previous: { completedInPeriod: 1 },
    comparison: { completedInPeriod: 1 },
    coverage: { sufficientForNarrative: true },
    insights: { positives: [], improvements: [] },
  });
  assert.equal(JSON.stringify(safe).includes('Private Person'), false);
  assert.equal(JSON.stringify(safe).includes('private-id'), false);
  assert.equal(safe.current.taskSignals[0].title, 'Fix login bug');
  assert.equal(safe.current.taskSignals[0].activeTrackedHours, 4);
});

test('AI-weighted complexity, taskSignals timing, quality reviews, and provisional score normalization work without manual S/M/L', () => {
  const window = { from: '2026-12-01', to: '2026-12-07' };
  const summary = summarizeTaskWindow([
    {
      title: 'Database schema migration and API integration architecture',
      description: 'Full overhaul across reporting and task endpoints',
      checkpoints: [{ title: '1', completed: true }, { title: '2', completed: true }, { title: '3', completed: true }, { title: '4', completed: true }, { title: '5', completed: true }],
      status: 'completed',
      priority: 'high',
      workTime: { seconds: 10800 }, // 3h active tracked
      createdAt: '2026-12-01T04:00:00Z',
      completedAt: '2026-12-01T08:00:00Z',
      dueDate: '2026-12-03',
      qualityReviews: [{ outcome: 'pass', reviewedAt: '2026-12-01T09:00:00Z' }],
    },
    {
      title: 'Quick call with client to verify OTP',
      description: 'Short follow up',
      status: 'completed',
      priority: 'low',
      workTime: { seconds: 1800 }, // 0.5h
      createdAt: '2026-12-02T04:00:00Z',
      completionDate: '2026-12-05T06:00:00Z',
      dueDate: '2026-12-02',
      qualityReviews: [{ outcome: 'needs-rework', reviewedAt: '2026-12-05T07:00:00Z' }],
    },
    {
      title: 'Fix payment webhook bug',
      description: 'Investigate timeout in webhook callback',
      status: 'in-progress',
      workTime: { seconds: 14400 }, // 4h active on a standard bug
      createdAt: '2026-12-02T04:00:00Z',
      dueDate: '2026-12-04',
    },
  ], { trackedTaskSeconds: 27000, trackedTaskLabel: '7h 30m' }, window);

  assert.equal(summary.effort.dueTasks, 3);
  assert.equal(summary.effort.dueEffortPoints, 6); // 3 (complex) + 1 (quick) + 2 (standard)
  assert.equal(summary.effort.completedDueEffortPoints, 4); // 3 + 1
  assert.equal(summary.sameDayCompletedCount, 1);
  assert.equal(summary.effort.bySize.complex.completedPoints, 3);
  assert.equal(summary.effort.bySize.quick.completedInPeriod, 1);
  assert.ok(Array.isArray(summary.taskSignals) && summary.taskSignals.length === 3);
  assert.equal(summary.taskSignals[0].title, 'Fix payment webhook bug'); // highest activeTrackedMinutes first
  assert.equal(summary.taskSignals[0].activeTrackedHours, 4);
  assert.equal(summary.quality.reviewSamples, 2);
  assert.equal(summary.quality.passRate, 50);

  const fullAttendance = { scheduledDays: 5, observedDays: 5, present: 4, late: 1, halfDay: 0, absent: 0, score: 94, excluded: { approvedLeaveDays: 1, holidays: 1, weeklyOffs: 2 } };
  const measured = buildPerformanceScore(summary, fullAttendance);
  assert.equal(measured.provisional, false);
  assert.equal(measured.label, 'Measured');
  assert.equal(measured.availableWeight, 100);

  const noQualitySummary = { ...summary, quality: { reviewSamples: 0, passes: 0, needsRework: 0 } };
  const provisional = buildPerformanceScore(noQualitySummary, fullAttendance);
  assert.equal(provisional.provisional, true);
  assert.equal(provisional.label, 'Provisional');
  assert.equal(provisional.availableWeight, 85);
});

test('internal complexity estimation categorizes quick vs complex tasks automatically', () => {
  const quick = estimateTaskEffort({ title: 'Quick call with client to verify OTP', priority: 'low' });
  assert.equal(quick.effortSize, 'small');

  const complex = estimateTaskEffort({
    title: 'Database schema migration and API integration architecture',
    description: 'Full overhaul across tasks and reporting modules with end-to-end validation checks.',
    checkpoints: [{ title: '1' }, { title: '2' }, { title: '3' }, { title: '4' }, { title: '5' }],
    priority: 'high',
  });
  assert.equal(complex.effortSize, 'large');
});

test('AI performance explanation produces task-level pacing insights and coaching fallback when Groq fails', async () => {
  const sampleReport = {
    period: 'today',
    timezone: 'Asia/Kolkata',
    employee: { id: 'emp1', name: 'Secret Employee' },
    current: {
      tasksInScope: 2,
      completedInPeriod: 1,
      sameDayCompletedCount: 1,
      onTimeRate: 100,
      onTimeCompleted: 1,
      completedWithDeadline: 1,
      trackedWorkHours: 4.5,
      trackedWorkLabel: '4h 30m',
      effort: { dueTasks: 2, dueEffortPoints: 3, completedDueEffortPoints: 1 },
      taskSignals: [
        {
          title: 'Fixing bugs in performance report',
          description: 'Fix UI bug in performance card',
          status: 'in-progress',
          activeTrackedHours: 4,
          elapsedTurnaroundHours: 4.5,
          complexityBand: 'standard',
          expectedHoursRange: '1-3h',
          isOverdue: false,
        },
        {
          title: 'Adding keywords page',
          description: 'Add keyword list page',
          status: 'completed',
          activeTrackedHours: 0.5,
          elapsedTurnaroundHours: 1,
          metDeadline: true,
          complexityBand: 'standard',
          expectedHoursRange: '1-3h',
          isOverdue: false,
        },
      ],
      attendance: { scheduledDays: 1, present: 1, late: 0, halfDay: 0, absent: 0, score: 100, excluded: { approvedLeaveDays: 0, holidays: 0, weeklyOffs: 0 } },
      quality: { reviewSamples: 0, passes: 0, needsRework: 0, passRate: null },
      score: { value: 78, label: 'Provisional', provisional: true, availableWeight: 85, pillars: [] },
    },
    previous: { completedInPeriod: 1, score: { value: 75 } },
    comparison: { scorePoints: 3, completedInPeriod: 0 },
    coverage: { sufficientForNarrative: true },
    insights: { positives: [{ evidence: 'Completed 1 deadline on time.' }], improvements: [] },
  };

  let sentPrompt = '';
  const live = await explainEmployeePerformance({
    report: sampleReport,
    language: 'hinglish',
    deps: {
      callGroqChatFn: async ({ messages }) => {
        sentPrompt = JSON.stringify(messages);
        return {
          model: 'test-model',
          usage: { total_tokens: 180 },
          content: JSON.stringify({
            headline: 'Fast finish on Adding keywords page; bug-fix task needs split or senior push.',
            executiveSummary: 'Aapne Adding keywords page fast complete kiya, lekin bug-fix par 4h lag rahe hain.',
            qualitativeVerdict: 'Good Pace With One Bottleneck',
            momentum: 'Improving',
            confidence: 'Provisional',
            patternInsight: 'Normal bug fix 1-3h mein ho jaata hai; 4h active hone par extra scope checkpoints mein daalein.',
            taskInsights: [
              {
                taskTitle: 'Fixing bugs in performance report',
                status: 'in-progress',
                timeSpent: '4h active',
                aiExpectedNorm: '1-2h',
                pacing: 'Taking Longer',
                coachingTip: 'Extra features add kar rahe hain toh checkpoints mein mention karein ya senior se push lein.',
              },
            ],
            strengths: ['Adding keywords page 0.5h active work mein due time se pehle done.'],
            improvements: ['Fixing bugs in performance report par 4h se kaam chal raha hai; blocker senior se solve karein.'],
            actionPlan: ['Extra additions ko new task ya checkpoints mein track karein.'],
            dataLimitations: 'No manager review yet; Quality pillar excluded as Provisional.',
          }),
        };
      },
      trackTokenUsageFn: async () => null,
    },
  });

  assert.equal(sentPrompt.includes('Secret Employee'), false);
  assert.equal(live.narrativeAvailable, true);
  assert.equal(live.aiAnalysis.taskInsights[0].pacing, 'Taking Longer');
  assert.ok(live.aiAnalysis.taskInsights[0].coachingTip.includes('senior'));

  const fallback = await explainEmployeePerformance({
    report: sampleReport,
    language: 'hinglish',
    deps: {
      callGroqChatFn: async () => { throw new Error('Rate limited'); },
    },
  });
  assert.equal(fallback.narrativeAvailable, false);
  assert.equal(fallback.aiAnalysis.taskInsights.length, 2);
  assert.equal(fallback.aiAnalysis.taskInsights[0].pacing, 'Taking Longer');
  assert.ok(fallback.aiAnalysis.taskInsights[0].coachingTip.includes('checkpoints'));
  assert.ok(buildDeterministicAiAnalysis(sampleReport).headline.includes('78/100'));
});

test('truncated or malformed JSON narrative recovers complete fields and never leaks raw JSON into UI text', async () => {
  const truncatedJson = `{
    "headline": "Solid Delivery Pace with One Overdue Client Task",
    "executiveSummary": "Aaj 5 tasks complete hue aur attendance 100% rahi. Ek client task overdue hai.",
    "qualitativeVerdict": "Solid & Consistent Delivery",
    "momentum": "Declining",
    "confidence": "Provisional",
    "patternInsight": "Fast tasks like CIIS finished cleanly.",
    "taskInsights": [
      {
        "taskTitle": "CIIS",
        "status": "completed",
        "timeSpent": "1.48h active",
        "aiExpectedNorm": "3-8h",
        "pacing": "Fast",
        "coachingTip": "Strong turnaround."
      },
      { "taskTitle": "Cut off mid way"`;

  const parsed = parseStructuredAiJson(truncatedJson);
  assert.ok(parsed);
  assert.equal(parsed.headline, 'Solid Delivery Pace with One Overdue Client Task');
  assert.equal(parsed.momentum, 'Declining');
  assert.equal(parsed.taskInsights.length, 1);
  assert.equal(parsed.taskInsights[0].taskTitle, 'CIIS');

  const unrecoverableJson = '{ "brokenOnlyKey": "incomplete';
  const safeRes = await explainEmployeePerformance({
    report: {
      period: 'today',
      timezone: 'Asia/Kolkata',
      current: { tasksInScope: 1, completedInPeriod: 1, score: { value: 90, label: 'Measured', provisional: false, availableWeight: 100, pillars: [] }, taskSignals: [], attendance: { scheduledDays: 1, present: 1, late: 0, halfDay: 0, absent: 0, score: 100 }, quality: {} },
      previous: {},
      comparison: {},
      coverage: { sufficientForNarrative: true },
      insights: { positives: [], improvements: [] },
    },
    language: 'hinglish',
    deps: {
      callGroqChatFn: async () => ({ model: 'qwen/qwen3.8-27b', usage: { total_tokens: 50 }, content: unrecoverableJson }),
      trackTokenUsageFn: async () => null,
    },
  });

  assert.equal(/^[\[{]/.test(safeRes.narrative), false);
  assert.equal(/^[\[{]/.test(safeRes.aiAnalysis.executiveSummary), false);
});

test('fewer tasks than previous period is never flagged as a weakness or improvement item', async () => {
  const reportWithFewerTasks = {
    period: 'today',
    timezone: 'Asia/Kolkata',
    current: {
      tasksInScope: 6,
      completedInPeriod: 5,
      onTimeRate: 100,
      onTimeCompleted: 5,
      completedWithDeadline: 5,
      overdueAtPeriodEnd: 0,
      turnaroundSampleCount: 5,
      trackedWorkHours: 5.6,
      trackedWorkLabel: '5h 36m',
      effort: { dueTasks: 6, dueEffortPoints: 8, completedDueEffortPoints: 7 },
      taskSignals: [],
      attendance: { scheduledDays: 1, present: 1, late: 0, halfDay: 0, absent: 0, score: 100, excluded: { approvedLeaveDays: 0, holidays: 0, weeklyOffs: 0 } },
      quality: { reviewSamples: 0, passes: 0, needsRework: 0, passRate: null },
      score: { value: 94, label: 'Provisional', provisional: true, availableWeight: 85, pillars: [] },
    },
    previous: { completedInPeriod: 15, turnaroundSampleCount: 15, score: { value: 100 } },
    comparison: {
      completedInPeriod: -10,
      completionRatePoints: -17,
      averageTurnaroundHours: 0.6,
      scorePoints: null,
      attendancePoints: 0,
    },
    coverage: { sufficientForNarrative: true },
  };
  const evidence = buildEvidenceInsights(reportWithFewerTasks);
  assert.equal(evidence.improvements.some(item => item.key === 'fewer_completed'), false);

  reportWithFewerTasks.insights = evidence;
  let capturedSystemPrompt = '';
  const res = await explainEmployeePerformance({
    report: reportWithFewerTasks,
    language: 'hinglish',
    deps: {
      callGroqChatFn: async ({ messages }) => {
        capturedSystemPrompt = messages[0].content;
        return {
          model: 'qwen/qwen3.8-27b',
          usage: { total_tokens: 140 },
          content: JSON.stringify({
            headline: 'Strong on-time completion on complex tasks',
            executiveSummary: 'Aaj 5 out of 5 deadlines time par meet hue. Task volume previous day se kam hai.',
            qualitativeVerdict: 'Solid & Consistent Delivery',
            momentum: 'Steady',
            confidence: 'Provisional',
            patternInsight: 'Deep tasks cleanly complete hue.',
            taskInsights: [],
            strengths: ['5 out of 5 completed tasks on-time hue.', 'TAJ MAHAL ko 24 min mein resolve kiya, jo expected 1-3h se kaafi kam hai.'],
            improvements: [
              'Task volume pichle din se 10 kam hai. Aaj ka focus sirf 6 tasks par tha, jo pichle din ke 15 se kam hai.',
              "'EXPORT ALL NUMBERS FROM CDS LEADS' mein time expected se zyada laga.",
            ],
            actionPlan: ['Daily task volume badha kar pichle din jitne 15 tasks banayein.', 'Complex subtasks checkpoints mein split karein.'],
            dataLimitations: 'Quality pillar Provisional.',
          }),
        };
      },
      trackTokenUsageFn: async () => null,
    },
  });

  assert.match(capturedSystemPrompt, /NEVER criticize.*fewer tasks/i);
  assert.equal(res.aiAnalysis.improvements.some(item => /task volume|pichle din ke 15 se kam/i.test(item)), false);
  assert.equal(res.aiAnalysis.improvements.length, 1);
  assert.match(res.aiAnalysis.improvements[0], /EXPORT ALL NUMBERS/);
  assert.equal(/Task volume previous day se kam hai/i.test(res.aiAnalysis.executiveSummary), false);
  assert.equal(res.aiAnalysis.strengths.length, 2);
  assert.equal(res.aiAnalysis.actionPlan.length, 1);
});

test('lunch/tea/auto breaks are subtracted from task time and active non-overdue dev tasks stay On Track', async () => {
  const { breakIntervals, subtractBreakIntervals } = require('../HR-CDS/utils/taskBreaks');
  const start = new Date('2026-12-03T12:00:00.000+05:30');
  const end = new Date('2026-12-03T15:00:00.000+05:30'); // 3 hours span
  const breaks = breakIntervals([
    {
      user: 'emp1',
      isClockedIn: true,
      breaks: [
        { _id: 'b1', reason: 'Lunch', start: new Date('2026-12-03T13:00:00.000+05:30'), end: new Date('2026-12-03T13:45:00.000+05:30') },
      ],
      autoBreaks: [
        { label: 'Lunch', start: new Date('2026-12-03T13:00:00.000+05:30'), end: new Date('2026-12-03T13:30:00.000+05:30') }, // overlaps manual -> ignored
        { label: 'Tea', start: new Date('2026-12-03T14:30:00.000+05:30'), end: new Date('2026-12-03T14:45:00.000+05:30') }, // auto tea deducted
      ],
    },
  ], end);
  const netIntervals = subtractBreakIntervals([{ start, end }], breaks);
  const netMinutes = Math.round(netIntervals.reduce((sum, span) => sum + (span.end - span.start), 0) / 60000);
  // 180 min total - 45 min Lunch - 15 min Tea = 120 min net active work
  assert.equal(netMinutes, 120);

  // Brief-description dev/export task should NOT be downgraded to small (0.25-1h) nor auto-inflated to large (3-8h)
  const sparseExport = estimateTaskEffort({ title: 'Export all numbers from CDS leads', description: 'CSV export' });
  assert.notEqual(sparseExport.effortSize, 'small');
  const briefPerfFix = estimateTaskEffort({ title: 'Fixing ui of performance section', description: 'AI UI updates' });
  assert.equal(briefPerfFix.effortSize, 'medium');

  // Same-day in-progress task with date-only deadline today MUST NOT be marked overdue, and sanitized prompt drops fixed expectedHoursRange anchors
  const summary = summarizeTaskWindow([
    {
      title: 'Fixing ui of performance section',
      description: 'AI UI updates',
      status: 'in-progress',
      dueDate: '2026-12-03',
      createdAt: '2026-12-03T10:00:00+05:30',
      workTime: { seconds: 1476, breakDeductedSeconds: 0, breakDeductedMinutes: 0 },
    },
    {
      title: 'Doing testing of live ciis ai',
      description: 'Live smoke test',
      status: 'completed',
      dueDate: '2026-12-03',
      createdAt: '2026-12-03T10:00:00+05:30',
      completedAt: '2026-12-03T10:30:00+05:30',
      workTime: { seconds: 1728, breakDeductedSeconds: 0, breakDeductedMinutes: 0 },
    },
    {
      title: 'AI Performance Report UI & Testing',
      description: 'Iterative changes and bug fixes',
      status: 'in-progress',
      createdAt: '2026-12-03T10:00:00+05:30',
      workTime: { seconds: 10800, breakDeductedSeconds: 2700, breakDeductedMinutes: 45 },
      checkpoints: [{ title: 'UI fixes', completed: true }, { title: 'Break deduction', completed: false }],
      remarks: [{ text: 'Updated chart and bullet styles after testing' }],
    },
    {
      title: 'Unclocked open task waiting on active session',
      description: 'Ongoing feature checks',
      status: 'in-progress',
      createdAt: '2026-12-02T10:00:00+05:30',
      workTime: { seconds: 0, breakDeductedSeconds: 0, breakDeductedMinutes: 0 },
    },
  ], { trackedTaskSeconds: 14004, trackedTaskLabel: '3h 53m' }, { from: '2026-12-03', to: '2026-12-03' }, new Date('2026-12-03T17:50:00+05:30'));

  assert.equal(summary.overdueAtPeriodEnd, 0);
  assert.equal(summary.taskSignals.find(t => t.title === 'Fixing ui of performance section').isOverdue, false);
  const modelSafe = sanitizePerformanceReportForModel({ current: summary });
  assert.equal(modelSafe.current.taskSignals[0].expectedHoursRange, undefined);

  const analysis = buildDeterministicAiAnalysis({ current: { ...summary, attendance: { totalBreakMinutes: 45, score: 100 }, score: { value: 90, label: 'Provisional', availableWeight: 85, pillars: [] } } });
  const uiFixInsight = analysis.taskInsights.find(t => t.taskTitle === 'Fixing ui of performance section');
  const liveTestInsight = analysis.taskInsights.find(t => t.taskTitle === 'Doing testing of live ciis ai');
  const breakTaskInsight = analysis.taskInsights.find(t => t.taskTitle === 'AI Performance Report UI & Testing');
  assert.equal(uiFixInsight.pacing, 'On Track');
  assert.equal(uiFixInsight.aiExpectedNorm, '1-2h');
  assert.equal(liveTestInsight.aiExpectedNorm, '30m-1h');
  assert.equal(breakTaskInsight.pacing, 'On Track');
  assert.match(breakTaskInsight.timeSpent, /45m break excluded/);
  assert.equal(analysis.taskInsights.find(t => t.taskTitle === 'Unclocked open task waiting on active session').pacing, 'On Track');

  // Even if LLM mistakenly flags a non-overdue in-progress task as "Overdue / Stuck", sanitizeTaskInsights normalizes it to "On Track"
  const liveFixed = await explainEmployeePerformance({
    report: {
      period: 'today',
      timezone: 'Asia/Kolkata',
      current: { ...summary, attendance: { score: 100, totalBreakMinutes: 45 }, score: { value: 90, label: 'Provisional', provisional: true, availableWeight: 85, pillars: [] } },
      previous: {},
      comparison: {},
      coverage: { sufficientForNarrative: true },
      insights: { positives: [], improvements: [] },
    },
    language: 'hinglish',
    deps: {
      callGroqChatFn: async () => ({
        model: 'test-model',
        usage: { total_tokens: 120 },
        content: JSON.stringify({
          headline: 'Steady ongoing progress',
          executiveSummary: 'Work is progressing cleanly.',
          qualitativeVerdict: 'Solid Delivery',
          momentum: 'Steady',
          confidence: 'Provisional',
          patternInsight: 'Break times excluded accurately.',
          taskInsights: [
            {
              taskTitle: 'Fixing ui of performance section',
              status: 'in-progress',
              timeSpent: '0.41h active',
              aiExpectedNorm: '1-2h',
              pacing: 'Overdue / Stuck',
              coachingTip: 'Work in progress.',
            },
          ],
          strengths: ['On-time execution'],
          improvements: [],
          actionPlan: ['Continue UI polish'],
          dataLimitations: 'Quality pillar provisional.',
        }),
      }),
      trackTokenUsageFn: async () => null,
    },
  });
  assert.equal(liveFixed.aiAnalysis.taskInsights[0].pacing, 'On Track');
});

test('admin audience mode guides manager using employee name without leaking PII into LLM prompt', async () => {
  const reportForKanika = {
    period: 'today',
    timezone: 'Asia/Kolkata',
    employee: { id: 'emp-kanika', name: 'Kanika' },
    current: {
      tasksInScope: 2,
      completedInPeriod: 1,
      sameDayCompletedCount: 1,
      onTimeRate: 100,
      onTimeCompleted: 1,
      completedWithDeadline: 1,
      trackedWorkHours: 3.5,
      trackedWorkLabel: '3h 30m',
      effort: { dueTasks: 2, dueEffortPoints: 4, completedDueEffortPoints: 2 },
      taskSignals: [
        {
          title: 'ADS',
          description: 'Campaign check',
          status: 'completed',
          activeTrackedHours: 1,
          metDeadline: true,
          isOverdue: false,
          complexityBand: 'standard',
        },
        {
          title: 'Training Video',
          description: 'Video review edits',
          status: 'in-progress',
          activeTrackedHours: 4.5,
          isOverdue: false,
          complexityBand: 'standard',
        },
      ],
      attendance: { scheduledDays: 1, present: 1, late: 0, halfDay: 0, absent: 0, score: 100, totalBreakMinutes: 30, excluded: { approvedLeaveDays: 0, holidays: 0, weeklyOffs: 0 } },
      quality: { reviewSamples: 0, passes: 0, needsRework: 0, passRate: null },
      score: { value: 90, label: 'Provisional', provisional: true, availableWeight: 85, pillars: [] },
    },
    previous: { completedInPeriod: 2, score: { value: 88 } },
    comparison: { scorePoints: 2, completedInPeriod: -1 },
    coverage: { sufficientForNarrative: true },
    insights: { positives: [{ evidence: '100% on-time delivery.' }], improvements: [] },
  };

  let sentToLlm = '';
  const adminRes = await explainEmployeePerformance({
    report: reportForKanika,
    language: 'hinglish',
    audience: 'admin',
    deps: {
      callGroqChatFn: async ({ messages }) => {
        sentToLlm = JSON.stringify(messages);
        return {
          model: 'test-model',
          usage: { total_tokens: 150 },
          content: JSON.stringify({
            headline: '__EMPLOYEE_NAME__ ki aaj ki performance steady aur on-time rahi',
            executiveSummary: '__EMPLOYEE_NAME__ ne ADS fast complete kiya. Training Video mein inko thoda time lag raha hai, aap ek baar check kar lein.',
            qualitativeVerdict: 'Fast ADS Delivery With One Task Needing Admin Check-In Soon',
            momentum: 'Steady',
            confidence: 'Provisional',
            patternInsight: '__EMPLOYEE_NAME__ attendance mein 100% consistent rahi.',
            taskInsights: [
              {
                taskTitle: 'Training Video',
                status: 'in-progress',
                timeSpent: '4.5h active',
                aiExpectedNorm: '1.5-3h',
                pacing: 'Taking Longer',
                coachingTip: '__EMPLOYEE_NAME__ ko is task mein 4.5h lag rahe hain — ek baar check karein ki koi blocker toh nahi hai.',
              },
            ],
            strengths: ['__EMPLOYEE_NAME__ ne 100% attendance aur on-time ADS delivery maintain ki.'],
            improvements: [],
            actionPlan: ['__EMPLOYEE_NAME__ ke sath Training Video par quick check-in karein.'],
            dataLimitations: 'Quality pillar provisional.',
          }),
        };
      },
      trackTokenUsageFn: async () => null,
    },
  });

  assert.equal(sentToLlm.includes('Kanika'), false);
  assert.match(sentToLlm, /__EMPLOYEE_NAME__/);
  assert.match(adminRes.aiAnalysis.headline, /Kanika ki aaj ki performance/);
  assert.match(adminRes.aiAnalysis.executiveSummary, /Kanika ne ADS fast complete kiya/);
  assert.equal(adminRes.aiAnalysis.qualitativeVerdict, 'Fast ADS Delivery With One Task Needing Admin Check-In Soon');
  assert.match(adminRes.aiAnalysis.taskInsights[0].coachingTip, /Kanika ko is task mein/);
  assert.match(adminRes.aiAnalysis.actionPlan[0], /Kanika ke sath Training Video/);

  const deterministicAdmin = buildDeterministicAiAnalysis(reportForKanika, { audience: 'admin' });
  assert.match(deterministicAdmin.headline, /Kanika/);
  assert.match(deterministicAdmin.executiveSummary, /Kanika ne/);
  assert.match(deterministicAdmin.actionPlan[0], /Kanika se/);
});

test('controller serves saved AI performance snapshot without extra LLM calls until refresh=true', async () => {
  const perfController = require('../controllers/employeePerformanceController');
  const store = new Map();
  let explainCalls = 0;
  const fakeSnapshotModel = {
    findOne(filter) {
      const key = JSON.stringify(filter);
      return { lean: async () => store.get(key) || null };
    },
    findOneAndUpdate(filter, update) {
      const key = JSON.stringify(filter);
      const doc = { ...filter, ...update.$set };
      store.set(key, doc);
      return { lean: async () => doc };
    },
  };
  const baseDeps = {
    SnapshotModel: fakeSnapshotModel,
    resolveEmployeeFn: async () => ({
      targetUser: { _id: '507f1f77bcf86cd799439011', name: 'Kanika' },
      companyCode: 'C1',
      flags: { canViewTeam: true },
    }),
    getEmployeePerformanceReportFn: async () => ({
      period: 'today',
      employee: { id: '507f1f77bcf86cd799439011', name: 'Kanika' },
      current: { tasksInScope: 1, completedInPeriod: 1, score: { value: 100 } },
      access: { canViewTeam: true },
    }),
    explainEmployeePerformanceFn: async () => {
      explainCalls += 1;
      return {
        narrative: `Run ${explainCalls}`,
        aiAnalysis: { headline: `Saved Run ${explainCalls}`, executiveSummary: `Kanika summary #${explainCalls}` },
        narrativeAvailable: true,
        model: 'qwen-test',
        tokens: 1420,
      };
    },
  };
  const callController = async (query) => {
    let statusCode = 200;
    let body;
    await perfController.getReport(
      { query: { employeeId: '507f1f77bcf86cd799439011', period: 'today', ...query }, user: { _id: 'admin1', companyCode: 'C1' } },
      { status(code) { statusCode = code; return this; }, json(v) { body = v; return this; } },
      baseDeps
    );
    return { statusCode, body };
  };

  // 1. cacheOnly before generation returns null with 0 LLM calls
  const emptyCache = await callController({ cacheOnly: 'true' });
  assert.equal(emptyCache.body.report, null);
  assert.equal(explainCalls, 0);

  // 2. First AI Analysis runs LLM once and saves snapshot
  const firstGen = await callController({ includeNarrative: 'true', audience: 'admin' });
  assert.equal(explainCalls, 1);
  assert.equal(firstGen.body.report.tokens, 1420);

  // 3. Reopening page later (cacheOnly=true) returns saved snapshot with 0 new LLM calls
  const cachedRead = await callController({ cacheOnly: 'true', audience: 'admin' });
  assert.equal(cachedRead.body.fromCache, true);
  assert.equal(cachedRead.body.report.aiAnalysis.headline, 'Saved Run 1');
  assert.equal(explainCalls, 1);

  // 4. Refreshing later in the day runs fresh LLM call and updates saved snapshot
  const refreshed = await callController({ includeNarrative: 'true', refresh: 'true', audience: 'admin' });
  assert.equal(explainCalls, 2);
  assert.equal(refreshed.body.report.aiAnalysis.headline, 'Saved Run 2');
});

test('live mid-day shift hides full-day hour deltas and prevents misleading partial-day hour comparisons', async () => {
  const liveMidDayReport = {
    period: 'today',
    timezone: 'Asia/Kolkata',
    shiftContext: {
      currentDateIst: '2026-12-04',
      currentTimeIst: '11:39 am',
      isLiveDayInProgress: true,
      clockedInAtIst: '09:30 am',
      elapsedShiftHoursToday: 2.1,
      standardShift: '09:30 AM - 07:00 PM IST',
    },
    employee: { id: 'emp-kanika', name: 'Kanika Rana' },
    current: {
      tasksInScope: 2,
      completedInPeriod: 1,
      sameDayCompletedCount: 1,
      inProgress: 1,
      overdueAtPeriodEnd: 0,
      onTimeRate: 100,
      onTimeCompleted: 1,
      completedWithDeadline: 1,
      trackedWorkHours: 1.8,
      trackedWorkLabel: '1h 48m',
      effort: { dueTasks: 2, dueEffortPoints: 4, completedDueEffortPoints: 2 },
      taskSignals: Array.from({ length: 15 }, (_, i) => ({
        title: `Task ${i + 1}`,
        status: i === 0 ? 'in-progress' : 'completed',
        activeTrackedHours: 0.4,
      })),
      attendance: { scheduledDays: 1, present: 1, late: 0, halfDay: 0, absent: 0, score: 100, totalBreakMinutes: 0 },
      quality: { reviewSamples: 0, passes: 0, needsRework: 0, passRate: null },
      score: { value: 95, label: 'Provisional', provisional: true, availableWeight: 85, pillars: [] },
    },
    previous: {
      completedInPeriod: 14,
      trackedWorkHours: 9.4,
      taskSignals: Array.from({ length: 15 }, (_, i) => ({ title: `Old Task ${i}`, status: 'completed', description: 'Heavy yesterday log' })),
      score: { value: 98 },
    },
    comparison: { scorePoints: -3, trackedWorkHoursDelta: -7.6, onTimeRatePoints: 0, attendancePoints: 0 },
  };

  const compactForModel = sanitizePerformanceReportForModel(liveMidDayReport);
  assert.equal(compactForModel.current.taskSignals.length, 10);
  assert.equal(compactForModel.previous.taskSignals, undefined);
  assert.equal(compactForModel.previous.trackedWorkHours, undefined);
  assert.equal(compactForModel.comparison.trackedWorkHoursDelta, undefined);
  assert.equal(compactForModel.shiftContext.isLiveDayInProgress, true);

  const res = await explainEmployeePerformance({
    report: liveMidDayReport,
    language: 'hinglish',
    audience: 'admin',
    deps: {
      callGroqChatFn: async () => ({
        model: 'qwen-test',
        usage: { total_tokens: 1450 },
        content: JSON.stringify({
          headline: 'Focused but Low Volume',
          executiveSummary: '__EMPLOYEE_NAME__ ne aaj 1.8h mein 1 task complete kiya. Total tracked work hours (1.8h) previous day ke (9.4h) se significantly kam hain.',
          qualitativeVerdict: 'Strong Morning Pace',
          momentum: 'Steady',
          confidence: 'Provisional',
          taskInsights: [],
          strengths: ['100% on-time morning delivery'],
          improvements: [],
          actionPlan: ['Continue steady execution'],
          dataLimitations: 'Quality provisional',
        }),
      }),
      trackTokenUsageFn: async () => null,
    },
  });

  assert.equal(/Low Volume/i.test(res.aiAnalysis.headline), false);
  assert.equal(/9\.4h|significantly kam/i.test(res.aiAnalysis.executiveSummary), false);
  assert.match(res.aiAnalysis.executiveSummary, /Kanika Rana/);
  assert.ok(res.aiAnalysis.voiceSummaryHi.includes('कनिका') || res.aiAnalysis.voiceSummaryHi.includes('Kanika Rana'));
  assert.ok(res.aiAnalysis.voiceSummaryEn.includes('Kanika Rana'));
});

test('admin mode rewrites accidental employee-directed actionPlan sentences into admin guidance', async () => {
  const sampleReport = {
    period: 'today',
    timezone: 'Asia/Kolkata',
    employee: { id: 'emp-kanika', name: 'Kanika Rana' },
    current: {
      tasksInScope: 2,
      completedInPeriod: 1,
      sameDayCompletedCount: 1,
      inProgress: 1,
      overdueAtPeriodEnd: 0,
      onTimeRate: 100,
      onTimeCompleted: 1,
      completedWithDeadline: 1,
      trackedWorkHours: 1.8,
      trackedWorkLabel: '1h 48m',
      taskSignals: [{ title: 'Fixing ui of performance page', status: 'in-progress', activeTrackedHours: 0.4 }],
      attendance: { scheduledDays: 1, present: 1, late: 0, halfDay: 0, absent: 0, score: 100 },
      quality: { reviewSamples: 0, passes: 0, needsRework: 0, passRate: null },
      score: { value: 95, label: 'Provisional', provisional: true, availableWeight: 85, pillars: [] },
    },
    previous: {},
    comparison: {},
  };

  const res = await explainEmployeePerformance({
    report: sampleReport,
    language: 'hinglish',
    audience: 'admin',
    deps: {
      callGroqChatFn: async () => ({
        model: 'qwen-test',
        usage: { total_tokens: 900 },
        content: JSON.stringify({
          headline: '__EMPLOYEE_NAME__ steady morning pace',
          executiveSummary: '__EMPLOYEE_NAME__ ne aaj 1.8h active kaam kiya.',
          voiceSummaryHi: '__EMPLOYEE_NAME__ ने आज अच्छा काम किया है।',
          voiceSummaryEn: '__EMPLOYEE_NAME__ has made steady progress today.',
          qualitativeVerdict: 'Steady Morning Progress',
          momentum: 'Steady',
          confidence: 'Provisional',
          taskInsights: [],
          strengths: ['__EMPLOYEE_NAME__ ne 100% deadline adherence dikhayi.'],
          improvements: ['Task complete karne par focus karein.'],
          actionPlan: [
            "Aaj ke baaki shift mein 'Fixing ui of performance page' task ko complete karne par focus karein.",
            'Agar koi technical blocker hai to abhi inform karein taaki team support de sake.',
          ],
          dataLimitations: 'Quality provisional',
        }),
      }),
      trackTokenUsageFn: async () => null,
    },
  });

  assert.equal(/focus karein|inform karein taaki/i.test(res.aiAnalysis.actionPlan.join(' ')), false);
  assert.match(res.aiAnalysis.actionPlan[0], /Kanika Rana se/);
  assert.match(res.aiAnalysis.actionPlan[1], /Kanika Rana se/);
  assert.equal(/focus karein/i.test(res.aiAnalysis.improvements[0]), false);
  assert.match(res.aiAnalysis.voiceSummaryHi, /Kanika Rana/);
  assert.match(res.aiAnalysis.voiceSummaryEn, /Kanika Rana/);
});

test('deepPatterns and peer benchmarks mask PII via __PEER_k__ and hydrate max 5 strategicRecommendations', async () => {
  const windowSummary = summarizeTaskWindow([
    {
      title: 'Integrate CIIS AI prompt caching',
      description: 'LLM token optimization for employee advisor',
      projectName: 'CIIS Network',
      status: 'completed',
      priority: 'high',
      dueDate: '2026-12-03',
      createdAt: '2026-12-03T10:00:00+05:30',
      completedAt: '2026-12-03T11:30:00+05:30',
      workTime: { seconds: 5400 },
    },
    {
      title: 'Build Groq streaming parser',
      description: 'LLM json handler',
      projectName: 'CIIS Network',
      status: 'completed',
      priority: 'high',
      dueDate: '2026-12-03',
      createdAt: '2026-12-03T12:00:00+05:30',
      completedAt: '2026-12-03T13:00:00+05:30',
      workTime: { seconds: 0 },
    },
    {
      title: 'Fix CSS alignment in dashboard modal',
      description: 'Responsive React drawer layout',
      projectName: 'CIIS Network',
      status: 'overdue',
      priority: 'medium',
      dueDate: '2026-12-02',
      createdAt: '2026-12-02T10:00:00+05:30',
      workTime: { seconds: 1800 },
    },
  ], { trackedTaskSeconds: 7200, trackedTaskLabel: '2h 0m' }, { from: '2026-12-03', to: '2026-12-03' }, new Date('2026-12-03T15:00:00+05:30'));

  assert.equal(windowSummary.workProfile.deepPatterns.bestTheme, 'AI & LLM Integration');
  assert.equal(windowSummary.workProfile.deepPatterns.weakTheme, 'UI & Frontend Development');
  assert.equal(windowSummary.workProfile.deepPatterns.hiddenSignals.unclockedCompletedCount, 1);

  const teamBenchmarks = computePeerBenchmarksFromRows({
    targetUserId: 'emp-secret-99',
    targetDepartment: 'IT_TEAM',
    targetDepartmentName: 'IT_TEAM',
    targetJobRole: 'Full Stack Developer',
    targetJobRoleName: 'Full Stack Developer',
    empBestTheme: 'AI & LLM Integration',
    empWeakTheme: 'UI & Frontend Development',
    peers: [
      { _id: 'peer-1', name: 'Riya Sharma', jobRoleName: 'Full Stack Developer', departmentName: 'IT_TEAM' },
      { _id: 'peer-2', name: 'Aman Verma', jobRoleName: 'Full Stack Developer', departmentName: 'IT_TEAM' },
      // Same department (IT_TEAM) but DIFFERENT job role (Manager / User) -> MUST BE EXCLUDED!
      { _id: 'peer-diff-role', name: 'Kiran Manager', jobRoleName: 'Manager', departmentName: 'IT_TEAM' },
      // Same job role (Full Stack Developer) but DIFFERENT department (Marketing) -> MUST BE EXCLUDED!
      { _id: 'peer-diff-dept', name: 'Pooja Marketing', jobRoleName: 'Full Stack Developer', departmentName: 'Marketing' },
    ],
    tasks: [
      {
        title: 'UI card polish in React dashboard',
        assignedUsers: ['peer-1'],
        overallStatus: 'completed',
        dueDateTime: '2026-12-04T18:00:00Z',
        completionDate: '2026-12-04T14:00:00Z',
      },
      {
        title: 'Fix frontend modal layout css',
        assignedUsers: ['peer-1'],
        overallStatus: 'completed',
        dueDateTime: '2026-12-04T18:00:00Z',
        completionDate: '2026-12-04T15:00:00Z',
      },
      {
        title: 'UI responsive layout fix',
        assignedUsers: ['peer-diff-role', 'peer-diff-dept'],
        overallStatus: 'completed',
        dueDateTime: '2026-12-04T18:00:00Z',
        completionDate: '2026-12-04T11:00:00Z',
      },
      {
        title: 'UI navbar mobile polish',
        assignedUsers: ['peer-diff-role', 'peer-diff-dept'],
        overallStatus: 'completed',
        dueDateTime: '2026-12-04T18:00:00Z',
        completionDate: '2026-12-04T11:30:00Z',
      },
      {
        title: 'Build Groq AI prompt agent',
        assignedUsers: ['peer-2', 'peer-diff-role'],
        overallStatus: 'overdue',
        dueDateTime: '2026-12-02T18:00:00Z',
      },
      {
        title: 'Debug LLM bot parser',
        assignedUsers: ['peer-2', 'peer-diff-dept'],
        overallStatus: 'pending',
        dueDateTime: '2026-12-02T18:00:00Z',
      },
    ],
  });

  assert.equal(teamBenchmarks.sampledPeers, 2);
  assert.equal(teamBenchmarks.peerScopeNote, 'matched_same_dept_and_role');
  assert.equal(teamBenchmarks.weakAreaHelpers.length, 1);
  assert.equal(teamBenchmarks.weakAreaHelpers[0].name, 'Riya Sharma');
  assert.equal(teamBenchmarks.mentorTargets.length, 1);
  assert.equal(teamBenchmarks.mentorTargets[0].name, 'Aman Verma');
  assert.equal(JSON.stringify(teamBenchmarks).includes('Kiran Manager'), false);
  assert.equal(JSON.stringify(teamBenchmarks).includes('Pooja Marketing'), false);

  const report = {
    period: 'today',
    employee: { id: 'emp-secret-99', name: 'Kanika Rana', email: 'kanika@example.com' },
    employeeProfile: { role: 'Full Stack Developer', department: 'IT_TEAM', employeeType: 'Full-Time', experienceType: 'Experienced' },
    workProfile: windowSummary.workProfile,
    teamBenchmarks,
    current: windowSummary,
    previous: {},
    comparison: {},
  };

  const sanitized = sanitizePerformanceReportForModel(report);
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('Kanika Rana'), false);
  assert.equal(serialized.includes('Riya Sharma'), false);
  assert.equal(serialized.includes('Aman Verma'), false);
  assert.equal(serialized.includes('peer-1'), false);
  assert.equal(serialized.includes('__PEER_1__'), true);

  const liveRes = await explainEmployeePerformance({
    report,
    language: 'hinglish',
    audience: 'admin',
    deps: {
      callGroqChatFn: async () => ({
        model: 'qwen-test',
        usage: { total_tokens: 920 },
        content: JSON.stringify({
          headline: '__EMPLOYEE_NAME__ steady AI output',
          executiveSummary: '__EMPLOYEE_NAME__ ne AI integration fast deliver ki.',
          recommendationsVoiceHi: '__EMPLOYEE_NAME__ एआई में मजबूत हैं, यूआई के लिए __PEER_1__ को पेयर करें।',
          recommendationsVoiceEn: 'Pair __PEER_1__ with __EMPLOYEE_NAME__ for UI delivery.',
          qualitativeVerdict: 'Strong AI Execution',
          momentum: 'Steady',
          confidence: 'Provisional',
          taskInsights: [],
          strengths: ['__EMPLOYEE_NAME__ ne 2 AI tasks complete kiye.'],
          improvements: ['UI drawer layout delay hua.'],
          strategicRecommendations: [
            {
              tag: 'Mentor Fit',
              title: 'Assign Mentor for AI Work',
              detail: '__EMPLOYEE_NAME__ ko AI & LLM tasks par __PEER_2__ ki help ke liye mentor banayein.',
              copyText: 'Please help Aman on AI tasks.',
            },
            {
              tag: 'Peer Pairing',
              title: 'Pair Frontend Specialist',
              detail: 'UI bottlenecks ke liye __PEER_1__ ko __EMPLOYEE_NAME__ ke saath pair karein.',
              copyText: 'Riya will pair with you on UI drawer fixes.',
            },
            {
              tag: 'Blind Spot',
              title: 'Shadow Work Unclocked',
              detail: '__EMPLOYEE_NAME__ ka 50% completed work bina timer ke close hua.',
              copyText: 'Please log active time cleanly before closing tasks.',
            },
            {
              tag: 'Growth Resource',
              title: 'UI Responsive Debugging Guides',
              detail: 'Drawer responsive glitches resolve karne ke liye ye technical references share karein.',
              resources: [
                { type: 'youtube', label: 'React CSS Debugging', query: 'React CSS drawer debugging DevTools' },
                { type: 'google', label: 'MDN Flexbox Debugging', query: 'MDN flexbox responsive drawer layout guide' },
              ],
              copyText: 'Drawer fixes ke liye ye links dekhein.',
            },
          ],
          dataLimitations: 'Quality provisional',
        }),
      }),
      trackTokenUsageFn: async () => null,
    },
  });

  assert.equal(liveRes.aiAnalysis.strategicRecommendations.length <= 5, true);
  assert.match(liveRes.aiAnalysis.strategicRecommendations[0].detail, /Aman Verma/);
  assert.match(liveRes.aiAnalysis.strategicRecommendations[1].detail, /Riya Sharma/);
  assert.match(liveRes.aiAnalysis.strategicRecommendations[2].detail, /Kanika Rana/);
  const liveResourceRec = liveRes.aiAnalysis.strategicRecommendations.find(r => Array.isArray(r.resources) && r.resources.length > 0);
  assert.ok(liveResourceRec);
  assert.equal(liveResourceRec.resources.some(res => res.type === 'youtube' && /youtube\.com\/results\?search_query=/.test(res.url)), true);
  assert.equal(liveResourceRec.resources.some(res => res.type === 'google' && /google\.com\/search\?q=/.test(res.url)), true);
  assert.match(liveResourceRec.copyText, /https:\/\/www\.(youtube|google)\.com/);
  assert.match(liveRes.aiAnalysis.recommendationsVoiceHi, /Kanika Rana/);
  assert.match(liveRes.aiAnalysis.recommendationsVoiceHi, /Riya Sharma/);

  const fallbackRes = await explainEmployeePerformance({
    report,
    language: 'hinglish',
    audience: 'admin',
    deps: {
      callGroqChatFn: async () => {
        throw new Error('offline');
      },
    },
  });
  assert.equal(fallbackRes.aiAnalysis.strategicRecommendations.length >= 2, true);
  assert.equal(fallbackRes.aiAnalysis.strategicRecommendations.length <= 5, true);
  assert.match(fallbackRes.aiAnalysis.strategicRecommendations.map(r => r.detail).join(' '), /Riya Sharma/);
  const fbResourceRec = fallbackRes.aiAnalysis.strategicRecommendations.find(r => r.tag === 'Growth Resource');
  assert.ok(fbResourceRec);
  assert.equal(fbResourceRec.resources.some(res => res.type === 'youtube' && /youtube\.com/.test(res.url)), true);
  assert.equal(fbResourceRec.resources.some(res => res.type === 'google' && /google\.com/.test(res.url)), true);
  assert.match(fallbackRes.aiAnalysis.recommendationsVoiceHi, /Kanika Rana/);

  // 100% healthy performer with weakTheme=null MUST return weakAreaHelpers: [] (never force unrelated peer domain!)
  const healthyBenchmarks = computePeerBenchmarksFromRows({
    targetUserId: 'emp-secret-99',
    targetDepartment: 'IT_TEAM',
    targetDepartmentName: 'IT_TEAM',
    targetJobRole: 'Developer',
    targetJobRoleName: 'Developer',
    empBestTheme: 'AI & LLM Integration',
    empWeakTheme: null,
    peers: [{ _id: 'peer-1', name: 'Vansh Gupta', jobRoleName: 'Developer', departmentName: 'IT_TEAM' }],
    tasks: [
      { title: 'QA regression verification', assignedUsers: ['peer-1'], overallStatus: 'completed' },
      { title: 'QA test suite', assignedUsers: ['peer-1'], overallStatus: 'completed' },
      { title: 'Bug fix testing', assignedUsers: ['peer-1'], overallStatus: 'completed' },
      { title: 'Unit test coverage', assignedUsers: ['peer-1'], overallStatus: 'completed' },
    ],
  });
  assert.equal(healthyBenchmarks.weakAreaHelpers.length, 0);

  // Truncated JSON salvage must recover complete strategicRecommendations objects
  const truncatedJson = '{"headline":"Kanika high output","executiveSummary":"Strong AI execution","strategicRecommendations":[{"tag":"Core Mastery","title":"AI Architecture Ownership","detail":"Kanika consistently finishes LLM work on time.","resources":[{"type":"google","label":"LLM Eval","query":"LLM evaluation best practices"}],"copyText":"Share ownership."}], "taskInsights":[{"taskTitle":"Partial cut';
  const salvaged = parseStructuredAiJson(truncatedJson);
  assert.equal(salvaged.strategicRecommendations.length, 1);
  assert.equal(salvaged.strategicRecommendations[0].tag, 'Core Mastery');
  assert.equal(salvaged.strategicRecommendations[0].resources.length, 1);
});

test('callPerformanceLlmChat routes to dedicated Gemini/OpenAI provider and logs under performance_report feature', async () => {
  const { callPerformanceLlmChat } = require('../services/ai/groqCrmHelper');
  const { setCachedPerformanceConfigForTesting } = require('../services/ai/groqKeyManager');
  const { consumeTaskBudget } = require('../middleware/aiTaskBudget');

  setCachedPerformanceConfigForTesting({
    provider: 'gemini',
    apiKey: 'AQ.Ab-dedicated-test-key',
    model: 'gemini-2.5-flash',
  });

  let capturedUrl = '';
  let capturedBody = null;
  let capturedGoogKey = '';
  try {
    const res = await callPerformanceLlmChat({
      messages: [
        { role: 'system', content: 'sys prompt' },
        { role: 'user', content: 'analyze' },
      ],
      axiosPostFn: async (url, body, config) => {
        capturedUrl = url;
        capturedBody = body;
        capturedGoogKey = config?.headers?.['x-goog-api-key'] || '';
        return {
          data: {
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 200, totalTokenCount: 320 },
          },
        };
      },
    });
    assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(capturedGoogKey, 'AQ.Ab-dedicated-test-key');
    assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
    assert.equal(capturedBody.generationConfig.thinkingConfig.thinkingBudget, 512);
    assert.equal(capturedBody.generationConfig.maxOutputTokens >= 4096, true);
    assert.equal(res.provider, 'gemini');
    assert.equal(res.dedicatedKeyUsed, true);
    assert.equal(res.usage.total_tokens, 320);
  } finally {
    setCachedPerformanceConfigForTesting(null);
  }

  let capturedFilter = null;
  const mockReq = {
    user: { _id: 'admin-1', company: 'comp-1' },
    _deps: {
      AiUsage: {
        findOneAndUpdate: async (filter) => {
          capturedFilter = filter;
          return { tokensUsed: 900, count: 1 };
        },
      },
    },
  };
  await consumeTaskBudget(mockReq, 900, { feature: 'performance_report' });
  assert.equal(capturedFilter.feature, 'performance_report');
  assert.notEqual(capturedFilter.feature, 'task_agent');

  // Verify aiPerformanceBudget never returns 429 on cacheOnly or when dedicated Gemini key is active
  const { aiPerformanceBudget } = require('../middleware/aiTaskBudget');
  let nextCalled = 0;
  await aiPerformanceBudget(
    { query: { cacheOnly: 'true', includeNarrative: 'true' } },
    { status: () => { throw new Error('Should not block cacheOnly'); } },
    () => { nextCalled += 1; }
  );
  setCachedPerformanceConfigForTesting({ provider: 'gemini', apiKey: 'AQ.Ab-active', model: 'gemini-2.5-flash' });
  try {
    await aiPerformanceBudget(
      { query: { includeNarrative: 'true', refresh: 'true' } },
      { status: () => { throw new Error('Should not block dedicated key'); } },
      () => { nextCalled += 1; }
    );
  } finally {
    setCachedPerformanceConfigForTesting(null);
  }
  assert.equal(nextCalled, 2);

  // Verify retired Gemini 2.x default IDs automatically promote to Gemini 3.5 Flash
  const { resolvePerformanceModelForProvider } = require('../services/ai/groqKeyManager');
  assert.equal(resolvePerformanceModelForProvider('gemini', 'gemini-2.5-flash'), 'gemini-3.5-flash');
  assert.equal(resolvePerformanceModelForProvider('gemini', 'gemini-2.5-flash-lite'), 'gemini-3.5-flash');
  assert.equal(resolvePerformanceModelForProvider('gemini', 'gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite');
});

test('shift summary compares shift hours, worked hours and completed tasks', async t => {
  const { summarizeAttendanceWindow, buildShiftSummary, shiftLengthMinutes } = require('../services/employeePerformanceReport');
  const User = require('../models/User');
  const Attendance = require('../HR-CDS/models/Attendance');
  const Holiday = require('../HR-CDS/models/Holiday');
  const Leave = require('../HR-CDS/models/Leave');
  const WeekOffRequest = require('../HR-CDS/models/WeekOffRequest');
  const JobRole = require('../models/JobRole');
  const query = value => ({ select() { return this; }, populate() { return this; }, lean: async () => value });

  assert.equal(shiftLengthMinutes('10:00', '19:00'), 540);
  assert.equal(shiftLengthMinutes('22:00', '06:00'), 480);

  // Mon 30 Nov and Tue 1 Dec 2026: worked 8h on a 9h shift, then absent.
  t.mock.method(User, 'findOne', () => query({ _id: 'u1', weekOffDays: [], jobRole: 'r1' }));
  t.mock.method(JobRole, 'findOne', async () => ({ shiftSettings: { shiftStart: '10:00', shiftEnd: '19:00' } }));
  t.mock.method(Attendance, 'find', () => query([{
    date: new Date('2026-11-30T04:30:00.000Z'), inTime: new Date('2026-11-30T04:30:00.000Z'), outTime: new Date('2026-11-30T13:30:00.000Z'),
    status: 'PRESENT', totalTime: '08:00:00', shiftStart: '10:00', shiftEnd: '19:00',
  }]));
  t.mock.method(Holiday, 'find', () => query([]));
  t.mock.method(Leave, 'find', () => query([]));
  t.mock.method(WeekOffRequest, 'find', () => query([]));

  const attendance = await summarizeAttendanceWindow({
    employee: { _id: 'u1' }, companyCode: 'C1',
    window: { from: '2026-11-30', to: '2026-12-01' }, now: new Date('2026-12-05T08:00:00.000Z'),
  });
  assert.equal(attendance.shiftMinutes, 1080);
  assert.equal(attendance.shiftDays, 2);
  assert.equal(attendance.recordedWorkMinutes, 480);

  const summary = buildShiftSummary({ completedInPeriod: 3, trackedWorkSeconds: 6 * 3600 }, attendance);
  assert.equal(summary.shiftLabel, '18h 0m');
  assert.equal(summary.shiftPerDayLabel, '9h 0m');
  assert.equal(summary.workedLabel, '8h 0m');
  assert.equal(summary.workVsShiftRate, 44);
  assert.equal(summary.shortfallLabel, '10h 0m');
  assert.equal(summary.taskTimeRate, 75);
  assert.equal(summary.completedTasks, 3);
});

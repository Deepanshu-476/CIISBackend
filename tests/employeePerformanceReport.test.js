const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getPerformanceWindows,
  summarizeTaskWindow,
  buildPerformanceScore,
  buildEvidenceInsights,
  getRoleFlags,
} = require('../services/employeePerformanceReport');
const {
  sanitizePerformanceReportForModel,
  explainEmployeePerformance,
  buildDeterministicAiAnalysis,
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

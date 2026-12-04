const { getEmployeePerformanceReport, getPerformanceWindows, resolveEmployee } = require('../services/employeePerformanceReport');
const { explainEmployeePerformance } = require('../services/ai/employeePerformanceNarrative');
const AiPerformanceSnapshot = require('../models/AiPerformanceSnapshot');

const ALLOWED_PERIODS = new Set(['today', 'yesterday', 'week', 'month', 'sixMonths', 'custom']);
const CURRENT_PROMPT_VERSION = 7;

const buildWindowKey = (win = {}) => `${String(win.from || '')}:${String(win.to || win.from || '')}`;

exports.getReport = async (req, res, deps = {}) => {
  const period = String(req.query?.period || 'today');
  if (!ALLOWED_PERIODS.has(period)) {
    return res.status(400).json({ success: false, message: 'Period must be today, yesterday, week, month, sixMonths, or custom.' });
  }
  const employeeId = String(req.query?.employeeId || '').trim();
  const selectedCompanyCode = String(req.query?.companyCode || '').trim();
  if (!employeeId) return res.status(400).json({ success: false, message: 'employeeId is required.' });

  const cacheOnly = String(req.query?.cacheOnly || '') === 'true';
  const forceRefresh = String(req.query?.refresh || '') === 'true';
  const includeNarrative = String(req.query?.includeNarrative || '') === 'true';
  const language = String(req.query?.language || 'hinglish');
  const rawAudience = String(req.query?.audience || '').trim().toLowerCase();
  const SnapshotModel = deps.SnapshotModel || AiPerformanceSnapshot;
  const resolveFn = deps.resolveEmployeeFn || resolveEmployee;
  const getReportFn = deps.getEmployeePerformanceReportFn || getEmployeePerformanceReport;
  const explainFn = deps.explainEmployeePerformanceFn || explainEmployeePerformance;

  try {
    const windows = getPerformanceWindows(period, new Date(), {
      fromDate: req.query?.fromDate,
      toDate: req.query?.toDate,
    });
    const windowKey = buildWindowKey(windows.current);
    const { targetUser, companyCode, flags } = await resolveFn({
      req,
      employeeId,
      selectedCompanyCode,
    });
    const audience = (rawAudience === 'admin' || rawAudience === 'self')
      ? rawAudience
      : (flags.canViewTeam ? 'admin' : 'self');

    const snapshotFilter = {
      companyCode,
      employeeId: targetUser._id,
      period,
      windowKey,
      audience,
    };

    // Zero-token fast path: return saved v2 AI snapshot on cacheOnly or non-forced AI reads.
    if (cacheOnly || (includeNarrative && !forceRefresh)) {
      const cached = await SnapshotModel.findOne(snapshotFilter).lean();
      if (cached?.report && Number(cached.promptVersion || 1) >= CURRENT_PROMPT_VERSION) {
        return res.json({
          success: true,
          fromCache: true,
          generatedAt: cached.generatedAt || cached.updatedAt,
          report: {
            ...cached.report,
            fromCache: true,
            generatedAt: cached.generatedAt || cached.updatedAt,
          },
        });
      }
      if (cacheOnly) {
        return res.json({ success: true, fromCache: false, report: null });
      }
    }

    const report = await getReportFn({
      req,
      employeeId,
      selectedCompanyCode,
      period,
      fromDate: req.query?.fromDate,
      toDate: req.query?.toDate,
    });

    const narrative = includeNarrative ? await explainFn({
      report,
      req: { ...req, company: req.user?.company },
      language,
      audience,
    }) : null;

    const generatedAt = new Date();
    const payloadReport = {
      ...report,
      employee: { name: report.employee.name },
      ...(narrative ? {
        narrative: narrative.narrative,
        aiAnalysis: narrative.aiAnalysis,
        narrativeAvailable: narrative.narrativeAvailable,
        model: narrative.model,
        tokens: Number(narrative.tokens || 0),
        generatedAt,
        fromCache: false,
      } : {}),
    };

    // Only persist live LLM reports so an offline/rate-limited fallback doesn't block retry later.
    if (includeNarrative && narrative?.narrativeAvailable) {
      await SnapshotModel.findOneAndUpdate(
        snapshotFilter,
        {
          $set: {
            language,
            promptVersion: CURRENT_PROMPT_VERSION,
            report: payloadReport,
            tokens: Number(narrative.tokens || 0),
            generatedBy: req.user?._id || req.user?.id || null,
            generatedAt,
          },
        },
        { upsert: true, new: true }
      ).lean();
    }

    return res.json({
      success: true,
      fromCache: false,
      generatedAt,
      report: payloadReport,
      ...(narrative?.tokenUsage ? { tokenUsage: narrative.tokenUsage } : {}),
    });
  } catch (error) {
    const statusCode = Number(error.statusCode) || 400;
    if (statusCode >= 500) console.error('[Employee performance report] Failed:', error.message);
    return res.status(statusCode).json({ success: false, message: error.message || 'Could not build the performance report.' });
  }
};

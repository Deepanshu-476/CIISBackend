const { getEmployeePerformanceReport } = require('../services/employeePerformanceReport');
const { explainEmployeePerformance } = require('../services/ai/employeePerformanceNarrative');

const ALLOWED_PERIODS = new Set(['today', 'yesterday', 'week', 'month', 'sixMonths', 'custom']);

exports.getReport = async (req, res) => {
  const period = String(req.query?.period || 'today');
  if (!ALLOWED_PERIODS.has(period)) {
    return res.status(400).json({ success: false, message: 'Period must be today, yesterday, week, month, sixMonths, or custom.' });
  }
  const employeeId = String(req.query?.employeeId || '').trim();
  const selectedCompanyCode = String(req.query?.companyCode || '').trim();
  if (!employeeId) return res.status(400).json({ success: false, message: 'employeeId is required.' });
  try {
    const report = await getEmployeePerformanceReport({
      req,
      employeeId,
      selectedCompanyCode,
      period,
      fromDate: req.query?.fromDate,
      toDate: req.query?.toDate,
    });
    const includeNarrative = String(req.query?.includeNarrative || '') === 'true';
    const narrative = includeNarrative ? await explainEmployeePerformance({
      report,
      req: { ...req, company: req.user?.company },
      language: String(req.query?.language || 'hinglish'),
    }) : null;
    return res.json({
      success: true,
      report: {
        ...report,
        employee: { name: report.employee.name },
        ...(narrative ? {
          narrative: narrative.narrative,
          aiAnalysis: narrative.aiAnalysis,
          narrativeAvailable: narrative.narrativeAvailable,
          model: narrative.model,
        } : {}),
      },
      ...(narrative?.tokenUsage ? { tokenUsage: narrative.tokenUsage } : {}),
    });
  } catch (error) {
    const statusCode = Number(error.statusCode) || 400;
    if (statusCode >= 500) console.error('[Employee performance report] Failed:', error.message);
    return res.status(statusCode).json({ success: false, message: error.message || 'Could not build the performance report.' });
  }
};

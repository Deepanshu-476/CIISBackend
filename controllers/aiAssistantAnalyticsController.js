const mongoose = require('mongoose');
const Analytics = require('../models/AiAssistantAnalytics');
const UnknownTermAnalytics = require('../models/AiUnknownTermAnalytics');
const PhraseRule = require('../models/AiPhraseRule');
const Company = require('../models/Company');
const { normalizePhrase, safePattern, buildPhraseSignature, getReviewableTerms, invalidatePhraseRuleCache } = require('../services/ai/aiAssistantAnalytics');

const ALLOWED_INTENTS = new Set(['self_task', 'task_assigned_user', 'task_project', 'create_client_task']);

async function validatedPhraseSignature(text, companyId) {
  const reviewableTerms = getReviewableTerms(text);
  let approvedCandidates = [];
  if (reviewableTerms.length) {
    const canQueryRules = mongoose.connection.readyState === 1 || PhraseRule.find !== mongoose.Model.find;
    const existingRules = canQueryRules
      ? await PhraseRule.find({}).select('phrase').lean()
      : [];
    const alreadyApproved = new Set(existingRules.flatMap(rule => normalizePhrase(rule.phrase).split(/\s+/)));
    approvedCandidates = reviewableTerms.filter(term => alreadyApproved.has(term));
    const needsReview = reviewableTerms.filter(term => !alreadyApproved.has(term));
    if (needsReview.length) {
      if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) return '';
      const canQueryTerms = mongoose.connection.readyState === 1 || UnknownTermAnalytics.aggregate !== mongoose.Model.aggregate;
      const rows = canQueryTerms
        ? await UnknownTermAnalytics.aggregate([
            { $match: { company: new mongoose.Types.ObjectId(String(companyId)), term: { $in: needsReview } } },
            { $group: { _id: '$term', count: { $sum: '$count' } } },
            { $match: { count: { $gte: 3 } } },
          ])
        : [];
      approvedCandidates.push(...rows.map(row => row._id));
    }
    if (reviewableTerms.some(term => !approvedCandidates.includes(term))) return '';
  }
  return buildPhraseSignature(text, approvedCandidates);
}

exports.getAnalytics = async (req, res) => {
  try {
    const end = new Date();
    const start = new Date(end.getTime() - 365 * 24 * 60 * 60 * 1000);
    const from = String(req.query.from || start.toISOString().slice(0, 10));
    const to = String(req.query.to || end.toISOString().slice(0, 10));
    const filter = { date: { $gte: from, $lte: to } };
    if (req.query.companyId) {
      if (!mongoose.Types.ObjectId.isValid(String(req.query.companyId))) return res.status(400).json({ success: false, message: 'Invalid companyId' });
      filter.company = new mongoose.Types.ObjectId(String(req.query.companyId));
    }
    const [rows, unknownTermRows, companies] = await Promise.all([
      Analytics.aggregate([
        { $match: filter },
        { $group: { _id: { company: '$company', date: '$date', intent: '$intent', language: '$language', path: '$path', pattern: '$pattern' }, count: { $sum: '$count' }, tokens: { $sum: '$tokens' }, audioSeconds: { $sum: '$audioSeconds' } } },
        { $sort: { count: -1 } }, { $limit: 1000 },
      ]),
      UnknownTermAnalytics.aggregate([
        { $match: { ...filter, count: { $gte: 1 } } },
        { $group: { _id: { company: '$company', term: '$term' }, count: { $sum: '$count' }, lastSeen: { $max: '$lastSeen' } } },
        { $match: { count: { $gte: 3 } } },
        { $sort: { count: -1, lastSeen: -1 } },
        { $limit: 300 },
      ]),
      Company.find({}).select('companyName companyCode').sort({ companyName: 1 }).lean(),
    ]);
    const companyMap = new Map(companies.map(c => [String(c._id), { name: c.companyName || c.companyCode || 'Company', code: c.companyCode || '' }]));
    const totals = rows.reduce((acc, row) => ({ requests: acc.requests + row.count, tokens: acc.tokens + row.tokens, audioSeconds: acc.audioSeconds + row.audioSeconds }), { requests: 0, tokens: 0, audioSeconds: 0 });
    return res.json({
      success: true,
      from,
      to,
      totals,
      companies: companies.map(c => ({ id: String(c._id), name: c.companyName || c.companyCode || 'Company', code: c.companyCode || '' })),
      rows: rows.map(row => {
        const companyId = String(row._id.company);
        const companyInfo = companyMap.get(companyId);
        return {
          date: row._id.date,
          companyId,
          company: companyInfo?.name || 'Company not found',
          companyCode: companyInfo?.code || '',
          intent: row._id.intent,
          language: row._id.language,
          path: row._id.path,
          pattern: row._id.pattern,
          count: row.count,
          tokens: row.tokens,
          audioSeconds: row.audioSeconds,
        };
      }),
      unknownTerms: unknownTermRows.map(row => ({
        companyId: String(row._id.company),
        company: companyMap.get(String(row._id.company))?.name || 'Company not found',
        companyCode: companyMap.get(String(row._id.company))?.code || '',
        term: row._id.term,
        count: row.count,
        lastSeen: row.lastSeen,
      })),
    });
  } catch (error) {
    console.error('[ai-analytics] read failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load AI analytics' });
  }
};

exports.listRules = async (_req, res) => {
  try {
    const rules = await PhraseRule.find({}).sort({ updatedAt: -1 }).lean();
    return res.json({ success: true, rules });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not load phrase rules' });
  }
};

exports.testRule = async (req, res) => {
  const phrase = await validatedPhraseSignature(req.body?.phrase, req.body?.companyId);
  const intent = String(req.body?.intent || '');
  const sample = await validatedPhraseSignature(req.body?.sample, req.body?.companyId);
  if (phrase.length < 3 || phrase.length > 120 || !ALLOWED_INTENTS.has(intent) || !sample) {
    return res.status(400).json({ success: false, message: 'Phrase/sample mein unknown word hai. Company select karein aur pehle candidate ko 3 baar use hone dein.' });
  }
  const matches = sample === phrase;
  return res.json({ success: true, phrasePattern: safePattern(sample), matches, intent, wouldUseLlm: !matches });
};

exports.saveRule = async (req, res) => {
  const phrase = await validatedPhraseSignature(req.body?.phrase, req.body?.companyId);
  const intent = String(req.body?.intent || '');
  const enabled = req.body?.enabled === true;
  const testSample = await validatedPhraseSignature(req.body?.testSample, req.body?.companyId);
  const passedTest = Boolean(phrase && testSample && testSample === phrase);
  if (phrase.length < 3 || phrase.length > 120 || !ALLOWED_INTENTS.has(intent) || (enabled && !passedTest)) {
    return res.status(400).json({ success: false, message: 'Phrase test pass nahi hua. Unknown words ke liye matching company choose karein aur 3-use candidate threshold complete hona chahiye.' });
  }
  try {
    const userId = req.user?._id || req.user?.id || null;
    const rule = await PhraseRule.findOneAndUpdate(
      { phrase },
      { $set: { intent, enabled, updatedBy: userId, ...(enabled ? { testedAt: new Date() } : {}) }, $setOnInsert: { phrase, createdBy: userId } },
      { upsert: true, new: true, runValidators: true }
    ).lean();
    invalidatePhraseRuleCache();
    return res.json({ success: true, rule });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not save phrase rule' });
  }
};

exports.deleteRule = async (req, res) => {
  try {
    await PhraseRule.deleteOne({ _id: req.params.ruleId });
    invalidatePhraseRuleCache();
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not delete phrase rule' });
  }
};

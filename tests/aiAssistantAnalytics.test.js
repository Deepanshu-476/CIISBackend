const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { safePattern, collectUnknownTerms, normalizePhrase, buildPhraseSignature, findApprovedPhraseRule, invalidatePhraseRuleCache } = require('../services/ai/aiAssistantAnalytics');
const PhraseRule = require('../models/AiPhraseRule');
const controller = require('../controllers/aiAssistantAnalyticsController');
const { requirePlatformOwner } = require('../middleware/authMiddleware');

describe('AI aggregate analytics privacy and phrase rule testing', () => {
  it('stores only allowlisted generic portal terms, never names or arbitrary utterance text', () => {
    const pattern = safePattern('Please assign task to Kanika Rana by tomorrow, make priority high');
    assert.equal(pattern, 'assign task tomorrow priority high');
    assert.ok(!pattern.includes('kanika'));
    assert.ok(!pattern.includes('rana'));
    assert.ok(!pattern.includes('please'));
  });

  it('collects missing-word candidates while redacting known names and contact data', () => {
    const words = collectUnknownTerms('Create task for Kanika, assign to Vansh. Need onboarding workflow by tomorrow; email test@example.com or call 9876543210', ['Kanika', 'Vansh']);
    assert.ok(words.includes('onboarding'));
    assert.ok(words.includes('workflow'));
    assert.ok(!words.includes('kanika'));
    assert.ok(!words.includes('vansh'));
    assert.ok(!words.some(word => word.includes('example') || /\d/.test(word)));
  });

  it('normalizes phrase patterns consistently for matching', () => {
    assert.equal(normalizePhrase('  Assign   TASK!  '), 'assign task');
    assert.equal(buildPhraseSignature('Create onboarding task for Kanika', ['onboarding']), 'create onboarding task');
  });

  it('applies only full safe signatures and skips question or negation wording', async () => {
    const previousFind = PhraseRule.find;
    PhraseRule.find = () => ({ select() { return this; }, async lean() { return [{ phrase: 'create task', intent: 'self_task' }]; } });
    invalidatePhraseRuleCache();
    try {
      assert.equal((await findApprovedPhraseRule('create task')).intent, 'self_task');
      assert.equal(await findApprovedPhraseRule('can I create task'), null);
      assert.equal(await findApprovedPhraseRule('create task title report'), null);
    } finally {
      PhraseRule.find = previousFind;
      invalidatePhraseRuleCache();
    }
  });

  it('tests exact phrase matches without storing or returning the sample utterance', async () => {
    let statusCode = 200;
    let body;
    const res = {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    };
    await controller.testRule({ body: { phrase: 'create task', intent: 'self_task', sample: 'Please CREATE task now' } }, res);
    assert.equal(statusCode, 200);
    assert.equal(body.matches, true);
    assert.equal(body.intent, 'self_task');
    assert.equal(JSON.stringify(body).includes('Please'), false);
    assert.equal(body.phrasePattern, 'create task');
  });

  it('rejects unsupported intents and requires a successful sample before enabling a rule', async () => {
    let statusCode = 200;
    let body;
    const res = {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    };
    await controller.saveRule({ body: { phrase: 'create task', intent: 'delete_all_data', enabled: true, testSample: 'create task' } }, res);
    assert.equal(statusCode, 400);
    assert.equal(body.success, false);

    statusCode = 200;
    await controller.saveRule({ body: { phrase: 'create task', intent: 'self_task', enabled: true, testSample: 'cancel task' } }, res);
    assert.equal(statusCode, 400);
  });

  it('keeps analytics APIs restricted to the platform owner', () => {
    let statusCode = 200;
    let body;
    let nextCalled = false;
    const res = {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    };
    requirePlatformOwner({ user: { role: 'admin', companyRole: 'admin', email: 'company-admin@example.test' } }, res, () => { nextCalled = true; });
    assert.equal(statusCode, 403);
    assert.equal(nextCalled, false);
    assert.equal(body.success, false);
  });

  it('casts companyId query param to ObjectId inside getAnalytics aggregation $match stages', async () => {
    const mongoose = require('mongoose');
    const Analytics = require('../models/AiAssistantAnalytics');
    const UnknownTermAnalytics = require('../models/AiUnknownTermAnalytics');
    const Company = require('../models/Company');
    const origAnalyticsAgg = Analytics.aggregate;
    const origUnknownAgg = UnknownTermAnalytics.aggregate;
    const origCompanyFind = Company.find;
    const capturedMatches = [];
    const targetId = new mongoose.Types.ObjectId().toHexString();

    Analytics.aggregate = async pipeline => {
      capturedMatches.push(pipeline[0].$match);
      return [];
    };
    UnknownTermAnalytics.aggregate = async pipeline => {
      capturedMatches.push(pipeline[0].$match);
      return [];
    };
    Company.find = () => ({ select() { return this; }, sort() { return this; }, async lean() { return []; } });

    try {
      let statusCode = 200;
      let body;
      await controller.getAnalytics({ query: { companyId: targetId } }, {
        status(code) { statusCode = code; return this; },
        json(value) { body = value; return this; },
      });
      assert.equal(statusCode, 200);
      assert.equal(body.success, true);
      assert.equal(capturedMatches.length, 2);
      assert.equal(capturedMatches[0].company instanceof mongoose.Types.ObjectId, true);
      assert.equal(String(capturedMatches[0].company), targetId);
      assert.equal(capturedMatches[1].company instanceof mongoose.Types.ObjectId, true);
    } finally {
      Analytics.aggregate = origAnalyticsAgg;
      UnknownTermAnalytics.aggregate = origUnknownAgg;
      Company.find = origCompanyFind;
    }
  });
});

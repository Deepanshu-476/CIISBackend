const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const aiTaskBudget = require('../middleware/aiTaskBudget');

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
};

// In-memory mock store that mimics MongoDB findOneAndUpdate with $inc and upsert
const createMockAiUsageModel = () => {
  const store = new Map();

  return {
    store,
    findOne: async (filter) => {
      if (!filter.company) {
        throw new Error('Tenant isolation violated: filter.company is required');
      }
      const companyKey = typeof filter.company === 'object' && filter.company?._id
        ? String(filter.company._id)
        : String(filter.company);
      const userKey = typeof filter.user === 'object' && filter.user?._id
        ? String(filter.user._id)
        : String(filter.user);
      const key = `${companyKey}:${userKey}:${filter.date}:${filter.feature}`;
      const doc = store.get(key);
      return doc ? { ...doc } : null;
    },
    findOneAndUpdate: async (filter, update, options) => {
      // Ensure company is always present in query (multi-tenant rule)
      if (!filter.company) {
        throw new Error('Tenant isolation violated: filter.company is required');
      }

      const companyKey = typeof filter.company === 'object' && filter.company?._id
        ? String(filter.company._id)
        : String(filter.company);
      const userKey = typeof filter.user === 'object' && filter.user?._id
        ? String(filter.user._id)
        : String(filter.user);
      const key = `${companyKey}:${userKey}:${filter.date}:${filter.feature}`;

      let doc = store.get(key);
      if (!doc) {
        if (options?.upsert) {
          doc = {
            company: filter.company,
            user: filter.user,
            date: filter.date,
            feature: filter.feature,
            count: 0,
          };
          store.set(key, doc);
        } else {
          return null;
        }
      }

      if (update?.$inc?.count) {
        doc.count += update.$inc.count;
      }
      if (update?.$inc?.tokensUsed) {
        doc.tokensUsed = (doc.tokensUsed || 0) + update.$inc.tokensUsed;
      }

      return { ...doc };
    },
  };
};

describe('aiTaskBudget middleware tests', () => {
  let mockAiUsage;

  beforeEach(() => {
    mockAiUsage = createMockAiUsageModel();
    process.env.AI_TASK_DAILY_LIMIT = '40';
    process.env.AI_TASK_DAILY_LIMIT_ADMIN = '150';
  });

  it('1. under limit -> calls next() and does not return 429', async () => {
    const req = {
      user: {
        _id: 'user-001',
        company: 'company-alpha',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, 'next() must be called when under limit');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, null);

    // Call consumeTaskBudget as happens on an LLM turn
    await aiTaskBudget.consumeTaskBudget(req);

    // Verify record in mock store
    const today = aiTaskBudget.getTodayIstDate();
    const stored = mockAiUsage.store.get(`company-alpha:user-001:${today}:task_agent`);
    assert.ok(stored);
    assert.equal(stored.count, 1);
  });

  it('2. at limit -> count = 39 calls next() and is allowed, consume increments to 40', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    // Pre-populate count at 39
    mockAiUsage.store.set(`company-alpha:user-002:${today}:task_agent`, {
      company: 'company-alpha',
      user: 'user-002',
      date: today,
      feature: 'task_agent',
      count: 39,
    });

    const req = {
      user: {
        _id: 'user-002',
        company: 'company-alpha',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, '39th request must still be allowed under limit 40');
    assert.equal(res.statusCode, 200);

    await aiTaskBudget.consumeTaskBudget(req);
    const stored = mockAiUsage.store.get(`company-alpha:user-002:${today}:task_agent`);
    assert.equal(stored.count, 40);
  });

  it('3. exceeding limit -> count = 40 returns HTTP 429 with Hinglish message', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    // Pre-populate count at 40 (limit reached)
    mockAiUsage.store.set(`company-alpha:user-003:${today}:task_agent`, {
      company: 'company-alpha',
      user: 'user-003',
      date: today,
      feature: 'task_agent',
      count: 40,
    });

    const req = {
      user: {
        _id: 'user-003',
        company: 'company-alpha',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'next() must NOT be called when limit is reached');
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.success, false);
    assert.ok(
      res.body.message.includes('Aaj ka daily AI task budget exceed ho gaya hai') ||
      res.body.message.includes('koshish karein'),
      'Must return Hinglish message on exceeding limit'
    );
  });

  it('4. different company same user id isolation -> company B not affected by company A limit', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const sharedUserId = 'shared-user-007';

    // Company A user has reached limit
    mockAiUsage.store.set(`comp-A:${sharedUserId}:${today}:task_agent`, {
      company: 'comp-A',
      user: sharedUserId,
      date: today,
      feature: 'task_agent',
      count: 40,
    });

    // Request for Company A -> should be rejected (429)
    const reqA = {
      user: {
        _id: sharedUserId,
        company: 'comp-A',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const resA = createMockRes();
    let nextCalledA = false;
    await aiTaskBudget(reqA, resA, () => {
      nextCalledA = true;
    });
    assert.equal(nextCalledA, false);
    assert.equal(resA.statusCode, 429);

    // Request for Company B with the same user ID -> should be permitted (fresh count)
    const reqB = {
      user: {
        _id: sharedUserId,
        company: 'comp-B',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const resB = createMockRes();
    let nextCalledB = false;
    await aiTaskBudget(reqB, resB, () => {
      nextCalledB = true;
    });

    assert.equal(nextCalledB, true, 'Company B should have its own isolated budget');
    assert.equal(resB.statusCode, 200);

    await aiTaskBudget.consumeTaskBudget(reqB);
    const storedB = mockAiUsage.store.get(`comp-B:${sharedUserId}:${today}:task_agent`);
    assert.equal(storedB.count, 1, 'Company B count must be 1, isolated from Company A');
  });

  it('5. Owner/Admin higher limit -> allows requests up to 150', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    // Pre-populate count at 40 (normal employee would be blocked, but Owner has 150)
    mockAiUsage.store.set(`company-alpha:owner-01:${today}:task_agent`, {
      company: 'company-alpha',
      user: 'owner-01',
      date: today,
      feature: 'task_agent',
      count: 40,
    });

    const reqOwner = {
      user: {
        _id: 'owner-01',
        company: 'company-alpha',
        companyRole: 'Owner',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(reqOwner, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, 'Owner with 40 count should be allowed (limit 150)');
    assert.equal(res.statusCode, 200);
  });

  it('6. missing company -> returns HTTP 403', async () => {
    const req = {
      user: {
        _id: 'user-no-company',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  });

  it('7. IST Date formatting conforms to YYYY-MM-DD', () => {
    const todayStr = aiTaskBudget.getTodayIstDate();
    assert.match(todayStr, /^\d{4}-\d{2}-\d{2}$/, 'Date format must strictly match YYYY-MM-DD');
  });

  it('8. non-LLM action/skip turns do not increment budget', async () => {
    const req = {
      user: {
        _id: 'user-action-01',
        company: 'company-alpha',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    // Because no LLM call happened, consumeTaskBudget was NOT called
    const today = aiTaskBudget.getTodayIstDate();
    const stored = mockAiUsage.store.get(`company-alpha:user-action-01:${today}:task_agent`);
    assert.equal(stored, undefined, 'No budget entry created for free turn');
  });

  it('9. Plan Token Limit: Blocks user when daily tokens are exhausted', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const company = {
      _id: 'company-token-test',
      aiDailyTokenLimit: 20000,
      aiDailyCallLimit: 25,
      aiExtraTokens: 0,
    };
    mockAiUsage.store.set(`company-token-test:user-tok-01:${today}:task_agent`, {
      company: 'company-token-test',
      user: 'user-tok-01',
      date: today,
      feature: 'task_agent',
      count: 10,
      tokensUsed: 20050, // Exceeded 20,000 tokens
    });

    const req = {
      user: {
        _id: 'user-tok-01',
        company,
        companyRole: 'employee',
      },
      body: { message: 'create a meeting tomorrow' },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Turn must be blocked when token limit is exceeded');
    assert.equal(res.statusCode, 429, 'HTTP 429 returned');
    assert.equal(res.body.code, 'AI_TOKEN_LIMIT_REACHED');
  });

  it('10. Extra Top-Up Tokens: Allows exceeding base plan tokens if company has extra top-up tokens', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const company = {
      _id: 'company-topup-test',
      aiDailyTokenLimit: 20000,
      aiDailyCallLimit: 50,
      aiExtraTokens: 10000, // Total allowed = 30,000 tokens
    };
    mockAiUsage.store.set(`company-topup-test:user-tok-02:${today}:task_agent`, {
      company: 'company-topup-test',
      user: 'user-tok-02',
      date: today,
      feature: 'task_agent',
      count: 15,
      tokensUsed: 22000, // Above 20,000 but under 30,000!
    });

    const req = {
      user: {
        _id: 'user-tok-02',
        company,
        companyRole: 'employee',
      },
      body: { message: 'create project task' },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, 'Turn must be permitted due to extra top-up token buffer');
    assert.equal(res.statusCode, 200);
  });

  it('11. Deterministic Chips & Action turns bypass token exhaustion', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const company = {
      _id: 'company-chips-test',
      aiDailyTokenLimit: 20000,
      aiDailyCallLimit: 25,
      aiExtraTokens: 0,
    };
    mockAiUsage.store.set(`company-chips-test:user-tok-03:${today}:task_agent`, {
      company: 'company-chips-test',
      user: 'user-tok-03',
      date: today,
      feature: 'task_agent',
      count: 30,
      tokensUsed: 25000, // Completely exhausted
    });

    const deterministicMessages = ['skip', 'cancel', 'Create task'];
    for (const msg of deterministicMessages) {
      const req = {
        user: {
          _id: 'user-tok-03',
          company,
          companyRole: 'employee',
        },
        body: { message: msg },
        _deps: { AiUsage: mockAiUsage },
      };
      const res = createMockRes();
      let nextCalled = false;

      await aiTaskBudget(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true, `Deterministic message '${msg}' must not be blocked by token limits`);
    }
  });

  it('12. consumeTaskBudget atomically increments count and tokensUsed', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const req = {
      user: {
        _id: 'user-tok-04',
        company: 'company-consume-test',
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };

    await aiTaskBudget.consumeTaskBudget(req, 820);
    const stored = mockAiUsage.store.get(`company-consume-test:user-tok-04:${today}:task_agent`);
    assert.ok(stored, 'Record created in usage store');
    assert.equal(stored.count, 1, 'Count incremented to 1');
    assert.equal(stored.tokensUsed, 820, 'Tokens used recorded as 820');
  });

  it('13. BYOK Mode (User API): Bypasses platform budget and marks isClientApiKey true', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const company = {
      _id: 'company-byok-test',
      aiApiKeySource: 'client',
      customGroqApiKey: 'gsk_custom_user_key_123',
      aiDailyTokenLimit: 20000,
      aiDailyCallLimit: 25,
      aiExtraTokens: 0,
    };
    // Pretend tokens are already maxed out
    mockAiUsage.store.set(`company-byok-test:user-byok-01:${today}:task_agent`, {
      company: 'company-byok-test',
      user: 'user-byok-01',
      date: today,
      feature: 'task_agent',
      count: 999,
      tokensUsed: 999999,
    });

    const req = {
      user: {
        _id: 'user-byok-01',
        company,
        companyRole: 'admin',
      },
      body: { message: 'create meeting with client' },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, 'User API plan must bypass platform quota');
    assert.equal(req.aiTaskUsage?.isClientApiKey, true, 'Flagged as client API key');
  });

  it('14. GroqKeyManager: Client API key is strictly isolated and NEVER touches platform keys', async () => {
    const { executeWithGroqFallback } = require('../services/ai/groqKeyManager');

    let keyUsed = null;
    const testOp = async (apiKey) => {
      keyUsed = apiKey;
      return 'ok';
    };

    // 1. Valid custom key -> strictly uses that key
    const res = await executeWithGroqFallback(testOp, { customApiKey: 'gsk_client_custom_999', strictCustomOnly: true });
    assert.equal(res, 'ok');
    assert.equal(keyUsed, 'gsk_client_custom_999', 'Must execute strictly with client custom key');

    // 2. Missing custom key when strictCustomOnly -> must throw BYOK_KEY_MISSING without calling platform keys
    await assert.rejects(
      async () => {
        await executeWithGroqFallback(testOp, { customApiKey: null, strictCustomOnly: true });
      },
      (err) => {
        assert.equal(err.code, 'BYOK_KEY_MISSING');
        return true;
      },
      'Must strictly reject when custom key is missing in BYOK mode'
    );
  });

  it('15. BYOK Mode: Blocks regular employee when their allocated tokens are exhausted', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const company = {
      _id: 'company-byok-test-2',
      aiApiKeySource: 'client',
      customGroqApiKey: 'gsk_custom_user_key_456',
      byokDefaultEmployeeDailyTokens: 5000,
      byokDefaultEmployeeDailyCalls: 20,
    };
    mockAiUsage.store.set(`company-byok-test-2:emp-limited-01:${today}:task_agent`, {
      company: 'company-byok-test-2',
      user: 'emp-limited-01',
      date: today,
      feature: 'task_agent',
      count: 10,
      tokensUsed: 5200, // Exceeded 5000
    });

    const req = {
      user: {
        _id: 'emp-limited-01',
        company,
        companyRole: 'employee',
        aiConfig: { enabled: true, customDailyTokenLimit: 5000 },
      },
      body: { message: 'create meeting with client' },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Employee must be blocked when allocated quota is reached');
    assert.equal(res.statusCode, 429, 'Returns HTTP 429');
    assert.equal(res.body?.code, 'EMPLOYEE_TOKEN_LIMIT_REACHED');
  });

  it('16. BYOK Mode: Returns 403 when company admin has disabled AI access for employee', async () => {
    const company = {
      _id: 'company-byok-test-3',
      aiApiKeySource: 'client',
      customGroqApiKey: 'gsk_custom_user_key_789',
    };
    const req = {
      user: {
        _id: 'emp-disabled-01',
        company,
        companyRole: 'employee',
        aiConfig: { enabled: false },
      },
      body: { message: 'parse new project requirement note' },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Disabled employee must be blocked');
    assert.equal(res.statusCode, 403, 'Returns HTTP 403');
    assert.equal(res.body?.code, 'AI_ACCESS_DISABLED_BY_ADMIN');
  });

  it('17. Non-AI Plan: Returns 403 AI_SUBSCRIPTION_REQUIRED when company has 0 tokens and no AI plan', async () => {
    const company = {
      _id: 'company-free-plan',
      aiApiKeySource: 'platform',
      aiDailyTokenLimit: 0,
      aiExtraTokens: 0,
    };
    const req = {
      user: {
        _id: 'emp-free-01',
        company,
        companyRole: 'employee',
      },
      body: { message: 'create personal task write report tomorrow' },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Non-AI company user must be blocked');
    assert.equal(res.statusCode, 403, 'Returns HTTP 403');
    assert.equal(res.body?.code, 'AI_SUBSCRIPTION_REQUIRED');
  });

  it('18. Non-AI Plan: Voice STT returns 403 AI_SUBSCRIPTION_REQUIRED when company has 0 tokens and no AI plan', async () => {
    const company = {
      _id: 'company-free-plan-stt',
      aiApiKeySource: 'platform',
      aiDailyTokenLimit: 0,
      aiDailySttLimit: 0,
      aiExtraTokens: 0,
      aiExtraStt: 0,
    };
    const req = {
      user: {
        _id: 'emp-free-02',
        company,
        companyRole: 'employee',
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget.aiSttBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Non-AI company STT must be blocked');
    assert.equal(res.statusCode, 403, 'Returns HTTP 403');
    assert.equal(res.body?.code, 'AI_SUBSCRIPTION_REQUIRED');
  });

  it('19. Platform Mode: Returns 403 AI_ACCESS_DISABLED_BY_ADMIN when admin has disabled AI access for employee (even on action buttons)', async () => {
    const company = {
      _id: 'company-platform-career',
      aiApiKeySource: 'platform',
      aiDailyTokenLimit: 50000,
      aiDailyCallLimit: 50,
      aiExtraTokens: 0,
    };
    const req = {
      user: {
        _id: 'emp-pallavi-disabled',
        company,
        companyRole: 'employee',
        jobRole: 'Manager',
        aiConfig: { enabled: false, isUnlimited: false, customDailyTokenLimit: 10000 },
      },
      body: { message: 'Assign task to someone' }, // Deterministic action button click
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Disabled employee must be strictly blocked even on button clicks');
    assert.equal(res.statusCode, 403, 'Returns HTTP 403');
    assert.equal(res.body?.code, 'AI_ACCESS_DISABLED_BY_ADMIN');
    assert.match(res.body?.message, /don't have access to use CIIS AI/i);
  });

  it('20. Platform Mode: Voice STT returns 403 AI_ACCESS_DISABLED_BY_ADMIN when admin has disabled AI access for employee', async () => {
    const company = {
      _id: 'company-platform-career',
      aiApiKeySource: 'platform',
      aiDailyTokenLimit: 50000,
      aiDailySttLimit: 50,
      aiExtraTokens: 0,
    };
    const req = {
      user: {
        _id: 'emp-pallavi-disabled',
        company,
        companyRole: 'employee',
        jobRole: 'Manager',
        aiConfig: { enabled: false, isUnlimited: false },
      },
      _deps: { AiUsage: mockAiUsage },
    };
    const res = createMockRes();
    let nextCalled = false;

    await aiTaskBudget.aiSttBudget(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, 'Voice STT must be blocked for disabled employee');
    assert.equal(res.statusCode, 403, 'Returns HTTP 403');
    assert.equal(res.body?.code, 'AI_ACCESS_DISABLED_BY_ADMIN');
  });

  it('21. Company aiExtraTokens unlocks AI even when daily tokensUsed already exceeds base + extra, without double counting', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const localAiUsage = createMockAiUsageModel();
    const Company = require('../models/Company');
    const origFindByIdAndUpdate = Company.findByIdAndUpdate;
    const updateCalls = [];
    Company.findByIdAndUpdate = async (id, update) => {
      updateCalls.push({ id, update });
      return null;
    };

    try {
      localAiUsage.store.set(`comp-extra-tokens:user-extra-tokens:${today}:task_agent`, {
        user: 'user-extra-tokens',
        company: 'comp-extra-tokens',
        date: today,
        feature: 'task_agent',
        count: 10,
        tokensUsed: 35880,
      });

      const companyDoc = {
        _id: 'comp-extra-tokens',
        aiDailyTokenLimit: 25000,
        aiDailyCallLimit: 35,
        aiDailySttLimit: 100,
        aiExtraTokens: 4000,
        aiExtraCalls: 0,
        aiExtraStt: 0,
        selectedPlan: { name: 'Standard', limits: { aiDailyTokens: 25000, aiDailyCalls: 35, aiDailyStt: 100 } },
      };

      const req = {
        user: {
          _id: 'user-extra-tokens',
          companyRole: 'employee',
          company: companyDoc,
        },
        body: { message: 'create a task for client follow up' },
        _deps: { AiUsage: localAiUsage },
      };
      const res = createMockRes();
      let nextCalled = false;

      await aiTaskBudget(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true, 'Request must proceed when company has +4,000 extra tokens even though 35,880 > 29,000');

      const usageSummary = await aiTaskBudget.getEmployeeTokenUsageSummary(
        { _id: 'user-extra-tokens', companyRole: 'employee', company: companyDoc },
        localAiUsage
      );
      assert.equal(usageSummary.remainingTokens, 4000, 'Company with 0 daily left and 4,000 extra should expose 4,000 remaining tokens');

      await aiTaskBudget.consumeTaskBudget(req, 500);
      assert.equal(updateCalls.length, 1, 'Company extra balance should be updated once');
      assert.equal(
        updateCalls[0].update.$inc.aiExtraTokens,
        -500,
        'Only the newly spent 500 tokens must be deducted from aiExtraTokens (no double counting against 35,880)'
      );
    } finally {
      Company.findByIdAndUpdate = origFindByIdAndUpdate;
    }
  });

  it('22. Company aiExtraCalls extends daily call budget even when existing count exceeds base limit', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const localAiUsage = createMockAiUsageModel();
    const Company = require('../models/Company');
    const origFindByIdAndUpdate = Company.findByIdAndUpdate;
    const updateCalls = [];
    Company.findByIdAndUpdate = async (id, update) => {
      updateCalls.push({ id, update });
      return null;
    };

    try {
      localAiUsage.store.set(`comp-extra-calls:user-extra-calls:${today}:task_agent`, {
        user: 'user-extra-calls',
        company: 'comp-extra-calls',
        date: today,
        feature: 'task_agent',
        count: 40,
        tokensUsed: 5000,
      });

      const req = {
        user: {
          _id: 'user-extra-calls',
          companyRole: 'employee',
          company: {
            _id: 'comp-extra-calls',
            aiDailyTokenLimit: 25000,
            aiDailyCallLimit: 35,
            aiDailySttLimit: 100,
            aiExtraTokens: 4000,
            aiExtraCalls: 500,
            aiExtraStt: 50,
            selectedPlan: { name: 'Standard', limits: { aiDailyTokens: 25000, aiDailyCalls: 35, aiDailyStt: 100 } },
          },
        },
        body: { message: 'create task for portal deployment' },
        _deps: { AiUsage: localAiUsage },
      };
      const res = createMockRes();
      let nextCalled = false;

      await aiTaskBudget(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true, 'Request must proceed when company has +500 extra calls even at 40 count vs 35 base');

      await aiTaskBudget.consumeTaskBudget(req, 100);
      assert.equal(updateCalls.length, 1);
      assert.equal(updateCalls[0].update.$inc.aiExtraCalls, -1, 'Should deduct 1 extra call above base daily call limit');
    } finally {
      Company.findByIdAndUpdate = origFindByIdAndUpdate;
    }
  });

  it('23. Company aiExtraStt extends daily voice STT limit and deducts 1 extra voice note', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const localAiUsage = createMockAiUsageModel();
    const Company = require('../models/Company');
    const origFindByIdAndUpdate = Company.findByIdAndUpdate;
    const updateCalls = [];
    Company.findByIdAndUpdate = async (id, update) => {
      updateCalls.push({ id, update });
      return null;
    };

    try {
      localAiUsage.store.set(`comp-extra-stt:user-extra-stt:${today}:stt`, {
        user: 'user-extra-stt',
        company: 'comp-extra-stt',
        date: today,
        feature: 'stt',
        count: 100,
      });

      const req = {
        user: {
          _id: 'user-extra-stt',
          companyRole: 'employee',
          company: {
            _id: 'comp-extra-stt',
            aiDailyTokenLimit: 25000,
            aiDailyCallLimit: 35,
            aiDailySttLimit: 100,
            aiExtraTokens: 0,
            aiExtraCalls: 0,
            aiExtraStt: 50,
          },
        },
        _deps: { AiUsage: localAiUsage },
      };
      const res = createMockRes();
      let nextCalled = false;

      await aiTaskBudget.aiSttBudget(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true, 'Voice STT must proceed when +50 extra voice notes remain');

      await aiTaskBudget.consumeSttBudget(req);
      assert.equal(updateCalls.length, 1);
      assert.equal(updateCalls[0].update.$inc.aiExtraStt, -1, 'Should deduct 1 aiExtraStt when base STT quota is exhausted');
    } finally {
      Company.findByIdAndUpdate = origFindByIdAndUpdate;
    }
  });

  it('24. Free greetings and acknowledgements bypass daily AI call budget when 40 requests are exhausted', async () => {
    const today = aiTaskBudget.getTodayIstDate();
    const localAiUsage = createMockAiUsageModel();
    localAiUsage.store.set(`comp-free-ack:user-free-ack:${today}:task_agent`, {
      user: 'user-free-ack',
      company: 'comp-free-ack',
      date: today,
      feature: 'task_agent',
      count: 40,
      tokensUsed: 1200,
    });

    for (const phrase of ['Thank you.', 'ok', 'ok wait']) {
      const req = {
        user: { _id: 'user-free-ack', companyRole: 'employee', company: 'comp-free-ack' },
        body: { message: phrase },
        _deps: { AiUsage: localAiUsage },
      };
      const res = createMockRes();
      let nextCalled = false;

      await aiTaskBudget(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true, `"${phrase}" must bypass exhausted 40-request daily limit`);
    }
  });
});

const mongoose = require('mongoose');
const AiChatSession = require('../models/AiChatSession');
const AiUsage = require('../models/AiUsage');
const Company = require('../models/Company');
const User = require('../models/User');
const { getReviewableTerms } = require('../services/ai/aiAssistantAnalytics');
const { getTodayIstDate } = require('../middleware/aiTaskBudget');

const canAggregateAiUsage = () => (
  mongoose.connection.readyState === 1 || AiUsage.aggregate !== mongoose.Model.aggregate
);

async function fetchCompanyUsageByUser(companyId, todayIst) {
  if (!canAggregateAiUsage()) return new Map();
  try {
    const companyObjId = new mongoose.Types.ObjectId(companyId);
    const rows = await AiUsage.aggregate([
      { $match: { company: companyObjId } },
      {
        $group: {
          _id: '$user',
          totalTokens: { $sum: { $ifNull: ['$tokensUsed', 0] } },
          platformTokens: { $sum: { $ifNull: ['$tokensPlatform', 0] } },
          byokTokens: { $sum: { $ifNull: ['$tokensByok', 0] } },
          totalCalls: { $sum: { $ifNull: ['$count', 0] } },
          todayTokens: {
            $sum: { $cond: [{ $eq: ['$date', todayIst] }, { $ifNull: ['$tokensUsed', 0] }, 0] },
          },
          todayCalls: {
            $sum: { $cond: [{ $eq: ['$date', todayIst] }, { $ifNull: ['$count', 0] }, 0] },
          },
        },
      },
    ]);
    const map = new Map();
    for (const row of rows || []) {
      if (!row?._id) continue;
      map.set(String(row._id), {
        totalTokens: Number(row.totalTokens || 0),
        todayTokens: Number(row.todayTokens || 0),
        platformTokens: Number(row.platformTokens || 0),
        byokTokens: Number(row.byokTokens || 0),
        totalCalls: Number(row.totalCalls || 0),
        todayCalls: Number(row.todayCalls || 0),
      });
    }
    return map;
  } catch (err) {
    console.warn('[ai-chat-review] company usage aggregate failed:', err?.message || err);
    return new Map();
  }
}

async function fetchEmployeeUsageSummary(companyId, employeeId, todayIst) {
  const empty = {
    totalTokens: 0,
    todayTokens: 0,
    platformTokens: 0,
    byokTokens: 0,
    totalCalls: 0,
    todayCalls: 0,
    byFeature: {},
  };
  if (!canAggregateAiUsage()) return empty;
  try {
    const rows = await AiUsage.aggregate([
      {
        $match: {
          company: new mongoose.Types.ObjectId(companyId),
          user: new mongoose.Types.ObjectId(employeeId),
        },
      },
      {
        $group: {
          _id: '$feature',
          totalTokens: { $sum: { $ifNull: ['$tokensUsed', 0] } },
          platformTokens: { $sum: { $ifNull: ['$tokensPlatform', 0] } },
          byokTokens: { $sum: { $ifNull: ['$tokensByok', 0] } },
          totalCalls: { $sum: { $ifNull: ['$count', 0] } },
          todayTokens: {
            $sum: { $cond: [{ $eq: ['$date', todayIst] }, { $ifNull: ['$tokensUsed', 0] }, 0] },
          },
          todayCalls: {
            $sum: { $cond: [{ $eq: ['$date', todayIst] }, { $ifNull: ['$count', 0] }, 0] },
          },
        },
      },
    ]);

    const summary = { ...empty, byFeature: {} };
    for (const row of rows || []) {
      const feature = String(row?._id || 'task_agent');
      const totalTokens = Number(row.totalTokens || 0);
      const todayTokens = Number(row.todayTokens || 0);
      const platformTokens = Number(row.platformTokens || 0);
      const byokTokens = Number(row.byokTokens || 0);
      const totalCalls = Number(row.totalCalls || 0);
      const todayCalls = Number(row.todayCalls || 0);

      summary.totalTokens += totalTokens;
      summary.todayTokens += todayTokens;
      summary.platformTokens += platformTokens;
      summary.byokTokens += byokTokens;
      summary.totalCalls += totalCalls;
      summary.todayCalls += todayCalls;
      summary.byFeature[feature] = {
        totalTokens,
        todayTokens,
        platformTokens,
        byokTokens,
        totalCalls,
        todayCalls,
      };
    }
    return summary;
  } catch (err) {
    console.warn('[ai-chat-review] employee usage summary failed:', err?.message || err);
    return empty;
  }
}

const LEGACY_CODE_REPLY_PATTERNS = [
  /daily AI (?:token|call|stt) limit|exceed ho gaya|don't have access to use CIIS AI|request timeout|timed out|could not reach|please login|logo upload error|koi pending spreadsheet/i,
  /^(?:Good (?:morning|afternoon|evening)[^!\n]{0,40}!|Namaste! Main CIIS AI Assistant hoon|Hello! Main CIIS AI Assistant hoon)/i,
  /^(?:I am your CIIS Portal Assistant|Main aapka CIIS Portal Assistant hoon|I am your CIIS AI Assistant!|Main CIIS AI Assistant hoon!|Please take a short break|Aap thoda aaram kijiye|I'm doing great, thank you|Main badhiya hoon|You're very welcome|Aapka swagat hai|Goodbye|Alvida)/i,
  /^(?:What should be the task title\?|Task ka naam kya hoga\?|टास्क का नाम क्या होगा\?|When should this task be completed\?|Please select|Please provide (?:a |the )?(?:description|priority|title|client|project)|Please tell me what changes|Mujhe samajh nahi aaya\.\s*Please select|Priority kya|Description kya|Checkpoints add karne|Koi file ya image attach|Paperclip button dabakar)/i,
  /^(?:Alright, .*cancelled\.|Theek hai, .*cancel kar diya|Ji batayein kya changes|Haan ji! Batayein|Sure, take your time!|Ji bilkul, aaram se!|I have analyzed your spreadsheet|Task payload taiyar nahi hai|📥 )/i,
  /^.+?\sban gaya(?:\s|✅|$)/i,
  /^(?:Personal task ['"]|Task summary |Project ['"].+['"] ke andar task |Client ['"].+['"] (?:ready|ban))/i,
];

const LEGACY_CODE_USER_COMMANDS = /^(?:❌\s*Cancel|Cancel|✏️\s*Edit|Edit|Yes,?\s*create.*|Confirm|Skip(?:\s+all)?|Chhod do|Baaki sab default|Nahi|No|Create (?:a )?personal task\.?|Personal task|Assign task|Create (?:a )?project task\.?|Create (?:a )?client task\.?|✓\s*Create Tasks.*)$/i;

function inferLegacyMessageExecution(message, { index = 0, prevUserText = '' } = {}) {
  const text = typeof message?.text === 'string' ? message.text.trim() : '';
  if (message?.isError === true) {
    return { executionSource: 'code', llmUsed: false, llmCalls: 0, totalTokens: 0, model: null, phases: ['local_guard'], inferred: true };
  }
  if (!text) {
    return { executionSource: 'unknown', llmUsed: null, llmCalls: 0, totalTokens: 0, model: null, phases: [], inferred: true };
  }

  const trimmedPrev = String(prevUserText || '').trim();
  const matchesCodeReply = LEGACY_CODE_REPLY_PATTERNS.some(rx => rx.test(text));
  const matchesCodeUser = Boolean(trimmedPrev && LEGACY_CODE_USER_COMMANDS.test(trimmedPrev));

  if ((index === 0 && /^(?:Good|Namaste|Hello|Hi)\b/i.test(text)) || matchesCodeReply || matchesCodeUser) {
    return {
      executionSource: 'code',
      llmUsed: false,
      llmCalls: 0,
      totalTokens: 0,
      model: null,
      phases: ['local_code'],
      inferred: true,
    };
  }

  return {
    executionSource: 'llm',
    llmUsed: true,
    llmCalls: 1,
    totalTokens: 0,
    model: null,
    phases: ['llm_inferred'],
    inferred: true,
  };
}

function extractMessageExecution(message, context = {}) {
  const exec = message?.execution || message?.meta;
  if (!exec || typeof exec !== 'object') {
    return inferLegacyMessageExecution(message, context);
  }

  let executionSource = 'unknown';
  if (exec.executionSource === 'llm' || exec.llmUsed === true || exec.agentic === true || Number(exec.totalTokens) > 0) {
    executionSource = 'llm';
  } else if (exec.executionSource === 'code' || exec.llmUsed === false) {
    executionSource = 'code';
  }

  if (executionSource === 'unknown') {
    return inferLegacyMessageExecution(message, context);
  }

  const llmUsed = executionSource === 'llm';
  const totalTokens = Math.max(0, Math.round(Number(exec.totalTokens ?? exec.tokensUsed ?? 0) || 0));
  const llmCalls = llmUsed ? Math.max(1, Math.round(Number(exec.llmCalls || 1) || 1)) : 0;
  const model = typeof exec.model === 'string' && exec.model.trim() && exec.model !== 'local'
    ? exec.model.trim()
    : null;
  const phases = Array.isArray(exec.phases) ? exec.phases.filter(Boolean).map(String) : [];

  return {
    executionSource,
    llmUsed,
    llmCalls,
    totalTokens,
    model,
    phases,
    inferred: false,
  };
}

exports.listEmployees = async (req, res) => {
  try {
    const companyId = String(req.query.companyId || '');
    if (!mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: 'Valid companyId is required.' });
    }
    const companyExists = await Company.exists({ _id: companyId });
    if (!companyExists) return res.status(404).json({ success: false, message: 'Company not found.' });

    const todayIst = getTodayIstDate();
    const [employees, usageByUser] = await Promise.all([
      User.find({ company: companyId, isActive: { $ne: false } })
        .select('name email employeeId isActive')
        .sort({ name: 1 })
        .limit(2000)
        .lean(),
      fetchCompanyUsageByUser(companyId, todayIst),
    ]);

    const activeEmployees = (employees || []).filter(employee => employee?.isActive !== false);

    return res.json({
      success: true,
      employees: activeEmployees.map(employee => {
        const usage = usageByUser.get(String(employee._id)) || {
          totalTokens: 0,
          todayTokens: 0,
          platformTokens: 0,
          byokTokens: 0,
          totalCalls: 0,
          todayCalls: 0,
        };
        return {
          id: String(employee._id),
          name: employee.name || 'Employee',
          email: employee.email || '',
          employeeId: employee.employeeId || '',
          active: true,
          ...usage,
        };
      }),
      limited: employees.length === 2000,
    });
  } catch (error) {
    console.error('[ai-chat-review] employee list failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load company employees.' });
  }
};

exports.listEmployeeSessions = async (req, res) => {
  try {
    const companyId = String(req.query.companyId || '');
    const employeeId = String(req.query.employeeId || '');
    if (!mongoose.Types.ObjectId.isValid(companyId) || !mongoose.Types.ObjectId.isValid(employeeId)) {
      return res.status(400).json({ success: false, message: 'Select a valid company and employee.' });
    }

    const employee = await User.findOne({ _id: employeeId, company: companyId })
      .select('name email employeeId isActive')
      .lean();
    if (!employee) return res.status(404).json({ success: false, message: 'Employee does not belong to this company.' });

    const todayIst = getTodayIstDate();
    const [sessions, employeeUsage] = await Promise.all([
      AiChatSession.find({
        user: employeeId,
        $or: [{ company: companyId }, { company: null }],
      })
        .select('sessionId title timestamp messages language status createdAt updatedAt')
        .sort({ timestamp: -1, updatedAt: -1 })
        .limit(30)
        .lean(),
      fetchEmployeeUsageSummary(companyId, employeeId, todayIst),
    ]);

    let trackedSessionLlmMessages = 0;
    let trackedSessionCodeMessages = 0;
    let trackedSessionTokens = 0;

    const mappedSessions = (sessions || []).map(session => {
      const rawMessages = Array.isArray(session.messages) ? session.messages : [];
      const extractedExecutions = rawMessages.map((msg, idx) => {
        if (msg?.role === 'user') return null;
        const prevMsg = idx > 0 && rawMessages[idx - 1]?.role === 'user' ? rawMessages[idx - 1] : null;
        return extractMessageExecution(msg, { index: idx, prevUserText: prevMsg?.text || '' });
      });

      let llmMessages = 0;
      let codeMessages = 0;
      let untrackedMessages = 0;
      let sessionTokens = 0;

      const mappedMessages = rawMessages.map((message, index) => {
        const role = message?.role === 'user' ? 'user' : 'assistant';
        const text = typeof message?.text === 'string' ? message.text : '';
        const execution = role === 'assistant' ? extractedExecutions[index] : null;
        // Link a user prompt to the execution telemetry of its immediate assistant reply
        const pairedAssistant = role === 'user' && rawMessages[index + 1]?.role !== 'user'
          ? extractedExecutions[index + 1]
          : null;

        if (role === 'assistant' && execution) {
          if (execution.executionSource === 'llm') {
            llmMessages += 1;
            trackedSessionLlmMessages += 1;
            sessionTokens += execution.totalTokens;
            trackedSessionTokens += execution.totalTokens;
          } else if (execution.executionSource === 'code') {
            codeMessages += 1;
            trackedSessionCodeMessages += 1;
          } else {
            untrackedMessages += 1;
          }
        }

        return {
          id: String(message?.id || `${role}-${index}`),
          role,
          text,
          // Candidates are a review aid from the current shortcut vocabulary,
          // not a claim that the LLM itself cannot understand these words.
          candidateTerms: role === 'user' ? getReviewableTerms(text) : [],
          timestamp: message?.timestamp || message?.createdAt || null,
          ...(execution ? { execution } : {}),
          ...(pairedAssistant && pairedAssistant.executionSource !== 'unknown'
            ? { responseExecution: pairedAssistant }
            : {}),
        };
      });

      return {
        id: session.sessionId,
        title: session.title || 'Conversation',
        timestamp: Number(session.timestamp) || new Date(session.updatedAt || session.createdAt || Date.now()).getTime(),
        language: session.language || 'unknown',
        status: session.status || 'open',
        stats: {
          llmMessages,
          codeMessages,
          untrackedMessages,
          sessionTokens,
        },
        messages: mappedMessages,
      };
    });

    return res.json({
      success: true,
      employee: {
        id: String(employee._id),
        name: employee.name || 'Employee',
        email: employee.email || '',
        employeeId: employee.employeeId || '',
        active: employee.isActive !== false,
      },
      employeeUsage: {
        ...employeeUsage,
        sessionSummary: {
          llmMessages: trackedSessionLlmMessages,
          codeMessages: trackedSessionCodeMessages,
          sessionTokens: trackedSessionTokens,
        },
      },
      sessions: mappedSessions,
    });
  } catch (error) {
    console.error('[ai-chat-review] session list failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load employee chat history.' });
  }
};

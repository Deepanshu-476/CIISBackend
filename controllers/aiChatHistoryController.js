const mongoose = require('mongoose');
const AiChatSession = require('../models/AiChatSession');
const { getEmployeeTokenUsageSummary } = require('../middleware/aiTaskBudget');

const emitAiSessionEvent = (userId, eventName, payload) => {
  try {
    if (!userId || !global?.io) return;
    global.io.to(`user:${String(userId)}`).emit(eventName, payload);
  } catch (_) {}
};

const safeTokenUsageSummary = async (user) => {
  try {
    if (!user || mongoose.connection.readyState !== 1) return null;
    return await getEmployeeTokenUsageSummary(user);
  } catch (_) {
    return null;
  }
};

const MAX_SESSIONS_PER_USER = 30;
const MAX_MESSAGES_PER_SESSION = 200;

const getUserId = (req) => {
  const raw = req.user?._id || req.user?.id || '';
  return mongoose.Types.ObjectId.isValid(String(raw)) ? String(raw) : '';
};

const getCompanyId = (req) => {
  const raw = req.user?.company?._id || req.user?.company || req.user?.companyId || '';
  return mongoose.Types.ObjectId.isValid(String(raw)) ? String(raw) : null;
};

const sanitizeJsonValue = (value, depth = 0) => {
  if (depth > 8 || value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.length > 16000 ? value.slice(0, 16000) : value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map(item => sanitizeJsonValue(item, depth + 1)).filter(v => v !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key === 'file' || key === 'uri' || key === 'blob' || key === 'rawFile') continue;
      const cleaned = sanitizeJsonValue(val, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return undefined;
};

const normalizeExecutionTelemetry = (raw) => {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw.executionSource === 'llm' || raw.llmUsed === true
    ? 'llm'
    : (raw.executionSource === 'code' || raw.llmUsed === false ? 'code' : undefined);
  if (!source) return undefined;
  const llmUsed = source === 'llm';
  const totalTokens = Math.max(0, Math.round(Number(raw.totalTokens ?? raw.tokensUsed ?? 0) || 0));
  const llmCalls = llmUsed ? Math.max(1, Math.round(Number(raw.llmCalls || 1) || 1)) : 0;
  const phases = Array.isArray(raw.phases)
    ? raw.phases.map(p => String(p || '').trim().slice(0, 64)).filter(Boolean).slice(0, 10)
    : [];
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 120) : undefined;
  return {
    executionSource: source,
    llmUsed,
    llmCalls,
    totalTokens,
    phases,
    ...(model ? { model } : {}),
  };
};

const sanitizeMessages = (rawMessages = []) => {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages
    .slice(-MAX_MESSAGES_PER_SESSION)
    .map((msg, idx) => {
      if (!msg || typeof msg !== 'object') return null;
      const role = msg.role === 'user' ? 'user' : 'assistant';
      const cleaned = sanitizeJsonValue(msg, 0) || {};
      const execution = normalizeExecutionTelemetry(cleaned.execution || cleaned.meta);
      return {
        ...cleaned,
        id: String(cleaned.id || `${role}-${idx}-${Date.now()}`).slice(0, 120),
        role,
        text: typeof cleaned.text === 'string' ? cleaned.text : String(cleaned.text || ''),
        ...(execution ? { execution } : {}),
      };
    })
    .filter(Boolean);
};

const serializeSession = (doc) => ({
  id: doc.sessionId,
  title: doc.title || 'Conversation',
  timestamp: Number(doc.timestamp) || new Date(doc.updatedAt || doc.createdAt || Date.now()).getTime(),
  messages: Array.isArray(doc.messages) ? doc.messages : [],
  draft: doc.draft || null,
  result: doc.result || null,
  payload: doc.payload || doc.result?.payload || null,
  status: doc.status || doc.result?.status || 'open',
  language: doc.language || 'en',
  entityContext: doc.entityContext || null,
  lastCreatedTask: doc.lastCreatedTask?.id && doc.lastCreatedTask?.taskType ? {
    id: String(doc.lastCreatedTask.id),
    taskType: doc.lastCreatedTask.taskType,
    ...(doc.lastCreatedTask.title ? { title: String(doc.lastCreatedTask.title).slice(0, 200) } : {}),
  } : null,
});

exports.listSessions = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Not authorized' });
    }
    const companyId = getCompanyId(req);
    const query = companyId
      ? { user: userId, $or: [{ company: companyId }, { company: null }] }
      : { user: userId };

    const docs = await AiChatSession.find(query)
      .sort({ timestamp: -1, updatedAt: -1 })
      .limit(MAX_SESSIONS_PER_USER)
      .lean();

    const tokenUsage = await safeTokenUsageSummary(req.user);

    return res.json({
      success: true,
      sessions: docs.map(serializeSession),
      ...(tokenUsage ? { tokenUsage } : {}),
    });
  } catch (error) {
    console.error('AI chat history list error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load chat history' });
  }
};

exports.upsertSession = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Not authorized' });
    }
    const sessionId = String(req.params.sessionId || req.body?.id || '').trim();
    if (!sessionId || sessionId.length > 120) {
      return res.status(400).json({ success: false, message: 'Valid sessionId is required' });
    }

    const messages = sanitizeMessages(req.body?.messages);
    const firstUserMsg = messages.find(m => m.role === 'user');
    if (!firstUserMsg) {
      return res.status(400).json({ success: false, message: 'At least one user message is required' });
    }

    const rawTimestamp = Number(req.body?.timestamp);
    const timestamp = Number.isFinite(rawTimestamp) && rawTimestamp > 0 ? rawTimestamp : Date.now();
    const rawTitle = String(req.body?.title || firstUserMsg.text || 'Conversation').trim();
    const title = (rawTitle || 'Conversation').slice(0, 160);
    const companyId = getCompanyId(req);

    const draft = req.body?.draft !== undefined ? sanitizeJsonValue(req.body.draft) : null;
    const result = req.body?.result !== undefined ? sanitizeJsonValue(req.body.result) : null;
    const payload = req.body?.payload !== undefined
      ? sanitizeJsonValue(req.body.payload)
      : (result?.payload || null);
    const status = String(req.body?.status || result?.status || 'open').trim().slice(0, 64) || 'open';
    const language = String(req.body?.language || 'en').trim().slice(0, 16) || 'en';
    const entityContext = req.body?.entityContext !== undefined ? sanitizeJsonValue(req.body.entityContext) : null;
    const rawReceipt = req.body?.lastCreatedTask;
    const lastCreatedTask = rawReceipt && typeof rawReceipt === 'object' &&
      mongoose.Types.ObjectId.isValid(String(rawReceipt.id || '')) &&
      ['task', 'project_task', 'client_task'].includes(rawReceipt.taskType)
      ? {
        id: String(rawReceipt.id),
        taskType: rawReceipt.taskType,
        ...(typeof rawReceipt.title === 'string' ? { title: rawReceipt.title.trim().slice(0, 200) } : {}),
      }
      : null;

    const saved = await AiChatSession.findOneAndUpdate(
      { user: userId, sessionId },
      {
        $set: {
          company: companyId,
          title,
          timestamp,
          messages,
          draft,
          result,
          payload,
          status,
          language,
          entityContext,
          lastCreatedTask,
        },
        $setOnInsert: { user: userId, sessionId },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    // Best-effort pruning to keep at most MAX_SESSIONS_PER_USER recent sessions per user.
    const staleDocs = await AiChatSession.find({ user: userId })
      .sort({ timestamp: -1, updatedAt: -1 })
      .skip(MAX_SESSIONS_PER_USER)
      .select('_id')
      .lean();
    if (staleDocs.length > 0) {
      await AiChatSession.deleteMany({ _id: { $in: staleDocs.map(d => d._id) } });
    }

    const serialized = serializeSession(saved);
    const tokenUsage = await safeTokenUsageSummary(req.user);
    emitAiSessionEvent(userId, 'ai:sessions-updated', { action: 'upsert', session: serialized });
    if (tokenUsage) {
      emitAiSessionEvent(userId, 'ai:usage-updated', { tokenUsage });
    }

    return res.json({
      success: true,
      session: serialized,
      ...(tokenUsage ? { tokenUsage } : {}),
    });
  } catch (error) {
    console.error('AI chat history save error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save chat history' });
  }
};

exports.deleteSession = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Not authorized' });
    }
    const sessionId = String(req.params.sessionId || '').trim();
    if (!sessionId) {
      return res.status(400).json({ success: false, message: 'Valid sessionId is required' });
    }

    await AiChatSession.deleteOne({ user: userId, sessionId });
    emitAiSessionEvent(userId, 'ai:sessions-updated', { action: 'delete', sessionId });
    return res.json({ success: true });
  } catch (error) {
    console.error('AI chat history delete error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete chat history' });
  }
};

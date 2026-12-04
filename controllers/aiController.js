const mongoose = require('mongoose');
const { parseRequestSchema } = require('../services/ai/aiSchemas');
const { parseTaskRequest, parseProjectStatusChange, isTaskCreationStatusQuery } = require('../services/ai/taskAgentService');
const { hasLLM } = require('../services/ai/llm');
const { transcribeAudio } = require('../services/ai/transcribeService');
const { recordTurn: recordAiAnalytics } = require('../services/ai/aiAssistantAnalytics');
const { consumeSttBudget, getEmployeeTokenUsageSummary } = require('../middleware/aiTaskBudget');

const sttEntityCache = new Map();
const STT_ENTITY_CACHE_MS = 60000;

async function getCompanySttEntityNames(companyCode) {
  const code = String(companyCode || '').trim();
  if (!code || mongoose.connection.readyState !== 1) return [];
  const cached = sttEntityCache.get(code);
  if (cached && cached.expiresAt > Date.now()) return cached.names;

  try {
    const User = mongoose.models.User || require('../models/User');
    const Client = mongoose.models.Client || require('../HR-CDS/models/Client');
    const ProjectMod = mongoose.models.Project || require('../HR-CDS/models/Project').Project;
    const [users, projects, clients] = await Promise.all([
      User.find({ companyCode: code, isActive: { $ne: false } }).select('name').limit(25).lean(),
      ProjectMod.find({ companyCode: code, isActive: { $ne: false } }).select('projectName').limit(15).lean(),
      Client.find({ companyCode: code }).select('client').limit(15).lean(),
    ]);
    const names = [
      ...users.map(u => u.name),
      ...projects.map(p => p.projectName),
      ...clients.map(c => c.client),
    ].filter(Boolean);
    sttEntityCache.set(code, { names, expiresAt: Date.now() + STT_ENTITY_CACHE_MS });
    return names;
  } catch {
    return [];
  }
}

const emitTokenUsageUpdate = (user, tokenUsage) => {
  try {
    const userId = user?._id || user?.id;
    if (!userId || !tokenUsage || !global?.io) return;
    global.io.to(`user:${String(userId)}`).emit('ai:usage-updated', { tokenUsage });
  } catch (_) {}
};



exports.parseTask = async (req, res, deps = {}) => {
  try {
    const companyCode = req.user?.companyCode || req.user?.company?.companyCode;
    if (!companyCode) {
      return res.status(403).json({
        success: false,
        error: 'Company code missing. Please login again.'
      });
    }

    const validation = parseRequestSchema.safeParse(req.body);
    if (!validation.success) {
      console.warn('[aiController.parseTask] Validation failed:', JSON.stringify(validation.error.issues, null, 2));
      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: validation.error.issues.map(issue => ({
          field: issue.path.join('.'),
          message: issue.message
        }))
      });
    }

    const { message, language, draft, pick, action, lastCreatedTask } = validation.data;

    // Verify LLM provider is configured if free-text message extraction is needed
    if (!action && message && !parseProjectStatusChange(message) && !isTaskCreationStatusQuery(message)) {
      hasLLM();
    }

    const activeDeps = { ...(req?._deps || deps), allowedIntents: req.body?.allowedIntents };
    const result = await parseTaskRequest({
      req,
      message,
      language,
      draft,
      pick,
      action,
      lastCreatedTask,
    }, activeDeps);

    const analyticsEntityNames = await getCompanySttEntityNames(companyCode);
    await recordAiAnalytics({
      req,
      message,
      result,
      path: result?.meta?.llmUsed ? 'llm' : 'local',
      language,
      tokens: result?.meta?.totalTokens,
      entityNames: analyticsEntityNames,
    });

    if (result && typeof result === 'object') {
      if (!result.tokenUsage) {
        try {
          const tokenUsage = await getEmployeeTokenUsageSummary(req.user);
          if (tokenUsage) result.tokenUsage = tokenUsage;
        } catch (_) {}
      }
      if (result.tokenUsage) {
        emitTokenUsageUpdate(req.user, result.tokenUsage);
      }
    }

    if (result?.taskUpdated && result.updatedTaskId) {
      try {
        const userId = req.user?._id || req.user?.id;
        if (userId && global.io) {
          global.io.to(`user:${String(userId)}`).emit('ai:task-updated', {
            taskId: String(result.updatedTaskId),
          });
        }
      } catch (_) {}
    }

    if (result?.projectUpdated && result.updatedProjectId) {
      try {
        const userId = req.user?._id || req.user?.id;
        if (userId && global.io) {
          global.io.to(`user:${String(userId)}`).emit('ai:project-updated', {
            projectId: String(result.updatedProjectId),
          });
        }
      } catch (_) {}
    }

    return res.status(200).json(result);
  } catch (error) {
    if (error?.code === 'LLM_NOT_CONFIGURED') {
      return res.status(503).json({
        success: false,
        code: 'LLM_NOT_CONFIGURED',
        message: 'AI Task Agent is currently not configured on this server.'
      });
    }

    if (error?.code === 'LLM_AUTH') {
      return res.status(503).json({
        success: false,
        code: 'LLM_AUTH',
        message: 'AI service key is invalid'
      });
    }

    if (error?.code === 'LLM_MODEL') {
      return res.status(503).json({
        success: false,
        code: 'LLM_MODEL',
        message: 'AI model not available'
      });
    }

    if (error?.code === 'LLM_RATE_LIMIT') {
      return res.status(429).json({
        success: false,
        code: 'LLM_RATE_LIMIT',
        message: 'AI busy, try again in a minute'
      });
    }

    if (error?.code === 'LLM_NETWORK') {
      return res.status(502).json({
        success: false,
        code: 'LLM_NETWORK',
        message: 'AI service is unreachable. Please try again.'
      });
    }

    if (error?.code === 'LLM_BAD_OUTPUT') {
      return res.status(502).json({
        success: false,
        code: 'LLM_BAD_OUTPUT',
        message: 'Samajh nahi paaya, kripya dobara bolein'
      });
    }

    console.error('❌ AI task agent error:', error);
    return res.status(502).json({
      success: false,
      message: 'AI processing service is temporarily unavailable. Please try again.'
    });
  }
};

exports.transcribe = async (req, res, deps = {}) => {
  try {
    const companyCode = req.user?.companyCode || req.user?.company?.companyCode;
    if (!companyCode) {
      return res.status(403).json({
        success: false,
        error: 'Company code missing. Please login again.'
      });
    }

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        error: "Audio file is required in 'audio' field."
      });
    }

    const transcribeFn = (req?._deps && req._deps.transcribeAudio) || (deps && deps.transcribeAudio) || transcribeAudio;
    const consumeBudgetFn = (req?._deps && req._deps.consumeSttBudget) || (deps && deps.consumeSttBudget) || consumeSttBudget;
    const entityNames = transcribeFn === transcribeAudio
      ? await getCompanySttEntityNames(companyCode)
      : [];

    const result = await transcribeFn(req.file.buffer, {
      mimetype: req.file.mimetype,
      originalname: req.file.originalname,
      size: req.file.size,
      language: req.body?.language || 'hi',
      entityNames,
    });

    await recordAiAnalytics({ req, message: result.text, language: result.language || req.body?.language || 'hi', stt: true, audioSeconds: result.duration, entityNames });

    try {
      await consumeBudgetFn(req);
    } catch (budgetErr) {
      console.error('consumeSttBudget error:', budgetErr?.message || budgetErr);
    }

    let tokenUsage = null;
    try {
      tokenUsage = await getEmployeeTokenUsageSummary(req.user);
      if (tokenUsage) emitTokenUsageUpdate(req.user, tokenUsage);
    } catch (_) {}

    return res.status(200).json({
      success: true,
      text: result.text || '',
      duration: result.duration,
      language: result.language,
      ...(tokenUsage ? { tokenUsage } : {}),
    });
  } catch (error) {
    if (error?.code === 'STT_NO_SPEECH') {
      return res.status(400).json({
        success: false,
        code: 'STT_NO_SPEECH',
        message: error.message || 'Awaaz saaf nahi aayi, dobara bolein'
      });
    }
    if (error?.code === 'STT_BAD_AUDIO') {
      return res.status(400).json({
        success: false,
        code: 'STT_BAD_AUDIO',
        message: 'Awaaz record theek se nahi hui, dobara bolein'
      });
    }
    if (error?.code === 'STT_FORMAT_ERROR' || error?.code === 'STT_INVALID_FORMAT') {
      return res.status(400).json({
        success: false,
        code: 'STT_FORMAT_ERROR',
        message: 'Mic ki awaaz format support nahi hua'
      });
    }
    if (error?.code === 'STT_AUTH' || error?.code === 'LLM_AUTH') {
      return res.status(503).json({
        success: false,
        code: 'STT_AUTH',
        message: 'AI key problem. Admin se contact karein.'
      });
    }
    if (error?.code === 'STT_MODEL' || error?.code === 'LLM_MODEL') {
      return res.status(503).json({
        success: false,
        code: 'STT_MODEL',
        message: 'AI transcription model not available'
      });
    }
    if (error?.code === 'STT_RATE_LIMIT' || error?.code === 'LLM_RATE_LIMIT' || error?.status === 429) {
      return res.status(429).json({
        success: false,
        code: 'STT_RATE_LIMIT',
        message: 'Voice transcription limit exceed ho gayi hai. Thodi der baad try karein.'
      });
    }
    if (error?.code === 'STT_NETWORK' || error?.code === 'LLM_NETWORK') {
      return res.status(502).json({
        success: false,
        code: 'STT_NETWORK',
        message: 'AI service is unreachable. Please try again.'
      });
    }
    if (error?.code === 'STT_BAD_OUTPUT' || error?.code === 'LLM_BAD_OUTPUT') {
      return res.status(502).json({
        success: false,
        code: 'STT_BAD_OUTPUT',
        message: 'Samajh nahi paaya, kripya dobara bolein'
      });
    }

    console.error('❌ AI transcription error:', error?.code || error?.message || 'UNKNOWN');
    return res.status(502).json({
      success: false,
      code: error?.code || 'STT_ERROR',
      message: 'AI transcription service is temporarily unavailable. Please try again.'
    });
  }
};

exports.parseCsvTasks = async (req, res) => {
  try {
    const companyId = req.user?.company?._id || req.user?.company;
    const taskType = req.body?.taskType || 'auto';

    let csvBuffer = req.file?.buffer;
    if (!csvBuffer && req.body?.csvText) {
      csvBuffer = Buffer.from(req.body.csvText, 'utf8');
    }

    const { parseBulkTasksCsv } = require('../services/ai/bulkTaskCsvService');
    const result = await parseBulkTasksCsv(csvBuffer, taskType, companyId, null, req.file?.originalname || '');
    if (result.taskType === 'assigned') {
      const { hasPageAccess } = require('../middleware/pageAccess');
      if (!await hasPageAccess(req.user, { paths: ['/ciisUser/admin-task-create'], action: 'edit' })) {
        return res.status(403).json({ success: false, message: 'Admin Create Task edit access is required.' });
      }
    }

    let tokenUsage = null;
    try {
      tokenUsage = await getEmployeeTokenUsageSummary(req.user);
      if (tokenUsage) emitTokenUsageUpdate(req.user, tokenUsage);
    } catch (_) {}

    return res.status(200).json({
      success: true,
      data: result,
      ...(tokenUsage ? { tokenUsage } : {}),
    });
  } catch (error) {
    console.error('parseCsvTasks error:', error);
    return res.status(400).json({
      success: false,
      message: error.message || 'CSV parse karne mein error aayi.',
    });
  }
};

exports.createBulkTasks = async (req, res) => {
  try {
    const companyId = req.user?.company?._id || req.user?.company;
    const companyCode = req.user?.companyCode || req.user?.company?.companyCode;
    const createdBy = req.user?._id || req.user?.id;
    const { tasks, taskType = 'self', importId } = req.body;

    if (!Array.isArray(tasks) || tasks.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No tasks provided to create.',
      });
    }

    if (!companyId || !companyCode || !createdBy || !['self', 'assigned'].includes(taskType)) {
      return res.status(400).json({ success: false, message: 'Company context and a valid task type are required.' });
    }
    if (taskType === 'assigned') {
      const { hasPageAccess } = require('../middleware/pageAccess');
      if (!await hasPageAccess(req.user, { paths: ['/ciisUser/admin-task-create'], action: 'edit' })) {
        return res.status(403).json({ success: false, message: 'Admin Create Task edit access is required.' });
      }
    }

    if (importId !== undefined && (typeof importId !== 'string' || !/^[a-z0-9-]{12,80}$/i.test(importId))) {
      return res.status(400).json({ success: false, message: 'Invalid import identifier.' });
    }

    const { createBulkTasks } = require('../services/ai/bulkTaskCsvService');
    const result = await createBulkTasks({
      companyCode,
      companyId,
      createdBy,
      tasks,
      taskType,
      importId,
      req,
    });

    let tokenUsage = null;
    try {
      tokenUsage = await getEmployeeTokenUsageSummary(req.user);
      if (tokenUsage) emitTokenUsageUpdate(req.user, tokenUsage);
    } catch (_) {}

    return res.status(201).json({
      success: true,
      message: `${result.count} tasks successfully create ho gaye!`,
      count: result.count,
      tasks: result.tasks,
      ...(tokenUsage ? { tokenUsage } : {}),
    });
  } catch (error) {
    if (error.code === 'INVALID_BULK_TASK' || error.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error('createBulkTasks error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Tasks create karne mein error aayi.',
    });
  }
};

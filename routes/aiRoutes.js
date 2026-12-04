const express = require('express');
const router = express.Router();
const path = require('path');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { protect, restrictTo } = require('../middleware/authMiddleware');
const aiTaskBudget = require('../middleware/aiTaskBudget');
const aiTimeGate = require('../middleware/aiTimeGate');
const aiController = require('../controllers/aiController');
const aiChatHistoryController = require('../controllers/aiChatHistoryController');
const insights = require('../controllers/aiInsightsController');
const aiExecutiveController = require('../controllers/aiExecutiveController');
const aiAssistantAnalyticsController = require('../controllers/aiAssistantAnalyticsController');
const aiSuperadminChatReviewController = require('../controllers/aiSuperadminChatReviewController');
const employeePerformanceController = require('../controllers/employeePerformanceController');
const { requirePlatformOwner } = require('../middleware/authMiddleware');

const aiParseLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || 'anon'),
  validate: { keyGeneratorIpFallback: false },
  message: {
    success: false,
    message: 'Too many requests. Please try again later.'
  }
});

const aiSttLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 100,
  skipFailedRequests: true,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || 'anon'),
  validate: { keyGeneratorIpFallback: false },
  message: {
    success: false,
    message: 'Too many transcription requests. Please try again in a minute.'
  }
});

const aiInsightsLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || 'anon'),
  validate: { keyGeneratorIpFallback: false },
  message: {
    success: false,
    message: 'Too many insight requests. Please try again in a minute.'
  }
});

const ALLOWED_MIME_TYPES = new Set([
  'audio/webm',
  'video/webm',
  'audio/ogg',
  'video/ogg',
  'application/ogg',
  'audio/mp4',
  'video/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/m4a',
  'audio/x-m4a',
]);

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    // Strip parameters such as ;codecs=opus
    const rawMime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedExts = ['.webm', '.ogg', '.mp4', '.wav', '.mp3', '.mpeg', '.m4a'];

    if (ALLOWED_MIME_TYPES.has(rawMime) || allowedExts.includes(ext)) {
      return cb(null, true);
    }

    const err = new Error('Invalid audio format. Allowed: webm, ogg, mp4, wav, mpeg, m4a');
    err.code = 'INVALID_AUDIO_FORMAT';
    return cb(err, false);
  },
}).single('audio');

const handleAudioUpload = (req, res, next) => {
  audioUpload(req, res, (err) => {
    if (err) {
      if ((err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') || err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          code: 'STT_FILE_TOO_LARGE',
          error: 'Audio file too large. Maximum size is 5 MB.',
          message: 'Audio file too large. Maximum size is 5 MB.',
        });
      }
      return res.status(400).json({
        success: false,
        code: 'STT_INVALID_FORMAT',
        error: err.message || 'Mic ki awaaz format support nahi hua.',
        message: err.message || 'Mic ki awaaz format support nahi hua.',
      });
    }
    if (!req.file) {
      return res.status(400).json({
        success: false,
        code: 'STT_NO_FILE',
        error: "Audio file is required in 'audio' field.",
        message: "Audio file is required in 'audio' field.",
      });
    }
    next();
  });
};

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.csv', '.txt', '.xlsx', '.xls'].includes(ext)) {
      return cb(null, true);
    }
    const err = new Error('Invalid file format. Allowed: .csv, .xlsx, .txt');
    err.code = 'INVALID_CSV_FORMAT';
    return cb(err, false);
  },
}).single('file');

const handleCsvUpload = (req, res, next) => {
  csvUpload(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        code: 'CSV_UPLOAD_ERROR',
        message: err.message || 'CSV file upload failed',
      });
    }
    next();
  });
};

// ---- Voice Task Agent (time-gate yahan NAHI lagta: employee din mein bhi task bana sake) ----
router.get('/task-agent/entitlement', protect, async (req, res) => {
  try {
    const companyId = req.user?.company?._id || req.user?.company;
    const limits = await aiTaskBudget.getCompanyAiLimits(companyId);
    const totalAllowedTokens = (limits.tokenLimit || 0) + (limits.extraTokens || 0);
    const isPrivileged = aiTaskBudget.isOwnerOrAdmin(req.user);

    if (limits.aiApiKeySource !== 'client' && totalAllowedTokens <= 0) {
      return res.json({
        success: true,
        hasAiAccess: false,
        code: 'AI_SUBSCRIPTION_REQUIRED',
        message: 'To automate your portal through CIIS AI Assistant, please upgrade your company plan.',
      });
    }

    if (!isPrivileged && req.user?.aiConfig && req.user.aiConfig.enabled === false) {
      return res.json({
        success: true,
        hasAiAccess: false,
        code: 'AI_ACCESS_DISABLED_BY_ADMIN',
        message: "You don't have access to use CIIS AI. Please contact your company administrator.",
      });
    }

    const tokenUsage = await aiTaskBudget.getEmployeeTokenUsageSummary(req.user);

    return res.json({
      success: true,
      hasAiAccess: true,
      code: null,
      tokenUsage,
    });
  } catch (err) {
    console.error('AI entitlement check error:', err);
    return res.json({ success: true, hasAiAccess: true, code: null });
  }
});
router.post('/task-agent/parse', protect, aiParseLimiter, aiTaskBudget, aiController.parseTask);
router.get('/performance/report', protect, aiInsightsLimiter, aiTaskBudget, employeePerformanceController.getReport);
router.post('/transcribe', protect, aiSttLimiter, aiTaskBudget.aiSttBudget, handleAudioUpload, aiController.transcribe);
router.post('/task-agent/parse-csv', protect, aiParseLimiter, aiTaskBudget, handleCsvUpload, aiController.parseCsvTasks);
router.post('/task-agent/bulk-create', protect, aiParseLimiter, aiTaskBudget, aiController.createBulkTasks);
router.get('/task-agent/sessions', protect, aiChatHistoryController.listSessions);
router.put('/task-agent/sessions/:sessionId', protect, aiChatHistoryController.upsertSession);
router.delete('/task-agent/sessions/:sessionId', protect, aiChatHistoryController.deleteSession);

// Aggregate-only AI usage analytics and phrase rules; never returns chat transcripts.
router.get('/superadmin/analytics', protect, requirePlatformOwner, aiAssistantAnalyticsController.getAnalytics);
router.get('/superadmin/phrase-rules', protect, requirePlatformOwner, aiAssistantAnalyticsController.listRules);
router.post('/superadmin/phrase-rules/test', protect, requirePlatformOwner, aiAssistantAnalyticsController.testRule);
router.post('/superadmin/phrase-rules', protect, requirePlatformOwner, aiAssistantAnalyticsController.saveRule);
router.delete('/superadmin/phrase-rules/:ruleId', protect, requirePlatformOwner, aiAssistantAnalyticsController.deleteRule);
router.get('/superadmin/chat-review/employees', protect, requirePlatformOwner, aiSuperadminChatReviewController.listEmployees);
router.get('/superadmin/chat-review/sessions', protect, requirePlatformOwner, aiSuperadminChatReviewController.listEmployeeSessions);

// ---- Insights ----
// Employee wrap-up summary: employees ke liye 5-7 PM IST window, Owner/Admin 24/7 (aiTimeGate khud skip karta hai)
router.get('/daily-summary', protect, aiInsightsLimiter, aiTimeGate, insights.getDailySummary);
router.get('/performance/report', protect, aiInsightsLimiter, aiTaskBudget, insights.getPerformanceReport);
// CEO / Executive radar: sirf Owner/Admin (employee ko 403)
router.get('/executive-insights', protect, restrictTo('Owner', 'Admin'), aiExecutiveController.getExecutiveInsights);

module.exports = router;
router.handleAudioUpload = handleAudioUpload;
router.aiSttLimiter = aiSttLimiter;
router.aiInsightsLimiter = aiInsightsLimiter;

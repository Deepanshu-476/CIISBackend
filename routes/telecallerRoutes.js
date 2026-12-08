const router = require('express').Router();
const mongoose = require('mongoose');
const Company = require('../models/Company');
const { protect } = require('../middleware/authMiddleware');
const controller = require('../controllers/telecallerController');
const { requireCrmPagePermission } = require('../middleware/crmPagePermission');

router.use(protect);
const pages = ['dashboard', 'call-dashboard', 'assigned-calls', 'todays-calls', 'pending-calls', 'scheduled-calls', 'completed-calls', 'call-history', 'follow-ups', 'converted-leads', 'call-workspace', 'lead-detail', 'add-lead'];
const enabled = (keys, slug) => !keys.size ||
  ['crm', 'admin-telecaller', 'telecaller', `admin-telecaller-${slug}`, `ciisuser/telecaller/${slug}`, `telecaller/${slug}`]
    .some(key => keys.has(key));

router.use(async (req, res, next) => {
  try {
    const company = req.user?.company?._id || req.user?.company || req.user?.companyId;
    if (!mongoose.isValidObjectId(company) || !mongoose.isValidObjectId(req.user?._id || req.user?.id)) {
      return res.status(403).json({ message: 'A valid company user is required.' });
    }
    const record = await Company.findById(company).select('allowedPages').lean();
    const keys = new Set((record?.allowedPages || []).map(value => String(value).replace(/^\/+/, '').toLowerCase()));
    if (!record || !pages.some(slug => enabled(keys, slug))) {
      return res.status(403).json({ message: 'Telecaller pages are not enabled for your company.' });
    }
    req.telecallerPages = keys;
    req.telecallerCompany = company;
    next();
  } catch (error) { next(error); }
});

const telecallerPaths = pages.map(slug => `/ciisUser/telecaller/${slug}`);
const callLogsHandler = typeof controller.callLogs === 'function'
  ? controller.callLogs
  : (req, res) => res.json({ items: [] });
router.get('/', requireCrmPagePermission(telecallerPaths), controller.list);
router.get('/call-logs', requireCrmPagePermission(telecallerPaths), callLogsHandler);
const lookupHandler = typeof controller.lookup === 'function'
  ? controller.lookup
  : (req, res) => res.json({ found: false });
router.get('/lookup', requireCrmPagePermission(telecallerPaths), lookupHandler);
// The app's call-log sweep: which of these phone-log numbers are my leads, and what is already stored.
const matchPhonesHandler = typeof controller.matchPhones === 'function'
  ? controller.matchPhones
  : (req, res) => res.json({ items: [] });
router.post('/match-phones', requireCrmPagePermission(telecallerPaths), matchPhonesHandler);
const workspaceEnabled = (req, res, next) => (enabled(req.telecallerPages, 'call-workspace')
  ? next()
  : res.status(403).json({ message: 'This call update page is not enabled for your company.' }));
if (typeof controller.quickLead === 'function') {
  router.post('/quick-lead', workspaceEnabled, requireCrmPagePermission('/ciisUser/telecaller/call-workspace', 'edit'), controller.quickLead);
}
// A telecaller adds a lead of their own; it is assigned to them. Needs the "Add Lead" telecaller page
// in Page Management. Companies that have the Call Workspace in their plan get it too.
const addLeadEnabled = (req, res, next) => (enabled(req.telecallerPages, 'add-lead') || enabled(req.telecallerPages, 'call-workspace')
  ? next()
  : res.status(403).json({ message: 'Adding leads is not enabled for your company.' }));
const crmLeads = require('../controllers/crmLeadController');
router.get('/lead-options', addLeadEnabled, requireCrmPagePermission('/ciisUser/telecaller/add-lead'), (req, res, next) => {
  req.crmCompany = req.telecallerCompany;
  return crmLeads.options(req, res, next);
});
router.post('/leads', addLeadEnabled, requireCrmPagePermission('/ciisUser/telecaller/add-lead', 'edit'),
  (req, res, next) => crmLeads.createLead(req, res, next, { company: req.telecallerCompany, assignToSelf: true }));
if (typeof controller.fieldConfig === 'function') {
  router.get('/field-config', requireCrmPagePermission(telecallerPaths), controller.fieldConfig);
}
const templates = require('../controllers/messageTemplateController');
router.get('/templates', requireCrmPagePermission(telecallerPaths), templates.list);
router.post('/templates', templates.requireAdmin, templates.create);
router.put('/templates/:templateId', templates.requireAdmin, templates.update);
router.delete('/templates/:templateId', templates.requireAdmin, templates.remove);
router.get('/:id', requireCrmPagePermission(telecallerPaths), controller.getOne);
router.patch('/:id', (req, res, next) => enabled(req.telecallerPages, 'assigned-calls') ? next() : res.status(403).json({ message: 'Assigned calls are not enabled.' }), requireCrmPagePermission('/ciisUser/telecaller/assigned-calls', 'edit'), controller.updateAssignedLead);
router.post('/:id/calls', (req, res, next) => {
  const candidates = req.body?.outcome === 'Note Added' ? ['lead-detail', 'call-workspace'] : ['call-workspace'];
  const entitledPaths = candidates.filter(slug => enabled(req.telecallerPages, slug)).map(slug => `/ciisUser/telecaller/${slug}`);
  if (!entitledPaths.length) {
    return res.status(403).json({ message: 'This call update page is not enabled for your company.' });
  }
  return requireCrmPagePermission(entitledPaths, 'edit')(req, res, next);
}, controller.save);

const path = require('path');
const fs = require('fs');
const multer = require('multer');

const recordingDir = typeof __dirname === 'string'
  ? path.join(__dirname, '../uploads/recordings')
  : path.join('uploads', 'recordings');
if (!fs.existsSync(recordingDir)) fs.mkdirSync(recordingDir, { recursive: true });

const recordingStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, recordingDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.m4a';
    cb(null, `rec_${Date.now()}_${Math.round(Math.random() * 1e9)}${ext}`);
  },
});

const AUDIO_EXTENSIONS = new Set(['.m4a', '.mp3', '.aac', '.amr', '.wav', '.ogg', '.opus', '.3gp', '.3gpp', '.mp4', '.webm']);
const uploadAudio = multer({
  storage: recordingStorage,
  limits: { fileSize: 30 * 1024 * 1024 },
  // Phones report recordings with many types (audio/*, video/3gpp, octet-stream), so the extension decides.
  fileFilter: (req, file, cb) => {
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    const type = String(file.mimetype || '').toLowerCase();
    const ok = AUDIO_EXTENSIONS.has(ext) || (!ext && (type.startsWith('audio/') || type === 'video/3gpp'));
    cb(ok ? null : Object.assign(new Error('Only audio recordings can be uploaded.'), { status: 400 }), ok);
  },
});

// Same page rule as saving a call, and the lead must be one this user may log calls for, so a file is
// stored only for a real call.
const recordingLead = typeof controller.recordingLead === 'function'
  ? controller.recordingLead
  : (req, res, next) => next();
const receiveAudio = (req, res, next) => uploadAudio.single('audio')(req, res, error => {
  if (!error) return next();
  const tooLarge = error.code === 'LIMIT_FILE_SIZE';
  res.status(tooLarge ? 413 : error.status || 400).json({ message: tooLarge ? 'Recording is larger than 30 MB.' : error.message });
});

router.post('/:id/recording', (req, res, next) => {
  if (!enabled(req.telecallerPages, 'call-workspace')) {
    return res.status(403).json({ message: 'This call update page is not enabled for your company.' });
  }
  next();
}, requireCrmPagePermission('/ciisUser/telecaller/call-workspace', 'edit'), recordingLead, receiveAudio, (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'No audio recording file uploaded.' });
  const fileUrl = `/uploads/recordings/${req.file.filename}`;
  res.json({ success: true, recordingUrl: fileUrl, filename: req.file.filename });
});

module.exports = router;

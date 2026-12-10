const express = require('express');
const router = express.Router();
const auth = require('../../middleware/authMiddleware');
const path = require('path');
const fs = require('fs');
const {resolveReceiptFile} = require('../utils/receiptFile');

const serviceController = require('../controllers/services');
const serviceEnquiryController = require('../controllers/serviceEnquiryController');
const {
  getAllClients,
  getClientById,
  getClientCompanies,
  getCompanyById,
  addClient,
  addClientCompany,
  updateClient,
  updateCompany,
  updateClientProgress,
  deleteClient,
  deleteCompany,
  getClientStats,
  getManagerStats,
  addProjectManager,
  removeProjectManager,
  getClientsByCompany,
  extendClientSubscription,
  renewClientSubscription,
  removeClientSubscription,
  addClientDueInvoice,
  uploadClientReceipt,
  updateClientReceiptStatus,
  markClientReceiptPaymentDone,
  deleteClientReceipt,
  getClientDashboardOverview,
  getClientDashboardStats,
  internal: { collectProjectMembers }
} = require('../controllers/clientController');

const multer = require('multer');
const receiptStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, '../uploads/receipts');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `receipt_${Date.now()}_${path.basename(file.originalname)}`);
  }
});
const uploadReceipt = multer({
  storage: receiptStorage,
  limits: { fileSize: 10 * 1024 * 1024 }
});


// Public enquiry creation for landing page leads
router.post('/service-enquiries', serviceEnquiryController.createServiceEnquiry);

// All client management, service management, and client portal routes require authentication
router.use(auth.protect);

const { requirePageAccess } = require('../../middleware/pageAccess');
// Owner and company admin always; anyone else needs the "Client Services" page in Page Management.
const SERVICE_PAGES = ['/ciisUser/client-services'];
const canEditServices = requirePageAccess({ paths: SERVICE_PAGES, action: 'edit', alwaysRoles: ['admin'], label: 'Client Services' });
const canDeleteServices = requirePageAccess({ paths: SERVICE_PAGES, action: 'delete', alwaysRoles: ['admin'], label: 'Client Services' });

router.get('/services', serviceController.getAllServices);
router.post('/services', canEditServices, serviceController.addService);
router.put('/services/:id', canEditServices, serviceController.updateService);
router.delete('/services/:id', canDeleteServices, serviceController.deleteService);

router.get('/service-enquiries', serviceEnquiryController.getServiceEnquiries);
router.patch('/service-enquiries/:id/status', serviceEnquiryController.updateServiceEnquiryStatus);

router.get('/stats', getClientStats);
router.get('/manager-stats', getManagerStats);
router.get('/dashboard-overview', getClientDashboardOverview);
router.get('/dashboard-stats/:clientId', getClientDashboardStats);

// Authenticated client users can only see the client-company records explicitly
// linked to their login. This is the source for the Client Portal switcher.
router.get('/portal-companies', async (req, res, next) => {
  try {
    const Client = require('../models/Client');
    const userId = req.user?._id;
    const email = String(req.user?.email || '').trim().toLowerCase();
    const name = String(req.user?.name || req.user?.fullName || '').trim();
    const companyCode = req.user?.companyCode || 'CAREER';

    if (!userId && !email && !name) {
      return res.status(401).json({ success: false, message: 'Client authentication is required' });
    }

    let additionalClientIds = [];
    try {
      const details = typeof req.user?.additionalDetails === 'string'
        ? JSON.parse(req.user.additionalDetails || '{}')
        : (req.user?.additionalDetails || {});
      if (details?.clientId) additionalClientIds.push(details.clientId);
      if (Array.isArray(details?.clientIds)) additionalClientIds.push(...details.clientIds);
    } catch (_) {}

    const queryOr = [];
    if (userId) queryOr.push({ userId });
    if (email) queryOr.push({ email: email });
    // Linked client ids only count inside the user's own company.
    if (additionalClientIds.length) queryOr.push({ _id: { $in: additionalClientIds }, companyCode });
    if (name) queryOr.push({ client: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'), companyCode });

    const User = require('../../models/User');
    const companies = await Client.find({ $or: queryOr })
      .select('_id client company companyCode companyLogo status services subscription plan subscriptionPrice subscriptionEndDate paymentReceipts dueInvoices email phone city state country pincode address industry gst pan website branch userId projectManager createdAt updatedAt')
      .sort({ status: 1, updatedAt: -1 })
      .lean();

    const companyCodes = [...new Set(companies.map(c => String(c.companyCode || '').trim().toUpperCase()).filter(Boolean))];
    const companyUsers = companyCodes.length
      ? await User.find({
          companyCode: { $in: companyCodes },
          isActive: true,
          companyRole: { $not: /^client$/i },
        })
          .select('_id name fullName employeeName email employeeEmail phone role companyRole jobRole jobRoleName designation companyCode')
          .lean()
      : [];

    const usersByCompanyCode = companyUsers.reduce((acc, u) => {
      const code = String(u.companyCode || '').trim().toUpperCase();
      if (!code) return acc;
      if (!acc.has(code)) acc.set(code, []);
      acc.get(code).push(u);
      return acc;
    }, new Map());

    const enrichedCompanies = companies.map(companyDoc => {
      const code = String(companyDoc.companyCode || '').trim().toUpperCase();
      const usersForCompany = usersByCompanyCode.get(code) || [];
      return {
        ...companyDoc,
        projectManagers: collectProjectMembers(companyDoc, usersForCompany),
      };
    });

    return res.json({ success: true, data: enrichedCompanies });
  } catch (error) {
    next(error);
  }
});


router.get('/company/:companyCode', getClientsByCompany);
router.get('/', getAllClients);
router.post('/', uploadReceipt.none(), addClient);
router.post('/:clientId/companies', addClientCompany);
router.get('/:clientId/companies', getClientCompanies);
router.get('/companies/:companyId', getCompanyById);
router.put('/companies/:companyId', updateCompany);
router.delete('/companies/:companyId', deleteCompany);


// Receipts and payments: the client must belong to the caller's company, and a client
// login may only touch its own account.
const callerCompanyCode = (user = {}) => String(user.companyCode || user.company?.companyCode || '').trim().toUpperCase();
const requireSameCompanyClient = (param) => async (req, res, next) => {
  try {
    const Client = require('../models/Client');
    const id = req.params[param];
    if (!require('mongoose').Types.ObjectId.isValid(String(id || ''))) {
      return res.status(400).json({ success: false, message: 'Invalid client id' });
    }
    const client = await Client.findById(id).select('_id companyCode').lean();
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });
    const code = callerCompanyCode(req.user);
    if (!code || String(client.companyCode || '').trim().toUpperCase() !== code) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }
    const { canSeeClient } = require('../../middleware/pageAccess');
    if (typeof canSeeClient === 'function' && !(await canSeeClient(req.user, client._id))) {
      return res.status(403).json({ success: false, message: 'You can only see your own client account.' });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

router.post('/:id/extend-subscription', extendClientSubscription);
router.patch('/renew-subscription/:id', renewClientSubscription);
router.delete('/subscription/:id', removeClientSubscription);
router.post('/due-invoice/:id', addClientDueInvoice);
router.post('/upload-receipt/:id', requireSameCompanyClient('id'), uploadReceipt.single('receipt'), uploadClientReceipt);
router.patch('/:id/receipt/:receiptId/payment-done', requireSameCompanyClient('id'), markClientReceiptPaymentDone);
router.patch('/:id/receipt/:receiptId/status', requireSameCompanyClient('id'), updateClientReceiptStatus);
router.delete('/:id/receipt/:receiptId', requireSameCompanyClient('id'), deleteClientReceipt);


router.get('/receipt-image/:filename', async (req, res) => {
  try {
    const { filename } = req.params;
    // Serve the file only if it belongs to a client of the caller's company.
    const Client = require('../models/Client');
    const safeName = require('path').basename(String(filename || ''));
    const owner = await Client.findOne({
      companyCode: callerCompanyCode(req.user) || '__none__',
      'paymentReceipts.receiptImage': { $regex: `${safeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` },
    }).select('_id').lean();
    if (!owner) {
      return res.status(404).json({ success: false, message: 'Receipt image not found' });
    }
    const { canSeeClient } = require('../../middleware/pageAccess');
    if (typeof canSeeClient === 'function' && !(await canSeeClient(req.user, owner._id))) {
      return res.status(404).json({ success: false, message: 'Receipt image not found' });
    }
    
    
    const imagePath = resolveReceiptFile(filename);
    
    
    if (imagePath) {
      
      res.sendFile(imagePath, (err) => {
        if (err) {
          console.error('Error sending file:', err);
          res.status(500).json({
            success: false,
            message: 'Error serving image'
          });
        }
      });
    } else {
      res.status(404).json({
        success: false,
        message: 'Receipt image not found'
      });
    }
  } catch (error) {
    console.error('Error serving receipt image:', error);
    res.status(500).json({
      success: false,
      message: 'Error serving image'
    });
  }
});


router.get('/client/:clientId/receipt/:receiptId', requireSameCompanyClient('clientId'), async (req, res) => {
  try {
    const { clientId, receiptId } = req.params;
    const Client = require('../models/Client');
    
    const client = await Client.findById(clientId);
    if (!client) {
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }
    
    const receipt = client.paymentReceipts.id(receiptId);
    if (!receipt || !receipt.receiptImage) {
      return res.status(404).json({
        success: false,
        message: 'Receipt not found'
      });
    }
    
    const fullPath = resolveReceiptFile(receipt.receiptImage);
    
    if (fullPath) {
      res.sendFile(fullPath, (err) => {
        if (err) {
          console.error('Error sending file:', err);
          res.status(500).json({
            success: false,
            message: 'Error serving image'
          });
        }
      });
    } else {
      res.status(404).json({
        success: false,
        message: 'Receipt image file not found'
      });
    }
  } catch (error) {
    console.error('Error serving receipt:', error);
    res.status(500).json({
      success: false,
      message: 'Error serving receipt'
    });
  }
});





// Client notes (Clients audit bug 10): the Notes tab said "No notes added yet." with no way to add one.
const noteCompanyCode = req => String(req.user?.companyCode || req.user?.company?.companyCode || '').trim().toUpperCase();
const loadNoteClient = async (req, res) => {
  const Client = require('../models/Client');
  const mongoose = require('mongoose');
  const { isClientLogin } = require('../../middleware/pageAccess');
  if (isClientLogin(req.user)) {
    res.status(403).json({ success: false, message: 'Client logins cannot manage internal notes.' });
    return null;
  }
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    res.status(400).json({ success: false, message: 'Invalid client id' });
    return null;
  }
  const client = await Client.findById(req.params.id).select('companyCode noteEntries');
  if (!client || (noteCompanyCode(req) && String(client.companyCode || '').trim().toUpperCase() !== noteCompanyCode(req))) {
    res.status(404).json({ success: false, message: 'Client not found' });
    return null;
  }
  return client;
};

router.get('/:id/notes', async (req, res, next) => {
  try {
    const client = await loadNoteClient(req, res);
    if (!client) return undefined;
    const notes = [...(client.noteEntries || [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return res.json({ success: true, data: notes });
  } catch (error) {
    return next(error);
  }
});

router.post('/:id/notes', async (req, res, next) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ success: false, message: 'Note text is required' });
    if (text.length > 2000) return res.status(400).json({ success: false, message: 'Note cannot exceed 2000 characters' });
    let followUpAt = null;
    if (req.body?.followUpAt) {
      followUpAt = new Date(req.body.followUpAt);
      if (Number.isNaN(followUpAt.getTime())) return res.status(400).json({ success: false, message: 'Invalid follow-up date' });
    }
    const client = await loadNoteClient(req, res);
    if (!client) return undefined;
    client.noteEntries.push({
      text,
      authorId: req.user?._id || req.user?.id,
      authorName: req.user?.name || '',
      followUpAt,
      createdAt: new Date(),
    });
    await client.save({ validateModifiedOnly: true });
    const note = client.noteEntries[client.noteEntries.length - 1];
    return res.status(201).json({ success: true, data: note });
  } catch (error) {
    return next(error);
  }
});

router.get('/:id', getClientById);
// Editing or deleting a client record needs the "Client Management" page grant
// in Page Management (owners always pass). A client login may still edit its
// own account from the portal; requireSameCompanyClient limits it to that.
const CLIENT_PAGES = ['/ciisUser/emp-client', 'emp-client'];
const { isClientLogin } = require('../../middleware/pageAccess');
const canEditClients = requirePageAccess({ paths: CLIENT_PAGES, action: 'edit', label: 'Client Management' });
const canDeleteClients = requirePageAccess({ paths: CLIENT_PAGES, action: 'delete', label: 'Client Management' });
const canEditClientRecord = (req, res, next) => (isClientLogin(req.user) ? next() : canEditClients(req, res, next));

router.put('/:id', requireSameCompanyClient('id'), canEditClientRecord, updateClient);
router.patch('/:id/progress', updateClientProgress);
router.patch('/:id/add-manager', addProjectManager);
router.patch('/:id/remove-manager', removeProjectManager);
router.delete('/:id', requireSameCompanyClient('id'), canDeleteClients, deleteClient);

module.exports = router;

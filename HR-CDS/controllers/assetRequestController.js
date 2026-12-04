const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const AssetRequest = require('../models/AssetRequest');
const { getPaginationOptions, buildPaginationMeta } = require('../../utils/pagination');
const CompanyAsset = require('../../models/CompanyAsset');
const Department = require('../../models/Department');
const User = require('../../models/User');
const Company = require('../../models/Company');
const PagePermission = require('../../models/PagePermission');
const { sendNotification, notifyCompanyOwners } = require('../../HR-CDS/utils/notificationHelper');
const {notifyPageUsers, notifyDirectUsers} = require('../utils/systemNotificationService');
const { sendEmail } = require('../../utils/sendEmail');
const { scopedUserIds } = require('../../utils/branchScope');
const { invalidateCache } = require('../../utils/inMemoryCache');
const { clearOverviewCache } = require('./dashboardOverviewController');

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildCompanyCodeFilter = (companyCode) => {
  const code = String(companyCode || '').trim();
  if (!code) return null;
  return { $regex: new RegExp(`^${escapeRegex(code)}$`, 'i') };
};

const invalidateAssetCaches = () => {
  try {
    invalidateCache('badges|');
  } catch (_) {}
  try {
    clearOverviewCache();
  } catch (_) {}
};

const loadAssetRequest = (filter = {}) => AssetRequest.findOne(filter)
  .populate('asset')
  .populate('user', 'name email department')
  .populate('approvedBy', 'name email')
  .populate('rejectedBy', 'name email')
  .populate('returnRequestedBy', 'name email')
  .populate('verifiedBy', 'name email');

const formatDate = (date) => {
  if (!date) return 'N/A';
  return new Date(date).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
};

const titleCase = (value) => {
  if (!value) return '';
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
};

const normalizeRequestStatus = (status) => String(status || '').trim().toLowerCase();

const requestStatusLabel = (status) => {
  const normalized = normalizeRequestStatus(status);
  switch (normalized) {
    case 'return_requested':
      return 'Return Requested';
    case 'pending_verification':
      return 'Pending Verification';
    case 'deposited':
      return 'Deposited';
    default:
      return titleCase(normalized);
  }
};

const normalizeId = (value) => {
  if (!value) return '';
  if (value._id && value._id !== value) return normalizeId(value._id);
  if (typeof value.toString === 'function') return value.toString();
  return String(value);
};

const normalizeRoleValue = (value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[\s_-]+/g, '');

const getUserCompanyId = async (user = {}) => {
  const companyId = normalizeId(user.company || user.companyId);
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) return companyId;

  const companyCode = String(user.companyCode || user.company?.companyCode || '').trim();
  if (!companyCode) return '';

  const company = await Company.findOne({ companyCode }).select('_id').lean();
  return normalizeId(company?._id);
};

const getEmployeeAssetsPageAccess = async (user = {}) => {
  const companyId = await getUserCompanyId(user);
  const userId = normalizeId(user._id || user.id);

  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId) || !userId) {
    return {
      hasConfig: false,
      hasApproverConfig: false,
      hasDeleteConfig: false,
      isApprover: false,
      isDeleteUser: false,
      hasPageAccess: false
    };
  }

  const pagePermission = await PagePermission.findOne({
    company: companyId,
    path: '/ciisUser/emp-assets'
  }).lean();

  const approverIds = (pagePermission?.approvers || [])
    .map(item => normalizeId(item.user))
    .filter(Boolean);
  const deleteUserIds = (pagePermission?.deleteUsers || [])
    .map(item => normalizeId(item.user))
    .filter(Boolean);
  const isApprover = approverIds.includes(userId);
  const isDeleteUser = deleteUserIds.includes(userId);

  return {
    hasConfig: Boolean(pagePermission),
    hasApproverConfig: approverIds.length > 0,
    hasDeleteConfig: deleteUserIds.length > 0,
    isApprover,
    isDeleteUser,
    hasPageAccess: (approverIds.length > 0 ? isApprover : true) || isDeleteUser
  };
};

const getUserRoleScope = (user = {}) => {
  if (user.isSuperAdmin === true || user.superAdmin === true || user.isCompanyOwner === true) {
    return { canManage: true, canDelete: true, isSuperOrOwner: true };
  }
  const roles = [
    user.companyRole,
    user.role,
    user.jobRole,
    user.userType
  ].map(normalizeRoleValue);

  const isPrivileged = roles.some(role => [
    'owner', 'companyowner', 'company_owner',
    'admin', 'companyadmin', 'company_admin',
    'hr', 'manager', 'superadmin', 'super_admin'
  ].includes(role));

  const isSuperOrOwner = roles.some(role => [
    'owner', 'companyowner', 'company_owner',
    'admin', 'companyadmin', 'company_admin',
    'superadmin', 'super_admin'
  ].includes(role));

  const isHR = roles.some(role => [
    'hr', 'hrmanager', 'hr_manager', 'hradmin', 'hr_admin'
  ].includes(role));

  return {
    canManage: isPrivileged,
    canDelete: isSuperOrOwner || isHR,
    isSuperOrOwner
  };
};

const getDepartmentName = async (department, companyCode) => {
  if (!department) return '';

  if (typeof department === 'object') {
    return department.name || department.departmentName || department.title || '';
  }

  const departmentValue = String(department);
  if (!mongoose.Types.ObjectId.isValid(departmentValue)) return departmentValue;

  const departmentRecord = await Department.findOne({
    _id: departmentValue,
    ...(companyCode ? { companyCode } : {})
  }).select('name').lean();

  return departmentRecord?.name || '';
};

const getAssetEmailTemplate = ({
  title,
  greeting,
  intro,
  rows,
  status,
  actionUrl,
  actionText
}) => {
  const statusColors = {
    pending: '#f59e0b',
    approved: '#16a34a',
    rejected: '#dc2626',
    completed: '#2563eb'
  };
  const accentColor = statusColors[status] || '#2563eb';

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="UTF-8" />
        <style>
          body { font-family: Arial, sans-serif; color: #1f2937; background: #f3f4f6; margin: 0; padding: 0; }
          .container { max-width: 620px; margin: 0 auto; padding: 24px; }
          .header { background: ${accentColor}; color: #fff; padding: 24px; border-radius: 10px 10px 0 0; }
          .content { background: #fff; padding: 24px; border-radius: 0 0 10px 10px; }
          .details { border: 1px solid #e5e7eb; border-radius: 8px; margin: 20px 0; overflow: hidden; }
          .row { display: flex; border-bottom: 1px solid #e5e7eb; }
          .row:last-child { border-bottom: 0; }
          .label { width: 40%; background: #f9fafb; padding: 12px; font-weight: 600; }
          .value { width: 60%; padding: 12px; }
          .badge { display: inline-block; padding: 6px 12px; border-radius: 999px; color: #fff; background: ${accentColor}; font-weight: 700; }
          .button { display: inline-block; padding: 12px 18px; background: ${accentColor}; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 700; }
          .footer { color: #6b7280; font-size: 12px; margin-top: 20px; line-height: 1.5; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h2 style="margin: 0;">${title}</h2>
            <p style="margin: 8px 0 0;">CIIS Network Asset Management</p>
          </div>
          <div class="content">
            <p>${greeting}</p>
            <p>${intro}</p>
            <div class="details">
              ${rows.map(({ label, value, isStatus }) => `
                <div class="row">
                  <div class="label">${label}</div>
                  <div class="value">${isStatus ? `<span class="badge">${value}</span>` : value}</div>
                </div>
              `).join('')}
            </div>
            ${actionUrl ? `<p><a class="button" href="${actionUrl}">${actionText}</a></p>` : ''}
            <div class="footer">
              <p>This is an automated email. Please do not reply.</p>
              <p>© ${new Date().getFullYear()} CIIS Network. All rights reserved.</p>
            </div>
          </div>
        </div>
      </body>
    </html>
  `;
};

const sendAssetRequestSubmittedEmail = async ({ to, userName, assetName, reason, expectedReturnDate, requestId }) => {
  if (!to) return null;

  const html = getAssetEmailTemplate({
    title: 'Asset Request Submitted',
    greeting: `Dear ${userName || 'Employee'},`,
    intro: 'Your asset request has been submitted successfully and is pending review.',
    status: 'pending',
    actionUrl: `${process.env.FRONTEND_URL || ''}/ciisUser/my-assets`,
    actionText: 'View My Assets',
    rows: [
      { label: 'Request ID', value: requestId },
      { label: 'Asset', value: assetName },
      { label: 'Reason', value: reason || 'No reason provided' },
      { label: 'Expected Return Date', value: formatDate(expectedReturnDate) },
      { label: 'Status', value: 'Pending', isStatus: true }
    ]
  });

  return sendEmail(to, `Asset Request Submitted - ${assetName}`, html, {
    notificationType: 'asset_requested',
    notificationTargetPath: '/ciisUser/my-assets',
    notificationMessage: `Your asset request for ${assetName} has been submitted`,
    notificationData: {requestId, assetName},
    notificationPriority: 'medium',
  });
};

const sendAssetRequestAdminEmail = async ({ recipients, requesterName, assetName, reason, expectedReturnDate, requestId }) => {
  if (!recipients?.length) return null;

  const html = getAssetEmailTemplate({
    title: 'New Asset Request',
    greeting: 'Hello,',
    intro: `${requesterName || 'An employee'} has requested an asset and is waiting for review.`,
    status: 'pending',
    actionUrl: `${process.env.FRONTEND_URL || ''}/ciisUser/emp-assets`,
    actionText: 'Review Asset Requests',
    rows: [
      { label: 'Request ID', value: requestId },
      { label: 'Requested By', value: requesterName || 'N/A' },
      { label: 'Asset', value: assetName },
      { label: 'Reason', value: reason || 'No reason provided' },
      { label: 'Expected Return Date', value: formatDate(expectedReturnDate) },
      { label: 'Status', value: 'Pending', isStatus: true }
    ]
  });

  return sendEmail(recipients, `New Asset Request - ${assetName}`, html, {
    skipNotification: true,
  });
};

const sendAssetRequestStatusEmail = async ({ to, userName, assetName, status, adminComment, requestId, approverName }) => {
  if (!to) return null;

  const statusLabel = titleCase(status);
  const html = getAssetEmailTemplate({
    title: `Asset Request ${statusLabel}`,
    greeting: `Dear ${userName || 'Employee'},`,
    intro: `Your asset request has been ${status}.`,
    status,
    actionUrl: `${process.env.FRONTEND_URL || ''}/ciisUser/my-assets`,
    actionText: 'View My Assets',
    rows: [
      { label: 'Request ID', value: requestId },
      { label: 'Asset', value: assetName },
      { label: 'Status', value: statusLabel, isStatus: true },
      { label: 'Reviewed By', value: approverName || 'Admin' },
      { label: 'Admin Comment', value: adminComment || 'N/A' }
    ]
  });

  return sendEmail(to, `Asset Request ${statusLabel} - ${assetName}`, html, {
    skipNotification: true,
  });
};


exports.getAvailableAssets = async (req, res) => {
  try {
    const companyCode = String(req.user.companyCode || req.user.company?.companyCode || '').trim();
    const query = { 
      $or: [
        { status: 'Available' },
        { status: 'available' },
        { status: { $regex: /^assigned$/i } },
        { status: { $exists: false } },
        { status: null },
        { status: '' }
      ]
    };

    if (companyCode) {
      query.companyCode = { $regex: new RegExp(`^${companyCode}$`, 'i') };
    }
    
    let assets = await CompanyAsset.find(query)
      .select('name description status companyCode branch quantity assignedTo serialNumber model category type')
      .sort({ name: 1 })
      .lean();

    if (!assets.length && companyCode) {
      assets = await CompanyAsset.find({
        $or: [
          { status: 'Available' },
          { status: 'available' },
          { status: { $regex: /^assigned$/i } },
          { status: { $exists: false } },
          { status: null },
          { status: '' }
        ]
      })
        .select('name description status companyCode branch quantity assignedTo serialNumber model category type')
        .sort({ name: 1 })
        .lean();

      assets = assets.filter(a => String(a.companyCode || '').trim().toLowerCase() === companyCode.toLowerCase());
    }

    const assetIds = assets.map(asset => asset._id);
    const assignments = await AssetRequest.find({
      asset: { $in: assetIds },
      status: { $in: ['approved', 'return_requested', 'pending_verification'] },
    }).select('asset user').lean();
    const assignedUsers = new Map();
    assignments.forEach(entry => {
      const key = normalizeId(entry.asset);
      if (!assignedUsers.has(key)) assignedUsers.set(key, new Set());
      assignedUsers.get(key).add(normalizeId(entry.user));
    });
    assets = assets.map(asset => {
      const users = assignedUsers.get(normalizeId(asset._id)) || new Set();
      if (asset.assignedTo) users.add(normalizeId(asset.assignedTo));
      const availableQuantity = Math.max(0, Number(asset.quantity || 0) - users.size);
      const { assignedTo, ...visibleAsset } = asset;
      return { ...visibleAsset, availableQuantity };
    });
    
    return res.status(200).json({
      success: true,
      assets: assets
    });
    
  } catch (err) {
    console.error('❌ Error fetching available assets:', err);
    return res.status(500).json({ 
      success: false, 
      message: 'Server error while fetching assets',
      error: 'Server error while fetching assets' 
    });
  }
};


exports.requestAsset = async (req, res) => {
  try {
    const { assetId, reason, expectedReturnDate } = req.body;
    
    void 0;

    
    if (!assetId || !mongoose.Types.ObjectId.isValid(assetId)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Valid asset ID is required' 
      });
    }

    
    const companyCode = String(req.user.companyCode || req.user.company?.companyCode || '').trim();
    const companyCodeFilter = buildCompanyCodeFilter(companyCode);

    const asset = await CompanyAsset.findOne({
      _id: assetId,
      ...(companyCodeFilter ? { companyCode: companyCodeFilter } : {})
    });

    if (!asset) {
      return res.status(404).json({ 
        success: false, 
        error: 'Asset not found in your company' 
      });
    } 

    if (asset.quantity <= 0) {
      return res.status(400).json({ 
        success: false, 
        error: `Asset is out of stock` 
      });
    }

    
    const existingRequest = await AssetRequest.findOne({
      asset: assetId,
      user: req.user._id,
      status: { $regex: /^(pending|approved|assigned|return_requested|pending_verification)$/i }
    });

    if (existingRequest) {
      const existingStatus = normalizeRequestStatus(existingRequest.status);
      const message = existingStatus === 'pending'
        ? 'You already have a pending request for this asset'
        : 'You already have an approved request for this asset';
      return res.status(409).json({ 
        success: false, 
        message,
        error: message,
        existingRequestId: existingRequest._id,
        existingStatus
      });
    }

    
    const departmentName = await getDepartmentName(req.user.department, req.user.companyCode);

    const newRequest = new AssetRequest({
      user: req.user._id,
      asset: assetId,
      assetName: asset.name,
      assetStatus: asset.status,
      companyCode: asset.companyCode || companyCode || req.user.companyCode,
      department: departmentName || 'General',
      reason: reason || 'No reason provided',
      expectedReturnDate: expectedReturnDate || null,
      requestDate: new Date()
    });

    await newRequest.save();
    invalidateAssetCaches();

    try {
      await sendAssetRequestSubmittedEmail({  
        to: req.user.email,
        userName: req.user.name,
        assetName: asset.name,
        reason,
        expectedReturnDate,
        requestId: newRequest._id.toString()
      });
      void 0;
    } catch (emailError) {
      console.error('❌ Failed to send asset request confirmation email:', emailError.message);
    }

    try {
      const ownerEmails = await User.find({
        company: req.user.company || req.user.companyId,
        companyRole: { $in: ['Owner', 'Admin', 'owner', 'admin'] },
        _id: { $ne: req.user._id },
        isActive: true,
        email: { $exists: true, $ne: '' }
      }).distinct('email');

      await sendAssetRequestAdminEmail({
        recipients: ownerEmails,
        requesterName: req.user.name,
        assetName: asset.name,
        reason,
        expectedReturnDate,
        requestId: newRequest._id.toString()
      });

      if (ownerEmails.length > 0) {
        void 0;
      }
    } catch (emailError) {
      console.error('❌ Failed to send asset request admin email:', emailError.message);
    }

    
try {
  await notifyPageUsers({
    companyId: req.user.company || req.user.companyId,
    targetPath: '/ciisUser/emp-assets',
    excludeUserIds: [req.user._id],
    type: 'asset_requested',
    title: 'New Asset Request',
    message: `${req.user.name} requested asset: ${asset.name}`,
    actor: req.user._id,
    data: {
      requestId: newRequest._id,
      assetId: asset._id,
      assetName: asset.name,
      userId: req.user._id,
      userName: req.user.name,
      reason,
      expectedReturnDate
    },
    priority: 'high'
  });

  await notifyCompanyOwners({
    companyId: req.user.company || req.user.companyId,
    type: 'asset_requested',
    title: 'New Asset Request',
    message: `${req.user.name} requested asset: ${asset.name}`,
    data: {
      requestId: newRequest._id,
      assetId: asset._id,
      assetName: asset.name,
      userId: req.user._id,
      userName: req.user.name,
      reason,
      expectedReturnDate
    },
    excludeUser: req.user._id
  });

  void 0;
} catch (err) {
  console.error('❌ Notification error:', err.message);
}
    
    
    await newRequest.populate([
      { path: 'user', select: 'name email department' },
      { path: 'asset', select: 'name description status' }
    ]);

    void 0;

    return res.status(201).json({
      success: true,
      message: '✅ Asset request submitted successfully',
      request: newRequest
    });

  } catch (err) {
    console.error('❌ Asset request error:', err);
    return res.status(500).json({ 
      success: false, 
      error: 'Server error while submitting request' 
    });
  }
};


exports.getMyRequests = async (req, res) => {
  try {
    void 0;
    const companyCodeFilter = buildCompanyCodeFilter(req.user.companyCode || req.user.company?.companyCode);
    
    const requests = await AssetRequest.find({ 
      user: req.user._id,
      ...(companyCodeFilter ? { companyCode: companyCodeFilter } : {})
    })
      .populate('asset', 'name description status quantity branch')
      .populate('approvedBy', 'name email')
      .populate('rejectedBy', 'name email')
      .populate('adminComments.addedBy', 'name email')
      .populate('approvalDetails.updatedBy', 'name email')
      .populate('approvalDetails.images.uploadedBy', 'name email')
      .populate('updateHistory.updatedBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    // Also check for company assets assigned directly to this user
    const directAssigned = await CompanyAsset.find({
      ...(companyCodeFilter ? { companyCode: companyCodeFilter } : {}),
      assignedTo: req.user._id
    }).lean();

    const requestAssetIds = new Set(
      requests
        .filter(r => ['approved', 'return_requested', 'pending_verification'].includes(normalizeRequestStatus(r.status)))
        .map(r => normalizeId(r.asset?._id || r.asset))
        .filter(Boolean)
    );

    const directRequests = directAssigned
      .filter(asset => !requestAssetIds.has(normalizeId(asset._id)))
      .map(asset => ({
        _id: asset._id,
        asset: asset,
        assetName: asset.name,
        assetStatus: asset.status,
        status: 'approved',
        companyCode: asset.companyCode,
        reason: 'Directly assigned company asset',
        assignedDate: asset.assignedDate || asset.createdAt,
        createdAt: asset.createdAt,
        requestDate: asset.assignedDate || asset.createdAt,
        adminComments: []
      }));

    const combinedRequests = [...requests, ...directRequests];

    return res.status(200).json({
      success: true,
      count: combinedRequests.length,
      requests: combinedRequests
    });

  } catch (err) {
    console.error('❌ Fetch my requests error:', err);
    return res.status(500).json({ 
      success: false, 
      error: 'Server error while fetching requests' 
    });
  }
};


exports.cancelRequest = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid request ID format'
      });
    }
    
    const request = await AssetRequest.findOne({
      _id: id,
      user: req.user._id,
      status: /^pending$/i
    });

    if (!request) {
      return res.status(404).json({ 
        success: false, 
        error: 'Pending request not found' 
      });
    }    

    request.status = 'cancelled';
    await request.save();
    invalidateAssetCaches();

    res.status(200).json({
      success: true,
      message: '✅ Request cancelled successfully',
      request
    });

  } catch (err) {
    console.error('❌ Cancel request error:', err);
    res.status(500).json({ 
      success: false, 
      error: 'Server error while cancelling request' 
    });
  }
};


exports.getAllRequests = async (req, res) => {
  try {
    const { status, department, assetId } = req.query;
    const branch = req.query.branch || req.query.branchId;
    const requesterBranch = req.query.requesterBranchId;
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 50, maxLimit: 500 });
    const companyCodeFilter = buildCompanyCodeFilter(req.user.companyCode || req.user.company?.companyCode);
    const filter = companyCodeFilter ? { companyCode: companyCodeFilter } : {};
    const pageAccess = await getEmployeeAssetsPageAccess(req.user);
    const roleScope = getUserRoleScope(req.user);

    if (status) {
      const normalizedStatus = normalizeRequestStatus(status);
      filter.status = { $regex: new RegExp(`^${escapeRegex(normalizedStatus)}$`, 'i') };
    }
    if (!pageAccess.hasPageAccess && !roleScope.canManage) {
      const ownDepartment = normalizeId(req.user.department || req.user.departmentId);
      if (!ownDepartment) {
        return res.status(403).json({
          success: false,
          error: 'Department information missing for asset request access.'
        });
      }
      filter.department = ownDepartment;
    } else if (department && !pageAccess.hasPageAccess) {
      filter.department = department;
    }
    if (assetId && mongoose.Types.ObjectId.isValid(assetId)) {
      filter.asset = assetId;
    }
    // Branch-limited viewers (not owner/admin) see only requests of people in their branches.
    if (requesterBranch && !mongoose.Types.ObjectId.isValid(requesterBranch)) {
      return res.status(400).json({ success: false, error: 'Invalid branch.' });
    }
    const branchUserIds = await scopedUserIds(req.user, requesterBranch || '');
    if (branchUserIds) filter.user = { $in: branchUserIds };
    if (branch && mongoose.Types.ObjectId.isValid(branch)) {
      const branchAssetIds = await CompanyAsset.find({
        ...(companyCodeFilter ? { companyCode: companyCodeFilter } : {}),
        branch
      }).distinct('_id');
      filter.asset = { $in: branchAssetIds };
    }

    const [rawRequests, total] = await Promise.all([
      AssetRequest.find(filter)
        .populate('user', 'name email department')
        .populate('adminComments.addedBy', 'name email')
        .populate({
          path: 'asset',
          select: 'name description status branch',
          populate: { path: 'branch', select: 'name branchCode' }
        })
        .populate('approvedBy', 'name email')
        .populate('rejectedBy', 'name email')
        .populate('approvalDetails.updatedBy', 'name email')
        .populate('approvalDetails.images.uploadedBy', 'name email')
        .populate('updateHistory.updatedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      AssetRequest.countDocuments(filter)
    ]);

    const departmentIds = [
      ...new Set(
        rawRequests
          .flatMap(request => [request.department, request.user?.department])
          .map(value => (value ? String(value) : ''))
          .filter(value => mongoose.Types.ObjectId.isValid(value))
      )
    ];

    const departments = departmentIds.length
      ? await Department.find({
          _id: { $in: departmentIds },
          companyCode: req.user.companyCode
        }).select('name').lean()
      : [];

    const departmentNamesById = new Map(
      departments.map(department => [String(department._id), department.name])
    );

    const requests = rawRequests.map(request => {
      const requestDepartment = request.department ? String(request.department) : '';
      const userDepartment = request.user?.department ? String(request.user.department) : '';
      const departmentName =
        departmentNamesById.get(requestDepartment) ||
        departmentNamesById.get(userDepartment) ||
        (requestDepartment && !mongoose.Types.ObjectId.isValid(requestDepartment) ? requestDepartment : '') ||
        (userDepartment && !mongoose.Types.ObjectId.isValid(userDepartment) ? userDepartment : '');

      return {
        ...request,
        departmentName: departmentName || 'N/A'
      };
    });

    res.status(200).json({
      success: true,
      count: requests.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total }),
      pageAccess,
      requests
    });

  } catch (err) {
    console.error('❌ Admin fetch error:', err);
    res.status(500).json({ 
      success: false, 
      error: 'Server error while fetching requests' 
    });
  }
};


exports.updateRequestStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const rawStatus = req.body.status || req.body.requestStatus;
    const status = rawStatus ? normalizeRequestStatus(rawStatus) : '';
    const { adminComment } = req.body;
    const approvalAbout = String(req.body.approvalAbout || req.body.about || '').trim();
    const uploadedFiles = [
      ...(req.files?.commentImage || []),
      ...(req.files?.commentImages || [])
    ].slice(0, 3);
    const pageAccess = await getEmployeeAssetsPageAccess(req.user);
    const roleScope = getUserRoleScope(req.user);
    const canUpdateRequest = pageAccess.hasConfig ? pageAccess.hasPageAccess : roleScope.canManage;

    if (!canUpdateRequest) {
      return res.status(403).json({
        success: false,
        error: pageAccess.hasConfig
          ? 'You are not selected for employee assets page access.'
          : 'You do not have permission to update asset requests.'
      });
    }
    
      if (!status && !adminComment && !approvalAbout && !uploadedFiles.length) {
        return res.status(400).json({
          success: false,
          error: 'Status, comment, about, or image required'
        });
      }

      if (status) {
        const validStatuses = ['approved', 'rejected', 'completed'];
        if (!validStatuses.includes(status)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid status'
          });
        }
      } 

    const companyCode = String(req.user.companyCode || req.user.company?.companyCode || '').trim();
    const companyCodeFilter = buildCompanyCodeFilter(companyCode);
    const requestQuery = { _id: id };
    if (companyCodeFilter && !req.user.isSuperAdmin) {
      requestQuery.companyCode = companyCodeFilter;
    }

    let request = await AssetRequest.findOne(requestQuery)
      .populate('asset')
      .populate('user', 'name email');

    if (!request && !req.user.isSuperAdmin && companyCode) {
      const fallbackRequest = await AssetRequest.findById(id)
        .populate('asset')
        .populate('user', 'name email');
      if (fallbackRequest) {
        const userCompanyId = await getUserCompanyId(req.user);
        const reqUser = await User.findById(fallbackRequest.user?._id || fallbackRequest.user).select('company companyCode').lean();
        if (
          String(fallbackRequest.companyCode || '').trim().toLowerCase() === companyCode.toLowerCase() ||
          (reqUser && (normalizeId(reqUser.company) === userCompanyId || String(reqUser.companyCode || '').trim().toLowerCase() === companyCode.toLowerCase()))
        ) {
          request = fallbackRequest;
        }
      }
    }

    if (!request) {
      return res.status(404).json({ 
        success: false, 
        error: 'Request not found' 
      });
    }

    const previousSnapshot = {
      status: request.status,
      approvalAbout: request.approvalDetails?.about || '',
      approvalImages: Array.isArray(request.approvalDetails?.images)
        ? request.approvalDetails.images.map(item => item.image).filter(Boolean)
        : [],
      adminCommentsCount: Array.isArray(request.adminComments) ? request.adminComments.length : 0
    };
    
    if (status === 'approved' && request.asset && request.asset.quantity <= 0) {
      return res.status(400).json({ 
        success: false, 
        error: `Asset is no longer available (Current: ${request.asset.status || 'Unavailable'})` 
      });
    }

    if (status) {
      request.status = status;
    }

    if (!request.adminComments) {
      request.adminComments = [];
    }

    const approvalImages = uploadedFiles.map(file => ({
      image: `/api/uploads/asset-comments/${file.filename}`,
      originalName: file.originalname || '',
      size: file.size || 0,
      mimeType: file.mimetype || '',
      uploadedBy: req.user._id,
      uploadedAt: new Date()
    }));

    const resolvedApprovalAbout = approvalAbout || request.approvalDetails?.about || (status === 'approved' ? 'Approved by administrator' : '');

    if (resolvedApprovalAbout || approvalImages.length) {
      request.approvalDetails = {
        ...(request.approvalDetails?.toObject ? request.approvalDetails.toObject() : request.approvalDetails || {}),
        about: resolvedApprovalAbout,
        images: approvalImages.length
          ? approvalImages
          : (Array.isArray(request.approvalDetails?.images) ? request.approvalDetails.images : []),
        updatedBy: req.user._id,
        updatedAt: new Date()
      };
    }

        if (adminComment || uploadedFiles.length) {
          if (!uploadedFiles.length) {
            request.adminComments.push({
              text: adminComment || '',
              addedBy: req.user._id,
              addedAt: new Date()
            });
          }

          uploadedFiles.forEach((file, index) => {
          request.adminComments.push({
            text: index === 0 ? (adminComment || '') : '',
            image: `/api/uploads/asset-comments/${file.filename}`,
            originalName: file.originalname || '',
            size: file.size || 0,
            mimeType: file.mimetype || '',
            addedBy: req.user._id,
            addedAt: new Date()
          });
          });
        }
    if (!request.updateHistory) {
      request.updateHistory = [];
    }
    const currentSnapshot = {
      status: status || request.status,
      approvalAbout: request.approvalDetails?.about || '',
      approvalImages: Array.isArray(request.approvalDetails?.images)
        ? request.approvalDetails.images.map(item => item.image).filter(Boolean)
        : [],
      adminComment: adminComment || '',
      adminCommentsCount: Array.isArray(request.adminComments) ? request.adminComments.length : 0
    };
    request.updateHistory.push({
      action: status ? `status:${status}` : 'details-updated',
      previous: previousSnapshot,
      current: currentSnapshot,
      updatedBy: req.user._id,
      updatedAt: new Date()
    });
    request.decisionDate = new Date();
    if (status === 'rejected') {
      request.rejectedBy = req.user._id;
    } else if (status === 'approved') {
      request.approvedBy = req.user._id;
    } else if (!request.approvedBy && !request.rejectedBy) {
      request.approvedBy = req.user._id;
    }

    
    if (status === 'approved' && request.asset?._id) {
      await CompanyAsset.findByIdAndUpdate(request.asset._id, {
        status: 'Assigned',
        assignedTo: request.user?._id || request.user,
        assignedDate: new Date()
      });
    }

    if (status === 'completed' && request.asset?._id) {
      await CompanyAsset.findByIdAndUpdate(request.asset._id, {
        status: 'Available',
        assignedTo: null,
        assignedDate: null
      });
      request.actualReturnDate = new Date();
    }

    await request.save();
    invalidateAssetCaches();

    const resolvedAssetName = request.asset?.name || request.assetName || 'Asset';
    const resolvedAssetId = request.asset?._id || request.asset;

    if (['approved', 'rejected'].includes(status)) {
      try {
        await sendAssetRequestStatusEmail({
          to: request.user?.email,
          userName: request.user?.name,
          assetName: resolvedAssetName,
          status,
          adminComment,
          requestId: request._id.toString(),
          approverName: req.user.name || req.user.email || 'Admin'
        });
        void 0;
      } catch (emailError) {
        console.error('❌ Failed to send asset request status email:', emailError.message);
      }
    }

    
try {
  await notifyDirectUsers({
    userIds: [request.user?._id || request.user],
    targetPath: '/ciisUser/my-assets',
    type: 'asset_request_status',
    title: `Asset Request ${titleCase(status || 'Updated')}`,
    message: `${req.user.name || 'Admin'} ${status ? `marked your request for "${resolvedAssetName}" as ${status}` : `commented on your request for "${resolvedAssetName}"`}${adminComment ? ': ' + adminComment : ''}`,
    actor: req.user._id,
    data: {
      requestId: request._id,
      assetId: resolvedAssetId,
      assetName: resolvedAssetName,
      status,
      adminComment,
      approvedBy: req.user._id
    },
    priority: 'high'
  });

  await sendNotification({
    recipient: request.user?._id || request.user,
    type: 'asset_request_status',
    title: `Asset Request ${titleCase(status || 'Updated')}`,
    message: status
      ? `Your request for "${resolvedAssetName}" has been ${status}${adminComment ? ': ' + adminComment : ''}`
      : `${req.user.name || 'Admin'} commented on your request for "${resolvedAssetName}"${adminComment ? ': ' + adminComment : ''}`,
    data: {
      requestId: request._id,
      assetId: resolvedAssetId,
      assetName: resolvedAssetName,
      status,
      adminComment,
      approvedBy: req.user._id
    },
    priority: 'high'
  });

  void 0;
} catch (err) {
  console.error('❌ Notification error:', err.message);
}

    res.status(200).json({
      success: true,
      message: `✅ Request ${status} successfully`,
      request
    });

  } catch (err) {
    console.error('❌ Status update error:', err);
    res.status(500).json({ 
      success: false, 
      error: 'Server error while updating status' 
    });
  }
};

exports.requestAssetReturn = async (req, res) => {
  try {
    const { id } = req.params;

    let request = await loadAssetRequest({
      _id: id,
      companyCode: req.user.companyCode
    });

    if (!request) {
      // Check if it's a CompanyAsset directly assigned to this user
      const companyAsset = await CompanyAsset.findOne({
        _id: id,
        companyCode: req.user.companyCode,
        assignedTo: req.user._id
      });

      if (companyAsset) {
        request = new AssetRequest({
          user: req.user._id,
          asset: companyAsset._id,
          assetName: companyAsset.name,
          assetStatus: 'Assigned',
          status: 'approved',
          companyCode: req.user.companyCode,
          department: req.user.department || 'General',
          reason: 'Return initiated for assigned asset',
          requestDate: companyAsset.assignedDate || companyAsset.createdAt || new Date(),
          decisionDate: companyAsset.assignedDate || companyAsset.createdAt || new Date()
        });
        await request.save();
        request = await loadAssetRequest({ _id: request._id });
      }
    }

    if (!request) {
      return res.status(404).json({
        success: false,
        error: 'Request not found'
      });
    }

    const pageAccess = await getEmployeeAssetsPageAccess(req.user);
    const roleScope = getUserRoleScope(req.user);
    const canManageRequest = pageAccess.hasConfig ? pageAccess.hasPageAccess : roleScope.canManage;
    const isAssetOwner = normalizeId(request.user?._id || request.user) === normalizeId(req.user._id);

    if (!canManageRequest && !isAssetOwner) {
      return res.status(403).json({
        success: false,
        error: pageAccess.hasConfig
          ? 'You are not selected for employee assets page access.'
          : 'You do not have permission to raise return requests.'
      });
    }

    const currentStatus = normalizeRequestStatus(request.status);
    if (currentStatus === 'return_requested' || currentStatus === 'pending_verification' || currentStatus === 'deposited') {
      return res.status(200).json({
        success: true,
        message: 'Return request already active',
        request
      });
    }

    if (currentStatus !== 'approved') {
      return res.status(400).json({
        success: false,
        error: 'Return request can only be raised for an assigned asset'
      });
    }

    if (!request.asset) {
      return res.status(400).json({
        success: false,
        error: 'Asset is not linked to this request'
      });
    }

    const assignedUserId = normalizeId(request.user?._id || request.user);
    const assetStatus = normalizeRequestStatus(request.asset?.status);
    const assignedTo = normalizeId(request.asset?.assignedTo);

    if (assetStatus !== 'assigned' || assignedTo !== assignedUserId || !request.asset?.assignedDate) {
      await CompanyAsset.findByIdAndUpdate(request.asset._id, {
        status: 'Assigned',
        assignedTo: request.user?._id || request.user,
        assignedDate: request.asset?.assignedDate || request.decisionDate || new Date()
      });
    }

    request.status = 'return_requested';
    request.returnRequestedBy = req.user._id;
    request.returnRequestedAt = new Date();
    await request.save();
    invalidateAssetCaches();

    if (isAssetOwner) {
      await notifyPageUsers({
        companyId: req.user.company || req.user.companyId,
        targetPath: '/ciisUser/emp-assets',
        excludeUserIds: [req.user._id],
        type: 'asset_return_requested',
        title: 'Asset Return Requested by Employee',
        message: `${req.user.name || 'Employee'} requested return of "${request.asset?.name || request.assetName}"`,
        actor: req.user._id,
        data: {
          requestId: request._id,
          assetId: request.asset?._id,
          assetName: request.asset?.name || request.assetName,
          status: request.status,
          employeeId: req.user._id
        },
        priority: 'high'
      });
    } else {
      await notifyDirectUsers({
        userIds: [request.user?._id || request.user],
        targetPath: '/ciisUser/my-assets',
        type: 'asset_return_requested',
        title: 'Asset Return Requested',
        message: `${req.user.name || 'Admin'} requested return of "${request.asset?.name || request.assetName}"`,
        actor: req.user._id,
        data: {
          requestId: request._id,
          assetId: request.asset?._id,
          assetName: request.asset?.name || request.assetName,
          status: request.status,
          returnRequestedBy: req.user._id
        },
        priority: 'high'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Return request raised successfully',
      request
    });
  } catch (err) {
    console.error('Return request error:', err);
    return res.status(500).json({
      success: false,
      error: 'Server error while raising return request'
    });
  }
};

exports.depositAsset = async (req, res) => {
  try {
    const { id } = req.params;
    const request = await loadAssetRequest({
      _id: id,
      companyCode: req.user.companyCode,
      user: req.user._id
    });

    if (!request) {
      return res.status(404).json({
        success: false,
        error: 'Return request not found'
      });
    }

    const currentStatus = normalizeRequestStatus(request.status);
    if (currentStatus === 'pending_verification' || currentStatus === 'deposited') {
      return res.status(200).json({
        success: true,
        message: 'Deposit already submitted',
        request
      });
    }

    if (currentStatus !== 'return_requested') {
      return res.status(400).json({
        success: false,
        error: 'Deposit can only be submitted for a pending return request'
      });
    }

    request.status = 'pending_verification';
    request.depositSubmittedAt = new Date();
    await request.save();
    invalidateAssetCaches();

    await notifyPageUsers({
      companyId: req.user.company || req.user.companyId,
      targetPath: '/ciisUser/emp-assets',
      excludeUserIds: [req.user._id],
      type: 'asset_return_deposit_submitted',
      title: 'Asset Ready for Verification',
      message: `${req.user.name || 'Employee'} marked "${request.asset.name}" as deposited`,
      actor: req.user._id,
      data: {
        requestId: request._id,
        assetId: request.asset._id,
        assetName: request.asset.name,
        status: request.status,
        employeeId: req.user._id
      },
      priority: 'high'
    });

    await notifyCompanyOwners({
      companyId: req.user.company || req.user.companyId,
      type: 'asset_return_deposit_submitted',
      title: 'Asset Ready for Verification',
      message: `${req.user.name || 'Employee'} marked "${request.asset.name}" as deposited`,
      data: {
        requestId: request._id,
        assetId: request.asset._id,
        assetName: request.asset.name,
        status: request.status,
        employeeId: req.user._id
      },
      excludeUser: req.user._id
    });

    return res.status(200).json({
      success: true,
      message: 'Deposit submitted successfully',
      request
    });
  } catch (err) {
    console.error('Deposit submission error:', err);
    return res.status(500).json({
      success: false,
      error: 'Server error while submitting deposit'
    });
  }
};

exports.confirmAssetDeposit = async (req, res) => {
  try {
    const { id } = req.params;
    const pageAccess = await getEmployeeAssetsPageAccess(req.user);
    const roleScope = getUserRoleScope(req.user);
    const canManageRequest = pageAccess.hasConfig ? pageAccess.hasPageAccess : roleScope.canManage;

    if (!canManageRequest) {
      return res.status(403).json({
        success: false,
        error: pageAccess.hasConfig
          ? 'You are not selected for employee assets page access.'
          : 'You do not have permission to confirm deposits.'
      });
    }

    const request = await loadAssetRequest({
      _id: id,
      companyCode: req.user.companyCode
    });

    if (!request) {
      return res.status(404).json({
        success: false,
        error: 'Request not found'
      });
    }

    const currentStatus = normalizeRequestStatus(request.status);
    if (currentStatus === 'deposited') {
      return res.status(200).json({
        success: true,
        message: 'Deposit already confirmed',
        request
      });
    }

    if (currentStatus !== 'pending_verification') {
      return res.status(400).json({
        success: false,
        error: 'Only pending verification requests can be confirmed'
      });
    }

    request.status = 'deposited';
    request.verifiedBy = req.user._id;
    request.verifiedAt = new Date();
    request.actualReturnDate = new Date();
    await request.save();
    invalidateAssetCaches();

    if (request.asset?._id) {
      await CompanyAsset.findByIdAndUpdate(request.asset._id, {
        status: 'Available',
        assignedTo: null,
        assignedDate: null
      });
    }

    await notifyDirectUsers({
      userIds: [request.user?._id || request.user],
      targetPath: '/ciisUser/my-assets',
      type: 'asset_return_verified',
      title: 'Asset Deposit Confirmed',
      message: `${req.user.name || 'Admin'} confirmed deposit of "${request.asset.name}"`,
      actor: req.user._id,
      data: {
        requestId: request._id,
        assetId: request.asset._id,
        assetName: request.asset.name,
        status: request.status,
        verifiedBy: req.user._id
      },
      priority: 'high'
    });

    await notifyPageUsers({
      companyId: req.user.company || req.user.companyId,
      targetPath: '/ciisUser/emp-assets',
      excludeUserIds: [req.user._id],
      type: 'asset_return_verified',
      title: 'Asset Deposit Confirmed',
      message: `${req.user.name || 'Admin'} confirmed deposit of "${request.asset.name}"`,
      actor: req.user._id,
      data: {
        requestId: request._id,
        assetId: request.asset._id,
        assetName: request.asset.name,
        status: request.status,
        verifiedBy: req.user._id
      },
      priority: 'high'
    });

    return res.status(200).json({
      success: true,
      message: 'Deposit confirmed successfully',
      request
    });
  } catch (err) {
    console.error('Confirm deposit error:', err);
    return res.status(500).json({
      success: false,
      error: 'Server error while confirming deposit'
    });
  }
};

exports.deleteCommentAttachment = async (req, res) => {
  try {
    const pageAccess = await getEmployeeAssetsPageAccess(req.user);
    const roleScope = getUserRoleScope(req.user);
    const canUpdateRequest = pageAccess.hasConfig ? pageAccess.hasPageAccess : roleScope.canManage;

    if (!canUpdateRequest) {
      return res.status(403).json({ success: false, error: 'You do not have permission to delete attachments.' });
    }

    const request = await AssetRequest.findOne({
      _id: req.params.id,
      companyCode: req.user.companyCode,
      'adminComments._id': req.params.commentId
    });
    if (!request) return res.status(404).json({ success: false, error: 'Request not found' });

    const comment = request.adminComments.id(req.params.commentId);
    if (!comment || !comment.image) {
      return res.status(404).json({ success: false, error: 'Attachment not found' });
    }

    const uploadRoot = path.resolve(__dirname, '../../uploads/asset-comments');
    const storedName = path.basename(String(comment.image).replace(/\\/g, '/'));
    const storedFile = path.resolve(uploadRoot, storedName);
    if (storedFile.startsWith(uploadRoot) && fs.existsSync(storedFile)) {
      try {
        await fs.promises.unlink(storedFile);
      } catch (fileError) {
        console.warn('Attachment record deleted but physical file cleanup failed:', fileError.message);
      }
    }

    await AssetRequest.updateOne(
      { _id: request._id, 'adminComments._id': req.params.commentId },
      {
        $set: {
          'adminComments.$.image': '',
          'adminComments.$.originalName': '',
          'adminComments.$.size': 0,
          'adminComments.$.mimeType': ''
        }
      }
    );

    const updatedRequest = await AssetRequest.findById(request._id)
      .populate('user', 'name email department')
      .populate('adminComments.addedBy', 'name email')
      .lean();

    return res.status(200).json({ success: true, message: 'Attachment deleted', request: updatedRequest });
  } catch (err) {
    console.error('Delete comment attachment error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete attachment' });
  }
};


exports.deleteRequest = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid request ID format',
        error: 'Invalid request ID format'
      });
    }

    const pageAccess = await getEmployeeAssetsPageAccess(req.user);
    const roleScope = getUserRoleScope(req.user);

    // If explicit deleteUsers configured on page permission, allow user in deleteUsers OR super/owner/admin.
    // If NO explicit deleteUsers configured, fallback to roleScope.canDelete (owner, admin, hr, superadmin).
    const canDeleteRequest = roleScope.isSuperOrOwner || (
      pageAccess.hasDeleteConfig
        ? pageAccess.isDeleteUser
        : roleScope.canDelete
    );

    if (!canDeleteRequest) {
      return res.status(403).json({
        success: false,
        message: pageAccess.hasDeleteConfig
          ? 'You are not selected as a delete user for employee assets.'
          : 'You do not have permission to delete asset requests.',
        error: pageAccess.hasDeleteConfig
          ? 'You are not selected as a delete user for employee assets.'
          : 'You do not have permission to delete asset requests.'
      });
    }

    const companyCode = String(req.user.companyCode || req.user.company?.companyCode || '').trim();
    const query = { _id: id };

    // Scope by companyCode (case-insensitive regex) unless superadmin without company
    if (companyCode && !req.user.isSuperAdmin) {
      query.companyCode = { $regex: new RegExp(`^${companyCode}$`, 'i') };
    }

    let request = await AssetRequest.findOne(query);

    // Fallback if companyCode had minor discrepancy
    if (!request && !req.user.isSuperAdmin && companyCode) {
      const fallbackRequest = await AssetRequest.findById(id);
      if (fallbackRequest) {
        const reqCompanyCode = String(fallbackRequest.companyCode || '').trim().toLowerCase();
        if (reqCompanyCode === companyCode.toLowerCase()) {
          request = fallbackRequest;
        } else {
          const userCompanyId = await getUserCompanyId(req.user);
          if (userCompanyId) {
            const reqUser = await User.findById(fallbackRequest.user).select('company companyCode').lean();
            if (reqUser && (normalizeId(reqUser.company) === userCompanyId || String(reqUser.companyCode || '').toLowerCase() === companyCode.toLowerCase())) {
              request = fallbackRequest;
            }
          }
        }
      }
    } else if (!request && req.user.isSuperAdmin) {
      request = await AssetRequest.findById(id);
    }

    if (!request) {
      return res.status(404).json({ 
        success: false, 
        message: 'Request not found',
        error: 'Request not found' 
      });
    }

    // If asset was assigned to this request, reset asset to available if no other active requests
    if (request.asset) {
      try {
        const assetId = request.asset._id || request.asset;
        const currentAsset = await CompanyAsset.findById(assetId);
        if (currentAsset && String(currentAsset.assignedTo) === String(request.user)) {
          const otherActiveRequests = await AssetRequest.find({
            _id: { $ne: request._id },
            asset: assetId,
            status: { $in: ['approved', 'return_requested', 'pending_verification'] }
          });
          if (otherActiveRequests.length === 0) {
            await CompanyAsset.findByIdAndUpdate(assetId, {
              status: 'Available',
              assignedTo: null,
              assignedDate: null
            });
          }
        }
      } catch (assetCleanupErr) {
        console.warn('Asset status cleanup warning on request delete:', assetCleanupErr.message);
      }
    }

    // Clean up comment images
    if (Array.isArray(request.adminComments)) {
      const uploadRoot = path.resolve(__dirname, '../../uploads/asset-comments');
      for (const comment of request.adminComments) {
        if (comment.image) {
          const storedName = path.basename(String(comment.image).replace(/\\/g, '/'));
          const storedFile = path.resolve(uploadRoot, storedName);
          if (storedFile.startsWith(uploadRoot) && fs.existsSync(storedFile)) {
            try {
              await fs.promises.unlink(storedFile);
            } catch (_) {}
          }
        }
      }
    }

    // Clean up approval images
    if (Array.isArray(request.approvalDetails?.images)) {
      const uploadRoot = path.resolve(__dirname, '../../uploads/asset-comments');
      for (const img of request.approvalDetails.images) {
        if (img.image) {
          const storedName = path.basename(String(img.image).replace(/\\/g, '/'));
          const storedFile = path.resolve(uploadRoot, storedName);
          if (storedFile.startsWith(uploadRoot) && fs.existsSync(storedFile)) {
            try {
              await fs.promises.unlink(storedFile);
            } catch (_) {}
          }
        }
      }
    }

    await request.deleteOne();
    invalidateAssetCaches();

    return res.status(200).json({
      success: true,
      message: 'Request deleted successfully'
    });

  } catch (err) {
    console.error('❌ Delete error:', err);
    return res.status(500).json({ 
      success: false, 
      message: err.message || 'Server error while deleting request',
      error: 'Server error while deleting request' 
    });
  }
};


exports.getRequestStats = async (req, res) => {
  try {
    const branchUserIds = await scopedUserIds(req.user);
    const match = { companyCode: req.user.companyCode, ...(branchUserIds ? { user: { $in: branchUserIds } } : {}) };
    const stats = await AssetRequest.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 }
        }
      }
    ]);

    const total = await AssetRequest.countDocuments(match);

    res.status(200).json({
      success: true,
      total,
      stats
    });

  } catch (err) {
    console.error('❌ Stats error:', err);
    res.status(500).json({ 
      success: false, 
      error: 'Server error while fetching stats' 
    });
  }
};

void 0;

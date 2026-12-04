const express = require('express');
const router = express.Router();
const { protect, isPlatformOwner } = require('../middleware/authMiddleware');
const { isCompanyOwner, isClientLogin, hasGrantedPageAction } = require('../middleware/pageAccess');
const { getCompanyPageEntitlements, isPageEntitled } = require('../utils/companyPageEntitlements');
const PagePermission = require('../models/PagePermission');
const {
  getCompanyAssets,
  createCompanyAsset,  
  updateCompanyAssetStatus,
  deleteCompanyAsset
} = require('../controllers/companyAssetController');

router.use(protect);

const ASSET_PERMISSION_PATHS = [
  '/ciisUser/company-assets',
  'company-assets',
  '/Ciis-network/company-assets',
  'Ciis-network/company-assets',
  'asset-management',
  '/ciisUser/asset-management',
  '/Ciis-network/asset-management'
];

const checkAssetPermission = async (user, action = 'view') => {
  if (!user) return { allowed: false, branchScope: null };
  if (isClientLogin(user)) return { allowed: false, branchScope: null };
  if (isPlatformOwner(user)) return { allowed: true, branchScope: null };

  const companyId = user.company?._id || user.company || user.companyId;
  const userId = String(user._id || user.id || '');
  if (!companyId || !userId) return { allowed: false, branchScope: null };

  const entitlements = await getCompanyPageEntitlements(companyId);
  if (!isPageEntitled(entitlements, { path: '/ciisUser/company-assets', pageKey: 'company-assets' })) {
    return { allowed: false, branchScope: null };
  }
  if (isCompanyOwner(user)) return { allowed: true, branchScope: null };

  const page = await PagePermission.findOne({
    company: companyId,
    $or: [
      { path: { $in: ASSET_PERMISSION_PATHS } },
      { pageKey: { $in: ['company-assets', 'asset-management'] } }
    ]
  }).lean();

  if (!page || !hasGrantedPageAction(page, userId, action)) return { allowed: false, branchScope: null };

  const userScopes = (page.userAccessScopes || []).filter(s =>
    String(s?.user?._id || s?.user || '') === userId && s.accessType === action);
  let branchScope = null;
  if (userScopes.length > 0) {
    const scopes = userScopes.map(scope => (scope.branchIds || []).map(b => String(b).trim()));
    if (scopes.every(ids => ids.length > 0 && !ids.includes('all'))) {
      branchScope = [...new Set(scopes.flat())];
    }
  }

  return { allowed: true, branchScope };
};

const requireAssetManager = (action = 'view') => async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    }

    const { allowed, branchScope } = await checkAssetPermission(req.user, action);
    if (!allowed) {
      return res.status(403).json({
        success: false,
        message: `Access denied. You do not have permission to ${action === 'delete' ? 'delete' : action === 'edit' ? 'create or edit' : 'view'} company assets. Configure access in Page Management.`
      });
    }

    req.userBranchScope = branchScope;
    next();
  } catch (error) {
    console.error('requireAssetManager error:', error);
    return res.status(500).json({ success: false, message: 'Server error in asset authorization' });
  }
};

router.route('/')
  .get(requireAssetManager('view'), getCompanyAssets)
  .post(requireAssetManager('edit'), createCompanyAsset);

router.route('/:id')
  .delete(requireAssetManager('delete'), deleteCompanyAsset);

router.put('/:id/status', requireAssetManager('edit'), updateCompanyAssetStatus);

module.exports = router;
module.exports.checkAssetPermission = checkAssetPermission;

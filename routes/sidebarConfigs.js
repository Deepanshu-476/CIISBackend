
const express = require('express');
const router = express.Router();
const SidebarConfig = require('../models/SidebarConfig');
const Company = require('../models/Company');
const Department = require('../models/Department');
const Branch = require('../models/Branch');
const JobRole = require('../models/JobRole');
const mongoose = require('mongoose');
const { protect, isSuperAdminUser } = require('../middleware/authMiddleware');
const { hasPageAccess } = require('../middleware/pageAccess');

router.use(protect);
// Sidebar changes alter what /page-permissions/pages returns, so clear its cached answers.
router.use((req, res, next) => {
  if (req.method !== 'GET') require('../utils/inMemoryCache').invalidateCache('page-access|');
  next();
});

const SIDEBAR_MANAGEMENT_PATHS = [
  '/ciisUser/SidebarManagement',
  '/ciisUser/sidebarmanagement',
  '/Ciis-network/SidebarManagement',
  '/Ciis-network/sidebarmanagement',
  'SidebarManagement',
  'sidebarmanagement'
];

const getUserCompanyId = (user) => {
  return String(user?.company?._id || user?.company || user?.companyId || '');
};

const isCompanyAdminOrOwner = (user) => {
  if (!user) return false;
  if (user.isCompanyOwner === true || isSuperAdminUser(user)) return true;
  const roles = [user.companyRole, user.jobRole, user.role]
    .filter(Boolean)
    .map(r => String(r).trim().toLowerCase().replace(/[\s_-]+/g, '_'));
  return roles.some(r => ['owner', 'company_owner', 'companyowner', 'admin', 'company_admin'].includes(r));
};

const requireSidebarAction = (action = 'edit') => async (req, res, next) => {
  try {
    if (isCompanyAdminOrOwner(req.user)) return next();
    if (await hasPageAccess(req.user, { paths: SIDEBAR_MANAGEMENT_PATHS, action })) return next();
    return res.status(403).json({
      success: false,
      message: `Access denied. Only Company Owner, Admin, or users with Sidebar Management ${action} permission can manage sidebar configurations.`
    });
  } catch (error) {
    return next(error);
  }
};

const getRouteKey = item => {
  const rawPath = String(item?.path || item?.id || '');
  return rawPath.split('/').filter(Boolean).pop();
};

const removeRetiredSidebarItems = menuItems => (Array.isArray(menuItems) ? menuItems.filter(item => {
  const values = [item?.id, item?.path, item?.name].map(value => String(value || '').trim().toLowerCase());
  const isReleasePayroll = values.some(value => (
    value.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop().replace(/[^a-z0-9]/g, '') === 'releasepayroll'
  ));
  return !isReleasePayroll && !values.includes('dashboard-2') && !values.includes('dashboard 2');
}) : []);

const sanitizeConfig = config => {
  if (!config) return config;
  config.menuItems = removeRetiredSidebarItems(config.menuItems);
  return config;
};

const toMutableConfig = config => {
  if (!config) return config;
  if (typeof config.toObject === 'function') return config.toObject();
  return { ...config };
};

const getRouteAccessKeys = item => {
  const id = String(item?.id || '').trim();
  const rawPath = String(item?.path || '').trim();
  const cleanPath = rawPath.replace(/^\/+/, '');
  const keys = new Set([id, rawPath, cleanPath, getRouteKey(item)].filter(Boolean));

  if (id) {
    keys.add(`/ciisUser/${id}`);
    keys.add(`ciisUser/${id}`);
  }

  if (cleanPath) {
    keys.add(cleanPath.replace(/^ciisUser\//i, ''));
    keys.add(`/ciisUser/${cleanPath}`);
    keys.add(`ciisUser/${cleanPath}`);
  }

  const pathLower = cleanPath.toLowerCase();
  if (pathLower.startsWith('ciisuser/crm/admin/')) {
    const slug = pathLower.replace('ciisuser/crm/admin/', '');
    keys.add(`admin-crm-${slug}`);
    keys.add(`crm/admin/${slug}`);
  } else if (pathLower.startsWith('ciisuser/crm/reports/')) {
    const slug = pathLower.replace('ciisuser/crm/reports/', '');
    keys.add(`admin-crm-reports-${slug}`);
    keys.add(`crm/reports/${slug}`);
  } else if (pathLower.startsWith('ciisuser/telecaller/')) {
    const slug = pathLower.replace('ciisuser/telecaller/', '');
    keys.add(`admin-telecaller-${slug}`);
    keys.add(`telecaller/${slug}`);
  }

  const idLower = id.toLowerCase();
  if (idLower.startsWith('crm/admin/')) {
    const slug = idLower.replace('crm/admin/', '');
    keys.add(`admin-crm-${slug}`);
  } else if (idLower.startsWith('crm/reports/')) {
    const slug = idLower.replace('crm/reports/', '');
    keys.add(`admin-crm-reports-${slug}`);
  } else if (idLower.startsWith('telecaller/')) {
    const slug = idLower.replace('telecaller/', '');
    keys.add(`admin-telecaller-${slug}`);
  } else if (idLower.startsWith('admin-telecaller-')) {
    const slug = idLower.replace('admin-telecaller-', '');
    keys.add(`telecaller/${slug}`);
  } else if (idLower.startsWith('admin-crm-reports-')) {
    const slug = idLower.replace('admin-crm-reports-', '');
    keys.add(`crm/reports/${slug}`);
  } else if (idLower.startsWith('admin-crm-')) {
    const slug = idLower.replace('admin-crm-', '');
    keys.add(`crm/admin/${slug}`);
  }

  const clientKey = id.startsWith('client-')
    ? id.substring(7)
    : cleanPath.startsWith('client-')
      ? cleanPath.substring(7)
      : cleanPath.startsWith('client/')
        ? cleanPath.substring(7)
        : '';

  if (clientKey) {
    keys.add(clientKey);
    keys.add(`/client/${clientKey}`);
    keys.add(`client/${clientKey}`);
  }

  return keys;
};

const companyPlanCache = new Map();
const getCompanyPlanAccess = async (companyId) => {
  const key = String(companyId || '').trim();
  if (!key) return null;
  const cached = companyPlanCache.get(key);
  if (cached && (Date.now() - cached.timestamp < 30000)) {
    return cached.company;
  }
  const company = await Company.findById(key).select('allowedPages isActive subscriptionExpiry').lean();
  companyPlanCache.set(key, { timestamp: Date.now(), company });
  return company;
};

const filterMenuItemsByCompanyAccess = async (companyId, menuItems) => {
  const company = await getCompanyPlanAccess(companyId);
  const isPlanActive = company && company.isActive;
  const allowedPages = Array.isArray(company?.allowedPages) ? company.allowedPages : [];

  if (!isPlanActive) return [];
  if (allowedPages.length === 0) return menuItems;

  const normalizeKey = value => String(value || '').trim().replace(/^\/+/, '').toLowerCase();
  const allowedSet = new Set(allowedPages.map(page => normalizeKey(page)).filter(Boolean));
  const hasCrmAccess = allowedSet.has('crm') || allowedSet.has('admin-crm');
  const hasTelecallerAccess = allowedSet.has('telecaller') || allowedSet.has('admin-telecaller');

  return menuItems.filter(item => {
    // Dashboard is the authenticated landing route, not an optional feature.
    if (['dashboard', 'user-dashboard'].includes(normalizeKey(item?.id)) ||
      normalizeKey(item?.path).replace(/\/+$/, '') === 'ciisuser/user-dashboard') {
      return true;
    }
    // Promotions is not a plan feature: its own API decides who may use it.
    if (normalizeKey(item?.id) === 'promotions' || normalizeKey(item?.path).replace(/\/+$/, '') === 'ciisuser/promotions') return true;

    if (normalizeKey(item?.path).startsWith('ciisuser/crm/') && hasCrmAccess) return true;
    if (normalizeKey(item?.path).startsWith('ciisuser/telecaller/') && hasTelecallerAccess) return true;

    const itemKeys = [...getRouteAccessKeys(item)].map(key => normalizeKey(key)).filter(Boolean);
    return itemKeys.some(key => allowedSet.has(key));
  });
};

const sidebarCache = new Map();
const SIDEBAR_CACHE_TTL = 30000;
const invalidateSidebarCache = () => {
  sidebarCache.clear();
  companyPlanCache.clear();
};

const sanitizeConfigForCompanyAccess = async (config) => {
  if (!config) return config;
  const mutableConfig = sanitizeConfig(toMutableConfig(config));
  mutableConfig.menuItems = await filterMenuItemsByCompanyAccess(
    mutableConfig.companyId?._id || mutableConfig.companyId,
    mutableConfig.menuItems
  );
  return mutableConfig;
};

const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeNameKey = value => String(value || '')
  .trim()
  .replace(/[_-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .toLowerCase();

const resolveDepartmentId = async (companyId, departmentValue) => {
  const rawValue = String(departmentValue || '').trim();
  if (!rawValue) return '';
  if (mongoose.Types.ObjectId.isValid(rawValue)) return rawValue;

  const targetKey = normalizeNameKey(rawValue);
  const departments = await Department.find({
    company: companyId,
    isActive: { $ne: false }
  }).select('_id name').lean();

  const matchedDepartment = departments.find(department => (
    normalizeNameKey(department.name) === targetKey
  ));

  return matchedDepartment ? String(matchedDepartment._id) : rawValue;
};

const buildRoleQuery = async (companyId, departmentId, role) => {
  const roleValue = String(role || '').trim();
  const aliases = new Set([roleValue]);
  let resolvedDepartmentId = null;

  if (mongoose.Types.ObjectId.isValid(roleValue)) {
    const jobRole = await JobRole.findOne({
      _id: roleValue,
      company: companyId
    }).select('_id name department');

    if (jobRole) {
      aliases.add(String(jobRole._id));
      aliases.add(jobRole.name);
      if (jobRole.department) {
        resolvedDepartmentId = String(jobRole.department);
      }
    }
  }

  const targetRoleKey = normalizeNameKey(roleValue);
  const roles = await JobRole.find({
    company: companyId,
    isActive: { $ne: false }
  }).select('_id name department').lean();

  const matchingRoles = roles.filter(item => normalizeNameKey(item.name) === targetRoleKey);
  matchingRoles.forEach(item => {
    aliases.add(String(item._id));
    aliases.add(item.name);
    if (!resolvedDepartmentId && item.department) {
      resolvedDepartmentId = String(item.department);
    }
  });

  return {
    query: {
      $in: [...aliases].map(value => new RegExp(`^${escapeRegex(value)}$`, 'i'))
    },
    resolvedDepartmentId
  };
};

const findSidebarConfig = async ({ companyId, branchId, departmentId, role, allowOtherBranches = true }) => {
  const { query: roleQuery, resolvedDepartmentId } = await buildRoleQuery(companyId, departmentId, role);
  const activeDeptId = departmentId || resolvedDepartmentId;
  
  const baseQuery = { companyId, role: roleQuery, isActive: { $ne: false } };
  if (activeDeptId && mongoose.Types.ObjectId.isValid(activeDeptId)) {
    baseQuery.departmentId = activeDeptId;
  }

  if (branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const branchConfig = await SidebarConfig.findOne({ ...baseQuery, branchId }).sort({ updatedAt: -1 });
    if (branchConfig) return branchConfig;

    const globalConfig = await SidebarConfig.findOne({
      ...baseQuery,
      $or: [{ branchId: null }, { branchId: { $exists: false } }]
    }).sort({ updatedAt: -1 });
    if (globalConfig) return globalConfig;
    if (!allowOtherBranches) return null;

    const anyBranchConfig = await SidebarConfig.findOne(baseQuery).sort({ updatedAt: -1 });
    if (anyBranchConfig) return anyBranchConfig;
  } else {
    const globalConfig = await SidebarConfig.findOne({
      ...baseQuery,
      $or: [{ branchId: null }, { branchId: { $exists: false } }]
    }).sort({ updatedAt: -1 });
    if (globalConfig) return globalConfig;
    if (!allowOtherBranches) return null;

    const anyConfig = await SidebarConfig.findOne(baseQuery).sort({ updatedAt: -1 });
    if (anyConfig) return anyConfig;
  }

  return null;
};


router.get('/', async (req, res) => {
  try {
    let { companyId, branchId, departmentId, role } = req.query;

    if (!isSuperAdminUser(req.user)) {
      const userCompanyId = getUserCompanyId(req.user);
      if (companyId && String(companyId) !== userCompanyId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot view sidebar configurations of another company.'
        });
      }
      companyId = userCompanyId;
    }
    
    if (companyId && !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.json({ success: true, count: 0, data: [] });
    }
    if (branchId && !mongoose.Types.ObjectId.isValid(branchId)) {
      return res.json({ success: true, count: 0, data: [] });
    }
    if (companyId && departmentId && mongoose.Types.ObjectId.isValid(companyId)) {
      departmentId = await resolveDepartmentId(companyId, departmentId);
    }

    if (departmentId && !mongoose.Types.ObjectId.isValid(departmentId)) {
      return res.json({ success: true, count: 0, data: [] });
    }
    
    const cacheKey = `list_${companyId || ''}_${branchId || ''}_${departmentId || ''}_${role || ''}`;
    const cached = sidebarCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < SIDEBAR_CACHE_TTL)) {
      return res.json(cached.payload);
    }

    let query = {};
    if (companyId) query.companyId = companyId;
    if (branchId) query.branchId = branchId;
    if (departmentId) query.departmentId = departmentId;
    if (role) query.role = role;
    
    const configs = await SidebarConfig.find(query)
      .populate('companyId', 'companyName companyCode')
      .populate('branchId', 'name branchCode')
      .populate('departmentId', 'name')
      .sort({ createdAt: -1 });
    
    const sanitizedConfigs = await Promise.all(configs.map(sanitizeConfigForCompanyAccess));
    // Role is stored as a string (either a role name or a JobRole ObjectId).
    // Resolve names here so display does not depend on the job-role management API.
    const roleIds = [...new Set(sanitizedConfigs.map(config => String(config.role || ''))
      .filter(value => mongoose.Types.ObjectId.isValid(value)))];
    if (roleIds.length) {
      // Copied sidebar templates can retain source-company role IDs.
      // Resolve only names of roles explicitly referenced by authorized configs.
      const roles = await JobRole.find({ _id: { $in: roleIds } })
        .select('_id name').lean();
      const roleNames = new Map(roles.map(item => [String(item._id), item.name]));
      sanitizedConfigs.forEach(config => {
        config.roleName = roleNames.get(String(config.role)) ||
          (mongoose.Types.ObjectId.isValid(String(config.role || ''))
            ? 'Role unavailable' : config.role);
      });
    }

    const payload = {
      success: true,
      count: sanitizedConfigs.length,
      data: sanitizedConfigs
    };
    sidebarCache.set(cacheKey, { timestamp: Date.now(), payload });
    return res.json(payload);
  } catch (error) {
    console.error('Error fetching sidebar configs:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});


router.get('/config', async (req, res) => {
  try {
    let { companyId, branchId, departmentId, role } = req.query;

    if (!isSuperAdminUser(req.user)) {
      const userCompanyId = getUserCompanyId(req.user);
      if (companyId && String(companyId) !== userCompanyId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot view sidebar configuration of another company.'
        });
      }
      if (!companyId) companyId = userCompanyId;
    }
    
    if (!companyId || !role) {
      return res.status(400).json({
        success: false,
        message: 'Company and role are required'
      });
    }

    const cacheKey = `config_${companyId || ''}_${branchId || ''}_${departmentId || ''}_${role || ''}`;
    const cached = sidebarCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < SIDEBAR_CACHE_TTL)) {
      return res.json(cached.payload);
    }

    if (companyId && mongoose.Types.ObjectId.isValid(companyId) && departmentId) {
      departmentId = await resolveDepartmentId(companyId, departmentId);
    }

    // Map old client department / role IDs to the company's local client department/role if needed
    if (departmentId === '69ae555c9a1e47e80a40204c') {
      const localDept = await Department.findOne({
        company: companyId,
        name: { $regex: /^client$/i },
        isActive: true
      });
      if (localDept) {
        departmentId = String(localDept._id);
        const localRole = await JobRole.findOne({
          company: companyId,
          department: localDept._id,
          name: { $regex: /^client$/i },
          isActive: true
        });
        if (localRole) {
          role = String(localRole._id);
        }
      }
    }

    if (!mongoose.Types.ObjectId.isValid(companyId)) {
      return res.json({
        success: true,
        message: 'No configuration found',
        data: null
      });
    }
    
    const config = await findSidebarConfig({ companyId, branchId, departmentId, role });

    if (config) {
      await config.populate('companyId', 'companyName');
      await config.populate('branchId', 'name branchCode');
      await config.populate('departmentId', 'name');
    }
    
    if (!config) {
      return res.json({
        success: true,
        message: 'No configuration found',
        data: null
      });
    }

    const sanitizedConfig = await sanitizeConfigForCompanyAccess(config);
    
    const payload = {
      success: true,
      message: 'Configuration found',
      data: sanitizedConfig
    };
    sidebarCache.set(cacheKey, { timestamp: Date.now(), payload });
    return res.json(payload);
  } catch (error) {
    console.error('Error fetching config:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});


router.post('/', requireSidebarAction('edit'), async (req, res) => {
  let { companyId, branchId, departmentId, role, menuItems, ranges } = req.body;
  try {
    if (!isSuperAdminUser(req.user)) {
      const userCompanyId = getUserCompanyId(req.user);
      if (companyId && String(companyId) !== userCompanyId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot configure sidebar for another company.'
        });
      }
      companyId = userCompanyId;
    }
    
    if (!companyId || !departmentId || !role || !Array.isArray(menuItems)) {
      return res.status(400).json({
        success: false,
        message: 'Company, department, role and menuItems are required'
      });
    }
    
    if (!mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid company ID'
      });
    }
    
    if (!mongoose.Types.ObjectId.isValid(departmentId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid department ID'
      });
    }

    const dept = await Department.findOne({ _id: departmentId, company: companyId });
    if (!dept) {
      return res.status(404).json({
        success: false,
        message: 'Department not found for this company'
      });
    }

    if (branchId) {
      if (!mongoose.Types.ObjectId.isValid(branchId)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid branch ID'
        });
      }
      const branch = await Branch.findOne({ _id: branchId, company: companyId });
      if (!branch) {
        return res.status(404).json({
          success: false,
          message: 'Branch not found for this company'
        });
      }
    }
    
    const cleanedItems = await filterMenuItemsByCompanyAccess(
      companyId,
      removeRetiredSidebarItems(menuItems)
    );
    const cleanedRanges = Array.isArray(ranges) ? ranges : [];

    const configKey = {
      companyId,
      branchId: branchId || null,
      departmentId,
      role
    };
    const configValues = {
      menuItems: cleanedItems,
      ranges: cleanedRanges,
      updatedAt: new Date()
    };

    // Save is intentionally idempotent: a stale UI lookup must not turn a
    // normal update into a duplicate-key failure.
    const savedConfig = await SidebarConfig.findOneAndUpdate(
      configKey,
      { $set: configValues, $setOnInsert: configKey },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    );

    const populatedConfig = await SidebarConfig.findById(savedConfig._id)
      .populate('companyId', 'companyName companyCode')
      .populate('departmentId', 'name');
    
    invalidateSidebarCache();
    res.status(200).json({
      success: true,
      message: 'Configuration saved successfully',
      data: populatedConfig
    });
  } catch (error) {
    console.error('Error creating config:', error);
    
    if (error.code === 11000) {
      const duplicateQuery = { companyId, departmentId, role, branchId: branchId || null };
      const duplicateConfig = await SidebarConfig.findOne(duplicateQuery).lean();
      return res.status(409).json({
        success: false,
        message: 'Configuration already exists for this combination',
        data: duplicateConfig
      });
    }
    
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: messages
      });
    }
    
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});


router.put('/:id', requireSidebarAction('edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { menuItems, ranges, role, departmentId, branchId } = req.body;
    
    if (!menuItems || !Array.isArray(menuItems)) {
      return res.status(400).json({
        success: false,
        message: 'Valid menuItems array is required'
      });
    }
    
    const existingConfig = await SidebarConfig.findById(id);

    if (!existingConfig) {
      return res.status(404).json({
        success: false,
        message: 'Configuration not found'
      });
    }

    const targetCompanyId = String(existingConfig.companyId?._id || existingConfig.companyId || '');
    if (!isSuperAdminUser(req.user)) {
      const userCompanyId = getUserCompanyId(req.user);
      if (targetCompanyId && targetCompanyId !== userCompanyId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot modify sidebar configuration of another company.'
        });
      }
    }

    const cleanedItems = await filterMenuItemsByCompanyAccess(
      targetCompanyId,
      removeRetiredSidebarItems(menuItems)
    );
    const cleanedRanges = Array.isArray(ranges) ? ranges : [];

    const updatedConfig = await SidebarConfig.findByIdAndUpdate(
      id,
      {
        menuItems: cleanedItems,
        ranges: cleanedRanges,
        updatedAt: new Date()
      },
      { 
        new: true, 
        runValidators: true 
      }
    ).populate('companyId', 'companyName')
     .populate('departmentId', 'name');

    invalidateSidebarCache();
    res.json({
      success: true,
      message: 'Configuration updated successfully',
      data: updatedConfig
    });
  } catch (error) {
    console.error('Error updating config:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});


router.delete('/:id', requireSidebarAction('delete'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const existingConfig = await SidebarConfig.findById(id);
    if (!existingConfig) {
      return res.status(404).json({
        success: false,
        message: 'Configuration not found'
      });
    }

    const targetCompanyId = String(existingConfig.companyId?._id || existingConfig.companyId || '');
    if (!isSuperAdminUser(req.user)) {
      const userCompanyId = getUserCompanyId(req.user);
      if (targetCompanyId && targetCompanyId !== userCompanyId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot delete sidebar configuration of another company.'
        });
      }
    }

    await SidebarConfig.findByIdAndDelete(id);
    invalidateSidebarCache();
    
    res.json({
      success: true,
      message: 'Configuration deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting config:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});


router.get('/user-config', async (req, res) => {
  try {
    let { companyId, branchId, departmentId, role } = req.query;

    if (!isSuperAdminUser(req.user)) {
      const userCompanyId = getUserCompanyId(req.user);
      if (companyId && String(companyId) !== userCompanyId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot view user sidebar configuration of another company.'
        });
      }
      if (!companyId) companyId = userCompanyId;
    }
    
    if (!companyId || !departmentId || !role) {
      return res.status(400).json({
        success: false,
        message: 'Company, department and role are required'
      });
    }

    if (!mongoose.Types.ObjectId.isValid(companyId) || 
        !mongoose.Types.ObjectId.isValid(departmentId) || 
        (branchId && !mongoose.Types.ObjectId.isValid(branchId))) {
      return res.json({
        success: true,
        message: 'No custom configuration found',
        data: null
      });
    }
    
    const config = await findSidebarConfig({ companyId, branchId, departmentId, role });
    
    if (!config) {
      return res.json({
        success: true,
        message: 'No custom configuration found',
        data: null
      });
    }

    const sanitizedConfig = await sanitizeConfigForCompanyAccess(config);
    
    res.json({
      success: true,
      message: 'Configuration found',
      data: sanitizedConfig
    });
  } catch (error) {
    console.error('Error fetching user config:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});
router.findSidebarConfig = findSidebarConfig;
router.filterMenuItemsByCompanyAccess = filterMenuItemsByCompanyAccess;
module.exports = router;
module.exports.findSidebarConfig = findSidebarConfig;
module.exports.invalidateSidebarCache = invalidateSidebarCache;
module.exports.requireSidebarAction = requireSidebarAction;

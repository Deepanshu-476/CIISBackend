const express = require('express');
const mongoose = require('mongoose');
const PagePermission = require('../models/PagePermission');
const { isCompanyOwner: isCompanyOwnerRole } = require('../middleware/pageAccess');
const { isAutoFullAccessPage, expandAutoFullAccessPageDoc, resolveUserSidebarConfig, userHasAutoFullAccessPage } = require('../utils/autoFullAccessPages');
const { getCompanyPageEntitlements, isPageEntitled, normalizePageEntitlementKey } = require('../utils/companyPageEntitlements');
const { REGISTER_REQUEST_PATH, hasCompanyRegistrationAdminAccess } = require('../utils/registerRequestAccess');
const PageDataVisibility = require('../models/PageDataVisibility');
const User = require('../models/User');
const Client = require('../HR-CDS/models/Client');
const Branch = require('../models/Branch');
const Department = require('../models/Department');
const Leave = require('../HR-CDS/models/Leave');
const { protect, isCompanyOwner } = require('../middleware/authMiddleware');
const { notifyDirectUsers } = require('../HR-CDS/utils/systemNotificationService');
const { getCacheKey, getOrSetCached, invalidateCache } = require('../utils/inMemoryCache');

const router = express.Router();

const payrollPermissionActions = {
  salaryComponent: { view: 'View', edit: 'Save / Edit', delete: 'Delete' },
  salaryStructure: { view: 'View', edit: 'Save / Edit', delete: 'Delete' },
  employeeSalary: { view: 'View', edit: 'Save / Edit', delete: 'Unassign / Delete' },
  assignSalary: { view: 'View', edit: 'Assign / Edit', delete: 'Unassign' },
  payrollProcess: { view: 'View', edit: 'Review / Settings / Fine', generate: 'Generate', lock: 'Lock', unlock: 'Unlock', delete: 'Delete Process' },
  payslip: { view: 'View', edit: 'Email / Download', delete: 'Delete' },
  payrollReports: { view: 'View Reports', edit: 'Export / Download', delete: 'Delete' },
  JobRoleManagement: { view: 'View', edit: 'Create / Edit', delete: 'Delete' },
  jobRoleManagement: { view: 'View', edit: 'Create / Edit', delete: 'Delete' },
  companyAssets: { view: 'View', edit: 'Create / Edit', delete: 'Delete' },
  'company-assets': { view: 'View', edit: 'Create / Edit', delete: 'Delete' },
  'company-all-task': { view: 'View', edit: 'Edit Tasks', approve: 'Approve Extensions', delete: 'Delete' },
  'company-all-task-tasks': { view: 'View', edit: 'Edit Tasks', delete: 'Delete' },
};

const CUSTOM_ACCESS_FIELDS = {
  generate: 'generateUsers',
  lock: 'lockUsers',
  unlock: 'unlockUsers'
};

const APP_PAGES = [
  { pageKey: 'register-request', name: 'Register Request', path: '/ciisUser/register-request', permissionPattern: 'approveReject', requiresExplicitGrant: false, autoFullAccess: true, permissionActions: { view: 'View / Accept', approve: 'Manage Requests', delete: 'Not used' } },
  { pageKey: 'emp-details', name: 'Emp - Details', path: '/ciisUser/emp-details', permissionPattern: 'viewEdit' },
  { pageKey: 'emp-leaves', name: 'Emp - Leaves', path: '/ciisUser/emp-leaves', permissionPattern: 'approveReject' },
  { pageKey: 'leave-policy', name: 'Leave - Policy', path: '/ciisUser/leave-policy', permissionPattern: 'viewEdit' },
  { pageKey: 'emp-assets', name: 'Emp - Assets', path: '/ciisUser/emp-assets', permissionPattern: 'approveReject' },
  { pageKey: 'emp-attendance', name: 'Emp - Attendance', path: '/ciisUser/emp-attendance', permissionPattern: 'viewEdit' },
  { pageKey: 'department', name: 'Department Management', path: '/ciisUser/department', permissionPattern: 'viewEdit' },
  { pageKey: 'JobRoleManagement', name: 'Job Role Management', path: '/ciisUser/JobRoleManagement', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'Create / Edit', delete: 'Delete' } },
  { pageKey: 'manage-groups', name: 'Manage Group', path: '/ciisUser/manage-groups', permissionPattern: 'viewEdit' },
  { pageKey: 'company-all-task', name: 'Company All Task', path: '/ciisUser/company-all-task', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'Edit Tasks', approve: 'Approve Extensions', delete: 'Delete' } },
  { pageKey: 'company-all-task-tasks', name: 'Company Tasks', path: '/ciisUser/company-all-task/tasks', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true, permissionActions: { view: 'View', edit: 'Edit Tasks', delete: 'Delete' } },
  { pageKey: 'company-assets', name: 'Asset Management', path: '/ciisUser/company-assets', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'Create / Edit', delete: 'Delete' } },
  { pageKey: 'company-ai-settings', name: 'Company AI & Tokens', path: '/ciisUser/company-ai-settings', permissionPattern: 'viewEdit' },
  { pageKey: 'SidebarManagement', name: 'Sidebar Management', path: '/ciisUser/SidebarManagement', permissionPattern: 'viewEdit' },
  { pageKey: 'emp-client', name: 'Client Management', path: '/ciisUser/emp-client', permissionPattern: 'viewEdit' },
  { pageKey: 'client-plans', name: 'Client Plans', path: '/ciisUser/client-plans', permissionPattern: 'viewEdit' },
  { pageKey: 'active-clients', name: 'Active Clients', path: '/ciisUser/active-clients', permissionPattern: 'viewEdit' },
  { pageKey: 'client-services', name: 'Client Services', path: '/ciisUser/client-services', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'Add / Edit', delete: 'Delete' } },
  { pageKey: 'holiday', name: 'Holiday', path: '/ciisUser/holiday', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'Add / Edit', delete: 'Delete' } },
  { pageKey: 'user-activity', name: 'Employee Activity', path: '/ciisUser/user-activity', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'View (same as View)', delete: 'Not used' } },
  { pageKey: 'user-dashboard', name: 'Dashboard', path: '/ciisUser/user-dashboard', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'dashboard-1', name: 'Dashboard 1', path: '/ciisUser/dashboard-1', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'dashboard-overview', name: 'Dynamic Dashboard Overview', path: '/ciisUser/dashboard-overview', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'attendance', name: 'My Attendance', path: '/ciisUser/attendance', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'my-leaves', name: 'My Leaves', path: '/ciisUser/my-leaves', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'my-assets', name: 'My Assets', path: '/ciisUser/my-assets', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'profile', name: 'My Details', path: '/ciisUser/profile', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'change-password', name: 'Change Password', path: '/ciisUser/change-password', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'create-user', name: 'Create User', path: '/ciisUser/create-user', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'department-all-task', name: 'Department All Tasks', path: '/ciisUser/department-all-task', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'project', name: 'My Projects', path: '/ciisUser/project', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'adminproject', name: 'Manage Projects', path: '/ciisUser/adminproject', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'employee-meeting', name: 'Employee Meeting', path: '/ciisUser/employee-meeting', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'client-meeting', name: 'Client Meeting', path: '/ciisUser/client-meeting', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'admin-meeting', name: 'Create Employee Meeting', path: '/ciisUser/admin-meeting', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'alert', name: 'Alerts', path: '/ciisUser/alert', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'create-alert', name: 'Create Alert', path: '/ciisUser/create-alert', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'chat', name: 'Chat', path: '/ciisUser/chat', permissionPattern: 'viewEdit', requiresExplicitGrant: false, autoFullAccess: true },
  { pageKey: 'support-desk', name: 'Support Desk', path: '/ciisUser/support-desk', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'bulk-email', name: 'Bulk Email', path: '/ciisUser/bulk-email', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'support-operations', name: 'Support Operations', path: '/ciisUser/support-operations', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'feedback-questionnaire', name: 'Feedback / Questionnaire', path: '/ciisUser/feedback-questionnaire', permissionPattern: 'viewEdit', requiresExplicitGrant: false },
  { pageKey: 'salary-component', name: 'Salary Component', path: '/ciisUser/salary-component', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.salaryComponent },
  { pageKey: 'salary-structure', name: 'Salary Structure', path: '/ciisUser/salary-structure', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.salaryStructure },
  { pageKey: 'salary-assignment', name: 'Employee Salary', path: '/ciisUser/salary-assignment', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.employeeSalary },
  { pageKey: 'assign-salary', name: 'Assign Salary', path: '/ciisUser/assign-salary', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.assignSalary },
  { pageKey: 'payroll-process', name: 'Payroll Process', path: '/ciisUser/payroll-process', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.payrollProcess },
  { pageKey: 'payslip', name: 'Payslip', path: '/ciisUser/payslip', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.payslip },
  { pageKey: 'payroll-reports', name: 'Payroll Reports', path: '/ciisUser/payroll-reports', permissionPattern: 'viewEdit', permissionActions: payrollPermissionActions.payrollReports },
  { pageKey: 'task-management', name: 'Create Task', path: '/ciisUser/task-management', permissionPattern: 'viewEdit' },
  { pageKey: 'admin-task-create', name: 'Admin Create Task', path: '/ciisUser/admin-task-create', permissionPattern: 'viewEdit', permissionActions: { view: 'View', edit: 'Create Task', delete: 'Delete' } },
  ...require('../utils/crmPermissionPages'),
  ...[
    ['dashboard', 'Dashboard'], ['call-dashboard', 'Call Dashboard'],
    ['assigned-calls', 'My Assigned Calls'], ['todays-calls', "Today's Calls"],
    ['pending-calls', 'Pending Calls'], ['scheduled-calls', 'Scheduled Calls'],
    ['completed-calls', 'Completed Calls'], ['call-history', 'Call History'],
    ['follow-ups', 'My Follow-Ups'], ['converted-leads', 'Converted Leads'],
    ['call-workspace', 'Call Workspace'], ['lead-detail', 'Lead Detail'],
    ['add-lead', 'Add Lead'],
  ].map(([slug, name]) => ({
    pageKey: `admin-telecaller-${slug}`,
    name: `Admin Telecaller - ${name}`,
    path: `/ciisUser/telecaller/${slug}`,
    permissionPattern: 'viewEdit'
  })),
];

const PAGE_PERMISSION_CACHE_PREFIX = 'pagePermissions';
const PAGE_PERMISSION_TTL_MS = Number(process.env.PAGE_PERMISSION_CACHE_TTL_MS || 5 * 60 * 1000);

const normalizePath = (path = '') => {
  const clean = String(path || '').trim();
  if (!clean) return '';
  return clean.startsWith('/') ? clean : `/ciisUser/${clean.replace(/^ciisUser\//, '')}`;
};

const getCompanyId = (req) => req.user?.company?._id || req.user?.company || req.user?.companyId;

const normalizeSubjectKey = (value) => String(value || '').trim().toLowerCase();

const normalizeRuleIds = (items = []) => {
  const ids = [...new Set(items.map(item => String(item)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
  return ids;
};

const normalizePageUsers = (items = []) => {
  const uniqueIds = [...new Set(items.map(item => String(item)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
  return uniqueIds.map(id => ({ user: id }));
};

const normalizeRoleToken = (value) => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

const getRoleText = (value) => {
  if (!value) return '';
  if (typeof value === 'object') {
    return String(value.name || value.roleName || value.title || value.jobRoleName || value.companyRole || '').trim();
  }
  return String(value).trim();
};

const isClientUser = (user) => {
  if (!user || typeof user !== 'object') return false;
  const roleValues = [
    user.companyRole,
    user.role,
    user.jobRole,
    user.jobRoleName,
    user.userType,
    user.accountType,
    user.department
  ].map(getRoleText);
  return roleValues.some(value => normalizeRoleToken(value) === 'client') || Boolean(user.clientId || user.client);
};

const isInactiveEmployee = (user) => {
  if (!user || typeof user !== 'object') return false;
  if (user.isActive === false || user.isDeleted === true || Boolean(user.deletedAt)) return true;
  const regStatus = normalizeSubjectKey(user.registrationStatus);
  return regStatus === 'pending' || regStatus === 'rejected';
};

const normalizeUserAccessScopes = (items = []) => {
  if (!Array.isArray(items)) return [];

  return items
    .map(item => {
      const userId = String(item?.user || item?.userId || '').trim();
      const accessType = String(item?.accessType || '').trim().toLowerCase();
      const branchIds = Array.isArray(item?.branchIds)
        ? [...new Set(item.branchIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))]
        : [];
      const departmentIds = Array.isArray(item?.departmentIds)
        ? [...new Set(item.departmentIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))]
        : [];

      if (!mongoose.Types.ObjectId.isValid(userId)) return null;
      if (!['view', 'edit', 'delete', 'approve', 'generate', 'lock', 'unlock'].includes(accessType)) return null;

      return {
        user: userId,
        accessType,
        branchIds,
        departmentIds
      };
    })
    .filter(Boolean);
};

// Older saves left the same user in a list more than once; count each user once.
const getPageUsers = (config, key) => uniqueUsers((config?.[key] || [])
  .filter(item => !isClientUser(item?.user))
  .map(item => item.user)
  .filter(Boolean));

const getPageUserAccessScopes = (config) => (config?.userAccessScopes || []).map(item => ({
  user: item.user,
  accessType: item.accessType,
  branchIds: item.branchIds || [],
  departmentIds: item.departmentIds || [],
  addedAt: item.addedAt || null
}));

const uniqueUsers = (users = []) => {
  const seen = new Set();
  return users.filter(user => {
    const id = String(user?._id || user?.id || user || '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

const getEffectiveViewUsers = (config) => uniqueUsers([
  ...getPageUsers(config, 'viewUsers'),
  ...getPageUsers(config, 'editUsers'),
  ...getPageUsers(config, 'approvers'),
  ...getPageUsers(config, 'deleteUsers'),
  ...getPageUsers(config, 'generateUsers'),
  ...getPageUsers(config, 'lockUsers'),
  ...getPageUsers(config, 'unlockUsers')
]);

const getPageUserCounts = (config) => {
  const viewUsers = getEffectiveViewUsers(config);
  const editUsers = getPageUsers(config, 'editUsers');
  const approvers = getPageUsers(config, 'approvers');
  const deleteUsers = getPageUsers(config, 'deleteUsers');
  const generateUsers = getPageUsers(config, 'generateUsers');
  const lockUsers = getPageUsers(config, 'lockUsers');
  const unlockUsers = getPageUsers(config, 'unlockUsers');
  return {
    viewCount: viewUsers.length,
    editCount: editUsers.length,
    approveCount: approvers.length,
    deleteCount: deleteUsers.length,
    generateCount: generateUsers.length,
    lockCount: lockUsers.length,
    unlockCount: unlockUsers.length
  };
};

const getAccessScopeCategory = (scopes = []) => {
  const items = Array.isArray(scopes) ? scopes : [];
  if (!items.length) return 'all';

  const hasBranchLimit = items.some(scope => Array.isArray(scope.branchIds) && scope.branchIds.length > 0);
  const hasDepartmentLimit = items.some(scope => Array.isArray(scope.departmentIds) && scope.departmentIds.length > 0);
  if (hasBranchLimit && hasDepartmentLimit) return 'branch-department';
  if (hasBranchLimit) return 'branch';
  if (hasDepartmentLimit) return 'department';
  return 'all';
};

const PERMISSION_LIST_KEYS = ['approvers', 'viewUsers', 'editUsers', 'deleteUsers', 'generateUsers', 'lockUsers', 'unlockUsers'];
const grantUserId = entry => String(entry?.user?._id || entry?.user || '');

// Ids of the company's current employees. Grants kept for users that were
// deleted, moved to another company or turned into clients still sit in the
// stored lists; they are not shown, so they must not be counted either.
const EMPLOYEE_ID_CACHE_TTL_MS = 60 * 1000;
const loadEmployeeIdSet = (companyId) => getOrSetCached(
  getCacheKey(PAGE_PERMISSION_CACHE_PREFIX, { scope: 'employees', companyId: String(companyId) }),
  () => fetchEmployeeIdSet(companyId),
  EMPLOYEE_ID_CACHE_TTL_MS
);

const fetchEmployeeIdSet = async (companyId) => {
  const [users, clientUserIds] = await Promise.all([
    User.find({
      $or: [{ company: companyId }, { companyId }],
      companyRole: { $not: /^client$/i },
      jobRole: { $not: /^client$/i },
      isActive: { $ne: false }
    }).select('_id companyRole role jobRole userType accountType clientId client isActive isDeleted deletedAt registrationStatus').lean(),
    Client.find({ userId: { $exists: true, $ne: null } }).distinct('userId')
  ]);
  const clientIds = new Set(clientUserIds.map(id => String(id)));
  return new Set(
    users
      .filter(user => !isClientUser(user) && !isInactiveEmployee(user) && !clientIds.has(String(user._id)))
      .map(user => String(user._id))
  );
};

const pruneConfigToEmployees = (config, employeeIds) => {
  if (!config || !employeeIds) return config;
  const pruned = { ...config };
  PERMISSION_LIST_KEYS.forEach(key => {
    pruned[key] = (config[key] || []).filter(entry => employeeIds.has(grantUserId(entry)));
  });
  pruned.userAccessScopes = (config.userAccessScopes || []).filter(scope => employeeIds.has(grantUserId(scope)));
  return pruned;
};

// Company Tasks has no record of its own until someone saves it; until then it
// uses Company All Task's record, as getPageByPath does. The list must read the
// same record, or it shows 0 users while the dialog shows Company All Task's.
const SHARED_CONFIG_FALLBACK = { 'company-all-task-tasks': 'company-all-task' };
const findPageConfig = (page, configMap, configByKey) => {
  const own = configMap.get(page.path) || configByKey.get(normalizePageEntitlementKey(page.pageKey));
  if (own) return own;
  const fallbackKey = SHARED_CONFIG_FALLBACK[page.pageKey];
  if (!fallbackKey) return undefined;
  const fallbackPage = APP_PAGES.find(item => item.pageKey === fallbackKey);
  return configMap.get(fallbackPage?.path) || configByKey.get(normalizePageEntitlementKey(fallbackKey));
};

const decoratePageSummaries = async (companyId, providedConfigs, employeeIdSet) => {
  const [rawConfigs, employeeIds] = await Promise.all([
    providedConfigs || PagePermission.find({ company: companyId })
      .select('pageKey path approvers viewUsers editUsers deleteUsers generateUsers lockUsers unlockUsers userAccessScopes updatedAt')
      .lean(),
    employeeIdSet || loadEmployeeIdSet(companyId)
  ]);
  const configs = rawConfigs.map(config => pruneConfigToEmployees(config, employeeIds));
  const configMap = new Map(configs.map(config => [config.path, config]));
  const configByKey = new Map(configs.map(config => [normalizePageEntitlementKey(config.pageKey), config]));

  return APP_PAGES.map(page => {
    const rawConfig = findPageConfig(page, configMap, configByKey);
    const config = page.autoFullAccess ? expandAutoFullAccessPageDoc(rawConfig) : rawConfig;
    const counts = getPageUserCounts(config);
    return {
      ...page,
      ...counts,
      accessScopeCategory: getAccessScopeCategory(config?.userAccessScopes),
      hasConfiguredPermission: Boolean(counts.viewCount || counts.editCount || counts.approveCount || counts.deleteCount || counts.generateCount || counts.lockCount || counts.unlockCount),
      updatedAt: config?.updatedAt || null
    };
  });
};

const decoratePages = async (companyId, providedConfigs, employeeIdSet) => {
  const query = providedConfigs ? null : PagePermission.find({ company: companyId })
    .select('company companyCode pageKey name path approvers viewUsers editUsers deleteUsers generateUsers lockUsers unlockUsers userAccessScopes updatedAt')
    .populate('approvers.user', 'name email jobRole companyRole department')
    .populate('viewUsers.user', 'name email jobRole companyRole department')
    .populate('editUsers.user', 'name email jobRole companyRole department')
    .populate('deleteUsers.user', 'name email jobRole companyRole department')
    .populate('generateUsers.user', 'name email jobRole companyRole department')
    .populate('lockUsers.user', 'name email jobRole companyRole department')
    .populate('unlockUsers.user', 'name email jobRole companyRole department')
    .populate('userAccessScopes.user', 'name email jobRole companyRole department')
    .lean();
  const [rawConfigs, employeeIds] = await Promise.all([providedConfigs || query, employeeIdSet || loadEmployeeIdSet(companyId)]);
  const configs = rawConfigs.map(config => pruneConfigToEmployees(config, employeeIds));
  const configMap = new Map(configs.map(config => [config.path, config]));
  const configByKey = new Map(configs.map(config => [normalizePageEntitlementKey(config.pageKey), config]));

  return APP_PAGES.map(page => {
    const config = findPageConfig(page, configMap, configByKey);
    return {
      ...page,
      permissionPattern: page.permissionPattern || null,
      approvers: getPageUsers(config, 'approvers'),
      viewUsers: getEffectiveViewUsers(config),
      explicitViewUsers: getPageUsers(config, 'viewUsers'),
      editUsers: getPageUsers(config, 'editUsers'),
      deleteUsers: getPageUsers(config, 'deleteUsers'),
      generateUsers: getPageUsers(config, 'generateUsers'),
      lockUsers: getPageUsers(config, 'lockUsers'),
      unlockUsers: getPageUsers(config, 'unlockUsers'),
      userAccessScopes: getPageUserAccessScopes(config),
      updatedAt: config?.updatedAt || null
    };
  });
};

const getVisibilityContextCached = (companyId) => getOrSetCached(
  getCacheKey(PAGE_PERMISSION_CACHE_PREFIX, { scope: 'visibility-context', companyId }),
  () => loadVisibilityContext(companyId),
  PAGE_PERMISSION_TTL_MS
);

const getEffectiveVisibilityCached = (companyId, userId) => getOrSetCached(
  getCacheKey(PAGE_PERMISSION_CACHE_PREFIX, { scope: 'effective', companyId, userId }),
  () => resolveVisibilityForUser(companyId, userId),
  PAGE_PERMISSION_TTL_MS
);

const resolvePageMeta = (requestedPath = '') => {
  const clean = normalizePageEntitlementKey(String(requestedPath || '').split(/[?#]/)[0]);
  if (!clean) return null;
  return APP_PAGES.find(page =>
    normalizePageEntitlementKey(page.path) === clean || normalizePageEntitlementKey(page.pageKey) === clean
  ) || null;
};

const getPageByPath = async (companyId, path) => {
    const pageMeta = resolvePageMeta(path);
    const searchPaths = [path];
    if (pageMeta) {
      if (!searchPaths.includes(pageMeta.path)) searchPaths.push(pageMeta.path);
      if (!searchPaths.includes(pageMeta.pageKey)) searchPaths.push(pageMeta.pageKey);
      if (!searchPaths.includes(`/Ciis-network/${pageMeta.pageKey}`)) searchPaths.push(`/Ciis-network/${pageMeta.pageKey}`);
      if (!searchPaths.includes(`/ciisUser/${pageMeta.pageKey}`)) searchPaths.push(`/ciisUser/${pageMeta.pageKey}`);
    }

    // The page's own record first. Only a page listed in SHARED_CONFIG_FALLBACK
    // falls back to another page's record, and only while it has none: one
    // query over both pages returned whichever record Mongo found first.
    const fallbackMeta = pageMeta && APP_PAGES.find(item => item.pageKey === SHARED_CONFIG_FALLBACK[pageMeta.pageKey]);
    const ownFilter = {
      company: companyId,
      $or: [
        { path: { $in: searchPaths } },
        ...(pageMeta ? [{ pageKey: pageMeta.pageKey }] : [])
      ]
    };
    const fallbackFilter = fallbackMeta && {
      company: companyId,
      $or: [{ path: { $in: [fallbackMeta.path, fallbackMeta.pageKey] } }, { pageKey: fallbackMeta.pageKey }]
    };
    const configId = (await PagePermission.findOne(ownFilter).select('_id').lean())?._id
      || (fallbackFilter && (await PagePermission.findOne(fallbackFilter).select('_id').lean())?._id);

    let config = configId && await PagePermission.findById(configId)
      .populate('approvers.user', 'name email jobRole companyRole department')
      .populate('viewUsers.user', 'name email jobRole companyRole department')
      .populate('editUsers.user', 'name email jobRole companyRole department')
      .populate('deleteUsers.user', 'name email jobRole companyRole department')
      .populate('generateUsers.user', 'name email jobRole companyRole department')
      .populate('lockUsers.user', 'name email jobRole companyRole department')
      .populate('unlockUsers.user', 'name email jobRole companyRole department')
      .populate('userAccessScopes.user', 'name email jobRole companyRole department')
      .lean();

    const resolvedMeta = pageMeta || APP_PAGES.find(item => item.path === (config?.path || path));
    // Same users and same expansion as the page list, so the list counts and
    // the access dialog always agree.
    if (config) {
      const prunedConfig = pruneConfigToEmployees(config, await loadEmployeeIdSet(companyId));
      config = resolvedMeta?.autoFullAccess ? expandAutoFullAccessPageDoc(prunedConfig) : prunedConfig;
    }

    return config ? {
      // A known page keeps its own identity even when it reads a shared
      // record, so a save from its dialog goes to this page.
      pageKey: pageMeta?.pageKey || config.pageKey || resolvedMeta?.pageKey || '',
      name: pageMeta?.name || config.name || resolvedMeta?.name || 'Page',
      path: pageMeta?.path || config.path || resolvedMeta?.path || path,
      permissionPattern: resolvedMeta?.permissionPattern || null,
      permissionActions: resolvedMeta?.permissionActions || null,
      approvers: getPageUsers(config, 'approvers'),
      viewUsers: getEffectiveViewUsers(config),
      explicitViewUsers: getPageUsers(config, 'viewUsers'),
      editUsers: getPageUsers(config, 'editUsers'),
      deleteUsers: getPageUsers(config, 'deleteUsers'),
      generateUsers: getPageUsers(config, 'generateUsers'),
      lockUsers: getPageUsers(config, 'lockUsers'),
      unlockUsers: getPageUsers(config, 'unlockUsers'),
      userAccessScopes: getPageUserAccessScopes(config)
    } : {
      pageKey: resolvedMeta?.pageKey || '',
      name: resolvedMeta?.name || 'Page',
      path: resolvedMeta?.path || path,
      permissionPattern: resolvedMeta?.permissionPattern || null,
      permissionActions: resolvedMeta?.permissionActions || null,
      approvers: [],
      viewUsers: [],
      explicitViewUsers: [],
      editUsers: [],
      deleteUsers: [],
      generateUsers: [],
      lockUsers: [],
      unlockUsers: [],
      userAccessScopes: []
    };
};

const normalizeVisibilityRule = (rule = {}) => {
  const subjectType = String(rule.subjectType || '').trim().toLowerCase();
  const subjectKey = normalizeSubjectKey(rule.subjectKey);
  const subjectLabel = String(rule.subjectLabel || rule.label || rule.subjectKey || '').trim();
  const scope = ['all', 'branches', 'departments', 'custom'].includes(String(rule.scope || '').trim().toLowerCase())
    ? String(rule.scope || '').trim().toLowerCase()
    : 'custom';

  return {
    subjectType,
    subjectKey,
    subjectLabel,
    scope,
    branchIds: normalizeRuleIds(rule.branchIds || []),
    departmentIds: normalizeRuleIds(rule.departmentIds || [])
  };
};

const buildVisibilityRuleResponse = (rule, branchMap, departmentMap) => {
  if (!rule) return null;
  const branchIds = (rule.branchIds || []).map(item => String(item)).filter(Boolean);
  const departmentIds = (rule.departmentIds || []).map(item => String(item)).filter(Boolean);

  return {
    id: String(rule._id),
    subjectType: rule.subjectType,
    subjectKey: rule.subjectKey,
    subjectLabel: rule.subjectLabel,
    scope: rule.scope,
    branchIds,
    departmentIds,
    branches: branchIds.map(id => branchMap.get(id)).filter(Boolean),
    departments: departmentIds.map(id => departmentMap.get(id)).filter(Boolean),
    updatedAt: rule.updatedAt || null,
    updatedBy: rule.updatedBy || null
  };
};

const loadVisibilityContext = async (companyId) => {
  const [users, branches, departments, rules] = await Promise.all([
    User.find({
      company: companyId,
      companyRole: { $not: /^client$/i },
      jobRole: { $not: /^client$/i },
      isActive: { $ne: false }
    })
      .select('_id name email jobRole companyRole branch department assignedBranches isActive registrationStatus')
      .populate('branch', 'name branchCode')
      .populate('assignedBranches', 'name branchCode')
      .sort({ name: 1 })
      .lean(),
    Branch.find({ company: companyId })
      .select('_id name branchCode isDefault isActive')
      .sort({ isDefault: -1, name: 1 })
      .lean(),
    Department.find({ company: companyId })
      .select('_id name branch branchCode isActive')
      .populate('branch', 'name branchCode')
      .sort({ name: 1 })
      .lean(),
    PageDataVisibility.find({ company: companyId })
      .select('_id company companyCode subjectType subjectKey subjectLabel scope branchIds departmentIds updatedBy updatedAt')
      .populate('updatedBy', 'name email')
      .lean()
  ]);

  const roleMap = new Map();
  const clientUserIds = await Client.find({ userId: { $exists: true, $ne: null } }).distinct('userId');
  const clientUserIdSet = new Set(clientUserIds.map(id => String(id)));
  const employeeUsers = users.filter(
    user => !clientUserIdSet.has(String(user._id)) && !isClientUser(user) && !isInactiveEmployee(user)
  );

  employeeUsers.forEach(user => {
    [user.jobRole, user.companyRole].filter(Boolean).forEach(role => {
      const key = normalizeSubjectKey(role);
      if (!key) return;
      if (!roleMap.has(key)) {
        roleMap.set(key, { key, label: String(role).trim() });
      }
    });
  });

  const branchMap = new Map(branches.map(branch => [String(branch._id), branch]));
  const departmentMap = new Map(departments.map(department => [String(department._id), department]));
  const roleRules = rules.filter(rule => rule.subjectType === 'role');
  const userRules = rules.filter(rule => rule.subjectType === 'user');

  return {
    users: employeeUsers,
    branches,
    departments,
    roleOptions: [...roleMap.values()].sort((a, b) => a.label.localeCompare(b.label)),
    roleRules: roleRules.map(rule => buildVisibilityRuleResponse(rule, branchMap, departmentMap)),
    userRules: userRules.map(rule => buildVisibilityRuleResponse(rule, branchMap, departmentMap))
  };
};

const resolveVisibilityForUser = async (companyId, userId) => {
  const user = await User.findOne({ _id: userId, company: companyId })
    .select('_id name email jobRole companyRole')
    .lean();

  if (!user) {
    return null;
  }

  const context = await loadVisibilityContext(companyId);
  const userKey = normalizeSubjectKey(user._id);
  const roleKey = normalizeSubjectKey(user.jobRole || user.companyRole || '');

  const overrideRule = context.userRules.find(rule => normalizeSubjectKey(rule.subjectKey) === userKey) || null;
  const roleRule = context.roleRules.find(rule => normalizeSubjectKey(rule.subjectKey) === roleKey) || null;
  const effectiveRule = overrideRule || roleRule || null;

  return {
    user,
    effectiveRule,
    source: overrideRule ? 'user-override' : roleRule ? 'role-default' : 'none'
  };
};

router.use(protect);

router.get('/pages', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ success: false, error: 'Company not found for current user' });
    }

    const entitlements = await getCompanyPageEntitlements(companyId);
    const isEnabled = page => isPageEntitled(entitlements, page);

    if (String(req.query?.includeAccess || '').toLowerCase() === 'true') {
      const configs = await PagePermission.find({ company: companyId })
        .select('company companyCode pageKey path approvers viewUsers editUsers deleteUsers generateUsers lockUsers unlockUsers userAccessScopes updatedAt')
        .lean();
      const configByPath = new Map(configs.map(c => [c.path, c]));
      const configByPageKey = new Map(configs.map(c => [normalizePageEntitlementKey(c.pageKey), c]));
      const isAdminOrOwner = isCompanyOwnerRole(req.user) || hasCompanyRegistrationAdminAccess(req.user);
      const sidebarConfig = await resolveUserSidebarConfig(req.user);
      const autoFullAccessKeys = new Set();
      for (const page of APP_PAGES) {
        if (!page.autoFullAccess || !isEnabled(page)) continue;
        const cfg = configByPath.get(page.path) || configByPageKey.get(normalizePageEntitlementKey(page.pageKey)) || null;
        const allowed = await userHasAutoFullAccessPage({
          user: req.user,
          targetPath: page.path,
          pageDoc: cfg,
          sidebarConfig,
          fetchPageDocIfMissing: false,
          isOwnerOrAdmin: isAdminOrOwner
        });
        if (allowed) autoFullAccessKeys.add(page.pageKey);
      }

      const employeeIds = await loadEmployeeIdSet(companyId);
      const [pageSummaries, accessPages] = await Promise.all([
        decoratePageSummaries(companyId, configs, employeeIds),
        decoratePages(companyId, configs, employeeIds)
      ]);
      return res.json({
        success: true,
        pages: pageSummaries.filter(isEnabled),
        accessPages: accessPages.filter(isEnabled).map(page => ({
          ...page,
          ...(page.autoFullAccess && { autoFullAccess: true }),
          ...(autoFullAccessKeys.has(page.pageKey) && { hasAutoFullAccess: true })
        })),
        managedPages: APP_PAGES.map(({ pageKey, path, requiresExplicitGrant, autoFullAccess }) => ({
          pageKey,
          path,
          entitled: isEnabled({ pageKey, path }),
          requiresExplicitGrant: requiresExplicitGrant !== false,
          ...(autoFullAccess && { autoFullAccess: true }),
          ...(autoFullAccessKeys.has(pageKey) && { hasAutoFullAccess: true }),
          ...(path === REGISTER_REQUEST_PATH && hasCompanyRegistrationAdminAccess(req.user) && { canManageRegistrationRequests: true })
        }))
      });
    }

    const pages = (await decoratePageSummaries(companyId)).filter(isEnabled);
    return res.json({ success: true, pages });
  } catch (error) {
    console.error('Page permissions list error:', error);
    res.status(500).json({ success: false, error: 'Failed to load page permissions' });
  }
});

router.get('/data-visibility/context', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ success: false, error: 'Company not found for current user' });
    }

    const context = await getVisibilityContextCached(companyId);
    res.json({ success: true, context });
  } catch (error) {
    console.error('Data visibility context error:', error);
    res.status(500).json({ success: false, error: 'Failed to load data visibility context' });
  }
});

router.get('/data-visibility', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ success: false, error: 'Company not found for current user' });
    }

    const context = await getVisibilityContextCached(companyId);
    res.json({ success: true, ...context });
  } catch (error) {
    console.error('Data visibility list error:', error);
    res.status(500).json({ success: false, error: 'Failed to load data visibility rules' });
  }
});

router.get('/data-visibility/effective', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ success: false, error: 'Company not found for current user' });
    }

    const userId = req.query.userId || req.user?._id;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'User ID is required' });
    }

    const result = await getEffectiveVisibilityCached(companyId, userId);
    if (!result) {
      return res.status(404).json({ success: false, error: 'User not found for this company' });
    }

    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Data visibility effective resolve error:', error);
    res.status(500).json({ success: false, error: 'Failed to resolve data visibility' });
  }
});

router.get('/by-path', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const path = normalizePath(req.query.path);
    if (!companyId || !path) {
      return res.status(400).json({ success: false, error: 'Company and path are required' });
    }

    const meta = resolvePageMeta(path);
    const entitlements = await getCompanyPageEntitlements(companyId);
    if (meta && !isPageEntitled(entitlements, meta)) {
      return res.json({ success: true, page: { ...meta, entitled: false } });
    }
    const page = await getPageByPath(companyId, meta?.path || path);
    const autoFullAccess = Boolean(meta?.autoFullAccess || isAutoFullAccessPage({ pageKey: page?.pageKey, path: meta?.path || page?.path || path }));
    let hasAutoFullAccess = false;
    if (autoFullAccess) {
      hasAutoFullAccess = await userHasAutoFullAccessPage({
        user: req.user,
        targetPath: meta?.path || page?.path || path,
        pageDoc: page,
        fetchPageDocIfMissing: false,
        isOwnerOrAdmin: isCompanyOwnerRole(req.user) || hasCompanyRegistrationAdminAccess(req.user)
      });
    }
    res.json({
      success: true,
      page: meta
        ? { ...page, entitled: true, ...(autoFullAccess && { autoFullAccess: true }), ...(hasAutoFullAccess && { hasAutoFullAccess: true }) }
        : { ...page, ...(autoFullAccess && { autoFullAccess: true }), ...(hasAutoFullAccess && { hasAutoFullAccess: true }) }
    });
  } catch (error) {
    console.error('Page permission by path error:', error);
    res.status(500).json({ success: false, error: 'Failed to load page permission' });
  }
});

router.put('/data-visibility', isCompanyOwner, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ success: false, error: 'Company not found for current user' });
    }

    const rawRoleRules = Array.isArray(req.body.roleRules) ? req.body.roleRules : [];
    const rawUserRules = Array.isArray(req.body.userRules) ? req.body.userRules : [];

    const normalizedRoleRules = rawRoleRules
      .map(normalizeVisibilityRule)
      .filter(rule => rule.subjectType === 'role' && rule.subjectKey);
    const normalizedUserRules = rawUserRules
      .map(normalizeVisibilityRule)
      .filter(rule => rule.subjectType === 'user' && rule.subjectKey);

    const userIds = normalizedUserRules.map(rule => rule.subjectKey);
    const validUsers = userIds.length
      ? await User.find({
          _id: { $in: userIds },
          company: companyId
        }).select('_id')
      : [];

    const validUserIdSet = new Set(validUsers.map(user => String(user._id)));
    const validRoleRules = normalizedRoleRules.filter(rule => rule.subjectKey);
    const validUserRules = normalizedUserRules.filter(rule => validUserIdSet.has(rule.subjectKey));

    const upsertRule = async (rule) => PageDataVisibility.findOneAndUpdate(
      {
        company: companyId,
        subjectType: rule.subjectType,
        subjectKey: rule.subjectKey
      },
      {
        company: companyId,
        companyCode: req.user.companyCode || '',
        subjectType: rule.subjectType,
        subjectKey: rule.subjectKey,
        subjectLabel: rule.subjectLabel,
        scope: rule.scope,
        branchIds: rule.scope === 'all' ? [] : rule.branchIds,
        departmentIds: rule.scope === 'all' ? [] : rule.departmentIds,
        updatedBy: req.user._id
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const savedRules = await Promise.all([
      ...validRoleRules.map(upsertRule),
      ...validUserRules.map(upsertRule)
    ]);

    const desiredRoleKeys = validRoleRules.map(rule => rule.subjectKey);
    const desiredUserKeys = validUserRules.map(rule => rule.subjectKey);

    await Promise.all([
      PageDataVisibility.deleteMany({
        company: companyId,
        subjectType: 'role',
        subjectKey: { $nin: desiredRoleKeys }
      }),
      PageDataVisibility.deleteMany({
        company: companyId,
        subjectType: 'user',
        subjectKey: { $nin: desiredUserKeys }
      })
    ]);

    const context = await loadVisibilityContext(companyId);

    res.json({
      success: true,
      message: 'Data visibility rules saved successfully',
      savedRules: savedRules.length,
      ...context
    });
    invalidateCache(PAGE_PERMISSION_CACHE_PREFIX);
  } catch (error) {
    console.error('Data visibility save error:', error);
    res.status(500).json({ success: false, error: 'Failed to save data visibility rules' });
  }
});

router.put('/:pageKey', isCompanyOwner, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const page = APP_PAGES.find(item => item.pageKey === req.params.pageKey);
    if (!companyId || !page) {
      return res.status(404).json({ success: false, error: 'Page not found' });
    }

    if (!isPageEntitled(await getCompanyPageEntitlements(companyId), page)) {
      return res.status(403).json({ success: false, error: 'This page is outside the company plan or company access.' });
    }

    const approverIds = Array.isArray(req.body.approverIds) ? req.body.approverIds : [];
    const viewUserIds = Array.isArray(req.body.viewUserIds) ? req.body.viewUserIds : [];
    const editUserIds = Array.isArray(req.body.editUserIds) ? req.body.editUserIds : [];
    const deleteUserIds = Array.isArray(req.body.deleteUserIds) ? req.body.deleteUserIds : [];
    const generateUserIds = Array.isArray(req.body.generateUserIds) ? req.body.generateUserIds : [];
    const lockUserIds = Array.isArray(req.body.lockUserIds) ? req.body.lockUserIds : [];
    const unlockUserIds = Array.isArray(req.body.unlockUserIds) ? req.body.unlockUserIds : [];
    const userAccessScopes = normalizeUserAccessScopes(req.body.userAccessScopes);
    const uniqueApproverIds = [...new Set(approverIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const uniqueViewUserIds = [...new Set(viewUserIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const uniqueEditUserIds = [...new Set(editUserIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const uniqueDeleteUserIds = [...new Set(deleteUserIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const uniqueGenerateUserIds = [...new Set(generateUserIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const uniqueLockUserIds = [...new Set(lockUserIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const uniqueUnlockUserIds = [...new Set(unlockUserIds.map(id => String(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const allUserIds = [...new Set([...uniqueApproverIds, ...uniqueViewUserIds, ...uniqueEditUserIds, ...uniqueDeleteUserIds, ...uniqueGenerateUserIds, ...uniqueLockUserIds, ...uniqueUnlockUserIds])];

    const linkedClientUserIds = await Client.find({
      userId: { $in: allUserIds }
    }).distinct('userId');
    const linkedClientUserIdSet = new Set(linkedClientUserIds.map(id => String(id)));

    const validUsers = await User.find({
      _id: { $in: allUserIds },
      $or: [
        { company: companyId },
        { companyId }
      ],
      companyRole: { $not: /^client$/i },
      jobRole: { $not: /^client$/i },
      isActive: { $ne: false }
    }).select('_id isActive registrationStatus');

    const validIdSet = new Set(
      validUsers
        .filter(user => !isInactiveEmployee(user))
        .map(user => user._id.toString())
        .filter(id => !linkedClientUserIdSet.has(id))
    );
    const validApproverIds = uniqueApproverIds.filter(id => validIdSet.has(id));
    const validEditIds = uniqueEditUserIds.filter(id => validIdSet.has(id));
    const validDeleteIds = uniqueDeleteUserIds.filter(id => validIdSet.has(id));
    const validGenerateIds = uniqueGenerateUserIds.filter(id => validIdSet.has(id));
    const validLockIds = uniqueLockUserIds.filter(id => validIdSet.has(id));
    const validUnlockIds = uniqueUnlockUserIds.filter(id => validIdSet.has(id));
    const validExplicitViewIds = uniqueViewUserIds.filter(id => validIdSet.has(id));
    // Any user granted an action on a page automatically receives view access.
    const validViewIds = [...new Set([
      ...validExplicitViewIds,
      ...validEditIds,
      ...validApproverIds,
      ...validDeleteIds,
      ...validGenerateIds,
      ...validLockIds,
      ...validUnlockIds
    ])];

    const approvers = normalizePageUsers(validApproverIds);
    const viewUsers = normalizePageUsers(validViewIds);
    const editUsers = normalizePageUsers(validEditIds);
    const deleteUsers = normalizePageUsers(validDeleteIds);
    const generateUsers = normalizePageUsers(validGenerateIds);
    const lockUsers = normalizePageUsers(validLockIds);
    const unlockUsers = normalizePageUsers(validUnlockIds);
    const grants = {view: viewUsers, edit: editUsers, approve: approvers, delete: deleteUsers,
      generate: generateUsers, lock: lockUsers, unlock: unlockUsers};
    const validUserAccessScopes = userAccessScopes.filter(scope =>
      grants[scope.accessType].some(entry => String(entry.user) === String(scope.user))
    );
    const viewScopeUsers = new Set(
      validUserAccessScopes.filter(scope => scope.accessType === 'view').map(scope => String(scope.user))
    );
    for (const actionType of ['edit', 'approve', 'delete', 'generate', 'lock', 'unlock']) {
      for (const scope of validUserAccessScopes) {
        if (scope.accessType !== actionType) continue;
        const scopeUserId = String(scope.user);
        if (!viewScopeUsers.has(scopeUserId)) {
          validUserAccessScopes.push({
            user: scope.user,
            accessType: 'view',
            branchIds: scope.branchIds || [],
            departmentIds: scope.departmentIds || []
          });
          viewScopeUsers.add(scopeUserId);
        }
      }
    }

    const config = await PagePermission.findOneAndUpdate(
      { company: companyId, path: page.path },
      {
        company: companyId,
        companyCode: req.user.companyCode || '',
        pageKey: page.pageKey,
        name: page.name,
        path: page.path,
        approvers,
        viewUsers,
        editUsers,
        deleteUsers,
        generateUsers,
        lockUsers,
        unlockUsers,
        userAccessScopes: validUserAccessScopes
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )
      .populate('approvers.user', 'name email jobRole companyRole department')
      .populate('viewUsers.user', 'name email jobRole companyRole department')
      .populate('editUsers.user', 'name email jobRole companyRole department')
      .populate('deleteUsers.user', 'name email jobRole companyRole department')
      .populate('generateUsers.user', 'name email jobRole companyRole department')
      .populate('lockUsers.user', 'name email jobRole companyRole department')
      .populate('unlockUsers.user', 'name email jobRole companyRole department')
      .populate('userAccessScopes.user', 'name email jobRole companyRole department');

    await notifyDirectUsers({
      userIds: [req.user._id],
      targetPath: page.path,
      targetScreen: page.name,
      type: 'page_updated',
      title: `${page.name} updated`,
      message: `Your update to ${page.name} has been saved successfully.`,
      actor: req.user._id,
      company: companyId,
      data: {
        pageKey: page.pageKey,
        pageName: page.name,
        path: page.path,
        notificationReason: 'page_updated',
      },
      priority: 'medium',
      push: true
    });

    if (page.pageKey === 'emp-leaves') {
      try {
        const approverUserIds = approvers.map(a => a.user).filter(Boolean);
        if (approverUserIds.length > 0) {
          const pendingLeaves = await Leave.find({
            company: companyId,
            status: 'Pending'
          });

          for (const leaveDoc of pendingLeaves) {
            let modified = false;
            leaveDoc.approvalSteps = leaveDoc.approvalSteps || [];
            const existingUserIds = new Set(leaveDoc.approvalSteps.map(s => String(s.user)));
            const leaveOwnerId = String(leaveDoc.user);

            for (const appUserId of approverUserIds) {
              const appUserIdStr = String(appUserId);
              if (appUserIdStr !== leaveOwnerId && !existingUserIds.has(appUserIdStr)) {
                leaveDoc.approvalSteps.push({
                  user: appUserId,
                  status: 'Pending',
                  remarks: ''
                });
                existingUserIds.add(appUserIdStr);
                modified = true;
              }
            }

            if (modified) {
              await Leave.updateOne({ _id: leaveDoc._id }, { $set: { approvalSteps: leaveDoc.approvalSteps } });
            }
          }
        }
      } catch (syncErr) {
        console.error('Failed to sync approvers to pending leaves:', syncErr.message);
      }
    }

    invalidateCache(PAGE_PERMISSION_CACHE_PREFIX);
    res.json({
      success: true,
      message: 'Page permissions updated successfully',
      page: {
        pageKey: config.pageKey,
        name: config.name,
        path: config.path,
        permissionPattern: page.permissionPattern || null,
        approvers: getPageUsers(config, 'approvers'),
        viewUsers: getEffectiveViewUsers(config),
        explicitViewUsers: getPageUsers(config, 'viewUsers'),
        editUsers: getPageUsers(config, 'editUsers'),
        deleteUsers: getPageUsers(config, 'deleteUsers'),
        generateUsers: getPageUsers(config, 'generateUsers'),
        lockUsers: getPageUsers(config, 'lockUsers'),
        unlockUsers: getPageUsers(config, 'unlockUsers'),
        userAccessScopes: getPageUserAccessScopes(config)
      }
    });
  } catch (error) {
    console.error('Page permissions save error:', error);
    res.status(500).json({ success: false, error: 'Failed to save page approvers' });
  }
});

module.exports = router;

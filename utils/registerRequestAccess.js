const mongoose = require('mongoose');
const PagePermission = require('../models/PagePermission');
const { isClientLogin, isCompanyOwner } = require('../middleware/pageAccess');
const { getCompanyPageEntitlements, isPageEntitled } = require('./companyPageEntitlements');
const { registerRequestBranchCondition, registerRequestBranchConditionForIds } = require('./branchScope');
const { hasAnyPagePermissionGrant, resolveUserSidebarConfig, sidebarConfigHasPage } = require('./autoFullAccessPages');

const REGISTER_REQUEST_PATH = '/ciisUser/register-request';
const noAccess = { canView: false, canVerify: false };
const fullAccess = { canView: true, canVerify: true };
const adminRoles = new Set(['admin', 'company_admin', 'companyadmin', 'career_infowis_admin']);
const companyIdOf = user => user?.company?._id || user?.company?.id || user?.company || user?.companyId;
const idOf = value => String(value?._id || value?.id || value || '').trim();
const normalizeRole = role => String(role?.name || role?.roleName || role || '').trim().toLowerCase().replace(/[\s_-]+/g, '_');

const hasCompanyRegistrationAdminAccess = user => Boolean(companyIdOf(user) && (user?._id || user?.id) &&
  !isClientLogin(user) && (isCompanyOwner(user) || adminRoles.has(normalizeRole(user.companyRole || user.role))));

const getRegisterRequestBranchCondition = async user => {
  if (hasCompanyRegistrationAdminAccess(user)) return {};
  const companyId = companyIdOf(user);
  const userId = idOf(user);
  if (companyId && userId) {
    const page = await PagePermission.findOne({
      company: companyId,
      $or: [{ path: REGISTER_REQUEST_PATH }, { pageKey: 'register-request' }]
    }).lean();
    const scopes = (page?.userAccessScopes || []).filter(scope => idOf(scope?.user) === userId);
    if (scopes.length > 0) {
      const hasAllBranches = scopes.some(scope => !Array.isArray(scope.branchIds) || scope.branchIds.length === 0);
      const branchCondition = hasAllBranches
        ? {}
        : registerRequestBranchConditionForIds(scopes.flatMap(scope => scope.branchIds || []));

      const hasAllDepartments = scopes.some(scope => !Array.isArray(scope.departmentIds) || scope.departmentIds.length === 0);
      const departmentIds = hasAllDepartments
        ? []
        : [...new Set(scopes.flatMap(scope => (scope.departmentIds || [])
            .map(idOf)
            .filter(id => mongoose.isValidObjectId(id))))];

      if (!departmentIds.length) return branchCondition;
      const departmentCondition = {
        $or: [
          { department: { $in: departmentIds } },
          { department: null },
          { department: { $exists: false } }
        ]
      };
      return Object.keys(branchCondition).length
        ? { $and: [branchCondition, departmentCondition] }
        : departmentCondition;
    }
  }
  return registerRequestBranchCondition(user);
};

const getRegisterRequestAccess = async user => {
  if (!user || isClientLogin(user)) return noAccess;
  const companyId = companyIdOf(user);
  const userId = String(user._id || user.id || '');
  if (!companyId || !userId) return noAccess;
  // Company administrators manage onboarding for their own company independently of staff grants.
  if (hasCompanyRegistrationAdminAccess(user)) return fullAccess;
  if (!isPageEntitled(await getCompanyPageEntitlements(companyId), { path: REGISTER_REQUEST_PATH })) return noAccess;

  const page = await PagePermission.findOne({ company: companyId, path: REGISTER_REQUEST_PATH }).lean();
  if (hasAnyPagePermissionGrant(page, userId)) {
    return fullAccess;
  }

  const sidebarConfig = await resolveUserSidebarConfig(user);
  if (sidebarConfigHasPage(sidebarConfig, REGISTER_REQUEST_PATH)) {
    return fullAccess;
  }

  return noAccess;
};

module.exports = { REGISTER_REQUEST_PATH, getRegisterRequestAccess, hasCompanyRegistrationAdminAccess, getRegisterRequestBranchCondition };

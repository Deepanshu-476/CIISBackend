const ApiKey = require('../models/ApiKey');
const Company = require('../models/Company');
const McpOAuthToken = require('../models/McpOAuthToken');

function buildMcpAuthContext({ user, companyCode, companyId, keyName, allowedPages = null, authMethod = 'api_key' }) {
  const role = String(user.companyRole || user.role || user.userType || 'employee').toLowerCase().trim();
  if (role === 'client') {
    const err = new Error('Client accounts cannot access internal employee MCP workspace tools.');
    err.statusCode = 403;
    throw err;
  }

  const normalizedCompanyCode = String(companyCode || user.companyCode || '').toUpperCase().trim();
  if (!normalizedCompanyCode) {
    const err = new Error('Company workspace code is missing for this account.');
    err.statusCode = 403;
    throw err;
  }

  const isSuperAdmin = user.isSuperAdmin === true;
  const isOwner = user.isOwner === true || role.includes('owner');
  const isAdmin = isSuperAdmin || isOwner || role.includes('admin') || role.includes('director');
  const isHr = isAdmin || role.includes('hr');
  const isManager = isAdmin || isHr || role.includes('manager');

  if (!isAdmin && user.aiConfig && user.aiConfig.enabled === false) {
    const err = new Error('Your company administrator has disabled AI / MCP access for your account.');
    err.statusCode = 403;
    throw err;
  }

  const permissions = {
    role,
    isSuperAdmin,
    isOwner,
    isAdmin,
    isHr,
    isManager,
    canCreateClientPlans: isSuperAdmin || isOwner || isAdmin,
    canManageClientServices: isSuperAdmin || isOwner || isAdmin || isManager,
    canManageClients: isSuperAdmin || isOwner || isAdmin || isManager,
    canViewAllAttendance: isSuperAdmin || isOwner || isAdmin || isHr,
    canExportReports: isSuperAdmin || isOwner || isAdmin || isHr,
    canAssignTeamTasks: isSuperAdmin || isOwner || isAdmin || isHr || isManager,
    allowedPages: Array.isArray(allowedPages) && allowedPages.length > 0 ? allowedPages : null,
  };

  return {
    user,
    userId: String(user._id || user.id),
    companyCode: normalizedCompanyCode,
    companyId: companyId || user.company,
    permissions,
    keyName,
    authMethod,
  };
}

/**
 * Authenticates an MCP connection using either:
 * - Per-user OAuth 2.1 Bearer access token (ciis_oauth_...)
 * - Legacy/Desktop CIIS API key (ciis_live_...)
 * Returns { user, userId, companyCode, companyId, permissions } or throws error with statusCode.
 */
async function authenticateMcpKey(rawKey, deps = {}) {
  if (!rawKey || typeof rawKey !== 'string') {
    const err = new Error('Authentication required: Missing CIIS OAuth token or API key');
    err.statusCode = 401;
    throw err;
  }

  const cleanCredential = rawKey.replace(/^Bearer\s+/i, '').trim();
  const ApiKeyModel = deps.ApiKey || ApiKey;
  const CompanyModel = deps.Company || Company;
  const OAuthTokenModel = deps.McpOAuthToken || McpOAuthToken;

  if (cleanCredential.startsWith('ciis_oauth_')) {
    const accessTokenHash = OAuthTokenModel.hashToken(cleanCredential);
    const tokenDoc = await OAuthTokenModel.findOne({ accessTokenHash, isActive: true })
      .populate({ path: 'user', select: '+isActive' })
      .lean();

    if (!tokenDoc || !tokenDoc.user || new Date(tokenDoc.accessExpiresAt).getTime() <= Date.now()) {
      const err = new Error('OAuth access token is invalid, expired, or revoked.');
      err.statusCode = 401;
      throw err;
    }

    if (tokenDoc.user.isActive === false) {
      const err = new Error('User account is deactivated.');
      err.statusCode = 401;
      throw err;
    }

    const companyId = tokenDoc.company || tokenDoc.user.company;
    if (companyId) {
      const comp = await CompanyModel.findById(companyId).select('isActive companyCode').lean();
      if (comp && comp.isActive === false) {
        const err = new Error('Company workspace is deactivated.');
        err.statusCode = 403;
        throw err;
      }
    }

    OAuthTokenModel.updateOne({ _id: tokenDoc._id }, { $set: { lastUsedAt: new Date() } }).exec().catch(() => {});

    return buildMcpAuthContext({
      user: tokenDoc.user,
      companyCode: tokenDoc.companyCode || tokenDoc.user.companyCode,
      companyId,
      keyName: tokenDoc.clientName || 'ChatGPT OAuth Session',
      allowedPages: tokenDoc.user.allowedPages || tokenDoc.user.pageManagement || null,
      authMethod: 'oauth',
    });
  }

  if (!cleanCredential.startsWith('ciis_live_')) {
    const err = new Error('Invalid CIIS credential format. Expected OAuth token (ciis_oauth_...) or API key (ciis_live_...).');
    err.statusCode = 401;
    throw err;
  }

  const keyHash = ApiKeyModel.hashKey(cleanCredential);
  const keyDoc = await ApiKeyModel.findOne({ keyHash, isActive: true })
    .populate({ path: 'user', select: '+isActive' })
    .lean();

  if (!keyDoc || !keyDoc.user) {
    const err = new Error('Authentication failed: Invalid or revoked CIIS API key');
    err.statusCode = 401;
    throw err;
  }

  if (keyDoc.user.isActive === false) {
    const err = new Error('User account is deactivated.');
    err.statusCode = 403;
    throw err;
  }

  const companyId = keyDoc.company || keyDoc.user.company;
  if (companyId && CompanyModel?.findById) {
    const comp = await CompanyModel.findById(companyId).select('isActive').lean().catch(() => null);
    if (comp && comp.isActive === false) {
      const err = new Error('Company workspace is deactivated.');
      err.statusCode = 403;
      throw err;
    }
  }

  // Update lastUsedAt in background without blocking
  ApiKeyModel.updateOne({ _id: keyDoc._id }, { $set: { lastUsedAt: new Date() } }).exec().catch(() => {});

  const user = {
    ...keyDoc.user,
    companyRole: keyDoc.user.companyRole || keyDoc.role,
  };

  return buildMcpAuthContext({
    user,
    companyCode: keyDoc.companyCode || keyDoc.user.companyCode,
    companyId,
    keyName: keyDoc.name,
    allowedPages: keyDoc.allowedPages,
    authMethod: 'api_key',
  });
}

module.exports = {
  authenticateMcpKey,
  buildMcpAuthContext,
};

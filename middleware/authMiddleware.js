
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const JobRole = require("../models/JobRole");
const Company = require('../models/Company');
const { subscriptionState, isReadOnlyRequest, expiredResponse } = require('../utils/companySubscription');


exports.verify = async (req, res) => {
  try {
    let token;

    if (req.headers.authorization && req.headers.authorization.startsWith("Bearer")) {
      token = req.headers.authorization.split(" ")[1];
    } else if (req.cookies) {
      token = req.cookies.access_token || req.cookies.auth_token || req.cookies.token;
    }
 
    if (!token) {
      return res.status(401).json({    
        success: false,
        message: "No token provided"  
      });
    } 

    
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    
    const user = await User.findById(decoded.id)
      .select('-password')
      .populate('department', 'name')
      .populate('company', 'companyName companyCode logo');

    if (!user || !user.isActive) {
      return res.status(401).json({
        success: false,
        message: "User not found or inactive"
      });
    }

    return res.status(200).json({
      success: true,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        jobRole: user.jobRole,
        department: user.department,
        company: user.company,
        companyCode: user.companyCode,
        companyRole: user.companyRole,
        aiConfig: user.aiConfig
      }
    });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        message: "Token expired, please log in again"
      });
    }
    return res.status(401).json({
      success: false,
      message: "Invalid token"
    });
  }
};

// protect() runs on every API request. It used to load the full User document plus 3 populates and a
// JobRole lookup (5 queries) each time. Now it loads only the fields req.user needs, lean, and keeps the
// result for a few seconds per process, so bursts of requests from the same user (dashboards fire 5-15
// calls at once) cost one lookup. Deactivation / password change still apply within AUTH_USER_CACHE_TTL_MS.
const AUTH_USER_FIELDS = [
  'name', 'email', 'companyRole', 'jobRole', 'employeeId', 'phone', 'branch', 'assignedBranches', 'branchCode',
  'department', 'company', 'companyCode', 'isActive', 'lastLogin', 'createdAt', 'employeeType', 'workLocation',
  'clientId', 'clientUserId', 'additionalDetails', 'aiConfig', 'lastPasswordChange', 'passwordChangedAt', 'isSuperAdmin', 'superAdmin',
].join(' ');
const AUTH_USER_CACHE_TTL_MS = Number(process.env.AUTH_USER_CACHE_TTL_MS ?? 10000);
const AUTH_USER_CACHE_MAX = 5000;
const authUserCache = new Map();

const loadAuthUser = async (userId) => {
  const key = String(userId);
  const now = Date.now();
  const hit = authUserCache.get(key);
  if (hit && hit.expiresAt > now) return hit.value;

  const user = await User.findById(userId)
    .select(AUTH_USER_FIELDS)
    .populate({
      path: 'company',
      select: 'companyName companyCode logo isActive aiApiKeySource customGroqApiKey aiDailyTokenLimit aiDailyCallLimit aiDailySttLimit aiExtraTokens aiExtraCalls aiExtraStt byokDefaultEmployeeDailyTokens byokDefaultEmployeeDailyCalls selectedPlan',
      populate: { path: 'selectedPlan', select: 'name aiDailyTokenLimit aiDailyCallLimit aiDailySttLimit aiApiKeySource' }
    })
    .populate('assignedBranches', 'name branchCode')
    .populate('department', 'name')
    .lean();
  if (!user) {
    authUserCache.delete(key);
    return null;
  }

  let jobRoleName = user.jobRole;
  if (user.jobRole && mongoose.Types.ObjectId.isValid(user.jobRole)) {
    try {
      const jrDoc = await JobRole.findById(user.jobRole).select('name').lean();
      if (jrDoc && jrDoc.name) {
        jobRoleName = jrDoc.name;
      }
    } catch (_) {}
  }

  const value = { user, jobRoleName };
  if (AUTH_USER_CACHE_TTL_MS > 0) {
    if (authUserCache.size >= AUTH_USER_CACHE_MAX) authUserCache.delete(authUserCache.keys().next().value);
    authUserCache.set(key, { value, expiresAt: now + AUTH_USER_CACHE_TTL_MS });
  }
  return value;
};

// Call after changing a user's role, status, company or password so it applies immediately in this process.
exports.invalidateAuthUser = (userId) => {
  if (userId) authUserCache.delete(String(userId));
  else authUserCache.clear();
};

exports.invalidateAuthUsersByCompany = (companyId) => {
  if (!companyId) {
    authUserCache.clear();
    return;
  }
  const target = String(companyId);
  for (const [k, entry] of authUserCache.entries()) {
    const cid = entry?.value?.user?.company?._id || entry?.value?.user?.company;
    if (cid && String(cid) === target) {
      authUserCache.delete(k);
    }
  }
};

exports.protect = async (req, res, next) => {
  try {
    let token;
    
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies) {
      token = req.cookies.access_token || req.cookies.auth_token || req.cookies.token;
    }
    
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Not authorized to access this route - No token"
      });
    }
    
    try {
      
      const decodedToken = jwt.decode(token);
      
      
      if (!decodedToken) {
        return res.status(401).json({
          success: false,
          message: "Invalid token"
        });
      }
      
      
      const userId = decodedToken.id || decodedToken._id;
      
      if (!userId) {
        void 0;
        return res.status(401).json({
          success: false,
          message: "Invalid token - No user ID"
        });
      }
      
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      const cachedAuth = await loadAuthUser(userId);
      const user = cachedAuth?.user;


      if (!user) {
        void 0;
        return res.status(401).json({
          success: false,
          message: "User not found"
        });
      }
      
      if (!user.isActive) {
        void 0;
        return res.status(401).json({
          success: false,
          message: "User account is deactivated"
        });
      }
      
      
      if (user.company && !user.company.isActive) {
        void 0;
        return res.status(401).json({
          success: false,
          message: "Company account is deactivated"
        });
      }
      
      const pwdChangeDate = user.lastPasswordChange || user.passwordChangedAt;
      if (pwdChangeDate && decoded.iat) {
        const changedTimestamp = parseInt(
          new Date(pwdChangeDate).getTime() / 1000,
          10
        );
        
        if (decoded.iat < changedTimestamp) {
          void 0;
          return res.status(401).json({
            success: false,
            message: "User recently changed password. Please login again."
          });
        }
      }
      
      
      const jobRoleName = cachedAuth.jobRoleName;

      req.user = {
        _id: user._id,
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.companyRole || jobRoleName || user.jobRole,
        jobRole: jobRoleName || user.jobRole,
        jobRoleId: user.jobRole,
        jobRoleName: jobRoleName,
        companyRole: user.companyRole,
        isSuperAdmin: user.isSuperAdmin === true,
        superAdmin: user.superAdmin === true,
        employeeId: user.employeeId,
        phone: user.phone,
        branch: user.branch,
        assignedBranches: user.assignedBranches || [],
        branchCode: user.branchCode,
        department: user.department,
        departmentName: user.department?.name,
        company: user.company,
        companyName: user.company?.companyName,
        companyCode: user.companyCode || (user.company && user.company.companyCode),
        companyLogo: user.company?.logo,
        isActive: user.isActive,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
        employeeType: user.employeeType,
        workLocation: user.workLocation,
        clientId: user.clientId,
        clientUserId: user.clientUserId || user._id,
        additionalDetails: user.additionalDetails,
        aiConfig: user.aiConfig,
      };
      
      
      if (!isReadOnlyRequest(req) && !exports.isPlatformOwner(req.user)) {
        // Read current state for every write: expiry and renewal must also apply to existing sessions.
        const companyId = user.company?._id || user.company;
        const company = companyId ? await Company.findById(companyId).select('subscriptionExpiry').lean() : null;
        if (subscriptionState(company).expired) {
          return res.status(403).json(expiredResponse(company));
        }
      }
      next();
      
    } catch (error) {
      console.error("❌ Auth middleware error:", error.message);
      
      if (error.name === 'JsonWebTokenError') {
        return res.status(401).json({
          success: false,
          message: "Invalid token"
        });
      }
      
      if (error.name === 'TokenExpiredError') {
        return res.status(401).json({
          success: false,
          message: "Token expired, please login again"
        });
      }
      
      if (error.name === 'StrictPopulateError') {
        console.error("⚠️ Role populate error - User model doesn't have role field");
        
        
      }
      
      return res.status(401).json({
        success: false,
        message: "Not authorized to access this route"
      });
    }
    
  } catch (error) {
    console.error("❌ Protect middleware error:", error.message);
    
    return res.status(500).json({
      success: false,
      message: "Server error in authentication"
    });
  }
};

exports.isCompanyOwner = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Not authorized - User not found"
      });
    }

    
    const user = await User.findById(req.user._id)
      .select('companyRole company companyCode email name')
      .populate('company', 'companyName companyCode isActive');

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "User not found"
      });
    }

    
    const userCompanyRole = String(user.companyRole || '').trim().toLowerCase().replace(/[\s_-]+/g, '_');
    if (!['owner', 'company_owner', 'companyowner'].includes(userCompanyRole)) {
      void 0;
      return res.status(403).json({
        success: false,
        message: "Access denied. Company owner privileges required."
      });
    }

    
    
    const userCompanyId = user.company?._id?.toString() || user.companyCode;
    
    
    let targetCompanyId = req.params.companyId || req.params.companyCode;
    
    
    if (!targetCompanyId) {
      targetCompanyId = userCompanyId;
    }

    
    if (targetCompanyId !== userCompanyId) {
      void 0;
      return res.status(403).json({
        success: false,
        message: "You can only manage your own company"
      });
    }

    
    if (user.company && !user.company.isActive) {
      return res.status(403).json({
        success: false,
        message: "Company account is deactivated"
      });
    }

    
    req.user.companyRole = user.companyRole;
    req.user.isCompanyOwner = true;
    req.user.companyDetails = user.company;
    
    void 0;
    
    next();
    
  } catch (error) {
    console.error("❌ isCompanyOwner middleware error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error in owner validation"
    });
  }
};


exports.authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Not authorized"
      });
    }

    
    const userRole = req.user.jobRole;
    
    if (!userRole) {
      return res.status(403).json({
        success: false,
        message: "User role not defined"
      });
    }
    
    if (!roles.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: `User role ${userRole} is not authorized to access this route`
      });
    }

    next();
  };
};


const isSuperAdminUserCandidate = (user) => {
  if (!user) return false;
  if (user.isSuperAdmin === true || user.superAdmin === true) return true;
  const candidateRoles = [user.jobRole, user.companyRole, user.role, user.userType]
    .filter(Boolean)
    .map(r => String(r).trim().toLowerCase().replace(/[\s_-]+/g, "_"));
  return candidateRoles.some(r => r === "super_admin" || r === "superadmin");
};

exports.isSuperAdminUser = isSuperAdminUserCandidate;

// Company owners are created with jobRole "super_admin", so isSuperAdminUser() is true for every
// company owner. Cross-company (platform) actions must use this stricter check instead: the platform
// owner account (same identity as demoRequestRoutes / appVersionRoutes / emailSettingsRoutes) or an
// explicit isSuperAdmin/superAdmin flag.
const PLATFORM_OWNER_EMAIL = 'ashutoshrai130@gmail.com';
const isPlatformOwner = (user) => (
  String(user?.email || '').trim().toLowerCase() === PLATFORM_OWNER_EMAIL ||
  user?.isSuperAdmin === true ||
  user?.superAdmin === true
);
exports.isPlatformOwner = isPlatformOwner;
exports.PLATFORM_OWNER_EMAIL = PLATFORM_OWNER_EMAIL;
exports.requirePlatformOwner = (req, res, next) => {
  if (isPlatformOwner(req.user)) return next();
  return res.status(403).json({ success: false, message: 'Only the platform owner can perform this action.' });
};

const normalizeRole = (role) => {
  return String(role || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '_');
};

const OWNER_ROLES = new Set(['owner', 'company_owner', 'companyowner']);
const ADMIN_ROLES = new Set(['admin', 'company_admin', 'companyadmin']);
const SUPER_ADMIN_ROLES = new Set(['super_admin', 'superadmin']);

exports.restrictTo = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Not authorized"
      });
    }

    const userRoles = [
      req.user.jobRole,
      req.user.jobRoleName,
      req.user.companyRole,
      req.user.role,
      req.user.userType
    ]
      .filter(Boolean)
      .map(normalizeRole);

    const allowedRoles = roles.map(normalizeRole);

    // Super Admin check:
    const userIsSuperAdmin = req.user.isSuperAdmin === true ||
      req.user.superAdmin === true ||
      userRoles.some(r => SUPER_ADMIN_ROLES.has(r)) ||
      isSuperAdminUserCandidate(req.user);

    if (userIsSuperAdmin) {
      return next();
    }

    // Company Owner check:
    const userIsOwner = req.user.isCompanyOwner === true ||
      userRoles.some(r => OWNER_ROLES.has(r));

    const allowsOwner = allowedRoles.some(r => OWNER_ROLES.has(r));
    const allowsAdmin = allowedRoles.some(r => ADMIN_ROLES.has(r));
    const allowsManagerOrHr = allowedRoles.some(r => ['hr', 'manager', 'hr_manager'].includes(r));

    if (userIsOwner && (allowsOwner || allowsAdmin || allowsManagerOrHr)) {
      return next();
    }

    // Admin check:
    const userIsAdmin = userRoles.some(r => ADMIN_ROLES.has(r));
    if (userIsAdmin && (allowsAdmin || allowsManagerOrHr)) {
      return next();
    }

    // Direct role match:
    const hasRole = userRoles.some(r => allowedRoles.includes(r));
    if (hasRole) {
      return next();
    }

    return res.status(403).json({
      success: false,
      error: 'You do not have permission to perform this action'
    });
  };
};


exports.isManagerOfDepartment = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Not authorized"
      });
    }
    
    const userRole = (req.user.jobRole || '').toLowerCase();
    
    if (userRole !== 'manager') {
      return next();
    }
    
    
    if (req.params.departmentId && req.user.department) {
      if (req.params.departmentId.toString() !== req.user.department._id.toString()) {
        return res.status(403).json({
          success: false,
          message: "You can only manage your own department"
        });
      }
    }
    
    next();
  } catch (error) {
    console.error("isManagerOfDepartment error:", error);
    return res.status(500).json({
      success: false,
      error: 'Server error in manager validation'
    });
  }
};


exports.sameCompany = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: "Not authorized"
    });
  }
  
  if (req.params.companyCode && req.user.companyCode) {
    if (req.params.companyCode !== req.user.companyCode) {
      return res.status(403).json({
        success: false,
        message: "Access denied to different company data"
      });
    }
  }
  
  next();
};


exports.debugRequest = (req, res, next) => {
  void 0;
  next();
};

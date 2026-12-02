const { subscriptionFields, subscriptionState, companyDetails: serializeCompanyDetails } = require('../utils/companySubscription');
const User = require("../models/User");
const Company = require("../models/Company");
const Client = require("../HR-CDS/models/Client");
const fs = require("fs");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { sendEmail } = require("../utils/sendEmail");
const Department = require("../models/Department");
const Branch = require("../models/Branch");
const JobRole = require("../models/JobRole");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { validateRequest } = require("../middleware/validation");
const { loginSchema } = require("../validations/authValidation");
const OTP = require('../models/OTP');
const PasswordResetThrottle = require('../models/PasswordResetThrottle');
const emailService = require('../services/emailService'); 
const { getLoginSettings } = require("../services/emailSettingsService");
const {
  getWelcomeEmailTemplate,
  getCompanyLoginUrl,
} = require("../HR-CDS/controllers/clientController");

const SidebarConfig = require("../models/SidebarConfig");
const { findSidebarConfig } = require("../routes/sidebarConfigs");
const { recordLogin } = require("../utils/activityTracker");
const { usesTabAuth } = require("../utils/tabAuth");

const resolveUserAssignedDashboard = async (user, companyDetails) => {
  try {
    const companyId = user?.company?._id || user?.company;
    if (!companyId) return null;

    const allowedPages = Array.isArray(companyDetails?.allowedPages) ? companyDetails.allowedPages : [];
    const role = user.jobRole || user.companyRole || user.role;

    // 1. Check SidebarConfig via dynamic resolver
    if (role && typeof findSidebarConfig === 'function') {
      const config = await findSidebarConfig({
        companyId,
        branchId: user.branch,
        departmentId: user.department,
        role,
      });

      if (config && Array.isArray(config.menuItems) && config.menuItems.length > 0) {
        const hasOverview = config.menuItems.some((item) => {
          const id = String(item?.id || '').toLowerCase();
          const p = String(item?.path || '').toLowerCase();
          return id === 'dashboard-overview' || p.includes('dashboard-overview');
        });
        if (hasOverview) {
          return '/ciisUser/dashboard-overview';
        }
      }
    }

    // 2. Direct fallback lookup on SidebarConfig
    if (role && SidebarConfig) {
      const directConfig = await SidebarConfig.findOne({
        companyId,
        isActive: { $ne: false },
        $or: [
          { role: role },
          { role: String(role) },
        ],
      }).sort({ updatedAt: -1 }).lean();

      if (directConfig && Array.isArray(directConfig.menuItems)) {
        const hasOverview = directConfig.menuItems.some((item) => {
          const id = String(item?.id || '').toLowerCase();
          const p = String(item?.path || '').toLowerCase();
          return id === 'dashboard-overview' || p.includes('dashboard-overview');
        });
        if (hasOverview) {
          return '/ciisUser/dashboard-overview';
        }
      }
    }

    // 3. Check if company allowed pages has dashboard-overview and not user-dashboard
    if (allowedPages.includes('dashboard-overview') && !allowedPages.includes('user-dashboard')) {
      return '/ciisUser/dashboard-overview';
    }

    return null;
  } catch (err) {
    console.warn('resolveUserAssignedDashboard error:', err);
    return null;
  }
};


const LoginOTPSchema = new mongoose.Schema({
  email: { type: String, required: true, index: true },
  otp: { type: String, required: true },
  tempToken: { type: String, required: true },
  expiresAt: { type: Date, required: true, default: () => new Date(Date.now() + 5 * 60 * 1000) },
  attempts: { type: Number, default: 0 },
  verified: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});

LoginOTPSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const LoginOTP = mongoose.models.LoginOTP || mongoose.model('LoginOTP', LoginOTPSchema);


const loginAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCK_TIME = 15 * 60 * 1000; 


const generateOTP = () => {
  return crypto.randomInt(100000, 1000000).toString();
};

const isRealEmailSent = (emailResult) => Boolean(
  emailResult?.success &&
  !emailResult?.skipped &&
  !emailResult?.disabled &&
  !emailResult?.mocked &&
  !String(emailResult?.messageId || '').startsWith('dev-') &&
  (!Array.isArray(emailResult?.rejected) || emailResult.rejected.length === 0) &&
  (!Array.isArray(emailResult?.accepted) || emailResult.accepted.length > 0)
);

const DEFAULT_CLIENT_DEPARTMENT_ID = '69ae555c9a1e47e80a40204c';
const DEFAULT_CLIENT_JOB_ROLE_ID = '69ae559b9a1e47e80a4020a2';

const normalizeCompanyCode = (value) => value ? String(value).trim().toUpperCase() : null;

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const resolveCompanyScope = async (identifier) => {
  const cleanIdentifier = identifier ? String(identifier).trim() : '';
  if (!cleanIdentifier) return null;

  const cleanCompanyCode = normalizeCompanyCode(cleanIdentifier);
  const company = await Company.findOne({
    $or: [
      { companyCode: cleanCompanyCode },
      { dbIdentifier: cleanIdentifier },
      { loginUrl: { $regex: escapeRegExp(cleanIdentifier), $options: 'i' } },
      { companyName: { $regex: `^${escapeRegExp(cleanIdentifier)}$`, $options: 'i' } }
    ]
  }).select('_id companyCode companyName');

  if (!company) return null;

  return {
    company,
    companyId: company._id,
    companyCode: company.companyCode
  };
};

const findClientPasswordAccount = async (email, companyScope = null, includePassword = false) => {
  const userQuery = { email };
  if (companyScope?.companyId || companyScope?.companyCode) {
    userQuery.$or = [
      companyScope.companyId ? { company: companyScope.companyId } : null,
      companyScope.companyCode ? { companyCode: companyScope.companyCode } : null
    ].filter(Boolean);
  }

  const userSelect = includePassword
    ? '+password +isActive +companyRole +jobRole +department +employeeType +additionalDetails'
    : '+isActive +companyRole +jobRole +department +employeeType +additionalDetails';

  const user = await User.findOne(userQuery).select(userSelect);

  const clientQuery = { email };
  if (companyScope?.companyCode) {
    clientQuery.companyCode = companyScope.companyCode;
  } else if (user?.companyCode) {
    clientQuery.companyCode = user.companyCode;
  }

  const client = await Client.findOne(clientQuery);
  return { user, client };
};

const parseAdditionalDetails = (value) => {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    return {};
  }
};

const resolveClientForUser = async (user) => {
  if (!user) return null;

  const roleValues = [
    user.role,
    user.companyRole,
    user.jobRole?.name,
    user.jobRole,
    user.userType,
  ].map(r => String(r || '').trim().toLowerCase().replace(/[\s_-]+/g, ''));

  const isStaffOrAdmin = roleValues.some(r =>
    ['superadmin', 'admin', 'owner', 'companyadmin', 'hr', 'employee', 'manager', 'telecaller', 'developer', 'staff'].includes(r)
  );

  const isExplicitClient = roleValues.includes('client');
  const details = parseAdditionalDetails(user.additionalDetails);
  const isClientRepresentative = details?.isClientRepresentative === true;

  if (isStaffOrAdmin && !isExplicitClient && !isClientRepresentative) {
    return null;
  }

  const possibleClientIds = [
    details.clientId,
    user.clientId,
  ].filter(Boolean);

  for (const clientId of possibleClientIds) {
    if (mongoose.Types.ObjectId.isValid(String(clientId))) {
      const client = await Client.findById(clientId).select('_id email userId companyCode client company phone');
      if (client) return client;
    }
  }

  if (isExplicitClient || isClientRepresentative) {
    if (user._id) {
      const linkedClient = await Client.findOne({clientUserId: user._id}).select('_id email userId companyCode client company phone') ||
        await Client.findOne({userId: user._id}).select('_id email userId companyCode client company phone');
      if (linkedClient) return linkedClient;
    }

    if (user.email) {
      return Client.findOne({
        email: String(user.email).trim().toLowerCase(),
        ...(user.companyCode ? {companyCode: user.companyCode} : {}),
      }).select('_id email userId companyCode client company phone');
    }
  }

  return null;
};

const createClientUserForPasswordReset = async (client, password, companyScope = null) => {
  if (!client?.email || !client?.companyCode) return null;

  const company = companyScope?.company || await Company.findOne({
    companyCode: normalizeCompanyCode(client.companyCode)
  }).select('_id companyCode companyName');

  if (!company) return null;

  // Resolve local company-specific client department and job role
  let departmentId = DEFAULT_CLIENT_DEPARTMENT_ID;
  let jobRoleId = DEFAULT_CLIENT_JOB_ROLE_ID;

  try {
    const JobRole = mongoose.model('JobRole');

    let clientDept = await Department.findOne({
      company: company._id,
      name: { $regex: /^client$/i },
      isActive: true
    });

    if (!clientDept) {
      clientDept = new Department({
        name: 'client',
        description: 'Department for clients',
        company: company._id,
        companyCode: company.companyCode || normalizeCompanyCode(client.companyCode),
        isActive: true,
        createdBy: null
      });
      await clientDept.save();
    }
    departmentId = String(clientDept._id);

    let clientRole = await JobRole.findOne({
      company: company._id,
      department: clientDept._id,
      name: { $regex: /^client$/i },
      isActive: true
    });

    if (!clientRole) {
      clientRole = new JobRole({
        name: 'client',
        description: 'Job role for clients',
        department: clientDept._id,
        company: company._id,
        companyCode: company.companyCode || normalizeCompanyCode(client.companyCode),
        isActive: true,
        createdBy: null
      });
      await clientRole.save();
    }
    jobRoleId = String(clientRole._id);
  } catch (err) {
    console.error('Failed to resolve/create client department/role for password reset:', err);
  }

  const employeeId = `CLT${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const additionalDetails = JSON.stringify({
    clientId: client._id,
    isClientRepresentative: true,
    companyName: client.company,
    city: client.city
  });

  const user = await User.create({
    name: client.client || client.company || client.email.split('@')[0],
    email: String(client.email).trim().toLowerCase(),
    password,
    department: departmentId,
    jobRole: jobRoleId,
    company: company._id,
    companyCode: company.companyCode || normalizeCompanyCode(client.companyCode),
    employeeId,
    phone: client.phone || '',
    address: client.address || '',
    gender: 'other',
    maritalStatus: 'single',
    employeeType: client._id.toString(),
    companyRole: 'client',
    properties: [],
    propertyOwned: '',
    additionalDetails,
    isActive: true,
    isVerified: false,
    verificationToken: crypto.randomBytes(32).toString('hex')
  });

  client.userId = user._id;
  await client.save();
  return user;
};

// Login OTPs are stored as a SHA-256 hash. Plain records (made before this change, 5 min life)
// still match so nobody is logged out mid-login.
const hashLoginOTP = (otp) => crypto.createHash("sha256").update(String(otp).trim()).digest("hex");
const isValidLoginOTP = (otpRecord, submittedOTP) => {
  if (!otpRecord || !otpRecord.otp || !submittedOTP) return false;
  const normalizedOTP = String(submittedOTP).trim();
  if (!/^\d{6}$/.test(normalizedOTP)) return false;
  return otpRecord.otp === hashLoginOTP(normalizedOTP) || otpRecord.otp === normalizedOTP;
};

const buildCompanyDetails = serializeCompanyDetails;

const SENSITIVE_PII_KEYS = new Set([
  'aadhaar', 'aadhar', 'aadharcard', 'aadhaarcard',
  'pan', 'pancard', 'accountnumber', 'ifsc', 'ifsccode',
  'bankname', 'bankholdername', 'salary', 'dob', 'dateofbirth',
  'fathername', 'mothername', 'spousename', 'permanentaddress', 'presentaddress'
]);

const sanitizeAdditionalDetails = (details) => {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  const cleaned = {};
  for (const [k, v] of Object.entries(details)) {
    if (!SENSITIVE_PII_KEYS.has(String(k).toLowerCase().replace(/[\s_-]+/g, ''))) {
      cleaned[k] = v;
    }
  }
  return cleaned;
};

const DEFAULT_JWT_EXPIRE = process.env.JWT_EXPIRE || "24h";
const ACCESS_COOKIE_MAX_AGE = 24 * 60 * 60 * 1000;
const REFRESH_COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

const setAuthCookies = (res, accessToken, refreshToken) => {
  if (usesTabAuth(res.req)) return;

  const isProd = process.env.NODE_ENV === "production";
  const cookieOpts = {
    httpOnly: true,
    secure: isProd,
    sameSite: "strict",
    maxAge: ACCESS_COOKIE_MAX_AGE,
  };
  res.cookie("auth_token", accessToken, cookieOpts);
  res.cookie("access_token", accessToken, cookieOpts);
  if (refreshToken) {
    res.cookie("refresh_token", refreshToken, {
      httpOnly: true,
      secure: isProd,
      sameSite: "strict",
      maxAge: REFRESH_COOKIE_MAX_AGE,
    });
  }
};

const completeStandardLogin = async (userId, res, { message = "Login successful", req = null } = {}) => {
  const user = await User.findById(userId)
    .select("-password -loginAttempts -lockUntil")
    .populate("department", "name")
    .populate("branch", "name branchCode")
    .populate("assignedBranches", "name branchCode")
    .populate("company", subscriptionFields);

  if (!user) {
    return res.status(404).json({
      success: false,
      message: "User not found"
    });
  }

  user.lastLogin = new Date();
  await user.save();
  recordLogin(user, req);

  const linkedClient = await resolveClientForUser(user);
  const rawAdditionalDetails = parseAdditionalDetails(user.additionalDetails);
  const clientId = linkedClient?._id || rawAdditionalDetails.clientId || null;
  const additionalDetails = sanitizeAdditionalDetails(rawAdditionalDetails);

  const tokenPayload = {
    id: user._id.toString(),
    _id: user._id.toString(),
    userId: user._id.toString(),
    email: user.email,
    companyCode: user.companyCode || (user.company && user.company.companyCode),
    role: user.role?._id || user.role,
    jobRole: user.jobRole,
  };

  const finalToken = jwt.sign(
    tokenPayload,
    process.env.JWT_SECRET,
    { expiresIn: DEFAULT_JWT_EXPIRE }
  );

  const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
  const refreshToken = jwt.sign(
    { userId: user._id.toString(), id: user._id.toString(), type: "refresh" },
    refreshSecret,
    { expiresIn: "7d" }
  );

  await LoginOTP.deleteMany({ email: user.email });

  const companyDetails = buildCompanyDetails(user.company);
  const assignedDashboard = await resolveUserAssignedDashboard(user, companyDetails || user.company);

  setAuthCookies(res, finalToken, refreshToken);

  return res.json({
    success: true,
    requiresOTP: false,
    message,
    token: finalToken,
    refreshToken,
    tokenType: "Bearer",
    expiresIn: DEFAULT_JWT_EXPIRE,
    ...(assignedDashboard ? { redirectTo: assignedDashboard } : {}),
    user: {
      _id: user._id,
      id: user._id,
      employeeId: user.employeeId,
      name: user.name,
      email: user.email,
      phone: user.phone,
      profileImage: user.profileImage,
      clientId,
      clientUserId: user._id,
      employeeType: user.employeeType,
      additionalDetails,
      role: user.role,
      jobRole: user.jobRole,
      assignedDashboard: assignedDashboard || undefined,
      department: user.department,
      branch: user.branch,
      assignedBranches: user.assignedBranches || [],
      branchCode: user.branchCode,
      company: user.company?._id,
      companyName: user.company?.companyName,
      companyCode: user.companyCode || (user.company && user.company.companyCode),
      isActive: user.isActive,
      lastLogin: user.lastLogin,
      companyRole: user.companyRole,
      aiConfig: user.aiConfig,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    },
    client: linkedClient ? {
      _id: linkedClient._id,
      id: linkedClient._id,
      clientId: linkedClient._id,
      userId: linkedClient.userId,
      email: linkedClient.email,
      client: linkedClient.client,
      company: linkedClient.company,
      companyCode: linkedClient.companyCode,
      phone: linkedClient.phone
    } : null,
    companyDetails
  });
};


const trackLoginAttempt = (email, success = false) => {
  if (!loginAttempts.has(email)) {
    loginAttempts.set(email, { attempts: 0, lockUntil: null });
  }
  
  const data = loginAttempts.get(email);
  
  if (success) {
    
    loginAttempts.delete(email);
    return { locked: false, remaining: MAX_ATTEMPTS };
  }
  
  
  if (data.lockUntil && data.lockUntil > Date.now()) {
    return { 
      locked: true, 
      lockUntil: data.lockUntil,
      remaining: 0 
    };
  }
  
  
  data.attempts += 1;
  
  
  if (data.attempts >= MAX_ATTEMPTS) {
    data.lockUntil = Date.now() + LOCK_TIME;
    data.attempts = 0;
  }
  
  loginAttempts.set(email, data);
  
  return { 
    locked: false, 
    remaining: MAX_ATTEMPTS - data.attempts 
  };
};


const errorResponse = (res, status, message, errorCode = null) => {
  return res.status(status).json({ 
    success: false, 
    message,
    errorCode 
  });
};

const parseArrayField = value => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return value.split(',').map(item => item.trim()).filter(Boolean);
  }
};

const cleanupUploadedRegistrationFiles = files => {
  Object.values(files || {})
    .flat()
    .forEach(file => {
      if (file?.path) fs.unlink(file.path, () => {});
    });
};

const buildRegistrationDocuments = files => {
  const labels = {
    aadharFront: 'Aadhar Card Front',
    aadharBack: 'Aadhar Card Back',
    panFront: 'PAN Card Front',
    panBack: 'PAN Card Back',
    bankStatement: 'Bank Statement',
    experienceLetter: 'Experience Letter',
    salarySlip: 'Salary Slip',
    additionalDocument: 'Additional Document'
  };

  return Object.entries(labels)
    .map(([fieldName, label]) => {
      const file = files?.[fieldName]?.[0];
      if (!file) return null;
      return {
        _id: new mongoose.Types.ObjectId(),
        name: label,
        type: file.mimetype,
        url: file.filename,
        uploadedAt: new Date()
      };
    })
    .filter(Boolean);
};


exports.companyLoginRoute = [
  (req, res, next) => {
    void 0;
    next();
  },
  validateRequest(loginSchema),
  async (req, res) => {
    await exports.companyLogin(req, res);
  }
];


exports.companyLogin = async (req, res) => {
  const startTime = Date.now();
  const { email, password } = req.body;
  const { companyCode } = req.params;

  try {
    void 0;

    
    if (!email || !password || !companyCode) {
      return res.status(400).json({
        success: false,
        message: "Email, password and company code are required",
        errorCode: "MISSING_CREDENTIALS",
      });
    }

    const cleanEmail = email.toLowerCase().trim();

    const rawCompanyCode = companyCode.toLowerCase().trim();
    const loginDebugBase = {
      email: cleanEmail,
      requestedCompany: companyCode,
      normalizedCompany: rawCompanyCode,
      ip: req.ip,
      userAgent: req.get("user-agent")
    };

    
    let cleanCompanyCode = rawCompanyCode;
    let expectedBranchCode = null;
    let expectedBranchCodes = [];
    if (rawCompanyCode.includes("-")) {
      const parts = rawCompanyCode.split("-");
      cleanCompanyCode = parts[0];
      expectedBranchCode = parts.slice(1).join("-").toUpperCase();
      expectedBranchCodes = [...new Set([
        expectedBranchCode,
        rawCompanyCode.toUpperCase(),
      ].filter(Boolean))];
    }

    
    const company = await Company.findOne({
      $or: [
        { companyCode: cleanCompanyCode.toUpperCase() },
        { dbIdentifier: cleanCompanyCode },
        { loginUrl: { $regex: cleanCompanyCode, $options: 'i' } }
      ]
    }).select('+isActive +subscriptionExpiry');

    if (!company) {
      console.warn("[company-login] company lookup failed", loginDebugBase);
      return res.status(404).json({
        success: false,
        message: "Company code is incorrect.",
        errorCode: "COMPANY_NOT_FOUND",
        field: "companyCode",
      });
    }
    console.info("[company-login] company lookup ok", {
      ...loginDebugBase,
      companyId: company._id,
      companyCode: company.companyCode,
      expectedBranchCodes,
    });

    
    if (!company.isActive) {
      console.warn("[company-login] company deactivated", {
        ...loginDebugBase,
        companyCode: company.companyCode,
      });
      return res.status(403).json({
        success: false,
        message: "Company account is deactivated",
        errorCode: "COMPANY_DEACTIVATED",
      });
    }

    

    const userQuery = {
      email: cleanEmail,
      $or: [
        { companyCode: company.companyCode },
        { company: company._id }
      ]
    };

    if (expectedBranchCode) {
      userQuery.branchCode = { $in: expectedBranchCodes.length ? expectedBranchCodes : [expectedBranchCode] };
    }

    const user = await User.findOne(userQuery)
      .select("+password +isActive +loginAttempts +lockUntil")
      .populate("department", "name")
      .populate("branch", "name branchCode")
      .populate("assignedBranches", "name branchCode")
      .populate("company", subscriptionFields)

    if (!user) {
      const companyEmailUser = await User.findOne({
        email: cleanEmail,
        $or: [
          { companyCode: company.companyCode },
          { company: company._id }
        ]
      }).select("_id email branchCode isActive registrationStatus").lean();
      const anyEmailUser = companyEmailUser
        ? null
        : await User.findOne({ email: cleanEmail }).select("_id email companyCode isActive").lean();
      const message = companyEmailUser && expectedBranchCode
        ? `Email is correct, but this user is not in selected branch. Expected branch: ${expectedBranchCodes.join(" / ")}. User branch: ${companyEmailUser.branchCode || "not set"}.`
        : anyEmailUser
          ? "Email exists, but not under this company code."
          : "Email is not registered in this company.";
      const errorCode = companyEmailUser && expectedBranchCode
        ? "BRANCH_MISMATCH"
        : anyEmailUser
          ? "COMPANY_EMAIL_MISMATCH"
          : "EMAIL_NOT_FOUND";
      console.warn("[company-login] user lookup failed", {
        ...loginDebugBase,
        companyCode: company.companyCode,
        expectedBranchCodes,
        emailExistsInCompany: Boolean(companyEmailUser),
        existingBranchCode: companyEmailUser?.branchCode || null,
        emailExistsElsewhere: Boolean(anyEmailUser),
        elsewhereCompanyCode: anyEmailUser?.companyCode || null,
        errorCode,
      });
      return res.status(401).json({
        success: false,
        message,
        errorCode,
        field: companyEmailUser && expectedBranchCode ? "branch" : "email",
      });
    }
    console.info("[company-login] user lookup ok", {
      ...loginDebugBase,
      companyCode: company.companyCode,
      userId: user._id,
      userBranchCode: user.branchCode || null,
    });

    
    if (user.registrationStatus === 'pending') {
      console.warn("[company-login] registration pending", {
        ...loginDebugBase,
        userId: user._id,
        companyCode: company.companyCode,
      });
      return res.status(403).json({
        success: false,
        message: "Your registration request is pending admin approval. Please wait for verification.",
        errorCode: "REGISTRATION_PENDING",
      });
    }

    if (user.registrationStatus === 'rejected') {
      console.warn("[company-login] registration rejected", {
        ...loginDebugBase,
        userId: user._id,
        companyCode: company.companyCode,
      });
      return res.status(403).json({
        success: false,
        message: "Your registration request has been rejected by the administrator.",
        errorCode: "REGISTRATION_REJECTED",
      });
    }

    if (!user.isActive) {
      console.warn("[company-login] account deactivated", {
        ...loginDebugBase,
        userId: user._id,
        companyCode: company.companyCode,
      });
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated. Please contact your administrator.",
        errorCode: "ACCOUNT_DEACTIVATED",
      });
    }

    
    if (user.lockUntil && user.lockUntil > Date.now()) {
      const lockMinutes = Math.ceil((user.lockUntil - Date.now()) / 60000);
      console.warn("[company-login] account locked", {
        ...loginDebugBase,
        userId: user._id,
        companyCode: company.companyCode,
        lockUntil: user.lockUntil,
      });
      return res.status(429).json({
        success: false,
        message: `Account temporarily locked. Try again in ${lockMinutes} minutes.`,
        errorCode: "ACCOUNT_LOCKED",
        retryAfter: user.lockUntil,
      });
    }

    
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      // After a lock has expired the count starts again.
      const updatedAttempts = ((user.lockUntil && user.lockUntil <= Date.now()) ? 0 : (user.loginAttempts || 0)) + 1;
      const updateData = {
        loginAttempts: updatedAttempts,
      };

      if (updatedAttempts >= 5) {
        updateData.lockUntil = Date.now() + 15 * 60 * 1000; 
      }

      await User.findByIdAndUpdate(user._id, updateData);
      console.warn("[company-login] password invalid", {
        ...loginDebugBase,
        userId: user._id,
        companyCode: company.companyCode,
        loginAttempts: updatedAttempts,
        remainingAttempts: Math.max(0, 5 - updatedAttempts),
      });

      return res.status(401).json({
        success: false,
        message: "Password is incorrect.",
        errorCode: "PASSWORD_INCORRECT",
        field: "password",
        remainingAttempts: Math.max(0, 5 - updatedAttempts),
      });
    }

    
    await User.findByIdAndUpdate(user._id, {
      $set: {
        loginAttempts: 0,
        lockUntil: null,
        lastLogin: new Date(),
      },
    });

    const loginSettings = await getLoginSettings();
    if (!loginSettings.companyLoginOtpEnabled) {
      return completeStandardLogin(user._id, res, {
        message: "Login successful",
        req,
      });
    }

    
    const otp = generateOTP();
    if (!process.env.JWT_SECRET) {
      console.error("JWT_SECRET is not configured; login OTP token cannot be generated.");
      return res.status(500).json({
        success: false,
        message: "Authentication service is not configured. Please contact administrator.",
        errorCode: "AUTH_CONFIG_MISSING",
      });
    }

    const tempToken = jwt.sign(
      {              
        email: user.email,
        userId: user._id,
        purpose: 'login-verification',
        companyCode: company.companyCode
      },
      process.env.JWT_SECRET + '-temp',
      { expiresIn: '10m' }
    );

    
    await LoginOTP.create({
      email: user.email,
      otp: hashLoginOTP(otp),
      tempToken,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000) 
    });

    
    const emailResult = await emailService.sendEmail(
      user.email,
      "🔐 Company Login Verification OTP",
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #2563eb;">Company Login Verification</h2>
          <p>Hello ${user.name},</p>
          <p>Your OTP for logging into <strong>${company.companyName}</strong> is:</p>
          <h1 style="font-size: 36px; letter-spacing: 8px; background: #f3f4f6; padding: 20px; text-align: center; border-radius: 8px;">${otp}</h1>
          <p>This OTP is valid for 5 minutes.</p>
          <p>If you didn't attempt to login, please contact your company administrator immediately.</p>
        </div>
      `,
      { emailModuleKey: "company_login_otp" }
    );

    if (!isRealEmailSent(emailResult)) {
      await LoginOTP.deleteOne({ tempToken });
      return res.status(503).json({
        success: false,
        message: "OTP email could not be sent. Please contact administrator.",
        errorCode: "EMAIL_NOT_SENT"
      });
    }

    void 0;

    
    return res.json({
      success: true,
      requiresOTP: true,
      message: "OTP sent to your email",
      tempToken: tempToken,
      email: user.email,
      companyName: company.companyName
    });

  } catch (error) {
    console.error("🔥 Company login error:", error);
    console.error("🔥 Error stack:", error.stack);

    return res.status(500).json({
      success: false,
      message: "An internal server error occurred during company login.",
      errorCode: "INTERNAL_SERVER_ERROR",
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};


exports.register = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const {
      name,
      email,
      password,
      department,
      jobRole,
      shiftId,
      shiftName,
      shiftType,
      company, 
      companyCode, 
      branch, 
      assignedBranches,
      companyRole,
      phone, address, city, state, country, pinCode,
      gender, maritalStatus, dob, aadharCard, panCard, salary,
      accountNumber, ifsc, bankName, bankHolderName,
      employeeType, properties, propertyOwned, additionalDetails,
      experienceType, additionalDocumentDetails,
      registrationSource,
      dateOfJoining,
      fatherName, motherName,
      emergencyName, emergencyPhone, emergencyRelation, emergencyAddress
    } = req.body;
    const isMultipartRegistration = req.is('multipart/form-data') || (req.headers['content-type'] && req.headers['content-type'].includes('multipart/form-data'));
    const isSelfRegister = isMultipartRegistration || req.body.registrationSource === 'self_register' || !req.headers.authorization;
    const abortAndError = async (status, message, errorCode) => {
      await session.abortTransaction();
      cleanupUploadedRegistrationFiles(req.files);
      return errorResponse(res, status, message, errorCode);
    };

    
    const requiredFields = [
      { field: 'name', label: 'Name' },
      { field: 'email', label: 'Email' },
      { field: 'password', label: 'Password' },
      { field: 'department', label: 'Department' },
      { field: 'jobRole', label: 'Job Role' },
      { field: 'shiftId', label: 'Shift' },
      { field: 'company', label: 'Company' },
      { field: 'companyCode', label: 'Company Code' },
      ...(isSelfRegister ? [{ field: 'companyRole', label: 'Company Role' }] : [])
    ];

    const missingFields = requiredFields.filter(f => !req.body[f.field]);
    if (missingFields.length > 0) {
      return abortAndError(400,
        `Missing required fields: ${missingFields.map(f => f.label).join(', ')}`,
        'MISSING_FIELDS'
      );
    }

    const cleanEmail = email.trim().toLowerCase();

    
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return abortAndError(400, "Invalid email format", "INVALID_EMAIL");
    }

    
    if (password.length < 8) {
      return abortAndError(400, "Password must be at least 8 characters", "WEAK_PASSWORD");
    }

    const normalizedExperienceType = String(experienceType || '').trim().toLowerCase();
    if (normalizedExperienceType && !['fresher', 'experienced'].includes(normalizedExperienceType)) {
      return abortAndError(400, "Experience type must be fresher or experienced", "INVALID_EXPERIENCE_TYPE");
    }

    const normalizedCompanyRole = String(companyRole || 'employee').trim().toLowerCase().replace(/\s+/g, '_');
    const allowedCompanyRoles = new Set(['employee', 'manager', 'hr', 'admin', 'owner']);
    if (!allowedCompanyRoles.has(normalizedCompanyRole)) {
      return abortAndError(400, "Company role must be Employee, Manager, HR, Admin, or Owner", "INVALID_COMPANY_ROLE");
    }

    if (req.files?.bankStatement?.[0] && req.files.bankStatement[0].mimetype !== 'application/pdf') {
      return abortAndError(400, "Bank statement must be a PDF file", "BANK_STATEMENT_PDF_REQUIRED");
    }

    
    const existingUser = await User.findOne({ email: cleanEmail }).session(session);
    if (existingUser) {
      return abortAndError(409, "Email already in use", "EMAIL_EXISTS");
    }

    const companyExists = await Company.findOne({ 
      $or: [
        { _id: company },
        { companyCode: companyCode }
      ]
    }).session(session);

    if (!companyExists) {
      return abortAndError(404, "Company not found", "COMPANY_NOT_FOUND");
    }

    if (!companyExists.isActive) {
      return abortAndError(403, "Company account is deactivated", "COMPANY_DEACTIVATED");
    }

    
    if (subscriptionState(companyExists).expired) {
      return abortAndError(403, "Company subscription has expired", "SUBSCRIPTION_EXPIRED");
    }

    
    let cleanBranch = branch;
    let cleanBranchCode = null;
    const assignedBranchInput = parseArrayField(assignedBranches);
    let cleanAssignedBranchIds = [...new Set([
      ...assignedBranchInput,
      cleanBranch
    ]
      .map(value => String(value || "").trim())
      .filter(Boolean)
    )];

    if (branch) {
      const branchExists = await Branch.findById(branch).session(session);
      if (!branchExists) {
        return abortAndError(404, "Branch not found", "BRANCH_NOT_FOUND");
      }
      if (branchExists.company?.toString() !== companyExists._id.toString()) {
        return abortAndError(403, "Branch does not belong to selected company", "BRANCH_COMPANY_MISMATCH");
      }
      cleanBranchCode = branchExists.branchCode;
    } else {
      
      const defaultBranch = await Branch.findOne({ company: companyExists._id, isDefault: true }).session(session);
      if (defaultBranch) {
        cleanBranch = defaultBranch._id;
        cleanBranchCode = defaultBranch.branchCode;
      }
    }

    if (cleanBranch) {
      cleanAssignedBranchIds = [...new Set([...cleanAssignedBranchIds, String(cleanBranch)])];
    }

    if (cleanAssignedBranchIds.length > 0) {
      const assignedBranchCount = await Branch.countDocuments({
        _id: { $in: cleanAssignedBranchIds },
        company: companyExists._id,
        isActive: { $ne: false }
      }).session(session);

      if (assignedBranchCount !== cleanAssignedBranchIds.length) {
        return abortAndError(403, "One or more assigned branches are invalid for selected company", "ASSIGNED_BRANCH_MISMATCH");
      }
    }

    const departmentExists = await Department.findOne({
      _id: department,
      company: companyExists._id,
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      isActive: true,
    }).session(session);
    if (!departmentExists) {
      return abortAndError(404, "Department not found for selected branch", "DEPARTMENT_NOT_FOUND");
    }

    const jobRoleExists = await JobRole.findOne({
      _id: jobRole,
      department,
      company: companyExists._id,
      isActive: true,
    }).session(session);
    if (!jobRoleExists) {
      return abortAndError(404, "Job role not found for selected department", "JOB_ROLE_NOT_FOUND");
    }

    const availableShifts = Array.isArray(jobRoleExists.shifts) && jobRoleExists.shifts.length > 0
      ? jobRoleExists.shifts
      : (jobRoleExists.shiftSettings ? [jobRoleExists.shiftSettings] : []);
    const selectedShift = availableShifts.find(shift =>
      String(shift.shiftId || shift._id || shift.id) === String(shiftId)
    );

    if (!selectedShift) {
      return abortAndError(404, "Shift not found for selected job role", "SHIFT_NOT_FOUND");
    }

    
    const finalEmployeeId = `EMP${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const parsedProperties = parseArrayField(properties);
    const registrationDocuments = buildRegistrationDocuments(req.files);
    const cleanProperties = parsedProperties
      .map(item => String(item || '').trim())
      .filter(Boolean);

    
    const user = await User.create([{
      name: name.trim(),
      email: cleanEmail,
      password: password,
      department,
      jobRole,
      shiftId: String(selectedShift.shiftId || shiftId),
      shiftName: selectedShift.shiftName || shiftName,
      shiftType: selectedShift.shiftType || shiftType,
      company: companyExists._id,
      companyCode: companyExists.companyCode || companyCode,
      branch: cleanBranch,
      assignedBranches: cleanAssignedBranchIds,
      branchCode: cleanBranchCode,
      employeeId: finalEmployeeId,
      companyRole: normalizedCompanyRole,
      phone: phone?.trim(),
      address: address?.trim(),
      city: city?.trim(),
      state: state?.trim(),
      country: country?.trim(),
      pinCode: pinCode?.trim(),
      gender: String(gender || '').trim().toLowerCase() || undefined,
      maritalStatus: String(maritalStatus || '').trim().toLowerCase() || undefined,
      dob: dob ? new Date(dob) : null,
      aadharCard: aadharCard?.trim(),
      panCard: panCard?.trim(),
      salary: salary === '' || salary === undefined || salary === null ? undefined : Number(salary),
      accountNumber,
      ifsc,
      bankName,
      bankHolderName,
      employeeType,
      dateOfJoining: dateOfJoining ? new Date(dateOfJoining) : undefined,
      properties: cleanProperties,
      propertyOwned,
      additionalDetails,
      experienceType: normalizedExperienceType || undefined,
      additionalDocumentDetails: additionalDocumentDetails?.trim(),
      fatherName: fatherName?.trim(),
      motherName: motherName?.trim(),
      emergencyName: emergencyName?.trim(),
      emergencyPhone,
      emergencyRelation,
      emergencyAddress: emergencyAddress?.trim(),
      documents: registrationDocuments,
      isActive: !isSelfRegister,
      registrationSource: isSelfRegister ? 'self_register' : 'admin',
      registrationStatus: isSelfRegister ? 'pending' : 'active',
      isVerified: false,
      verificationToken: crypto.randomBytes(32).toString('hex'),
      createdBy: req.user?.id
    }], { session });

    const createdUser = user[0];

    
    await session.commitTransaction();

    
    sendExistingTemplateWelcomeEmail(
      cleanEmail,
      name,
      companyExists.companyName,
      password,
      companyExists.companyCode || companyCode
    ).catch(console.error);

    return res.status(201).json({
      success: true,
      message: "User registered successfully",
      user: {
        id: createdUser._id,
        employeeId: createdUser.employeeId,
        name: createdUser.name,
        email: createdUser.email,
        department: createdUser.department,
        jobRole: createdUser.jobRole,
        shiftId: createdUser.shiftId,
        shiftName: createdUser.shiftName,
        shiftType: createdUser.shiftType,
        company: createdUser.company,
        companyCode: createdUser.companyCode,
        branch: createdUser.branch,
        assignedBranches: createdUser.assignedBranches,
        createdAt: createdUser.createdAt,
      },
    });

  } catch (err) {
    if (session.inTransaction()) {
      await session.abortTransaction().catch(abortError => {
        console.error("Registration transaction abort failed:", abortError);
      });
    }
    cleanupUploadedRegistrationFiles(req.files);
    console.error("Registration error:", {
      name: err?.name,
      code: err?.code,
      message: err?.message,
      errors: err?.errors
    });
    
    if (err.code === 11000) {
      return errorResponse(res, 409, "Duplicate entry found", "DUPLICATE_ENTRY");
    }

    if (err?.name === "ValidationError") {
      const validationMessage = Object.values(err.errors || {})
        .map(error => error?.message)
        .filter(Boolean)
        .join(", ");
      return errorResponse(res, 400, validationMessage || "Registration data is invalid", "VALIDATION_ERROR");
    }

    if (err?.name === "CastError") {
      return errorResponse(res, 400, `Invalid value for ${err.path}`, "INVALID_FIELD_VALUE");
    }

    if (/transaction numbers are only allowed|replica set member or mongos/i.test(err?.message || "")) {
      return errorResponse(
        res,
        503,
        "Registration database does not support transactions. Please contact the administrator.",
        "TRANSACTION_NOT_SUPPORTED"
      );
    }
    
    return errorResponse(res, 500, "Registration failed. Please try again.", "REGISTRATION_FAILED");
  } finally {
    session.endSession();
  }
};


exports.login = async (req, res) => {
  const startTime = Date.now();
  const { email, password, companyCode, companyIdentifier } = req.body;

  try {
    void 0;

    
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
        errorCode: "MISSING_CREDENTIALS",
      });
    }

    const cleanEmail = email.toLowerCase().trim();

    
    const user = await User.findOne({ email: cleanEmail })
      .select("+password +isActive +loginAttempts +lockUntil")
      .populate("department", "name")
      .populate("branch", "name branchCode")
      .populate("assignedBranches", "name branchCode")
      .populate("company", subscriptionFields);

    if (!user) {
      void 0;
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
        errorCode: "INVALID_CREDENTIALS",
      });
    }

    
    if (user.registrationStatus === 'pending') {
      return res.status(403).json({
        success: false,
        message: "Your registration request is pending admin approval. Please wait for verification.",
        errorCode: "REGISTRATION_PENDING",
      });
    }

    if (user.registrationStatus === 'rejected') {
      return res.status(403).json({
        success: false,
        message: "Your registration request has been rejected by the administrator.",
        errorCode: "REGISTRATION_REJECTED",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated. Please contact your administrator.",
        errorCode: "ACCOUNT_DEACTIVATED",
      });
    }

    
    if (user.lockUntil && user.lockUntil > Date.now()) {
      const lockMinutes = Math.ceil((user.lockUntil - Date.now()) / 60000);
      return res.status(429).json({
        success: false,
        message: `Account temporarily locked. Try again in ${lockMinutes} minutes.`,
        errorCode: "ACCOUNT_LOCKED",
        retryAfter: user.lockUntil,
      });
    }

    
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      // After a lock has expired the count starts again.
      const updatedAttempts = ((user.lockUntil && user.lockUntil <= Date.now()) ? 0 : (user.loginAttempts || 0)) + 1;
      const updateData = {
        loginAttempts: updatedAttempts,
      };

      if (updatedAttempts >= 5) {
        updateData.lockUntil = Date.now() + 15 * 60 * 1000; 
      }

      await User.findByIdAndUpdate(user._id, updateData);

      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
        errorCode: "INVALID_CREDENTIALS",
        remainingAttempts: Math.max(0, 5 - updatedAttempts),
      });
    }

    
    const rawCompanyCode = companyCode || companyIdentifier;
    let providedCompanyCode = rawCompanyCode;
    let expectedBranchCode = null;
    let expectedBranchCodes = [];
    if (rawCompanyCode && typeof rawCompanyCode === "string" && rawCompanyCode.includes("-")) {
      const parts = rawCompanyCode.split("-");
      providedCompanyCode = parts[0];
      expectedBranchCode = parts.slice(1).join("-").toUpperCase();
      expectedBranchCodes = [...new Set([
        expectedBranchCode,
        rawCompanyCode.toUpperCase(),
      ].filter(Boolean))];
    }
    
    
    if (providedCompanyCode) {
      void 0;
      void 0;

      if (!user.company && !user.companyCode) {
        void 0;
        return res.status(403).json({
          success: false,
          message: "User is not associated with any company",
          errorCode: "NO_COMPANY",
        });
      }

      const company = user.company;

      
      if (company && !company.isActive) {
        return res.status(403).json({
          success: false,
          message: "Company account is deactivated",
          errorCode: "COMPANY_DEACTIVATED",
        });
      }

      

      const cleanProvidedCode = providedCompanyCode.toLowerCase().trim();
      const userCompanyCode = (user.companyCode || (company && company.companyCode) || '').toLowerCase();
      
      void 0;

      
      let isValidCompany = false;
      
      
      if (userCompanyCode === cleanProvidedCode) {
        isValidCompany = true;
      }
      
      else if (company?.dbIdentifier && company.dbIdentifier.toLowerCase() === cleanProvidedCode) {
        isValidCompany = true;
      }
      
      else if (company?.loginUrl && company.loginUrl.toLowerCase().includes(cleanProvidedCode)) {
        isValidCompany = true;
      }

      if (!isValidCompany) {
        void 0;

        return res.status(403).json({
          success: false,
          message: "Invalid company access. Please check your company URL.",
          errorCode: "COMPANY_MISMATCH",
          providedCode: providedCompanyCode,
          expectedCode: userCompanyCode.toUpperCase(),
          userCompany: company?.companyName || "Unknown",
        });
      }

      
      if (expectedBranchCode && !expectedBranchCodes.includes(user.branchCode)) {
        void 0;
        return res.status(403).json({
          success: false,
          message: `Access denied. You do not belong to branch '${expectedBranchCodes.join(" / ")}'`,
          errorCode: "BRANCH_MISMATCH"
        });
      }

      void 0;
    } else {
      void 0;
    }

    
    await User.findByIdAndUpdate(user._id, {
      $set: {
        loginAttempts: 0,
        lockUntil: null,
      },
    });

    const loginSettings = await getLoginSettings();
    if (!loginSettings.companyLoginOtpEnabled) {
      return completeStandardLogin(user._id, res, {
        message: "Login successful",
        req,
      });
    }

    
    const otp = generateOTP();
    if (!process.env.JWT_SECRET) {
      console.error("JWT_SECRET is not configured; login OTP token cannot be generated.");
      return res.status(500).json({
        success: false,
        message: "Authentication service is not configured. Please contact administrator.",
        errorCode: "AUTH_CONFIG_MISSING",
      });
    }

    const tempToken = jwt.sign(
      { 
        email: user.email,
        userId: user._id,
        purpose: 'login-verification',
        companyCode: user.companyCode || (user.company && user.company.companyCode)
      },
      process.env.JWT_SECRET + '-temp',
      { expiresIn: '10m' }
    );

    
    await LoginOTP.create({
      email: user.email,
      otp: hashLoginOTP(otp),
      tempToken,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000) 
    });
    try {
      const emailResult = await emailService.sendEmail(
        user.email,
        "🔐 Login Verification OTP",
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
            <h2 style="color: #2563eb;">Login Verification</h2>

            <p>Hello ${user.name},</p>

            <p>Your OTP for login verification is:</p>

            <h1 style="font-size: 36px; letter-spacing: 8px; background: #f3f4f6; padding: 20px; text-align: center; border-radius: 8px;">
              ${otp}
            </h1>

            <p>This OTP is valid for 5 minutes.</p>

          </div>
        `,
        { emailModuleKey: "company_login_otp" }
      );

      if (!isRealEmailSent(emailResult)) {
        throw new Error(emailResult?.error || "Email service failed");
      }

      void 0;

    } catch (emailError) {
      await LoginOTP.deleteOne({ tempToken });
      console.error("❌ Email sending failed:", emailError.message);

      return res.status(503).json({
        success: false,
        message: "Email service is not configured. Please contact administrator.",
        errorCode: "EMAIL_SERVICE_NOT_CONFIGURED"
      });
    }

    void 0;

    
    return res.json({
      success: true,
      requiresOTP: true,
      message: "OTP sent to your email",
      tempToken: tempToken,
      email: user.email,
      companyName: user.company?.companyName || "CIIS NETWORK"
    });

  } catch (error) {
    console.error("🔥 Login error:", error);
    console.error("🔥 Error stack:", error.stack);

    
    if (error.message.includes('expiresIn')) {
      console.error("⚠️ JWT expiresIn error - check token payload");
      return res.status(500).json({
        success: false,
        message: "Token generation error",
        errorCode: "TOKEN_ERROR",
      });
    }

    return res.status(500).json({
      success: false,
      message: "An internal server error occurred.",
      errorCode: "INTERNAL_SERVER_ERROR",
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};


exports.verifyLoginOTP = async (req, res) => {
  try {
    const { email, otp, tempToken } = req.body;

    if (!email || !otp || !tempToken) {
      return res.status(400).json({
        success: false,
        message: "Email, OTP and tempToken are required"
      });
    }

    
    let decoded;
    try {
      decoded = jwt.verify(tempToken, process.env.JWT_SECRET + '-temp');
    } catch (err) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired session"
      });
    }

    
    if (decoded.email !== email) {
      return res.status(401).json({
        success: false,
        message: "Invalid session"
      });
    }

    
    const otpRecord = await LoginOTP.findOne({
      email,
      tempToken,
      verified: false
    });

    if (!otpRecord) {
      return res.status(400).json({
        success: false,
        message: "Invalid OTP"
      });
    }
    // Wrong guesses count: after 3 the OTP is thrown away and the user must log in again.
    if (otpRecord.attempts >= 3) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(429).json({ success: false, message: "Too many failed attempts. Please login again." });
    }
    if (otpRecord.expiresAt < new Date()) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(400).json({ success: false, message: "OTP has expired" });
    }
    if (!isValidLoginOTP(otpRecord, otp)) {
      otpRecord.attempts = (otpRecord.attempts || 0) + 1;
      await otpRecord.save();
      return res.status(400).json({
        success: false,
        message: "Invalid OTP",
        attemptsLeft: Math.max(0, 3 - otpRecord.attempts)
      });
    }

    
    if (otpRecord.expiresAt < new Date()) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(400).json({
        success: false,
        message: "OTP has expired"
      });
    }

    
    if (otpRecord.attempts >= 3) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(429).json({
        success: false,
        message: "Too many failed attempts. Please login again."
      });
    }

    
    otpRecord.attempts += 1;
    await otpRecord.save();

    
    otpRecord.verified = true;
    await otpRecord.save();

    
    const user = await User.findOne({ _id: decoded.userId, email })
      .select("-password -loginAttempts -lockUntil")
      .populate("department", "name")
      .populate("branch", "name branchCode")
      .populate("assignedBranches", "name branchCode")
      .populate("company", subscriptionFields);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      });
    }

    
    user.lastLogin = new Date();
    await user.save();
    recordLogin(user, req);

    const linkedClient = await resolveClientForUser(user);
    const rawAdditionalDetails = parseAdditionalDetails(user.additionalDetails);
    const clientId = linkedClient?._id || rawAdditionalDetails.clientId || null;
    const additionalDetails = sanitizeAdditionalDetails(rawAdditionalDetails);

    
    const tokenPayload = {
      id: user._id.toString(),
      _id: user._id.toString(),
      userId: user._id.toString(),
      email: user.email,
      companyCode: user.companyCode || (user.company && user.company.companyCode),
      role: user.role?._id || user.role,
      jobRole: user.jobRole,
    };

    const finalToken = jwt.sign(
      tokenPayload,
      process.env.JWT_SECRET,
      { expiresIn: DEFAULT_JWT_EXPIRE }
    );

    const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
    const refreshToken = jwt.sign(
      { userId: user._id.toString(), id: user._id.toString(), type: "refresh" },
      refreshSecret,
      { expiresIn: "7d" }
    );

    
    await LoginOTP.deleteMany({ email });

    
    const companyDetails = buildCompanyDetails(user.company);


    const response = {
      success: true,
      message: "Login successful",
      token: finalToken,
      refreshToken,
      tokenType: "Bearer",
      expiresIn: DEFAULT_JWT_EXPIRE,
      user: {
        _id: user._id,
        id: user._id,
      employeeId: user.employeeId,
      name: user.name,
      email: user.email,
      phone: user.phone,
      profileImage: user.profileImage,
      clientId,
        clientUserId: user._id,
        employeeType: user.employeeType,
        additionalDetails,
        role: user.role,
        jobRole: user.jobRole,
        department: user.department,
        branch: user.branch,
        assignedBranches: user.assignedBranches || [],
        branchCode: user.branchCode,
        company: user.company?._id,
        companyName: user.company?.companyName,
        companyCode: user.companyCode || (user.company && user.company.companyCode),
        isActive: user.isActive,
        lastLogin: user.lastLogin,
        companyRole: user.companyRole,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      },
      client: linkedClient ? {
        _id: linkedClient._id,
        id: linkedClient._id,
        clientId: linkedClient._id,
        userId: linkedClient.userId,
        email: linkedClient.email,
        client: linkedClient.client,
        company: linkedClient.company,
        companyCode: linkedClient.companyCode,
        phone: linkedClient.phone
      } : null,
      companyDetails: companyDetails
    };

    setAuthCookies(res, finalToken, refreshToken);

    const assignedDashboard = await resolveUserAssignedDashboard(user, companyDetails || user.company);
    if (assignedDashboard) {
      response.redirectTo = assignedDashboard;
      response.user.assignedDashboard = assignedDashboard;
    }

    return res.json(response);

  } catch (error) {
    console.error("🔥 OTP verification error:", error);
    return res.status(500).json({
      success: false,
      message: "OTP verification failed",
      errorCode: "INTERNAL_SERVER_ERROR"
    });
  }
};


exports.resendLoginOTP = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required"
      });
    }

    
    const recentOTPs = await LoginOTP.countDocuments({
      email,
      createdAt: { $gt: new Date(Date.now() - 5 * 60 * 1000) }
    });

    if (recentOTPs >= 3) {
      return res.status(429).json({
        success: false,
        message: "Too many OTP requests. Please try again after 5 minutes."
      });
    }

    
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      });
    }

    
    await LoginOTP.deleteMany({ email });

    
    const otp = generateOTP();
    const tempToken = jwt.sign(
      { 
        email: user.email,
        userId: user._id,
        purpose: 'login-verification'
      },
      process.env.JWT_SECRET + '-temp',
      { expiresIn: '10m' }
    );

    
    await LoginOTP.create({
      email,
      otp: hashLoginOTP(otp),
      tempToken,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000)
    });

    
    const emailResult = await emailService.sendEmail(
      email,
      "🔐 New Login OTP",
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #2563eb;">New Login OTP</h2>
          <p>Hello ${user.name},</p>
          <p>Your new OTP for login verification is:</p>
          <h1 style="font-size: 36px; letter-spacing: 8px; background: #f3f4f6; padding: 20px; text-align: center; border-radius: 8px;">${otp}</h1>
          <p>This OTP is valid for 5 minutes.</p>
          <p>If you didn't request this, please ignore this email.</p>
        </div>
      `,
      { emailModuleKey: "company_login_otp" }
    );

    if (!isRealEmailSent(emailResult)) {
      await LoginOTP.deleteOne({ tempToken });
      return res.status(503).json({
        success: false,
        message: "Email service is not configured. Please contact administrator.",
        errorCode: "EMAIL_SERVICE_NOT_CONFIGURED"
      });
    }

    return res.json({
      success: true,
      message: "OTP resent successfully",
      tempToken
    });

  } catch (error) {
    console.error("🔥 Resend OTP error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to resend OTP"
    });
  }
};


// Forgot-password OTP rules (web + app): the same OTP is re-sent until it is used or
// expires, the next send is allowed 60 s after the previous one, and an account gets
// 5 sends; after the 5th it is locked for 1 hour.
const RESET_OTP_MAX_SENDS = 5;
const RESET_OTP_COOLDOWN_MS = 60 * 1000;
const RESET_OTP_LOCK_MS = 60 * 60 * 1000;
const RESET_OTP_VALID_MS = 5 * 60 * 1000;

const secondsUntil = (date) => Math.max(1, Math.ceil((new Date(date).getTime() - Date.now()) / 1000));
const resetOtpLimitInfo = (throttle) => ({
  maxAttempts: RESET_OTP_MAX_SENDS,
  attemptsLeft: Math.max(0, RESET_OTP_MAX_SENDS - (throttle?.sendCount || 0)),
});
const lockedResponse = (res, throttle) => {
  const retryAfterSeconds = secondsUntil(throttle.lockedUntil);
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return res.status(429).json({
    success: false,
    message: `OTP limit reached. You can request a new OTP after ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    errorCode: 'OTP_LOCKED',
    lockedUntil: throttle.lockedUntil,
    retryAfterSeconds,
    resendAfterSeconds: retryAfterSeconds,
    ...resetOtpLimitInfo(throttle),
    attemptsLeft: 0,
  });
};

exports.forgotPassword = async (req, res) => {
  try {
    const { email, companyCode, companyIdentifier } = req.body;
    const cleanEmail = email?.trim().toLowerCase();

    if (!cleanEmail) {
      return res.status(400).json({ message: 'Email is required.' });
    }

    const companyScope = await resolveCompanyScope(companyCode || companyIdentifier);
    const { user, client } = await findClientPasswordAccount(cleanEmail, companyScope);
    if (!user && !client) {
      return res.status(404).json({ message: 'No account found with this email.' });
    }

    const otpScope = { email: cleanEmail };

    if (companyScope?.companyCode) {
      otpScope.companyCode = companyScope.companyCode;
    } else if (client?.companyCode) {
      otpScope.companyCode = client.companyCode;
    }

    // ---- send limits ----
    const throttleKey = { email: cleanEmail, companyCode: String(otpScope.companyCode || '').toUpperCase() };
    const now = new Date();
    await PasswordResetThrottle.updateOne(throttleKey, { $setOnInsert: { sendCount: 0 } }, { upsert: true });
    let throttle = await PasswordResetThrottle.findOne(throttleKey);
    if (throttle.lockedUntil && throttle.lockedUntil > now) return lockedResponse(res, throttle);
    const lockOver = throttle.lockedUntil && throttle.lockedUntil <= now;
    const idleForAnHour = throttle.lastSentAt && now - throttle.lastSentAt >= RESET_OTP_LOCK_MS;
    if (lockOver || idleForAnHour) {
      await PasswordResetThrottle.updateOne(throttleKey, { $set: { sendCount: 0, lockedUntil: null } });
    }

    // Take one send slot atomically, so double clicks cannot send twice or skip the wait.
    const previousSentAt = throttle.lastSentAt || null;
    const claimed = await PasswordResetThrottle.findOneAndUpdate(
      {
        ...throttleKey,
        sendCount: { $lt: RESET_OTP_MAX_SENDS },
        $or: [{ lastSentAt: null }, { lastSentAt: { $lte: new Date(now.getTime() - RESET_OTP_COOLDOWN_MS) } }, { sendCount: 0 }],
      },
      { $inc: { sendCount: 1 }, $set: { lastSentAt: now, expireAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) } },
      { new: true }
    );
    if (!claimed) {
      throttle = await PasswordResetThrottle.findOne(throttleKey);
      if (throttle.lockedUntil && throttle.lockedUntil > now) return lockedResponse(res, throttle);
      const waitUntil = new Date((throttle.lastSentAt || now).getTime() + RESET_OTP_COOLDOWN_MS);
      const resendAfterSeconds = secondsUntil(waitUntil);
      return res.status(429).json({
        success: false,
        message: `Please wait ${resendAfterSeconds} seconds before requesting another OTP.`,
        errorCode: 'OTP_COOLDOWN',
        resendAfterSeconds,
        ...resetOtpLimitInfo(throttle),
      });
    }
    if (claimed.sendCount >= RESET_OTP_MAX_SENDS) {
      claimed.lockedUntil = new Date(now.getTime() + RESET_OTP_LOCK_MS);
      await claimed.save();
    }
    const undoClaim = () => PasswordResetThrottle.updateOne(throttleKey, {
      $inc: { sendCount: -1 },
      $set: { lastSentAt: previousSentAt, lockedUntil: null },
    });

    // ---- same OTP while it is still unused and valid ----
    const existing = await OTP.findOne({ ...otpScope, verified: { $ne: true }, expiresAt: { $gt: now } }).sort({ createdAt: -1 });
    let otp;
    let createdOtpId = null;
    if (existing) {
      otp = existing.otp;
      existing.expiresAt = new Date(now.getTime() + RESET_OTP_VALID_MS);
      await existing.save();
    } else {
      otp = generateOTP();
      await OTP.deleteMany(otpScope);
      const created = await OTP.create({
        email: cleanEmail,
        companyCode: otpScope.companyCode,
        otp,
        expiresAt: new Date(now.getTime() + RESET_OTP_VALID_MS)
      });
      createdOtpId = created._id;
    }
    // A failed email does not use up a try; a freshly made OTP is dropped again.
    const rollback = async () => {
      await undoClaim();
      if (createdOtpId) await OTP.deleteOne({ _id: createdOtpId });
    };

    try {
      const recipientName = user?.name || client?.client || 'User';
      const emailResult = await emailService.sendEmail(
        cleanEmail,
        "CIIS Password Reset OTP",
        `
          <div style="font-family: Arial, sans-serif; padding:20px; color:#111827;">
            <h2 style="color:#2563eb;">Password Reset OTP</h2>
            <p>Hello ${recipientName},</p>
            <p>Use this 6-digit OTP to reset your password:</p>
            <div style="font-size:34px;font-weight:700;letter-spacing:8px;text-align:center;padding:18px;background:#f3f4f6;border-radius:10px;margin:20px 0;">${otp}</div>
            <p><strong>OTP:</strong> ${otp}</p>
            <p>This OTP is valid for 5 minutes.</p>
            <p>If you did not request this, please ignore this email.</p>
          </div>
        `,
        {
          emailModuleKey: "password_reset",
          requireRealDelivery: true,
          text: `Hello ${recipientName},\n\nYour CIIS password reset OTP is: ${otp}\n\nThis OTP is valid for 5 minutes.\n\nIf you did not request this, please ignore this email.`
        }
      );

      if (!isRealEmailSent(emailResult)) {
        await rollback();
        return res.status(503).json({
          success: false,
          message: emailResult?.message || "OTP email could not be sent. Please contact administrator.",
          errorCode: emailResult?.errorCode || "EMAIL_NOT_SENT"
        });
      }
    } catch (emailError) {
      console.error("Password reset email failed:", emailError);
      await rollback();

      return res.status(503).json({
        success: false,
        message: "Email service is unavailable. Please contact administrator.",
        errorCode: "EMAIL_SERVICE_UNAVAILABLE"
      });
    }

    const attemptsLeft = Math.max(0, RESET_OTP_MAX_SENDS - claimed.sendCount);
    res.json({
      success: true,
      message: attemptsLeft
        ? `OTP sent successfully. ${attemptsLeft} more ${attemptsLeft === 1 ? 'try' : 'tries'} left.`
        : 'OTP sent successfully. That was the last try for the next hour.',
      maxAttempts: RESET_OTP_MAX_SENDS,
      attemptsLeft,
      resendAfterSeconds: attemptsLeft ? Math.round(RESET_OTP_COOLDOWN_MS / 1000) : secondsUntil(claimed.lockedUntil),
      lockedUntil: claimed.lockedUntil || null,
      otpValidSeconds: Math.round(RESET_OTP_VALID_MS / 1000),
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      message: 'Failed to send OTP',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

exports.verifyPasswordResetOTP = async (req, res) => {
  try {
    const cleanEmail = String(req.body.email || '').trim().toLowerCase();
    const otp = String(req.body.otp || '').trim();
    const companyScope = await resolveCompanyScope(req.body.companyCode || req.body.companyIdentifier);

    if (!cleanEmail || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'Email and valid 6-digit OTP are required' });
    }

    const otpQuery = { email: cleanEmail, verified: { $ne: true } };
    if (companyScope?.companyCode) otpQuery.companyCode = companyScope.companyCode;
    const otpRecord = await OTP.findOne(otpQuery).sort({ createdAt: -1 });

    if (!otpRecord) return res.status(400).json({ success: false, message: 'Invalid OTP' });
    // Max 5 wrong guesses per OTP, then a new one must be requested.
    if ((otpRecord.attempts || 0) >= 5) {
      await OTP.deleteOne({ _id: otpRecord._id });
      return res.status(429).json({ success: false, message: 'Too many wrong OTPs. Request a new OTP.' });
    }
    if (otpRecord.otp !== otp) {
      otpRecord.attempts = (otpRecord.attempts || 0) + 1;
      await otpRecord.save();
      return res.status(400).json({ success: false, message: 'Invalid OTP', attemptsLeft: Math.max(0, 5 - otpRecord.attempts) });
    }
    if (otpRecord.expiresAt < new Date()) {
      await OTP.deleteOne({ _id: otpRecord._id });
      return res.status(400).json({ success: false, message: 'OTP expired. Request a new OTP.' });
    }

    const account = await findClientPasswordAccount(cleanEmail, companyScope);
    if (!account.user && !account.client) {
      return res.status(404).json({ success: false, message: 'Account not found' });
    }

    const resetTokenId = crypto.randomBytes(24).toString('hex');
    const resetToken = jwt.sign({
      email: cleanEmail,
      companyCode: otpRecord.companyCode || companyScope?.companyCode || null,
      resetTokenId,
      purpose: 'password-reset'
    }, process.env.JWT_SECRET + '-temp', { expiresIn: '10m' });

    otpRecord.verified = true;
    otpRecord.resetTokenId = resetTokenId;
    otpRecord.expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await otpRecord.save();

    return res.json({ success: true, message: 'OTP verified successfully', resetToken });
  } catch (error) {
    console.error('Password reset OTP verification error:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify OTP' });
  }
};




const isSuperAdminUser = (user) => {
  if (!user) return false;

  const hasSuperAdminRole = (
    user.companyRole === "SuperAdmin" ||
    user.companyRole === "superadmin" ||
    user.companyRole === "super_admin" ||
    user.jobRole === "SuperAdmin" ||
    user.jobRole === "superadmin" ||
    user.jobRole === "super_admin" ||
    user.role === "SuperAdmin" ||
    user.role === "superadmin" ||
    user.role === "super_admin" ||
    user.userType === "superadmin" ||
    user.userType === "super_admin"
  );

  const hasSuperAdminFlag = (
    user.isSuperAdmin === true ||
    user.superAdmin === true
  );

  const isCIISEmail = (
    user.email?.endsWith("@ciisnetwork.in") ||
    user.email === "admin@ciisnetwork.in" ||
    user.email === "superadmin@ciisnetwork.in"
  );

  const hasManagementRole = (
    (user.department === "Management" || user.department === "Admin") &&
    (user.jobRole === "SuperAdmin" || user.jobRole === "superadmin" || user.jobRole === "super_admin" || hasSuperAdminFlag)
  );

  const isSuperAdmin = (
    hasSuperAdminRole ||
    hasSuperAdminFlag ||
    (isCIISEmail && hasManagementRole)
  );

  return Boolean(isSuperAdmin);
};

const completeSuperAdminLogin = async (userId, res, { message = "Super Admin login successful" } = {}) => {
  const user = await User.findById(userId)
    .select("-password -loginAttempts -lockUntil")
    .populate("company", subscriptionFields);

  if (!user) {
    return res.status(404).json({
      success: false,
      message: "User not found",
    });
  }

  if (!isSuperAdminUser(user)) {
    return res.status(403).json({
      success: false,
      message: "Access denied. Not a Super Admin.",
    });
  }

  user.lastLogin = new Date();
  await user.save();

  const finalToken = jwt.sign(
    {
      id: user._id.toString(),
      _id: user._id.toString(),
      userId: user._id.toString(),
      email: user.email,
      companyCode: user.companyCode,
      companyRole: user.companyRole,
      department: user.department,
      jobRole: user.jobRole,
      role: "SuperAdmin",
      loginType: "superadmin",
    },
    process.env.JWT_SECRET,
    { expiresIn: DEFAULT_JWT_EXPIRE }
  );

  const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
  const refreshToken = jwt.sign(
    { userId: user._id.toString(), id: user._id.toString(), type: "refresh" },
    refreshSecret,
    { expiresIn: "7d" }
  );

  await LoginOTP.deleteMany({ email: user.email });

  setAuthCookies(res, finalToken, refreshToken);

  return res.status(200).json({
    success: true,
    requiresOTP: false,
    message,
    token: finalToken,
    refreshToken,
    tokenType: "Bearer",
    expiresIn: DEFAULT_JWT_EXPIRE,
    user: {
      _id: user._id,
      name: user.name,
      email: user.email,
      companyRole: user.companyRole,
      department: user.department,
      jobRole: user.jobRole,
      companyCode: user.companyCode,
      companyName: user.company?.companyName || "CIIS NETWORK",
      profileImage: user.profileImage,
      loginType: "superadmin",
    },
    companyDetails: buildCompanyDetails(user.company),
  });
};


exports.superAdminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;

    void 0;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
        errorCode: "MISSING_CREDENTIALS",
      });
    }

    const cleanEmail = email.toLowerCase().trim();

    
    const user = await User.findOne({ email: cleanEmail })
      .select("+password +isActive +loginAttempts +lockUntil +companyRole +jobRole +department +role +isSuperAdmin +superAdmin +userType")
      .populate("company", subscriptionFields);

    if (!user) {
      void 0;
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
        errorCode: "INVALID_CREDENTIALS",
      });
    }

    
    void 0;

    
    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
        errorCode: "ACCOUNT_DEACTIVATED",
      });
    }

    
    const isSuperAdmin = isSuperAdminUser(user);
    void 0;

    if (!isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Super Admin only.",
        errorCode: "SUPERADMIN_ONLY",
        details: {
          required: "User must have SuperAdmin privileges",
          current: {
            companyRole: user.companyRole || "Not set",
            jobRole: user.jobRole || "Not set",
            department: user.department || "Not set",
            email: user.email
          },
          suggestion: "Contact system administrator to grant SuperAdmin access"
        }
      });
    }

    
    if (user.lockUntil && user.lockUntil > Date.now()) {
      const lockMinutes = Math.ceil((user.lockUntil - Date.now()) / 60000);
      return res.status(429).json({
        success: false,
        message: `Account temporarily locked. Try again in ${lockMinutes} minutes.`,
        errorCode: "ACCOUNT_LOCKED",
      });
    }

    
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      // After a lock has expired the count starts again.
      const updatedAttempts = ((user.lockUntil && user.lockUntil <= Date.now()) ? 0 : (user.loginAttempts || 0)) + 1;
      const updateData = {
        loginAttempts: updatedAttempts,
      };

      if (updatedAttempts >= 5) {
        updateData.lockUntil = Date.now() + 15 * 60 * 1000;
      }

      await User.findByIdAndUpdate(user._id, updateData);

      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
        errorCode: "INVALID_CREDENTIALS",
        remainingAttempts: Math.max(0, 5 - updatedAttempts),
      });
    }

    
    await User.findByIdAndUpdate(user._id, {
      $set: {
        loginAttempts: 0,
        lockUntil: null,
      },
    });

    const loginSettings = await getLoginSettings();
    if (!loginSettings.superAdminLoginOtpEnabled) {
      return completeSuperAdminLogin(user._id, res, {
        message: "Super Admin login successful",
      });
    }

    
    await LoginOTP.deleteMany({ email: user.email });

    
    const otp = generateOTP();

    const tempToken = jwt.sign(
      {
        email: user.email,
        userId: user._id,
        purpose: "superadmin-login",
        role: "SuperAdmin",
      },
      process.env.JWT_SECRET + "-temp",
      { expiresIn: "10m" }
    );

    
    await LoginOTP.create({
      email: user.email,
      otp: hashLoginOTP(otp),
      tempToken,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });

    
   try {

  const emailResult = await emailService.sendEmail(
    user.email,
    "🔐 Super Admin Login OTP",
    `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #dc2626;">Super Admin Login Verification</h2>

        <p>Hello ${user.name},</p>

        <p>Your OTP for <strong>Super Admin Panel Login</strong> is:</p>

        <h1 style="font-size: 36px; letter-spacing: 8px; background: #f3f4f6; padding: 20px; text-align: center; border-radius: 8px;">
          ${otp}
        </h1>

        <p>This OTP is valid for 5 minutes.</p>

      </div>
    `,
    { emailModuleKey: "superadmin_login_otp" }
  );

  if (!isRealEmailSent(emailResult)) {
    throw new Error(emailResult?.error || "Super Admin OTP email was not sent");
  }

} catch (emailError) {
  await LoginOTP.deleteOne({ tempToken });
  console.error("Super Admin OTP email failed:", emailError.message);

  return res.status(503).json({
    success: false,
    message: "OTP email could not be sent. Please contact administrator.",
    errorCode: "EMAIL_NOT_SENT",
  });
}

    void 0;

    return res.status(200).json({
      success: true,
      requiresOTP: true,
      message: "Super Admin OTP sent successfully",
      tempToken,
      email: user.email,
      userType: "SuperAdmin",
    });
  } catch (error) {
    console.error("🔥 SuperAdmin Login Error:", error);
    return res.status(500).json({
      success: false,
      message: "Super Admin login failed",
      errorCode: "INTERNAL_SERVER_ERROR",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};


exports.verifySuperAdminOTP = async (req, res) => {
  try {
    const { email, otp, tempToken } = req.body;

    if (!email || !otp || !tempToken) {
      return res.status(400).json({
        success: false,
        message: "Email, OTP and tempToken are required",
      });
    }

    
    let decoded;
    try {
      decoded = jwt.verify(tempToken, process.env.JWT_SECRET + "-temp");
    } catch (err) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired session",
      });
    }

    if (decoded.email !== email || decoded.purpose !== "superadmin-login") {
      return res.status(401).json({
        success: false,
        message: "Invalid Super Admin session",
      });
    }

    const otpRecord = await LoginOTP.findOne({
      email,
      tempToken,
      verified: false,
    });

    if (!otpRecord) {
      return res.status(400).json({
        success: false,
        message: "Invalid OTP"
      });
    }
    // Wrong guesses count: after 3 the OTP is thrown away and the user must log in again.
    if (otpRecord.attempts >= 3) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(429).json({ success: false, message: "Too many failed attempts. Please login again." });
    }
    if (otpRecord.expiresAt < new Date()) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(400).json({ success: false, message: "OTP has expired" });
    }
    if (!isValidLoginOTP(otpRecord, otp)) {
      otpRecord.attempts = (otpRecord.attempts || 0) + 1;
      await otpRecord.save();
      return res.status(400).json({
        success: false,
        message: "Invalid OTP",
        attemptsLeft: Math.max(0, 3 - otpRecord.attempts)
      });
    }

    if (otpRecord.expiresAt < new Date()) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(400).json({
        success: false,
        message: "OTP has expired",
      });
    }

    if (otpRecord.attempts >= 3) {
      await LoginOTP.deleteOne({ _id: otpRecord._id });
      return res.status(429).json({
        success: false,
        message: "Too many failed attempts. Please login again.",
      });
    }

    otpRecord.attempts += 1;
    otpRecord.verified = true;
    await otpRecord.save();

    const user = await User.findOne({ email })
      .select("-password -loginAttempts -lockUntil")
      .populate("company", subscriptionFields);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    
    if (!isSuperAdminUser(user)) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Not a Super Admin.",
      });
    }

    user.lastLogin = new Date();
    await user.save();

    
    const finalToken = jwt.sign(
      {
        id: user._id.toString(),
        _id: user._id.toString(),
        userId: user._id.toString(),
        email: user.email,
        companyCode: user.companyCode,
        companyRole: user.companyRole,
        department: user.department,
        jobRole: user.jobRole,
        role: "SuperAdmin",
        loginType: "superadmin",
      },
      process.env.JWT_SECRET,
      { expiresIn: DEFAULT_JWT_EXPIRE }
    );

    const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
    const refreshToken = jwt.sign(
      { userId: user._id.toString(), id: user._id.toString(), type: "refresh" },
      refreshSecret,
      { expiresIn: "7d" }
    );

    
    await LoginOTP.deleteMany({ email });

    setAuthCookies(res, finalToken, refreshToken);

    void 0;

    return res.status(200).json({
      success: true,
      message: "Super Admin login successful",
      token: finalToken,
      refreshToken,
      tokenType: "Bearer",
      expiresIn: DEFAULT_JWT_EXPIRE,
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        companyRole: user.companyRole,
        department: user.department,
        jobRole: user.jobRole,
        companyCode: user.companyCode,
        companyName: user.company?.companyName || "CIIS NETWORK",
        profileImage: user.profileImage,
        loginType: "superadmin",
      },
    });
  } catch (error) {
    console.error("🔥 SuperAdmin OTP Verify Error:", error);
    return res.status(500).json({
      success: false,
      message: "Super Admin OTP verification failed",
      errorCode: "INTERNAL_SERVER_ERROR",
    });
  }
};


exports.resendSuperAdminOTP = async (req, res) => {
  try {
    const { email, tempToken } = req.body;

    if (!email || !tempToken) {
      return res.status(400).json({
        success: false,
        message: "Email and tempToken are required",
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(tempToken, process.env.JWT_SECRET + "-temp");
    } catch (err) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired session",
      });
    }

    if (decoded.email !== email || decoded.purpose !== "superadmin-login") {
      return res.status(401).json({
        success: false,
        message: "Invalid Super Admin session",
      });
    }

    const user = await User.findOne({ email }).populate("company", "companyName");

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (!isSuperAdminUser(user)) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Super Admin only.",
      });
    }

    
    const recentOTPs = await LoginOTP.countDocuments({
      email,
      createdAt: { $gt: new Date(Date.now() - 5 * 60 * 1000) }
    });

    if (recentOTPs >= 3) {
      return res.status(429).json({
        success: false,
        message: "Too many OTP requests. Please try again after 5 minutes."
      });
    }

    
    await LoginOTP.deleteMany({ email });

    const otp = generateOTP();

    const newTempToken = jwt.sign(
      {
        email: user.email,
        userId: user._id,
        purpose: "superadmin-login",
        role: "SuperAdmin",
      },
      process.env.JWT_SECRET + "-temp",
      { expiresIn: "10m" }
    );

    await LoginOTP.create({
      email,
      otp: hashLoginOTP(otp),
      tempToken: newTempToken,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });

    const emailResult = await emailService.sendEmail(
      email,
      "🔐 New Super Admin OTP",
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #dc2626;">New Super Admin OTP</h2>
          <p>Hello ${user.name},</p>
          <p>Your new OTP is:</p>
          <h1 style="font-size: 36px; letter-spacing: 8px; background: #f3f4f6; padding: 20px; text-align: center; border-radius: 8px;">${otp}</h1>
          <p>This OTP is valid for 5 minutes.</p>
        </div>
      `,
      { emailModuleKey: "superadmin_login_otp" }
    );

    if (!isRealEmailSent(emailResult)) {
      await LoginOTP.deleteOne({ tempToken: newTempToken });
      return res.status(503).json({
        success: false,
        message: "OTP email could not be sent. Please contact administrator.",
        errorCode: "EMAIL_NOT_SENT",
      });
    }

    void 0;

    return res.status(200).json({
      success: true,
      message: "Super Admin OTP resent successfully",
      tempToken: newTempToken,
    });
  } catch (error) {
    console.error("🔥 Resend SuperAdmin OTP Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to resend Super Admin OTP",
    });
  }
};

const hashResetOTP = (otp) => crypto.createHash("sha256").update(String(otp)).digest("hex");

exports.requestSuperAdminPasswordReset = async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ success: false, message: "Email is required" });
    }

    const user = await User.findOne({ email })
      .select("+isActive +companyRole +jobRole +department +userType +isSuperAdmin");

    // Keep this response generic so the endpoint cannot be used to discover admin accounts.
    if (!user || !isSuperAdminUser(user) || user.isActive === false) {
      return res.json({
        success: true,
        message: "If an active Super Admin account exists, a reset OTP has been sent.",
      });
    }

    const recentRequests = await LoginOTP.countDocuments({
      email,
      createdAt: { $gt: new Date(Date.now() - 15 * 60 * 1000) },
      tempToken: { $regex: "^superadmin-reset:" },
    });
    if (recentRequests >= 5) {
      return res.status(429).json({
        success: false,
        message: "Too many reset requests. Please try again after 15 minutes.",
      });
    }

    const otp = generateOTP();
    const sessionToken = jwt.sign(
      { userId: user._id.toString(), email, purpose: "superadmin-password-reset-otp" },
      process.env.JWT_SECRET + "-temp",
      { expiresIn: "10m" },
    );

    await LoginOTP.create({
      email,
      otp: hashResetOTP(otp),
      tempToken: `superadmin-reset:${sessionToken}`,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });

    const emailResult = await emailService.sendEmail(
      email,
      "Super Admin Password Reset OTP",
      `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px">
          <h2 style="color:#3730a3">Super Admin Password Reset</h2>
          <p>Hello ${user.name || "Super Admin"},</p>
          <p>Use this one-time code to reset your password:</p>
          <div style="font-size:34px;font-weight:700;letter-spacing:8px;text-align:center;padding:18px;background:#f3f4f6;border-radius:10px">${otp}</div>
          <p>This code expires in 5 minutes. If you did not request this, you can safely ignore this email.</p>
        </div>
      `,
      { emailModuleKey: "password_reset" },
    );

    if (
      !isRealEmailSent(emailResult)
    ) {
      await LoginOTP.deleteOne({ tempToken: `superadmin-reset:${sessionToken}` });
      return res.status(503).json({
        success: false,
        message: "Email service is unavailable. Please try again later.",
      });
    }

    const response = {
      success: true,
      message: "Reset OTP sent successfully",
      resetSessionToken: sessionToken,
    };
    return res.json(response);
  } catch (error) {
    console.error("SuperAdmin password reset request error:", error);
    return res.status(500).json({ success: false, message: "Failed to send reset OTP" });
  }
};

exports.verifySuperAdminResetOTP = async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const otp = String(req.body.otp || "").trim();
    const sessionToken = String(req.body.resetSessionToken || "");
    if (!email || !/^\d{6}$/.test(otp) || !sessionToken) {
      return res.status(400).json({ success: false, message: "Email, valid OTP and reset session are required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(sessionToken, process.env.JWT_SECRET + "-temp");
    } catch {
      return res.status(401).json({ success: false, message: "Reset session expired. Request a new OTP." });
    }
    if (decoded.purpose !== "superadmin-password-reset-otp" || decoded.email !== email) {
      return res.status(401).json({ success: false, message: "Invalid reset session" });
    }

    const record = await LoginOTP.findOne({
      email,
      tempToken: `superadmin-reset:${sessionToken}`,
    }).sort({ createdAt: -1 });
    if (!record || record.expiresAt < new Date()) {
      return res.status(400).json({ success: false, message: "OTP expired. Request a new OTP." });
    }
    if (record.attempts >= 5) {
      await LoginOTP.deleteOne({ _id: record._id });
      return res.status(429).json({ success: false, message: "Too many invalid attempts. Request a new OTP." });
    }
    if (record.otp !== hashResetOTP(otp)) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ success: false, message: "Invalid OTP" });
    }

    const user = await User.findById(decoded.userId)
      .select("+isActive +companyRole +jobRole +department +userType +isSuperAdmin");
    if (!user || !isSuperAdminUser(user) || user.isActive === false) {
      await LoginOTP.deleteOne({ _id: record._id });
      return res.status(403).json({ success: false, message: "Super Admin account is unavailable" });
    }

    const resetToken = jwt.sign(
      { userId: user._id.toString(), email, purpose: "superadmin-password-reset" },
      process.env.JWT_SECRET + "-temp",
      { expiresIn: "10m" },
    );
    record.verified = true;
    record.tempToken = `superadmin-reset-verified:${resetToken}`;
    record.expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await record.save();

    return res.json({ success: true, message: "OTP verified", resetToken });
  } catch (error) {
    console.error("SuperAdmin reset OTP verification error:", error);
    return res.status(500).json({ success: false, message: "Failed to verify reset OTP" });
  }
};

exports.resetSuperAdminPassword = async (req, res) => {
  try {
    const resetToken = String(req.body.resetToken || "");
    const newPassword = String(req.body.newPassword || "");
    if (!resetToken || newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 8 characters and include a letter and number",
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(resetToken, process.env.JWT_SECRET + "-temp");
    } catch {
      return res.status(401).json({ success: false, message: "Reset link expired. Start again." });
    }
    if (decoded.purpose !== "superadmin-password-reset") {
      return res.status(401).json({ success: false, message: "Invalid reset token" });
    }

    const record = await LoginOTP.findOne({
      email: decoded.email,
      tempToken: `superadmin-reset-verified:${resetToken}`,
      verified: true,
      expiresAt: { $gt: new Date() },
    });
    if (!record) {
      return res.status(401).json({ success: false, message: "Reset token is invalid or already used" });
    }

    const user = await User.findById(decoded.userId)
      .select("+password +isActive +companyRole +jobRole +department +userType +isSuperAdmin");
    if (!user || !isSuperAdminUser(user) || user.isActive === false) {
      return res.status(403).json({ success: false, message: "Super Admin account is unavailable" });
    }
    if (await bcrypt.compare(newPassword, user.password)) {
      return res.status(400).json({ success: false, message: "New password cannot be the same as the old password" });
    }

    user.password = newPassword;
    user.passwordChangedAt = new Date();
    user.lastPasswordChange = new Date();
    user.loginAttempts = 0;
    user.lockUntil = undefined;
    await user.save();
    await LoginOTP.deleteMany({ email: decoded.email, tempToken: { $regex: "^superadmin-reset" } });

    emailService.sendEmail(
      decoded.email,
      "Super Admin Password Changed",
      "<div style='font-family:Arial,sans-serif;padding:24px'><h2>Password changed successfully</h2><p>Your Super Admin password was changed. If this was not you, contact support immediately.</p></div>",
      { emailModuleKey: "password_reset" },
    ).catch((emailError) => console.error("Password reset confirmation email failed:", emailError));

    return res.json({ success: true, message: "Password reset successfully" });
  } catch (error) {
    console.error("SuperAdmin password reset error:", error);
    return res.status(500).json({ success: false, message: "Failed to reset password" });
  }
};


exports.resetPassword = async (req, res) => {
  try {
    const { email, otp, newPassword, companyCode, companyIdentifier, resetToken } = req.body;
    const cleanEmail = email?.trim().toLowerCase();

    if (!cleanEmail || !newPassword || (!otp && !resetToken)) {
      return res.status(400).json({ message: 'Verified reset session and new password are required' });
    }

    const companyScope = await resolveCompanyScope(companyCode || companyIdentifier);
    let otpQuery;
    if (resetToken) {
      let decoded;
      try {
        decoded = jwt.verify(resetToken, process.env.JWT_SECRET + '-temp');
      } catch {
        return res.status(401).json({ message: 'Reset session expired. Request a new OTP.' });
      }
      if (decoded.purpose !== 'password-reset' || decoded.email !== cleanEmail) {
        return res.status(401).json({ message: 'Invalid reset session' });
      }
      if (companyScope?.companyCode && decoded.companyCode !== companyScope.companyCode) {
        return res.status(401).json({ message: 'Invalid company reset session' });
      }
      otpQuery = { email: cleanEmail, verified: true, resetTokenId: decoded.resetTokenId };
    } else {
      otpQuery = { email: cleanEmail, verified: { $ne: true } };
    }

    if (companyScope?.companyCode) {
      otpQuery.companyCode = companyScope.companyCode;
    }

    const otpRecord = await OTP.findOne(otpQuery).sort({ createdAt: -1 });

    if (!otpRecord)
      return res.status(400).json({ message: 'Invalid OTP' });
    if (!resetToken) {
      // Direct OTP reset: same wrong-guess limit as the verify step.
      if ((otpRecord.attempts || 0) >= 5) {
        await OTP.deleteOne({ _id: otpRecord._id });
        return res.status(429).json({ message: 'Too many wrong OTPs. Request a new OTP.' });
      }
      if (otpRecord.otp !== String(otp).trim()) {
        otpRecord.attempts = (otpRecord.attempts || 0) + 1;
        await otpRecord.save();
        return res.status(400).json({ message: 'Invalid OTP' });
      }
    }

    if (otpRecord.expiresAt < new Date())
      return res.status(400).json({ message: 'OTP expired' });

    const account = await findClientPasswordAccount(cleanEmail, companyScope, true);
    let user = account.user;
    let createdClientUser = false;

    if (!user && account.client) {
      user = await createClientUserForPasswordReset(account.client, newPassword, companyScope);
      createdClientUser = true;
    }

    if (!user)
      return res.status(404).json({ message: 'User not found' });

    const isSamePassword = !createdClientUser && user.password
      ? await bcrypt.compare(newPassword, user.password)
      : false;
    if (isSamePassword) {
      return res.status(400).json({ 
        success: false,
        message: "New password cannot be same as old password" 
      });
    }

    if (!createdClientUser) {
      user.password = newPassword;
      user.passwordChangedAt = new Date();
      user.lastPasswordChange = new Date();
      await user.save();
    }

    await OTP.deleteMany(otpRecord.companyCode
      ? { email: cleanEmail, companyCode: otpRecord.companyCode }
      : { email: cleanEmail }
    );
    // Password changed: the next forgot-password starts with all 5 sends again.
    await PasswordResetThrottle.deleteOne({ email: cleanEmail, companyCode: String(otpRecord.companyCode || '').toUpperCase() });

    
    emailService.sendEmail(
      cleanEmail,
      "✅ Password Reset Successful",
      `
        <div style="font-family: Arial; padding:20px;">
          <h2 style="color:#4CAF50;">Password Reset Successful</h2>
          <p>Your password has been successfully reset.</p>
          <p>If you did not make this change, please contact support immediately.</p>
        </div>
      `
    ).catch(console.error);

    res.json({ success: true, message: "Password reset successfully" });

  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Failed to reset password' });
  }
};


exports.verifyEmail = async (req, res) => {
  try {
    const { token } = req.params;
    
    const user = await User.findOne({
      verificationToken: token,
      isVerified: false
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired verification token"
      });
    }

    user.isVerified = true;
    user.verificationToken = undefined;
    await user.save();

    return res.status(200).json({
      success: true,
      message: "Email verified successfully"
    });

  } catch (err) {
    console.error("❌ Verify email error:", err);
    return errorResponse(res, 500, "Server error during email verification");
  }
};


exports.refreshToken = async (req, res) => {
  try {
    const refreshToken =
      req.body?.refreshToken ||
      req.cookies?.refresh_token ||
      req.cookies?.auth_token ||
      req.cookies?.access_token;
    
    if (!refreshToken) {
      return errorResponse(res, 400, "Refresh token is required");
    }

    const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
    if (!refreshSecret) {
      return errorResponse(res, 500, "Authentication service is not configured");
    }

    let decoded;
    try {
      decoded = jwt.verify(refreshToken, refreshSecret);
    } catch (_) {
      decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
    }
    
    const targetUserId = decoded.userId || decoded.id || decoded._id;
    const user = await User.findById(targetUserId);
    if (!user || !user.isActive) {
      return errorResponse(res, 404, "User not found or inactive");
    }

    const newToken = jwt.sign(
      {
        id: user._id.toString(),
        _id: user._id.toString(),
        userId: user._id.toString(),
        email: user.email,
        companyCode: user.companyCode,
        role: user.role?._id || user.role || user.jobRole,
        jobRole: user.jobRole
      },
      process.env.JWT_SECRET,
      { expiresIn: DEFAULT_JWT_EXPIRE }
    );

    const newRefreshToken = jwt.sign(
      { userId: user._id.toString(), id: user._id.toString(), type: "refresh" },
      refreshSecret,
      { expiresIn: "7d" }
    );

    setAuthCookies(res, newToken, newRefreshToken);

    return res.status(200).json({
      success: true,
      token: newToken,
      refreshToken: newRefreshToken,
      expiresIn: DEFAULT_JWT_EXPIRE
    });

  } catch (err) {
    console.error("❌ Refresh token error:", err);
    
    if (err.name === 'JsonWebTokenError') {
      return errorResponse(res, 401, "Invalid refresh token");
    }
    
    if (err.name === 'TokenExpiredError') {
      return errorResponse(res, 401, "Refresh token expired");
    }
    
    return errorResponse(res, 500, "Server error during token refresh");
  }
};


exports.logout = async (req, res) => {
  try {
    const { deviceToken } = req.body || {};
    if (deviceToken) {
      const Device = require('../models/Device');
      await Device.deleteMany({ deviceToken }).catch(err =>
        console.warn('Device removal on logout failed:', err.message)
      );
    }

    if (!usesTabAuth(req)) {
      res.clearCookie('auth_token');
      res.clearCookie('access_token');
      res.clearCookie('refresh_token');
    }

    return res.status(200).json({
      success: true,
      message: "Logged out successfully"
    });

  } catch (err) {
    console.error("❌ Logout error:", err);
    return errorResponse(res, 500, "Server error during logout");
  }
};


exports.getCompanyDetailsByIdentifier = async (req, res) => {
  try {
    const { identifier } = req.params;
    const rawIdentifier = identifier ? String(identifier).trim() : '';
    
    void 0;
    
    
    const cleanIdentifier = identifier.trim().toLowerCase();
    
    
    const company = await Company.findOne({
      $or: [
        
        { companyCode: cleanIdentifier.toUpperCase() },
        
        
        { 
          loginUrl: { 
            $regex: escapeRegExp(cleanIdentifier).replace(/-/g, '.*'), 
            $options: 'i' 
          } 
        },
        
        
        { dbIdentifier: cleanIdentifier },
        
        
        {
          $expr: {
            $regexMatch: {
              input: cleanIdentifier,
              regex: { $concat: ["^company-", "$companyCode", { $literal: "$" }] }
            }
          }
        }
      ]
    }).select('-loginToken -__v');

    if (!company) {
      void 0;
      return res.status(404).json({
        success: false,
        message: 'Company not found',
        identifier: cleanIdentifier
      });
    }

    
    if (!company.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Company account is deactivated',
        companyName: company.companyName
      });
    }

    

    void 0;
    
    res.json({
      success: true,
      company: {
        _id: company._id,
        companyName: company.companyName,
        companyEmail: company.companyEmail,
        companyAddress: company.companyAddress,
        companyPhone: company.companyPhone,
        ownerName: company.ownerName,
        logo: company.logo,
        companyDomain: company.companyDomain,
        companyCode: company.companyCode,
        isActive: company.isActive,
        ...buildCompanyDetails(company),
        subscriptionExpiry: company.subscriptionExpiry,
        loginUrl: company.loginUrl,
        dbIdentifier: company.dbIdentifier,
        createdAt: company.createdAt,
        updatedAt: company.updatedAt
      }
    });

  } catch (error) {
    console.error('🔥 Company details error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};


exports.testAPI = async (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      message: "Auth API is working! 🚀",
      timestamp: new Date().toISOString(),
      endpoints: {
        register: "POST /api/auth/register",
        login: "POST /api/auth/login",
        companyLoginRoute: "POST /api/auth/company/:companyCode/login",
        companyLogin: "POST /api/auth/company-login/:companyCode",
        verifyLoginOTP: "POST /api/auth/verify-login-otp",
        resendLoginOTP: "POST /api/auth/resend-login-otp",
        forgotPassword: "POST /api/auth/forgot-password",
        resetPassword: "POST /api/auth/reset-password",
        verifyEmail: "GET /api/auth/verify-email/:token",
        refreshToken: "POST /api/auth/refresh-token",
        logout: "POST /api/auth/logout",
        getCompanyDetails: "GET /api/auth/company/:identifier",
        test: "GET /api/auth/test",
        superAdmin: {
          login: "POST /api/auth/superadmin/login",
          verifyOTP: "POST /api/auth/superadmin/verify-otp",
          resendOTP: "POST /api/auth/superadmin/resend-otp"
        }
      },
      status: "operational",
      version: "1.0.0"
    });
  } catch (error) {
    console.error("🔥 Test API error:", error);
    return res.status(500).json({
      success: false,
      message: "Test API failed",
      error: error.message
    });
  }
};


const sendExistingTemplateWelcomeEmail = async (email, name, companyName, password, companyCode) => {
  try {
    const loginUrl = getCompanyLoginUrl(companyCode);
    const emailHtml = getWelcomeEmailTemplate(name, companyName, email, password, loginUrl);

    await sendEmail(
      email,
      `Welcome to CIIS NETWORK - Your Account Has Been Created (${companyName})`,
      emailHtml,
      {
        priority: 'high',
        referenceId: `user-welcome-${Date.now()}`,
        notificationType: 'email_notification',
        notificationTargetPath: '/ciisUser/user-dashboard',
        notificationMessage: `Your CIIS account for ${companyName} has been created. Please check your email for login details.`,
        notificationPriority: 'high',
        headers: {
          'X-Email-Type': 'user-welcome',
          'X-Company': companyName,
          'X-Company-Code': companyCode || '',
          'X-User-Email': email
        }
      }
    );
  } catch (err) {
    console.error("Failed to send welcome email:", err);
  }
};

const sendWelcomeEmail = async (email, name, companyName) => {
  try {
    await sendEmail(
      email,
      `🎉 Welcome to ${companyName}!`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #4CAF50;">Welcome to ${companyName}, ${name}!</h2>
          <p>Your account has been successfully created.</p>
          <p>You can now login to your account using your credentials.</p>
          <div style="background-color: #f5f5f5; padding: 15px; border-radius: 5px; margin: 20px 0;">
            <p><strong>Next Steps:</strong></p>
            <ul>
              <li>Complete your profile</li>
              <li>Set up two-factor authentication (recommended)</li>
              <li>Explore the dashboard</li>
            </ul>
          </div>
          <p>If you have any questions, please contact your administrator.</p>
        </div>
      `
    );
  } catch (err) {
    console.error("Failed to send welcome email:", err);
  }
};


const blacklistToken = async (token, expiry) => {
  
  
  void 0;
};

exports.isValidLoginOTP = isValidLoginOTP;
exports.isSuperAdminUser = isSuperAdminUser;


const Leave = require('../models/Leave');
const User = require('../../models/User');
const Company = require('../../models/Company');
const PagePermission = require('../../models/PagePermission');
const LeavePolicy = require('../../models/LeavePolicy');
const nodemailer = require('nodemailer');
const mongoose = require('mongoose');


const { 
  sendLeaveAppliedEmail, 
  sendLeaveStatusEmail
} = require('../../utils/sendEmail');


const { emitLeaveEvents } = require('../socket/handlers/leaveHandlers');
const {notifyPageUsers, notifyDirectUsers} = require('../utils/systemNotificationService');
const { getPaginationOptions, buildPaginationMeta } = require('../../utils/pagination');
const { cleanRecurringTasksForAbsentUserRange } = require('../cron/recurringTasks');
const { userBranchCondition } = require('../../utils/branchScope');

const APPROVAL_ROLES = ['manager', 'hr', 'owner'];

const normalizeRoleValue = (value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[\s_-]+/g, '');

const getApprovalRoleForUser = (user = {}) => {
  const companyRole = normalizeRoleValue(user.companyRole);
  const role = normalizeRoleValue(user.role);
  const jobRole = normalizeRoleValue(user.jobRole);
  const roles = [companyRole, role, jobRole];

  if (companyRole === 'owner' || role === 'companyowner' || jobRole === 'companyowner') {
    return 'owner';
  }

  if (roles.includes('hr') || roles.includes('humanresources')) {
    return 'hr';
  }

  if (roles.includes('manager')) {
    return 'manager';
  }

  return null;
};

const isLeavePolicyAdmin = (user = {}) => {
  const roles = [user.companyRole, user.role, user.jobRole].map(normalizeRoleValue);
  return roles.some(role => ['owner', 'admin', 'hr', 'superadmin', 'companyowner'].includes(role));
};

const calculateFinalLeaveStatus = (approvals) => {
  const normalizedApprovals = Leave.normalizeApprovals(approvals);
  const statuses = APPROVAL_ROLES.map((role) => normalizedApprovals[role].status);

  if (statuses.includes('Rejected')) return 'Rejected';
  if (statuses.every((status) => status === 'Approved')) return 'Approved';
  return 'Pending';
};

const isTerminalLeaveStatus = (status) => ['Approved', 'Rejected'].includes(status);

const formatLeaveWithApprovals = (leave) => Leave.withApprovalDefaults(leave);

const getLeavePeriodEndInIst = (endDate) => {
  if (!endDate) return null;
  const d = new Date(endDate);
  if (isNaN(d.getTime())) return null;
  const istDateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
  return new Date(`${istDateStr}T23:59:59.999+05:30`);
};

const autoRejectExpiredLeaves = async (scopeFilter = {}) => {
  try {
    const now = new Date();
    // Only leaves whose endDate has passed can be expired (the IST period end is never before
    // endDate), so skip loading every other pending leave on these list requests.
    const query = {
      status: 'Pending',
      endDate: { $lt: now },
      ...scopeFilter
    };

    const pendingLeaves = await Leave.find(query);
    if (!pendingLeaves || pendingLeaves.length === 0) return 0;

    let rejectedCount = 0;
    for (const leave of pendingLeaves) {
      const periodEnd = getLeavePeriodEndInIst(leave.endDate);
      if (periodEnd && now > periodEnd) {
        const oldStatus = leave.status;
        leave.status = 'Rejected';
        const autoRejectNote = 'Auto rejected: Leave period ended without approval';
        leave.remarks = leave.remarks
          ? `${leave.remarks} (${autoRejectNote})`
          : autoRejectNote;

        if (Array.isArray(leave.approvalSteps)) {
          leave.approvalSteps.forEach(step => {
            if (!step.status || step.status === 'Pending') {
              step.status = 'Rejected';
              step.remarks = 'Auto rejected: Period ended without approval';
              step.actionedAt = now;
            }
          });
        }

        if (leave.approvals && typeof leave.approvals === 'object') {
          ['manager', 'hr', 'owner'].forEach(role => {
            if (leave.approvals[role] && (!leave.approvals[role].status || leave.approvals[role].status === 'Pending')) {
              leave.approvals[role].status = 'Rejected';
              leave.approvals[role].remarks = autoRejectNote;
              leave.approvals[role].actionedAt = now;
            }
          });
        }

        leave.history = leave.history || [];
        leave.history.push({
          action: 'rejected',
          from: oldStatus,
          to: 'Rejected',
          by: leave.user?._id || leave.user,
          role: 'System',
          remarks: autoRejectNote,
          previousLeaveType: leave.type,
          newLeaveType: leave.type,
          previousPayType: leave.payType,
          newPayType: leave.payType,
          at: now
        });

        await leave.save();
        rejectedCount += 1;

        try {
          const userId = leave.user?._id || leave.user;
          await notifyDirectUsers({
            userIds: [userId],
            targetPath: '/ciisUser/my-leaves',
            type: 'leave_status_changed',
            title: 'Leave Auto Rejected',
            message: `Your ${leave.type || 'leave'} request (${leave.days || 1} day(s)) was auto-rejected as the leave period ended without approval.`,
            actor: userId,
            company: leave.companyCode || leave.user?.company,
            data: {
              leaveId: leave._id,
              userId,
              status: 'Rejected',
              reason: 'Period ended without approval'
            },
            priority: 'medium'
          });
        } catch (_) {}

        try {
          if (global.io && emitLeaveEvents?.leaveStatusChanged) {
            emitLeaveEvents.leaveStatusChanged(global.io, {
              leave: leave.toObject ? leave.toObject() : leave,
              oldStatus,
              newStatus: 'Rejected',
              updatedBy: { name: 'System', role: 'System' }
            });
          }
        } catch (_) {}
      }
    }

    return rejectedCount;
  } catch (err) {
    console.error('Error in autoRejectExpiredLeaves:', err);
    return 0;
  }
};


const normalizeId = (value) => {
  if (!value) return '';
  if (value._id && value._id !== value) return normalizeId(value._id);
  if (typeof value.toString === 'function') return value.toString();
  return String(value);
};

const getUserCompanyId = (user = {}) => {
  const company = user.company;
  return company?._id || company || user.companyId || null;
};

const getUserCompanyCode = (user = {}) => {
  return String(user.companyCode || user.company?.companyCode || '').trim();
};

const normalizePolicyValue = (value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[\s_-]+/g, '');

const inclusiveDays = (start, end) => {
  const from = new Date(start);
  const to = new Date(end);
  from.setHours(0, 0, 0, 0);
  to.setHours(0, 0, 0, 0);
  if (from > to) return 0;
  return Math.floor((to - from) / 86400000) + 1;
};

const overlapDays = (startA, endA, startB, endB) => {
  const start = new Date(Math.max(new Date(startA).getTime(), new Date(startB).getTime()));
  const end = new Date(Math.min(new Date(endA).getTime(), new Date(endB).getTime()));
  return inclusiveDays(start, end);
};

const findApplicableLeavePolicy = async ({ companyId, user, leaveType }) => {
  const policies = await LeavePolicy.find({
    company: companyId,
    status: 'Active',
    leaveType: { $regex: new RegExp(`^${String(leaveType).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
  })
    .populate('department', 'name')
    .populate('departments', 'name')
    .populate('jobRoles', 'name')
    .sort({ sortOrder: 1, createdAt: 1 })
    .lean();

  if (!policies.length) return null;

  const userDepartment = normalizePolicyValue(user.department?._id || user.department);
  const userDepartmentName = normalizePolicyValue(user.department?.name || user.departmentName || user.department);
  const userJobRole = normalizePolicyValue(user.jobRole?._id || user.jobRole);
  const userJobRoleName = normalizePolicyValue(user.jobRole?.name || user.jobRoleName || user.jobRole);
  const useAdminFallback = isLeavePolicyAdmin(user) && !userDepartment && !userDepartmentName && !userJobRole && !userJobRoleName;

  if (useAdminFallback) return policies[0] || null;

  const exactMatch = policies.find(policy => {
    const policyDepts = [
      normalizePolicyValue(policy.department?._id || policy.department),
      normalizePolicyValue(policy.department?.name || policy.department),
      ...(policy.departments || []).flatMap(dept => [
        normalizePolicyValue(dept?._id || dept),
        normalizePolicyValue(dept?.name || dept)
      ])
    ].filter(Boolean);
    const departmentMatches = [userDepartment, userDepartmentName]
      .filter(Boolean)
      .some(value => policyDepts.includes(value));

    const roleValues = [
      ...(policy.jobRoles || []).flatMap(role => [
        normalizePolicyValue(role?._id || role),
        normalizePolicyValue(role?.name || role)
      ]),
      ...(policy.jobRoleNames || []).map(normalizePolicyValue)
    ].filter(Boolean);
    const roleMatches = [userJobRole, userJobRoleName].filter(Boolean).some(value => roleValues.includes(value));
    return departmentMatches && roleMatches;
  });

  if (exactMatch) return exactMatch;

  // Fallback to department match or company-wide active policy for this leaveType (e.g. Management dept, LV-03)
  const deptOnlyMatch = policies.find(policy => {
    const policyDepts = [
      normalizePolicyValue(policy.department?._id || policy.department),
      normalizePolicyValue(policy.department?.name || policy.department),
      ...(policy.departments || []).flatMap(dept => [
        normalizePolicyValue(dept?._id || dept),
        normalizePolicyValue(dept?.name || dept)
      ])
    ].filter(Boolean);
    return [userDepartment, userDepartmentName].filter(Boolean).some(value => policyDepts.includes(value));
  });

  return deptOnlyMatch || policies[0] || null;
};

const validateLeaveAgainstPolicy = async ({ policy, user, start, end, excludeLeaveId = null }) => {
  const isOnProbation = normalizePolicyValue(user.employeeType).includes('probation');
  if (isOnProbation && policy.probationApplicable !== 'Yes') {
    return 'This leave policy is not available during probation.';
  }

  const years = [];
  for (let year = start.getFullYear(); year <= end.getFullYear(); year += 1) years.push(year);

  for (const year of years) {
    const yearStart = new Date(year, 0, 1);
    const yearEnd = new Date(year, 11, 31, 23, 59, 59, 999);
    const requestedDays = overlapDays(start, end, yearStart, yearEnd);
    const existing = await Leave.find({
      ...(excludeLeaveId ? { _id: { $ne: excludeLeaveId } } : {}),
      user: user._id,
      type: { $regex: new RegExp(`^${String(policy.leaveType).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      status: { $in: ['Pending', 'Approved'] },
      startDate: { $lte: yearEnd },
      endDate: { $gte: yearStart }
    }).select('startDate endDate days').lean();
    const usedDays = existing.reduce((sum, leave) => sum + overlapDays(leave.startDate, leave.endDate, yearStart, yearEnd), 0);

    let carryForwardDays = 0;
    if (policy.carryForward === 'Yes') {
      const previousStart = new Date(year - 1, 0, 1);
      const previousEnd = new Date(year - 1, 11, 31, 23, 59, 59, 999);
      const previousLeaves = await Leave.find({
        user: user._id,
        type: { $regex: new RegExp(`^${String(policy.leaveType).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        status: 'Approved',
        startDate: { $lte: previousEnd },
        endDate: { $gte: previousStart }
      }).select('startDate endDate').lean();
      const previousUsed = previousLeaves.reduce((sum, leave) => sum + overlapDays(leave.startDate, leave.endDate, previousStart, previousEnd), 0);
      carryForwardDays = Math.min(
        Math.max(Number(policy.entitledDays || 0) - previousUsed, 0),
        Number(policy.maxCarryForwardDays || 0)
      );
    }

    const available = Number(policy.entitledDays || 0) + carryForwardDays;
    if (usedDays + requestedDays > available) {
      return `Annual ${policy.leaveType} limit exceeded. ${Math.max(available - usedDays, 0)} day(s) remaining.`;
    }
  }

  if (Number(policy.monthlyAllowed || 0) > 0) {
    const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
    const finalMonth = new Date(end.getFullYear(), end.getMonth(), 1);
    while (cursor <= finalMonth) {
      const monthStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
      const monthEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0, 23, 59, 59, 999);
      const requestedDays = overlapDays(start, end, monthStart, monthEnd);
      const monthLeaves = await Leave.find({
        ...(excludeLeaveId ? { _id: { $ne: excludeLeaveId } } : {}),
        user: user._id,
        type: { $regex: new RegExp(`^${String(policy.leaveType).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        status: { $in: ['Pending', 'Approved'] },
        startDate: { $lte: monthEnd },
        endDate: { $gte: monthStart }
      }).select('startDate endDate').lean();
      const usedDays = monthLeaves.reduce((sum, leave) => sum + overlapDays(leave.startDate, leave.endDate, monthStart, monthEnd), 0);
      if (usedDays + requestedDays > Number(policy.monthlyAllowed)) {
        return `Monthly ${policy.leaveType} limit exceeded. ${Math.max(Number(policy.monthlyAllowed) - usedDays, 0)} day(s) remaining this month.`;
      }
      cursor.setMonth(cursor.getMonth() + 1);
    }
  }

  return null;
};

const EMP_LEAVES_PATH = '/ciisUser/emp-leaves';

const getEmpLeavesPagePermission = async (companyId) => {
  if (!companyId || !mongoose.isValidObjectId(companyId)) return null;
  return PagePermission.findOne({ company: companyId, path: EMP_LEAVES_PATH }).lean();
};

// Branch/department scope chosen for an approver in Page Management (accessType
// 'approve'). An empty list (or "all") means every branch / department.
const getApproverScope = (pagePermission, approverId) => {
  const id = normalizeId(approverId);
  const scopes = (pagePermission?.userAccessScopes || []).filter(scope =>
    String(scope?.accessType || '').toLowerCase() === 'approve' && normalizeId(scope?.user) === id
  );
  if (!scopes.length) return { branchIds: [], departmentIds: [] };

  const collect = (field) => {
    const isAll = scopes.some(scope =>
      !(scope[field] || []).length ||
      (scope[field] || []).some(value => String(value).toLowerCase() === 'all')
    );
    if (isAll) return [];
    return [...new Set(scopes.flatMap(scope => (scope[field] || []).map(normalizeId).filter(Boolean)))];
  };

  return { branchIds: collect('branchIds'), departmentIds: collect('departmentIds') };
};

// Does the approver's scope cover this leave applicant's branch and department?
const approverCoversApplicant = (pagePermission, approverId, applicant = {}) => {
  const scope = getApproverScope(pagePermission, approverId);
  if (scope.branchIds.length) {
    const branchId = normalizeId(applicant?.branch?._id || applicant?.branch || applicant?.branchId);
    if (!branchId || !scope.branchIds.includes(branchId)) return false;
  }
  if (scope.departmentIds.length) {
    const departmentId = normalizeId(applicant?.department?._id || applicant?.department || applicant?.departmentId);
    if (!departmentId || !scope.departmentIds.includes(departmentId)) return false;
  }
  return true;
};

// Approver ids from Page Management whose scope covers the applicant (applicant excluded).
const getScopedApproverIds = (pagePermission, applicant = {}) => {
  const applicantId = normalizeId(applicant?._id || applicant?.id);
  const ids = [...new Set((pagePermission?.approvers || []).map(item => normalizeId(item.user)).filter(Boolean))]
    .filter(id => mongoose.isValidObjectId(id));
  return ids.filter(id => id !== applicantId && approverCoversApplicant(pagePermission, id, applicant));
};

// Steps to show for a leave: steps already actioned are kept as history; pending
// steps are kept only for approvers whose current scope covers the applicant, and
// in-scope approvers added later get a pending step while the leave is pending.
// Ids of added approvers go into `missingApproverIds` so the caller can load names.
const applyApproverScopeToSteps = (leave, applicant, pagePermission, missingApproverIds = new Set()) => {
  const steps = Array.isArray(leave?.approvalSteps) ? leave.approvalSteps : [];
  const scopedIds = getScopedApproverIds(pagePermission, applicant);
  const scopedSet = new Set(scopedIds);

  const kept = steps.filter(step => {
    if ((step?.status || 'Pending') !== 'Pending') return true;
    return scopedSet.has(normalizeId(step?.user));
  });

  if (leave?.status === 'Pending') {
    const present = new Set(kept.map(step => normalizeId(step?.user)));
    scopedIds.forEach(id => {
      if (present.has(id)) return;
      missingApproverIds.add(id);
      kept.push({ user: id, status: 'Pending', remarks: '', actionedAt: null });
    });
  }

  return kept;
};

const getLeaveApprovalStepsForCompany = async (companyId, applicant = {}) => {
  const pagePermission = await getEmpLeavesPagePermission(companyId);
  if (!pagePermission) return [];

  return getScopedApproverIds(pagePermission, applicant).map(id => ({
    user: id,
    status: 'Pending',
    remarks: '',
    actionedAt: null
  }));
};

const getEmployeeLeavesPageAccess = async (companyId, userId) => {
  if (!companyId || !mongoose.isValidObjectId(companyId) || !userId) {
    return {
      hasConfig: false,
      isApprover: false,
      isDeleteUser: false,
      hasPageAccess: false
    };
  }

  const pagePermission = await PagePermission.findOne({
    company: companyId,
    path: '/ciisUser/emp-leaves'
  }).lean();

  const currentUserId = normalizeId(userId);
  const approverIds = (pagePermission?.approvers || [])
    .map(item => normalizeId(item.user))
    .filter(Boolean);
  const deleteUserIds = (pagePermission?.deleteUsers || [])
    .map(item => normalizeId(item.user))
    .filter(Boolean);
  const isApprover = approverIds.includes(currentUserId);
  const isDeleteUser = deleteUserIds.includes(currentUserId);

  return {
    hasConfig: Boolean(pagePermission),
    isApprover,
    isDeleteUser,
    hasPageAccess: isApprover || isDeleteUser
  };
};

// Users of this company whose leaves the viewer may see: owner/admin every branch, anyone
// else only the branches assigned to them (utils/branchScope). `branchId` narrows it further.
const getBranchScopedCompanyUserIds = async (companyId, branchId, viewer = null) => {
  const branchCondition = viewer ? userBranchCondition(viewer, branchId) : (
    branchId && mongoose.isValidObjectId(branchId)
      ? { $or: [{ branch: branchId }, { branchId }, { assignedBranches: branchId }] }
      : {}
  );
  const companyUsers = await User.find({
    $and: [
      { $or: [{ company: companyId }, { companyId }] },
      branchCondition,
    ]
  }).select('_id');

  return companyUsers.map(user => user._id);
};

exports.applyLeave = async (req, res) => {
  try {
    const { type, reason, startDate, endDate } = req.body;

    if (!type?.trim() || !reason?.trim() || !startDate || !endDate) {
      return res.status(400).json({ error: 'All fields are required.' });
    }

    if (reason.trim().length < 20) {
      return res.status(400).json({
        error: 'Please enter at least 20 characters.'
      });
    }

    if (reason.trim().length > 500) {
      return res.status(400).json({
        error: 'Reason must not exceed 500 characters.'
      });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (start > end) {
      return res.status(400).json({ error: 'Start date cannot be after end date.' });
    }

    if (start < today) {
      return res.status(400).json({ error: 'Start date cannot be in the past.' });
    }

    const days = Math.floor((end - start) / (1000 * 60 * 60 * 24)) + 1;

    
    const existingLeaves = await Leave.find({
      user: req.user._id,
      status: { $in: ['Pending', 'Approved'] },
      $or: [
        { startDate: { $lte: end }, endDate: { $gte: start } }
      ]
    });

    if (existingLeaves.length > 0) {
      return res.status(400).json({ 
        error: 'You already have a leave application for this period.' 
      });
    }

    
    
    const user = await User.findById(req.user._id)
      .select('name email department jobRole role companyRole employeeId phone company companyCode employeeType dateOfJoining branch')
      .populate('company', 'companyName companyCode isActive')
      .lean();

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'User account was not found. Please login again.'
      });
    }

    let userCompanyId = getUserCompanyId(user) || getUserCompanyId(req.user);
    let userCompanyCode = getUserCompanyCode(user) || getUserCompanyCode(req.user);

    if (!userCompanyId) {
      const company = await Company.findOne({ companyCode: userCompanyCode }).select('_id').lean();
      userCompanyId = company?._id || null;
    }

    if (!userCompanyCode && userCompanyId) {
      const company = await Company.findById(userCompanyId).select('companyCode').lean();
      userCompanyCode = company?.companyCode || '';
    }

    if (!userCompanyId || !userCompanyCode) {
      return res.status(400).json({
        success: false,
        message: 'Company is not configured for this user. Please contact administrator.'
      });
    }

    const companyHasPolicies = await LeavePolicy.exists({ company: userCompanyId, status: 'Active' });
    const leavePolicy = await findApplicableLeavePolicy({
      companyId: userCompanyId,
      user,
      leaveType: type.trim()
    });

    if (companyHasPolicies && !leavePolicy) {
      return res.status(400).json({
        success: false,
        message: `No active ${type.trim()} policy is assigned to your department and job role.`
      });
    }

    if (leavePolicy) {
      const policyError = await validateLeaveAgainstPolicy({ policy: leavePolicy, user, start, end });
      if (policyError) {
        return res.status(400).json({ success: false, message: policyError });
      }
    }

    const approvalSteps = await getLeaveApprovalStepsForCompany(userCompanyId, user);

    
    const leave = new Leave({
      user: req.user._id,
      type: type.trim(),
      leavePolicy: leavePolicy?._id || null,
      payType: leavePolicy?.payType || (type.trim().toLowerCase() === 'unpaid' ? 'Unpaid' : 'Paid'),
      policySnapshot: leavePolicy ? {
        policyName: leavePolicy.policyName,
        payType: leavePolicy.payType,
        entitledDays: leavePolicy.entitledDays,
        monthlyAllowed: leavePolicy.monthlyAllowed,
        carryForward: leavePolicy.carryForward,
        maxCarryForwardDays: leavePolicy.maxCarryForwardDays,
        encashmentAllowed: leavePolicy.encashmentAllowed,
        probationApplicable: leavePolicy.probationApplicable
      } : undefined,
      reason: reason.trim(),
      startDate: start,
      endDate: end,
      days,
      status: 'Pending',
      approvals: Leave.defaultApprovals(),
      approvedBy: null,
      approvalSteps,
      approvalMode: 'single',
      remarks: '',
      companyCode: userCompanyCode,
      history: [
        {
          action: 'applied',
          by: req.user._id,
          role: req.user.jobRole || 'user',
          remarks: '',
          at: new Date()
        }
      ]
    });

    await leave.save();

    const userInfo = {
      ...user,
      company: userCompanyId,
      companyId: userCompanyId
    };

    
    const populatedLeave = await Leave.findById(leave._id)
      .populate('user', 'name email jobRole jobRoleName department departmentName branch branchName')
      .populate('approvalSteps.user', 'name email jobRole companyRole')
      .populate('history.by', 'name email');

    
    try {
      await sendLeaveAppliedEmail(
        userInfo.email,
        userInfo.name,
        leave._id.toString(),
        type,
        startDate,
        endDate,
        days
      );
      void 0;
    } catch (emailError) {
      console.error('❌ Failed to send application email:', emailError.message);
    }

    
    try {
      const approverIds = approvalSteps.map(step => step.user);
      if (approverIds.length > 0) {
        await notifyDirectUsers({
          userIds: approverIds,
          targetPath: '/ciisUser/emp-leaves',
          type: 'leave_applied',
          title: 'New Leave Approval Pending',
          message: `${userInfo.name} applied for ${type} leave`,
          actor: userInfo._id,
          company: userInfo.company || userInfo.companyId,
          data: {
            leaveId: leave._id,
            userId: userInfo._id,
            userName: userInfo.name,
            leaveType: type,
            startDate,
            endDate,
            days,
            reason
          },
          priority: 'high'
        });
      } else {
        await notifyPageUsers({
          companyId: userInfo.company || userInfo.companyId,
          targetPath: '/ciisUser/emp-leaves',
          excludeUserIds: [userInfo._id],
          type: 'leave_applied',
          title: 'New Leave Application',
          message: `${userInfo.name} applied for ${type} leave`,
          actor: userInfo._id,
          data: {
            leaveId: leave._id,
            userId: userInfo._id,
            userName: userInfo.name,
            leaveType: type,
            startDate,
            endDate,
            days,
            reason
          },
          priority: 'high'
        });
      }

      void 0;
    } catch (notifError) {
      console.error('❌ Failed to send notification to owners:', notifError.message);
    }

    
    try {
      if (global.io) {
        emitLeaveEvents.newLeaveApplied(global.io, {
          companyId: userInfo.company || userInfo.companyId,
          leave: populatedLeave.toObject ? populatedLeave.toObject() : populatedLeave
        });
        void 0;
      }
    } catch (socketError) {
      console.error('❌ Failed to emit socket event:', socketError.message);
    }

    res.status(201).json({ 
      success: true,
      message: 'Leave applied successfully.', 
      leave: formatLeaveWithApprovals(populatedLeave),
      userInfo: {
        id: userInfo._id,
        name: userInfo.name,
        email: userInfo.email,
        department: userInfo.department,
        jobRole: userInfo.jobRole,
        employeeId: userInfo.employeeId,
        phone: userInfo.phone
      }
    });

  } catch (err) {
    console.error("❌ Error in applyLeave controller:", err);
    res.status(500).json({ 
      success: false,
      message: err.message || 'Server error while applying leave',
      error: 'Server error',
      details: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
};


exports.getUserLeaves = async (req, res) => {
  void 0;

  try {
    const userId = req.user._id;
    await autoRejectExpiredLeaves({ user: userId });
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 50, maxLimit: 100 });
    const filter = { user: userId };

    const [leaves, total] = await Promise.all([
      Leave.find(filter)
      .populate('user', 'name email jobRole jobRoleName department departmentName branch branchName')
      .populate('approvedBy', 'name email jobRole companyRole')
      .populate('approvalSteps.user', 'name email jobRole companyRole')
      .populate('history.by', 'name email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
      Leave.countDocuments(filter)
    ]);

    res.status(200).json({
      success: true,
      leaves: leaves.map(formatLeaveWithApprovals),
      total,
      count: leaves.length,
      pagination: buildPaginationMeta({ page, limit, total })
    });

  } catch (err) {
    console.error("❌ Error in getUserLeaves controller:", err.message);
    res.status(500).json({ 
      success: false,
      error: 'Server error' 
    });
  }
};


exports.getAllLeaves = async (req, res) => {
  try {
    void 0;

    const userCompanyId = req.user.company || req.user.companyId;
    if (userCompanyId) {
      await autoRejectExpiredLeaves(req.user.companyCode ? { companyCode: req.user.companyCode } : {});
    }

    const { 
      date, 
      status, 
      type, 
      department, 
      search, 
      userId,
      month,
      year,
      page = 1, 
      limit = 50 
    } = req.query;

    
    const filter = {};
    
    if (!userCompanyId) {
      return res.status(400).json({
        success: false,
        error: 'User does not belong to any company'
      });
    }

    void 0;

    
    const requestedBranchId = req.query.branch || req.query.branchId;
    const companyUserIds = await getBranchScopedCompanyUserIds(userCompanyId, requestedBranchId, req.user);
    const pageAccess = await getEmployeeLeavesPageAccess(userCompanyId, req.user._id);
    
    void 0;

    if (companyUserIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          leaves: [],
          pagination: {
            total: 0,
            page: 1,
            limit: parseInt(limit),
            pages: 0
          },
          filters: {
            date,
            status,
            type,
            department,
            search
          },
          company: userCompanyId
        }
      });
    }

    
    filter.user = { $in: companyUserIds };

    if (userId) {
      if (!mongoose.Types.ObjectId.isValid(userId) || !companyUserIds.some(id => String(id) === String(userId))) {
        return res.status(403).json({ success: false, error: 'Employee is not available in your company scope' });
      }
      filter.user = userId;
    }

    if (month !== undefined && year !== undefined) {
      const queryMonth = Number(month);
      const queryYear = Number(year);
      if (!Number.isInteger(queryMonth) || queryMonth < 0 || queryMonth > 11 ||
          !Number.isInteger(queryYear) || queryYear < 2000 || queryYear > 2100) {
        return res.status(400).json({ success: false, error: 'Month must be 0-11 and year must be valid' });
      }
      const monthStart = new Date(queryYear, queryMonth, 1);
      const monthEnd = new Date(queryYear, queryMonth + 1, 0, 23, 59, 59, 999);
      filter.startDate = { $lte: monthEnd };
      filter.endDate = { $gte: monthStart };
    }

    
    if (date) {
      const selectedDate = new Date(date);
      const startOfDay = new Date(selectedDate.setHours(0, 0, 0, 0));
      const endOfDay = new Date(selectedDate.setHours(23, 59, 59, 999));
      
      filter.$or = [
        {
          startDate: { $lte: endOfDay },
          endDate: { $gte: startOfDay }
        }
      ];
    }

    
    if (status && status !== 'All') {
      filter.status = status;
    }

    
    if (type && type !== 'all') {
      filter.type = type;
    }

    
    if (department && !pageAccess.hasPageAccess) {
      const departmentUsers = await User.find({ 
        _id: { $in: companyUserIds },
        department: department 
      }).select('_id');
      
      const departmentUserIds = departmentUsers.map(user => user._id);
      
      if (departmentUserIds.length > 0) {
        filter.user = { $in: departmentUserIds };
        void 0;
      } else {
        return res.status(200).json({
          success: true,
          data: {
            leaves: [],
            pagination: {
              total: 0,
              page: 1,
              limit: parseInt(limit),
              pages: 0
            },
            filters: {
              date,
              status,
              type,
              department,
              search
            },
            company: userCompanyId
          }
        });
      }
    }

    
    if (search) {
      const userFilter = {
        _id: { $in: companyUserIds },
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { email: { $regex: search, $options: 'i' } },
          { department: { $regex: search, $options: 'i' } },
          { employeeId: { $regex: search, $options: 'i' } }
        ]
      };

      const users = await User.find(userFilter).select('_id');
      const userIds = users.map(user => user._id);
      
      if (userIds.length > 0) {
        filter.user = { $in: userIds };
        void 0;
      } else {
        filter.$or = [
          { user: { $in: companyUserIds } },
          { reason: { $regex: search, $options: 'i' } }
        ];
      }
    }

    
    const skip = (page - 1) * limit;
    const total = await Leave.countDocuments(filter);

    
    const leaves = await Leave.find(filter)
      .populate({
        path: 'user',
        select: 'name email department phone employeeType jobRole employeeId',
        match: { _id: { $in: companyUserIds } },
        populate: {
          path: 'department',
          select: 'name'
        },
        transform: (doc) => {

          if (!doc) return null;
          return {
            id: doc._id || doc.id,
            _id: doc._id || doc.id,
            name: doc.name,
            email: doc.email,
            department: doc.department?.name || doc.department,
            phone: doc.phone,
            employeeType: doc.employeeType,
            jobRole: doc.jobRole,
            employeeId: doc.employeeId
          };
        }
      })
      .populate({
        path: 'approvedBy',
        select: 'name email',
        // Approver ke naam ko viewer ke branch scope se filter nahi karna:
        // approver kisi bhi branch ka ho sakta hai.
        transform: (doc) => {
          if (!doc) return null;
          return {
            id: doc._id || doc.id,
            name: doc.name,
            email: doc.email
          };
        }
      })
      .populate({
        path: 'approvalSteps.user',
        select: 'name email jobRole companyRole',
        // Page Management me select kiye gaye approvers sab branches se ho sakte hain,
        // isliye yahan branch-scoped match nahi lagana (warna naam "User" dikhta hai).
        transform: (doc) => {
          if (!doc) return null;
          return {
            id: doc._id || doc.id,
            _id: doc._id || doc.id,
            name: doc.name,
            email: doc.email,
            jobRole: doc.jobRole,
            companyRole: doc.companyRole
          };
        }
      })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    
    const validLeaves = leaves.filter(leave => leave.user !== null && leave.user !== undefined);

    // Approval Status me sirf wahi approvers dikhen jinke Page Management scope
    // (branch/department) me leave applicant aata hai.
    const leavesPagePermission = await getEmpLeavesPagePermission(userCompanyId);
    if (leavesPagePermission) {
      const applicantIds = [...new Set(validLeaves.map(leave => normalizeId(leave.user?._id || leave.user)).filter(Boolean))];
      const applicants = await User.find({ _id: { $in: applicantIds } }).select('branch department').lean();
      const applicantMap = new Map(applicants.map(applicant => [normalizeId(applicant._id), applicant]));

      const missingApproverIds = new Set();
      validLeaves.forEach(leave => {
        const applicant = applicantMap.get(normalizeId(leave.user?._id || leave.user)) || { _id: leave.user?._id };
        leave.approvalSteps = applyApproverScopeToSteps(leave, applicant, leavesPagePermission, missingApproverIds);
      });

      if (missingApproverIds.size) {
        const approverDocs = await User.find({ _id: { $in: [...missingApproverIds] } })
          .select('name email jobRole companyRole').lean();
        const approverMap = new Map(approverDocs.map(doc => [normalizeId(doc._id), {
          id: doc._id, _id: doc._id, name: doc.name, email: doc.email, jobRole: doc.jobRole, companyRole: doc.companyRole
        }]));
        validLeaves.forEach(leave => {
          leave.approvalSteps = leave.approvalSteps.map(step =>
            typeof step.user === 'string' ? { ...step, user: approverMap.get(step.user) || step.user } : step
          );
        });
      }
    }

    
    const formattedLeaves = validLeaves.map(leave => ({
      _id: leave._id,
      user: leave.user || {
        id: leave.user?._id || leave.user,
        name: 'Unknown User',
        email: 'N/A',
        department: 'N/A'
      },
      type: leave.type,
      payType: leave.payType,
      leavePolicy: leave.leavePolicy,
      policySnapshot: leave.policySnapshot,
      reason: leave.reason,
      startDate: leave.startDate,
      endDate: leave.endDate,
      days: leave.days || 0,
      status: leave.status || 'Pending',
      approvals: Leave.normalizeApprovals(leave.approvals),
      remarks: leave.remarks || '',
      approvedBy: leave.approvedBy,
      approvalSteps: leave.approvalSteps || [],
      approvalMode: leave.approvalMode || 'single',
      history: leave.history || [],
      createdAt: leave.createdAt,
      updatedAt: leave.updatedAt,
      company: userCompanyId
    }));

    void 0;

    res.status(200).json({
      success: true,
      data: {
        leaves: formattedLeaves,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit)
        },
        filters: {
          date,
          status,
          type,
          department,
          search
        },
        company: userCompanyId,
        companyName: req.user.companyName || 'Your Company',
        userInfo: {
          id: req.user._id,
          name: req.user.name,
          role: req.user.jobRole || req.user.role,
          department: req.user.department,
          pageAccess
        }
      }
    });

  } catch (error) {
    console.error('❌ Error in getAllLeaves:', error);
    res.status(500).json({
      success: false,
      error: 'Server error while fetching leaves',
      details: error.message
    });
  }
};




exports.updateLeaveApproval = async (req, res) => {
  try {
    const { leaveId } = req.params;
    const { decision, remarks = '' } = req.body;
    const currentUser = req.user;
    const approvalRole = getApprovalRoleForUser(currentUser);

    if (!approvalRole) {
      return res.status(403).json({
        success: false,
        error: 'Only Manager, HR, or Company Owner can approve or reject leave requests.'
      });
    }

    if (!['Approved', 'Rejected'].includes(decision)) {
      return res.status(400).json({
        success: false,
        error: 'Decision must be Approved or Rejected.'
      });
    }

    const leave = await Leave.findById(leaveId).populate('user', 'name email phone company companyId');

    if (!leave) {
      return res.status(404).json({
        success: false,
        error: 'Leave not found'
      });
    }

    const userCompanyId = currentUser.company?._id?.toString?.() || currentUser.company?.toString?.() || currentUser.companyId?.toString?.();
    const leaveCompanyId = leave.user?.company?._id?.toString?.() || leave.user?.company?.toString?.() || leave.user?.companyId?.toString?.();

    if (userCompanyId && leaveCompanyId && userCompanyId !== leaveCompanyId) {
      return res.status(403).json({
        success: false,
        error: 'You can only update leaves from your own company'
      });
    }

    if (normalizeId(leave.user?._id || leave.user) === normalizeId(currentUser._id)) {
      return res.status(403).json({
        success: false,
        error: 'You cannot approve or reject your own leave request.'
      });
    }

    if (isTerminalLeaveStatus(leave.status)) {
      return res.status(409).json({
        success: false,
        error: `This leave has already been ${leave.status.toLowerCase()}.`
      });
    }

    leave.approvals = Leave.normalizeApprovals(leave.approvals);

    const existingDecisions = APPROVAL_ROLES.map((role) => leave.approvals[role]);
    const isLegacyTerminalLeave = ['Approved', 'Rejected'].includes(leave.status) &&
      existingDecisions.every((approval) => approval.status === 'Pending' && !approval.actedAt);

    if (isLegacyTerminalLeave) {
      return res.status(409).json({
        success: false,
        error: `This leave is already ${leave.status} from the previous approval flow. Create a new request or use the existing admin override flow to change it.`
      });
    }

    const roleApproval = leave.approvals[approvalRole];

    if (['Approved', 'Rejected'].includes(roleApproval.status)) {
      return res.status(409).json({
        success: false,
        error: `${approvalRole} approval has already been ${roleApproval.status.toLowerCase()} for this leave.`
      });
    }

    const oldStatus = leave.status || 'Pending';
    const actorName = currentUser.name || currentUser.email || approvalRole;
    const actedAt = new Date();

    leave.approvals[approvalRole] = {
      status: decision,
      approvedBy: decision === 'Approved' ? currentUser._id : null,
      rejectedBy: decision === 'Rejected' ? currentUser._id : null,
      approverName: actorName,
      remarks: remarks || '',
      actedAt
    };
    leave.markModified('approvals');

    leave.status = calculateFinalLeaveStatus(leave.approvals);
    if (leave.status === 'Approved' || leave.status === 'Rejected') {
      leave.approvedBy = currentUser._id;
    }

    leave.remarks = remarks || leave.remarks || '';

    leave.history = leave.history || [];
    leave.history.push({
      action: `${approvalRole}_${decision.toLowerCase()}`,
      by: currentUser._id,
      role: approvalRole,
      remarks: remarks || '',
      at: actedAt
    });

    await leave.save();

    if (leave.status === 'Approved') {
      cleanRecurringTasksForAbsentUserRange(leave.user?._id || leave.user, leave.startDate, leave.endDate).catch(() => {});
    }

    await leave.populate('approvedBy', 'name email');
    await leave.populate('history.by', 'name email');

    const finalStatusChanged = oldStatus !== leave.status;
    const responseLeave = formatLeaveWithApprovals(leave);

    if (finalStatusChanged) {
      const statusMessage = leave.status === 'Approved' ? 'approved' :
                           leave.status === 'Rejected' ? 'rejected' : 'updated';

      try {
        await notifyDirectUsers({
          userIds: [leave.user._id],
          targetPath: '/ciisUser/my-leaves',
          type: 'leave_status_changed',
          title: `Leave ${leave.status}`,
          message: `${actorName} ${statusMessage} your ${leave.type} leave${remarks ? ': ' + remarks : ''}`,
          actor: currentUser._id,
          company: leave.user.company || leave.user.companyId,
          data: {
            leaveId: leave._id,
            userId: leave.user._id,
            oldStatus,
            newStatus: leave.status,
            approvals: responseLeave.approvals,
            leaveType: leave.type,
            startDate: leave.startDate,
            endDate: leave.endDate,
            days: leave.days,
            reason: leave.reason,
            remarks
          },
          priority: 'high'
        });
      } catch (notifError) {
        console.error('Failed to send final leave status notification:', notifError.message);
      }

      try {
        await sendLeaveStatusEmail(
          leave.user.email,
          leave.user.name,
          leave._id.toString(),
          leave.status,
          remarks || '',
          actorName
        );
      } catch (emailError) {
        console.error('Failed to send final leave status email:', emailError.message);
      }

      try {
        if (global.io) {
          emitLeaveEvents.leaveStatusChanged(global.io, {
            leave: responseLeave,
            oldStatus,
            newStatus: leave.status,
            updatedBy: currentUser,
            approvalRole,
            approvalDecision: decision
          });
        }
      } catch (socketError) {
        console.error('Failed to emit final leave status socket event:', socketError.message);
      }
    }

    try {
      if (global.io && emitLeaveEvents.leaveApprovalChanged) {
        emitLeaveEvents.leaveApprovalChanged(global.io, {
          leave: responseLeave,
          approvalRole,
          decision,
          updatedBy: currentUser
        });
      }
    } catch (socketError) {
      console.error('Failed to emit leave approval socket event:', socketError.message);
    }

    return res.status(200).json({
      success: true,
      message: `${approvalRole} ${decision.toLowerCase()} leave successfully`,
      data: {
        leave: responseLeave,
        finalStatusChanged,
        approvalRole,
        approval: responseLeave.approvals[approvalRole]
      }
    });
  } catch (error) {
    console.error('ERROR IN UPDATE LEAVE APPROVAL');
    console.error('Error:', error);
    console.error('Stack:', error.stack);

    return res.status(500).json({
      success: false,
      error: 'Server error while updating leave approval',
      details: error.message
    });
  }
};




exports.getLeaveApprovalOptions = async (req, res) => {
  try {
    const leave = await Leave.findById(req.params.id)
      .populate('user', 'name company companyId department departmentName jobRole jobRoleName employeeType branch branchName')
      .populate('approvalSteps.user', 'name');
    if (!leave) return res.status(404).json({ success: false, error: 'Leave not found' });

    if (normalizeId(getUserCompanyId(leave.user)) !== normalizeId(getUserCompanyId(req.user))) {
      return res.status(403).json({ success: false, error: 'You cannot access another company\'s leave request.' });
    }

    const currentUserId = normalizeId(req.user._id);
    const isOwner = String(req.user.companyRole || '').toLowerCase() === 'owner';
    const hasApprovalSteps = Array.isArray(leave.approvalSteps) && leave.approvalSteps.length > 0;
    const isLeaveApprover = hasApprovalSteps && leave.approvalSteps.some(step => normalizeId(step.user) === currentUserId);
    const pageAccess = await getEmployeeLeavesPageAccess(getUserCompanyId(leave.user), currentUserId);
    if (!(isLeaveApprover || pageAccess.isApprover || (!hasApprovalSteps && isOwner))) {
      return res.status(403).json({ success: false, error: 'You are not authorized to approve this leave.' });
    }

    const companyId = getUserCompanyId(leave.user);
    const configuredTypes = await LeavePolicy.find({ company: companyId, status: 'Active' }).distinct('leaveType');
    const policies = (await Promise.all(configuredTypes.map(type =>
      findApplicableLeavePolicy({ companyId, user: leave.user, leaveType: type })
    ))).filter(Boolean);

    return res.json({
      success: true,
      data: {
        currentLeaveType: leave.type,
        currentPayType: leave.payType,
        options: policies.map(policy => ({
          leaveType: policy.leaveType,
          policyName: policy.policyName,
          payType: policy.payType
        }))
      }
    });
  } catch (error) {
    console.error('Leave approval options error:', error);
    return res.status(500).json({ success: false, error: 'Unable to load approval options' });
  }
};

exports.updateLeaveStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, remarks, leaveType, payType } = req.body;
    const currentUser = req.user;
    
    void 0;
    void 0;
    void 0;
    void 0;

    
    const leave = await Leave.findById(id)
      .populate('user', 'name email phone company companyId department departmentName jobRole jobRoleName employeeType branch branchName')
      .populate('approvalSteps.user', 'name email jobRole companyRole');
    
    if (!leave) {
      void 0;
      return res.status(404).json({ 
        success: false, 
        error: 'Leave not found' 
      });
    }

    void 0;

    
    const validStatuses = ['Approved', 'Rejected'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
      });
    }

    
    const oldStatus = leave.status;
    const oldLeaveType = leave.type;
    const oldPayType = leave.payType;

    if (oldStatus !== 'Pending') {
      return res.status(409).json({
        success: false,
        error: `Only pending leave requests can be approved or rejected. This request is already ${oldStatus}.`
      });
    }

    const periodEnd = getLeavePeriodEndInIst(leave.endDate);
    if (periodEnd && new Date() > periodEnd) {
      await autoRejectExpiredLeaves({ _id: leave._id });
      return res.status(409).json({
        success: false,
        error: 'Leave period has ended without approval. This request has been automatically rejected.'
      });
    }

    if (normalizeId(getUserCompanyId(leave.user)) !== normalizeId(getUserCompanyId(currentUser))) {
      return res.status(403).json({ success: false, error: 'You cannot update another company\'s leave request.' });
    }
    const currentUserId = normalizeId(currentUser._id);
    const leaveApplicantId = normalizeId(leave.user?._id || leave.user);
    const isSelfRequest = currentUserId && leaveApplicantId && currentUserId === leaveApplicantId;
    const isOwner = String(currentUser.companyRole || '').toLowerCase() === 'owner';

    // Remove self from approvalSteps if other approvers exist (LV-01)
    if (Array.isArray(leave.approvalSteps) && leave.approvalSteps.length > 1) {
      leave.approvalSteps = leave.approvalSteps.filter(step => normalizeId(step.user) !== leaveApplicantId);
    }

    if (isSelfRequest) {
      return res.status(403).json({
        success: false,
        error: 'You cannot approve or reject your own leave request.'
      });
    }

    const hasApprovalSteps = Array.isArray(leave.approvalSteps) && leave.approvalSteps.length > 0;
    let approvalStepIndex = hasApprovalSteps
      ? leave.approvalSteps.findIndex(step => normalizeId(step.user) === currentUserId)
      : -1;
    const pageAccess = await getEmployeeLeavesPageAccess(getUserCompanyId(leave.user), currentUserId);
    const leavesPagePermission = await getEmpLeavesPagePermission(getUserCompanyId(leave.user));
    // Approver ka branch/department scope is employee ko cover karta hai ya nahi
    const isScopedApprover = pageAccess.isApprover &&
      approverCoversApplicant(leavesPagePermission, currentUserId, leave.user);

    if (!isOwner && pageAccess.hasConfig && !isScopedApprover) {
      return res.status(403).json({
        success: false,
        error: 'This employee is outside the branch/department assigned to you for leave approval.'
      });
    }

    // Permissions may change after a leave was submitted. Add a newly
    // configured Page Management approver to the saved workflow on demand.
    if (hasApprovalSteps && approvalStepIndex === -1 && (isScopedApprover || isOwner)) {
      leave.approvalSteps.push({
        user: currentUser._id,
        status: 'Pending',
        remarks: ''
      });
      approvalStepIndex = leave.approvalSteps.length - 1;
    }

    const canUpdateStatus = hasApprovalSteps
      ? approvalStepIndex !== -1
      : (isScopedApprover || isOwner);

    if (!canUpdateStatus) {
      void 0;
      return res.status(403).json({
        success: false,
        error: hasApprovalSteps
          ? 'You are not selected as an approver for this leave.'
          : 'You do not have permission to update leave status. Please configure approvers in Page Management.'
      });
    }

    if (hasApprovalSteps && approvalStepIndex !== -1 && (leave.approvalSteps[approvalStepIndex].status || 'Pending') !== 'Pending') {
      return res.status(409).json({
        success: false,
        error: 'You have already taken action on this leave request.'
      });
    }

    if (status === 'Approved') {
      const companyId = getUserCompanyId(leave.user);
      const finalLeaveType = String(leaveType || leave.type || '').trim();
      const finalPolicy = await findApplicableLeavePolicy({ companyId, user: leave.user, leaveType: finalLeaveType });
      if (!finalPolicy) {
        return res.status(400).json({ success: false, error: 'The selected leave type is not applicable to this employee.' });
      }

      const policyError = await validateLeaveAgainstPolicy({
        policy: finalPolicy,
        user: leave.user,
        start: new Date(leave.startDate),
        end: new Date(leave.endDate),
        excludeLeaveId: leave._id
      });
      if (policyError) return res.status(400).json({ success: false, error: policyError });

      const overlappingLeave = await Leave.exists({
        _id: { $ne: leave._id },
        user: leave.user._id,
        status: { $in: ['Pending', 'Approved'] },
        startDate: { $lte: leave.endDate },
        endDate: { $gte: leave.startDate }
      });
      if (overlappingLeave) {
        return res.status(400).json({ success: false, error: 'This employee already has another pending or approved leave for these dates.' });
      }

      let finalPayType = finalPolicy.payType;
      if (finalPolicy.payType === 'Admin Choice') {
        if (!['Paid', 'Unpaid'].includes(payType)) {
          return res.status(400).json({ success: false, error: 'Select Paid or Unpaid before approving this leave.' });
        }
        finalPayType = payType;
      }

      leave.type = finalLeaveType;
      leave.leavePolicy = finalPolicy._id;
      leave.payType = finalPayType;
      leave.policySnapshot = {
        policyName: finalPolicy.policyName,
        payType: finalPolicy.payType,
        entitledDays: finalPolicy.entitledDays,
        monthlyAllowed: finalPolicy.monthlyAllowed,
        carryForward: finalPolicy.carryForward,
        maxCarryForwardDays: finalPolicy.maxCarryForwardDays,
        encashmentAllowed: finalPolicy.encashmentAllowed,
        probationApplicable: finalPolicy.probationApplicable
      };
    }

    if (hasApprovalSteps) {
      leave.approvalSteps[approvalStepIndex].status = status === 'Approved' ? 'Approved' : status === 'Rejected' ? 'Rejected' : 'Pending';
      leave.approvalSteps[approvalStepIndex].remarks = remarks || '';
      leave.approvalSteps[approvalStepIndex].actionedAt = new Date();

      const hasRejected = leave.approvalSteps.some(step => step.status === 'Rejected');
      const hasApproved = leave.approvalSteps.some(step => step.status === 'Approved');

      if (hasRejected) {
        leave.status = 'Rejected';
        leave.approvedBy = currentUser._id;
      } else if (hasApproved) {
        leave.status = 'Approved';
        leave.approvedBy = currentUser._id;
      } else {
        leave.status = 'Pending';
      }

      // Mark remaining Pending steps as Not Required once leave is Rejected or Approved (LV-01)
      if (leave.status === 'Rejected' || leave.status === 'Approved') {
        leave.approvalSteps.forEach((step, idx) => {
          if (idx !== approvalStepIndex && (!step.status || step.status === 'Pending')) {
            step.status = 'Not Required';
            step.remarks = step.remarks || `Resolved by ${currentUser.name || 'another approver'}`;
            step.actionedAt = new Date();
          }
        });
      }
    } else {
      leave.status = status;
      leave.approvedBy = currentUser._id;
    }

    leave.remarks = remarks || leave.remarks;
    leave.updatedAt = new Date();

    
    leave.history = leave.history || [];
    leave.history.push({
      action: hasApprovalSteps && leave.status === 'Pending' ? `${status} by approver` : status,
      from: oldStatus,
      to: leave.status,
      by: currentUser._id,
      role: currentUser.companyRole || currentUser.jobRole || 'Approver',
      remarks: remarks || '',
      previousLeaveType: oldLeaveType,
      newLeaveType: leave.type,
      previousPayType: oldPayType,
      newPayType: leave.payType,
      at: new Date()
    });

    
    await leave.save();
    
    if (leave.status === 'Approved') {
      cleanRecurringTasksForAbsentUserRange(leave.user?._id || leave.user, leave.startDate, leave.endDate).catch(() => {});
    }

    void 0;

    
    await leave.populate('approvedBy', 'name email');
    await leave.populate('approvalSteps.user', 'name email jobRole companyRole');
    const statusMessage = status === 'Approved' ? 'approved' :
                         status === 'Rejected' ? 'rejected' :
                         status === 'Cancelled' ? 'cancelled' : 'updated';

    
    try {
      await notifyDirectUsers({
        userIds: [leave.user._id],
        targetPath: '/ciisUser/my-leaves',
        type: 'leave_status_changed',
        title: `Leave ${leave.status}`,
        message: `${currentUser.name || 'Admin'} ${statusMessage} your ${leave.type} leave${remarks ? ': ' + remarks : ''}`,
        actor: currentUser._id,
        company: leave.user.company || leave.user.companyId,
        data: {
          leaveId: leave._id,
          userId: leave.user._id,
          oldStatus,
          newStatus: leave.status,
          requestedStatus: status,
          approvalSteps: leave.approvalSteps,
          leaveType: leave.type,
          startDate: leave.startDate,
          endDate: leave.endDate,
          days: leave.days,
          reason: leave.reason,
          remarks
        },
        priority: 'high'
      });

      void 0;
    } catch (notifError) {
      console.error('❌ Failed to send notification to user:', notifError.message);
    }

    
    try {
      await sendLeaveStatusEmail(
        leave.user.email,
        leave.user.name,
        leave._id.toString(),
        leave.type,
        leave.startDate,
        leave.endDate,
        leave.days,
        leave.status,
        remarks || ''
      );
      void 0;
    } catch (emailError) {
      console.error('❌ Failed to send status email:', emailError.message);
    }

    
    try {
      if (global.io) {
        emitLeaveEvents.leaveStatusChanged(global.io, {
          leave: leave.toObject ? leave.toObject() : leave,
          oldStatus,
          newStatus: leave.status,
          updatedBy: currentUser
        });
        void 0;
      }
    } catch (socketError) {
      console.error('❌ Failed to emit socket event:', socketError.message);
    }

    void 0;

    res.status(200).json({
      success: true,
      message: hasApprovalSteps && leave.status === 'Pending'
        ? 'Your approval has been saved.'
        : `Leave ${leave.status.toLowerCase()} successfully`,
      data: {
        _id: leave._id,
        status: leave.status,
        type: leave.type,
        payType: leave.payType,
        leavePolicy: leave.leavePolicy,
        remarks: leave.remarks,
        approvedBy: leave.approvedBy,
        approvalSteps: leave.approvalSteps,
        history: leave.history.slice(-1)[0]
      }
    });

  } catch (error) {
    console.error('❌❌❌ ERROR IN UPDATE LEAVE STATUS ❌❌❌');
    console.error('Error:', error);
    console.error('Stack:', error.stack);
    
    res.status(500).json({
      success: false,
      error: 'Server error while updating leave status',
      details: error.message
    });
  }
};




exports.cancelOwnLeave = async (req, res) => {
  try {
    const leave = await Leave.findById(req.params.id);
    if (!leave) {
      return res.status(404).json({ success: false, error: 'Leave request not found.' });
    }

    if (normalizeId(leave.user) !== normalizeId(req.user?._id)) {
      return res.status(403).json({ success: false, error: 'You can only cancel your own leave request.' });
    }

    if (!['Pending', 'Approved'].includes(leave.status)) {
      return res.status(409).json({
        success: false,
        error: `Only pending or approved leave can be cancelled. This request is ${String(leave.status).toLowerCase()}.`
      });
    }

    const leaveDateKey = new Date(leave.startDate).toISOString().slice(0, 10);
    const cancellationDeadline = new Date(`${leaveDateKey}T23:59:59.999+05:30`);
    if (new Date() > cancellationDeadline) {
      return res.status(409).json({
        success: false,
        error: 'This leave can no longer be cancelled because the leave start date has passed.'
      });
    }

    const oldStatus = leave.status;
    const remarks = String(req.body?.remarks || 'Cancelled by employee').trim().slice(0, 500);
    leave.status = 'Cancelled';
    leave.cancellationReason = remarks;
    leave.cancelledAt = new Date();
    leave.cancelledBy = req.user._id;
    leave.history.push({
      action: 'cancelled',
      by: req.user._id,
      role: 'employee',
      remarks,
      from: oldStatus,
      to: 'Cancelled',
      at: new Date()
    });
    await leave.save();

    try {
      const approverIds = (leave.approvalSteps || []).map(step => step.user).filter(Boolean);
      const notificationPayload = {
        targetPath: '/ciisUser/emp-leaves',
        type: 'leave_cancelled',
        title: 'Leave Cancelled by Employee',
        message: `${req.user?.name || 'Employee'} cancelled their ${leave.type} leave from ${leaveDateKey}`,
        actor: req.user._id,
        company: getUserCompanyId(req.user),
        data: {
          leaveId: leave._id,
          userId: leave.user,
          userName: req.user?.name,
          leaveType: leave.type,
          startDate: leave.startDate,
          endDate: leave.endDate,
          days: leave.days,
          oldStatus,
          newStatus: 'Cancelled',
          remarks
        },
        priority: 'high'
      };

      if (approverIds.length > 0) {
        await notifyDirectUsers({ ...notificationPayload, userIds: approverIds });
      } else {
        await notifyPageUsers({
          ...notificationPayload,
          companyId: getUserCompanyId(req.user),
          excludeUserIds: [req.user._id]
        });
      }
    } catch (notificationError) {
      console.error('Failed to notify approvers about leave cancellation:', notificationError.message);
    }

    try {
      if (global.io) {
        emitLeaveEvents.leaveStatusChanged(global.io, {
          leaveId: leave._id,
          userId: leave.user,
          oldStatus,
          newStatus: 'Cancelled',
          remarks,
          leave: leave.toObject()
        });
      }
    } catch (socketError) {
      console.error('Failed to emit leave cancellation event:', socketError.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Leave cancelled successfully. Reserved leave balance has been credited back.',
      data: {
        _id: leave._id,
        status: leave.status,
        cancellationReason: leave.cancellationReason,
        cancelledAt: leave.cancelledAt,
        cancelledBy: leave.cancelledBy,
        history: leave.history
      }
    });
  } catch (error) {
    console.error('Cancel own leave error:', error);
    return res.status(500).json({ success: false, error: 'Unable to cancel leave request.' });
  }
};

exports.deleteLeave = async (req, res) => {
  try {
    const { id } = req.params;
    
    const userId = req.headers['x-user-id'] || req.user?._id;
    const userCompanyRole = req.headers['x-user-company-role'] || req.user?.companyRole || req.user?.role || '';
    const userCompanyId = req.headers['x-user-company-id'];
    
    void 0;
    void 0;
    void 0;
    void 0;
    void 0;

    
    const leave = await Leave.findById(id).populate('user', 'email name phone company companyId');

    if (!leave) {
      return res.status(404).json({
        success: false,
        error: 'Leave not found'
      });
    }

    
    const requestCompanyId = normalizeId(userCompanyId);
    const leaveUserCompanyId = normalizeId(leave.user.company);
    const leaveUserCompanyIdAlt = normalizeId(leave.user.companyId);

    if (requestCompanyId && leaveUserCompanyId !== requestCompanyId && 
        leaveUserCompanyIdAlt !== requestCompanyId) {
      void 0;
      return res.status(403).json({
        success: false,
        error: 'You can only delete leaves from your own company'
      });
    }

    const currentUserId = normalizeId(req.user?._id || userId);
    const leaveCompanyId = leave.user.company || leave.user.companyId || getUserCompanyId(req.user);
    const pagePermission = await PagePermission.findOne({
      company: leaveCompanyId,
      path: '/ciisUser/emp-leaves'
    }).lean();
    const configuredDeleteUserIds = (pagePermission?.deleteUsers || [])
      .map(item => normalizeId(item.user))
      .filter(Boolean);

    const role = normalizeRoleValue(userCompanyRole);
    const jobRole = normalizeRoleValue(req.headers['x-user-job-role'] || req.user?.jobRole);
    const allowedRoles = ['owner', 'admin', 'hr', 'manager'];
    const fallbackAllowed = allowedRoles.includes(role) || jobRole === 'superadmin';
    const isConfiguredDeleteUser = configuredDeleteUserIds.includes(currentUserId);
    const isAllowed = configuredDeleteUserIds.length > 0 ? isConfiguredDeleteUser : fallbackAllowed;

    if (!isAllowed) {
      void 0;
      return res.status(403).json({
        success: false,
        error: configuredDeleteUserIds.length > 0
          ? 'You are not selected as a delete user for employee leaves.'
          : 'You do not have permission to delete leave.'
      });
    }

    
    try {
      await notifyDirectUsers({
        userIds: [leave.user._id],
        targetPath: '/ciisUser/my-leaves',
        type: 'leave_deleted',
        title: 'Leave Deleted',
        message: `Your ${leave.type} leave request from ${new Date(leave.startDate).toLocaleDateString()} to ${new Date(leave.endDate).toLocaleDateString()} has been deleted by ${req.user?.name || 'Owner'}`,
        actor: userId,
        company: leave.user.company || leave.user.companyId,
        data: {
          leaveId: leave._id,
          userId: leave.user._id,
          leaveType: leave.type,
          startDate: leave.startDate,
          endDate: leave.endDate,
          days: leave.days,
          reason: leave.reason,
          deletedBy: {
            id: userId,
            name: req.user?.name || 'Owner'
          }
        },
        priority: 'high'
      });
      
      void 0;
    } catch (notifError) {
      console.error('❌ Failed to send deletion notification:', notifError.message);
    }
    try {
      if (global.io) {
        emitLeaveEvents.leaveDeleted(global.io, {
          leaveId: leave._id,
          userId: leave.user._id,
          deletedBy: req.user,
          leaveData: {
            type: leave.type,
            startDate: leave.startDate,
            endDate: leave.endDate,
            days: leave.days
          }
        });
        void 0;
      }
    } catch (socketError) {
      console.error('❌ Failed to emit socket event:', socketError.message);
    }

    
    await Leave.findByIdAndDelete(id);

    void 0;
    void 0;

    res.status(200).json({
      success: true,
      message: 'Leave deleted successfully'
    });

  } catch (error) {
    console.error('❌ Error deleting leave:', error);
    res.status(500).json({
      success: false,
      error: 'Server error while deleting leave'
    });
  }
};


exports.getLeavesWithStatus = async (req, res) => {
  void 0;

  try {
    const userId = req.user._id;
    await autoRejectExpiredLeaves({ user: userId });
    const { status, type, date, year, month } = req.query;
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 50, maxLimit: 100 });
    
    const filter = { user: userId };

    if (status && status !== 'All') {
      filter.status = status.charAt(0).toUpperCase() + status.slice(1).toLowerCase();
    }

    if (type && type !== 'all') {
      filter.type = type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
    }

    if (year && month) {
      const startDate = new Date(parseInt(year), parseInt(month) - 1, 1);
      const endDate = new Date(parseInt(year), parseInt(month), 0);
      filter.startDate = { $gte: startDate, $lte: endDate };
    } else if (date) {
      const selectedDate = new Date(date);
      const startOfDay = new Date(selectedDate.setHours(0, 0, 0, 0));
      const endOfDay = new Date(selectedDate.setHours(23, 59, 59, 999));
      filter.startDate = { $gte: startOfDay, $lte: endOfDay };
    }

    const [leaves, total] = await Promise.all([
      Leave.find(filter)
      .populate('user', 'name email jobRole jobRoleName department departmentName branch branchName')
      .populate('approvalSteps.user', 'name email jobRole companyRole')
      .populate('history.by', 'name email')
      .sort({ startDate: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
      Leave.countDocuments(filter)
    ]);

    res.status(200).json({
      success: true,
      leaves: leaves.map(formatLeaveWithApprovals),
      total,
      count: leaves.length,
      pagination: buildPaginationMeta({ page, limit, total })
    });

  } catch (err) {
    console.error("❌ Error in getLeavesWithStatus controller:", err.message);
    res.status(500).json({ 
      success: false,
      error: 'Server error' 
    });
  }
};


exports.syncLeaves = async (req, res) => {
  void 0;

  try {
    const { localLeaves = [], lastSync } = req.body;
    const userId = req.user._id;

    const result = {
      synced: [],
      conflicts: [],
      serverLeaves: []
    };

    
    const filter = { user: userId };
    if (lastSync) {
      filter.updatedAt = { $gte: new Date(lastSync) };
    }

    const serverLeaves = await Leave.find(filter)
      .populate('user', 'name email')
      .lean();

    result.serverLeaves = serverLeaves.map(formatLeaveWithApprovals);

    
    for (const localLeave of localLeaves) {
      try {
        if (localLeave._id && localLeave._id.startsWith('local_')) {
          
          const newLeave = new Leave({
            user: userId,
            type: localLeave.type,
            reason: localLeave.reason,
            startDate: localLeave.startDate,
            endDate: localLeave.endDate,
            days: localLeave.days,
            status: 'Pending',
            approvals: Leave.defaultApprovals(),
            history: [{
              action: 'applied',
              by: userId,
              role: req.user.jobRole || 'user',
              remarks: 'Applied offline',
              at: new Date()
            }],
            syncStatus: 'synced',
            deviceId: localLeave.deviceId
          });

          await newLeave.save();
          result.synced.push({
            localId: localLeave._id,
            serverId: newLeave._id,
            action: 'created'
          });
        } else if (localLeave._id) {
          
          const existingLeave = await Leave.findById(localLeave._id);
          
          if (existingLeave) {
            if (existingLeave.updatedAt > new Date(localLeave.updatedAt)) {
              result.conflicts.push({
                localId: localLeave._id,
                serverVersion: existingLeave,
                localVersion: localLeave,
                action: 'update'
              });
            } else {
              existingLeave.type = localLeave.type || existingLeave.type;
              existingLeave.reason = localLeave.reason || existingLeave.reason;
              existingLeave.startDate = localLeave.startDate || existingLeave.startDate;
              existingLeave.endDate = localLeave.endDate || existingLeave.endDate;
              existingLeave.days = localLeave.days || existingLeave.days;
              existingLeave.status = localLeave.status || existingLeave.status;
              existingLeave.syncStatus = 'synced';
              
              await existingLeave.save();
              result.synced.push({
                localId: localLeave._id,
                serverId: existingLeave._id,
                action: 'updated'
              });
            }
          }
        }
      } catch (syncError) {
        console.error(`Error syncing leave ${localLeave._id}:`, syncError);
      }
    }

    res.status(200).json({
      success: true,
      message: 'Leaves synchronized successfully',
      data: result,
      lastSynced: new Date()
    });

  } catch (err) {
    console.error("❌ Error in syncLeaves controller:", err.message);
    res.status(500).json({ 
      success: false,
      error: 'Server error during synchronization' 
    });
  }
};


exports.getLeaveStats = async (req, res) => {
  void 0;

  try {
    const userId = req.user._id;
    const userRole = String(req.user.jobRole || req.user.companyRole || req.user.role || '').toLowerCase();
    const userCompanyId = getUserCompanyId(req.user);
    await autoRejectExpiredLeaves(userCompanyId && req.user.companyCode ? { companyCode: req.user.companyCode } : { user: userId });
    const pageAccess = await getEmployeeLeavesPageAccess(userCompanyId, userId);
    const isPrivileged = ['admin', 'hr', 'manager', 'owner', 'super_admin', 'superadmin', 'company_owner'].includes(userRole) || pageAccess.hasPageAccess;
    
    let stats = {};

    if (isPrivileged && userCompanyId) {
      const companyUserIds = await getBranchScopedCompanyUserIds(userCompanyId, req.query.branch, req.user);
      let filter = {
        user: { $in: companyUserIds }
      };
      
      if (userRole === 'manager' && !pageAccess.hasPageAccess && req.user.department) {
        const departmentUsers = await User.find({ 
          _id: { $in: companyUserIds },
          department: req.user.department 
        }, '_id');
        
        const userIds = departmentUsers.map(user => user._id);
        filter.user = { $in: userIds };
      }

      const allStats = await Leave.aggregate([
        { $match: filter },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            totalDays: { $sum: '$days' }
          }
        }
      ]);

      stats = {
        total: 0,
        approved: 0,
        pending: 0,
        rejected: 0,
        cancelled: 0,
        totalDays: 0
      };

      allStats.forEach(stat => {
        if (stat._id) {
          stats[stat._id.toLowerCase()] = stat.count;
          stats.total += stat.count;
          stats.totalDays += stat.totalDays || 0;
        }
      });

    } else {
      
      const userStats = await Leave.aggregate([
        { $match: { user: userId } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            totalDays: { $sum: '$days' }
          }
        }
      ]);

      stats = {
        total: 0,
        approved: 0,
        pending: 0,
        rejected: 0,
        cancelled: 0,
        totalDays: 0
      };

      userStats.forEach(stat => {
        if (stat._id) {
          stats[stat._id.toLowerCase()] = stat.count;
          stats.total += stat.count;
          stats.totalDays += stat.totalDays || 0;
        }
      });
    }

    res.status(200).json({
      success: true,
      stats
    });

  } catch (err) {
    console.error("❌ Error in getLeaveStats controller:", err.message);
    res.status(500).json({ 
      success: false,
      error: 'Server error' 
    });
  }
};


exports.getLeavesByDepartment = async (req, res) => {
  try {
    const { department } = req.params;
    const { status, type, date } = req.query;
    const userCompanyId = req.user.company || req.user.companyId;
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 50, maxLimit: 100 });

    
    const departmentUsers = await User.find({ 
      company: userCompanyId,
      department: department 
    }).select('_id');
    
    const userIds = departmentUsers.map(user => user._id);

    if (userIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          leaves: [],
          department,
          company: userCompanyId,
          total: 0
        }
      });
    }

    const filter = { user: { $in: userIds } };

    
    if (date) {
      const selectedDate = new Date(date);
      const startOfDay = new Date(selectedDate.setHours(0, 0, 0, 0));
      const endOfDay = new Date(selectedDate.setHours(23, 59, 59, 999));
      
      filter.$or = [
        {
          startDate: { $lte: endOfDay },
          endDate: { $gte: startOfDay }
        }
      ];
    }

    
    if (status && status !== 'All') {
      filter.status = status;
    }

    
    if (type && type !== 'all') {
      filter.type = type;
    }

    const [leaves, total] = await Promise.all([
      Leave.find(filter)
      .populate({
        path: 'user',
        select: 'name email department phone',
        match: { _id: { $in: userIds } }
      })
      .populate('approvedBy', 'name email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
      Leave.countDocuments(filter)
    ]);

    res.status(200).json({
      success: true,
      data: {
        leaves,
        department,
        company: userCompanyId,
        total,
        count: leaves.length,
        pagination: buildPaginationMeta({ page, limit, total })
      }
    });

  } catch (error) {
    console.error('Department leaves error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Server error while fetching department leaves' 
    });
  }
};


exports.getCalendarView = async (req, res) => {
  try {
    const userId = req.user._id;
    const userCompanyId = req.user.company || req.user.companyId;
    const { month, year } = req.query;
    
    const currentDate = new Date();
    const targetMonth = month ? parseInt(month) : currentDate.getMonth() + 1;
    const targetYear = year ? parseInt(year) : currentDate.getFullYear();
    
    
    const startDate = new Date(targetYear, targetMonth - 1, 1);
    const endDate = new Date(targetYear, targetMonth, 0);
    
    
    const companyUsers = await User.find({ company: userCompanyId }).select('_id');
    const companyUserIds = companyUsers.map(user => user._id);
    
    const leaves = await Leave.find({
      user: { $in: companyUserIds },
      $or: [
        {
          startDate: { $lte: endDate },
          endDate: { $gte: startDate }
        }
      ]
    })
    .populate('user', 'name email')
    .sort({ startDate: 1 })
    .lean();
    
    
    const calendarData = leaves.map(leave => ({
      id: leave._id,
      title: `${leave.user?.name || 'User'} - ${leave.type} Leave`,
      start: new Date(leave.startDate).toISOString().split('T')[0],
      end: new Date(new Date(leave.endDate).getTime() + 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      status: leave.status,
      color: leave.status === 'Approved' ? '#10b981' : 
             leave.status === 'Pending' ? '#f59e0b' : 
             leave.status === 'Rejected' ? '#ef4444' : '#6b7280',
      extendedProps: {
        userId: leave.user?._id,
        userName: leave.user?.name,
        type: leave.type,
        days: leave.days,
        reason: leave.reason
      }
    }));
    
    res.status(200).json({
      success: true,
      data: {
        calendarData,
        month: targetMonth,
        year: targetYear,
        total: leaves.length,
        company: userCompanyId
      }
    });
    
  } catch (error) {
    console.error('Calendar view error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Server error while fetching calendar data' 
    });
  }
};


exports.getDepartmentStats = async (req, res) => {
  try {
    const { department } = req.params;
    const year = req.query.year || new Date().getFullYear();
    const userCompanyId = req.user.company || req.user.companyId;
    
    void 0;
    
    
    const departmentUsers = await User.find({ 
      company: userCompanyId,
      department: department 
    }, '_id');
    
    const userIds = departmentUsers.map(user => user._id);
    
    if (userIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          department,
          year,
          company: userCompanyId,
          stats: {
            total: 0,
            approved: 0,
            pending: 0,
            rejected: 0,
            cancelled: 0,
            totalDays: 0,
            avgProcessingTime: 0
          },
          monthlyStats: Array.from({ length: 12 }, (_, i) => ({
            month: i + 1,
            total: 0,
            approved: 0,
            pending: 0,
            rejected: 0,
            cancelled: 0
          })),
          typeStats: {},
          employeeCount: 0
        }
      });
    }
    
    
    const startOfYear = new Date(year, 0, 1);
    const endOfYear = new Date(year, 11, 31);
    
    const leaves = await Leave.find({
      user: { $in: userIds },
      startDate: { $gte: startOfYear, $lte: endOfYear }
    })
    .populate('user', 'name department')
    .lean();
    
    
    const monthlyStats = Array.from({ length: 12 }, (_, i) => {
      const monthLeaves = leaves.filter(leave => 
        new Date(leave.startDate).getMonth() === i
      );
      return {
        month: i + 1,
        total: monthLeaves.length,
        approved: monthLeaves.filter(l => l.status === 'Approved').length,
        pending: monthLeaves.filter(l => l.status === 'Pending').length,
        rejected: monthLeaves.filter(l => l.status === 'Rejected').length,
        cancelled: monthLeaves.filter(l => l.status === 'Cancelled').length
      };
    });
    
    
    const typeStats = {};
    leaves.forEach(leave => {
      if (!typeStats[leave.type]) {
        typeStats[leave.type] = 0;
      }
      typeStats[leave.type]++;
    });
    
    
    const stats = {
      total: leaves.length,
      approved: leaves.filter(l => l.status === 'Approved').length,
      pending: leaves.filter(l => l.status === 'Pending').length,
      rejected: leaves.filter(l => l.status === 'Rejected').length,
      cancelled: leaves.filter(l => l.status === 'Cancelled').length,
      totalDays: leaves.reduce((sum, leave) => sum + (leave.days || 0), 0),
      avgProcessingTime: 2.5
    };
    
    res.status(200).json({
      success: true,
      data: {
        department,
        year,
        company: userCompanyId,
        stats,
        monthlyStats,
        typeStats,
        employeeCount: userIds.length
      }
    });
    
  } catch (error) {
    console.error('Department stats error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Server error while fetching department statistics' 
    });
  }
};


exports.getAnalytics = async (req, res) => {
  try {
    const { period = 'monthly', startDate, endDate } = req.query;
    const userCompanyId = req.user.company || req.user.companyId;
    
    let dateFilter = {};
    if (startDate && endDate) {
      dateFilter.startDate = { 
        $gte: new Date(startDate), 
        $lte: new Date(endDate) 
      };
    } else {
      
      const now = new Date();
      const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
      const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      dateFilter.startDate = { $gte: firstDay, $lte: lastDay };
    }
    
    
    const companyUsers = await User.find({ company: userCompanyId }).select('_id');
    const userIds = companyUsers.map(user => user._id);
    
    if (userIds.length > 0) {
      dateFilter.user = { $in: userIds };
    }
    
    
    const leaves = await Leave.find(dateFilter)
      .populate('user', 'name department')
      .lean();
    
    
    const analytics = {
      period,
      company: userCompanyId,
      totalLeaves: leaves.length,
      approvalRate: leaves.length > 0 ? 
        (leaves.filter(l => l.status === 'Approved').length / leaves.length * 100).toFixed(1) : 0,
      avgProcessingTime: 2.5,
      peakMonth: 'January',
      mostCommonType: 'Casual',
      departmentBreakdown: {},
      trendData: []
    };
    
    
    leaves.forEach(leave => {
      const dept = leave.user?.department || 'Unknown';
      if (!analytics.departmentBreakdown[dept]) {
        analytics.departmentBreakdown[dept] = 0;
      }
      analytics.departmentBreakdown[dept]++;
    });
    
    res.status(200).json({
      success: true,
      data: analytics
    });
    
  } catch (error) {
    console.error('Analytics error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Server error while fetching analytics' 
    });
  }
};


exports.getLeaveBalance = async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .select('department jobRole role companyRole employeeType company companyCode')
      .populate('company', 'companyCode')
      .lean();
    if (!user) return res.status(404).json({ success: false, message: 'User account not found' });

    const companyId = getUserCompanyId(user) || getUserCompanyId(req.user);
    const currentYear = new Date().getFullYear();
    const startOfYear = new Date(currentYear, 0, 1);
    const endOfYear = new Date(currentYear, 11, 31, 23, 59, 59, 999);
    const previousStart = new Date(currentYear - 1, 0, 1);
    const previousEnd = new Date(currentYear - 1, 11, 31, 23, 59, 59, 999);

    const companyPolicies = await LeavePolicy.find({ company: companyId, status: 'Active' })
      .distinct('leaveType');
    const applicablePolicies = (await Promise.all(companyPolicies.map(leaveType =>
      findApplicableLeavePolicy({ companyId, user, leaveType })
    ))).filter(Boolean);

    const balance = {};
    for (const policy of applicablePolicies) {
      const escapedType = String(policy.leaveType).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const typeQuery = { $regex: new RegExp(`^${escapedType}$`, 'i') };
      const [currentLeaves, previousLeaves] = await Promise.all([
        Leave.find({
          user: user._id,
          type: typeQuery,
          status: { $in: ['Pending', 'Approved'] },
          startDate: { $lte: endOfYear },
          endDate: { $gte: startOfYear }
        }).select('startDate endDate status').lean(),
        policy.carryForward === 'Yes'
          ? Leave.find({
              user: user._id,
              type: typeQuery,
              status: 'Approved',
              startDate: { $lte: previousEnd },
              endDate: { $gte: previousStart }
            }).select('startDate endDate').lean()
          : []
      ]);
      const approvedLeaves = currentLeaves.filter(leave => leave.status === 'Approved');
      const pendingLeaves = currentLeaves.filter(leave => leave.status === 'Pending');
      const used = approvedLeaves.reduce((sum, leave) => sum + overlapDays(leave.startDate, leave.endDate, startOfYear, endOfYear), 0);
      const pending = pendingLeaves.reduce((sum, leave) => sum + overlapDays(leave.startDate, leave.endDate, startOfYear, endOfYear), 0);
      const previousUsed = previousLeaves.reduce((sum, leave) => sum + overlapDays(leave.startDate, leave.endDate, previousStart, previousEnd), 0);
      const carriedForward = policy.carryForward === 'Yes'
        ? Math.min(Math.max(Number(policy.entitledDays) - previousUsed, 0), Number(policy.maxCarryForwardDays) || 0)
        : 0;
      const allocated = Number(policy.entitledDays) + carriedForward;
      balance[policy.leaveType] = {
        allocated,
        baseEntitlement: Number(policy.entitledDays),
        carriedForward,
        used,
        pending,
        remaining: Math.max(allocated - used - pending, 0),
        description: policy.policyName,
        payType: policy.payType,
        monthlyAllowed: Number(policy.monthlyAllowed)
      };
    }

    const totalAllocated = Object.values(balance).reduce((sum, b) => sum + b.allocated, 0);
    const totalUsed = Object.values(balance).reduce((sum, b) => sum + b.used, 0);
    const totalPending = Object.values(balance).reduce((sum, b) => sum + b.pending, 0);
    const totalRemaining = Object.values(balance).reduce((sum, b) => sum + b.remaining, 0);
    
    res.status(200).json({
      success: true,
      data: {
        year: currentYear,
        balance,
        summary: {
          totalAllocated,
          totalUsed,
          totalPending,
          totalRemaining,
          utilizationRate: totalAllocated > 0 ? (totalUsed / totalAllocated * 100).toFixed(1) : 0
        }
      }
    });
  } catch (error) {
    console.error('Leave balance error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Server error while fetching leave balance' 
    });
  }
};


exports.exportLeaves = async (req, res) => {
  try {
    const { format = 'csv', startDate, endDate, department } = req.query;
    const userCompanyId = req.user.company || req.user.companyId;
    
    let filter = {};
    
    
    const companyUsers = await User.find({ company: userCompanyId }).select('_id');
    const userIds = companyUsers.map(user => user._id);
    
    filter.user = { $in: userIds };
    
    
    if (startDate && endDate) {
      filter.startDate = { 
        $gte: new Date(startDate), 
        $lte: new Date(endDate) 
      };
    }
    
    
    if (department) {
      const departmentUsers = await User.find({ 
        company: userCompanyId,
        department: department 
      }).select('_id');
      
      const departmentUserIds = departmentUsers.map(user => user._id);
      filter.user = { $in: departmentUserIds };
    }
    
    const leaves = await Leave.find(filter)
      .populate({
        path: 'user',
        select: 'name email department jobRole',
        transform: (doc) => {
          if (!doc) return null;
          return {
            id: doc._id || doc.id,
            name: doc.name,
            email: doc.email,
            department: doc.department,
            jobRole: doc.jobRole
          };
        }
      })
      .sort({ startDate: -1 })
      .lean();
    
    
    const exportData = leaves.map(leave => ({
      'Leave ID': leave._id,
      'Employee Name': leave.user?.name || 'N/A',
      'Employee Email': leave.user?.email || 'N/A',
      'Department': leave.user?.department || 'N/A',
      'Leave Type': leave.type,
      'Start Date': new Date(leave.startDate).toLocaleDateString(),
      'End Date': new Date(leave.endDate).toLocaleDateString(),
      'Days': leave.days,
      'Reason': leave.reason,
      'Status': leave.status,
      'Applied On': new Date(leave.createdAt).toLocaleDateString(),
      'Approved By': leave.approvedBy || 'N/A',
      'Remarks': leave.remarks || 'N/A'
    }));
    
    
    let exportContent, contentType, filename;
    
    if (format === 'csv') {
      
      const headers = Object.keys(exportData[0] || {}).join(',');
      const rows = exportData.map(row => 
        Object.values(row).map(value => 
          `"${String(value).replace(/"/g, '""')}"`
        ).join(',')
      );
      exportContent = [headers, ...rows].join('\n');
      contentType = 'text/csv';
      filename = `leaves_export_${new Date().toISOString().split('T')[0]}.csv`;
    } else {
      
      exportContent = JSON.stringify(exportData, null, 2);
      contentType = 'application/json';
      filename = `leaves_export_${new Date().toISOString().split('T')[0]}.json`;
    }
    
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    
    res.status(200).send(exportContent);
    
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Server error while exporting data' 
    });
  }
};

exports.autoRejectExpiredLeaves = autoRejectExpiredLeaves;
void 0;

exports._internal = {
  getApproverScope,
  approverCoversApplicant,
  getScopedApproverIds,
  applyApproverScopeToSteps
};

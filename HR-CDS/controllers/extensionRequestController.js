const mongoose = require('mongoose');
const { ExtensionRequest, ENTITY_TYPES } = require('../models/ExtensionRequest');
const Task = require('../models/Task');
const ClientTask = require('../models/ClientTask');
const Client = require('../models/Client');
const Group = require('../models/Group');
const { Project } = require('../models/Project');
const User = require('../../models/User');
const PagePermission = require('../../models/PagePermission');
const { hasPageAccess, isCompanyOwner } = require('../../middleware/pageAccess');
const { isPlatformOwner } = require('../../middleware/authMiddleware');
const { notifyDirectUsers } = require('../utils/systemNotificationService');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_EXTENSION_DAYS = 365;
const COMPANY_ALL_TASK_PATHS = ['/ciisUser/company-all-task', 'company-all-task'];
const BLOCKED_TASK_STATUSES = new Set(['completed', 'approved', 'cancelled']);
const BLOCKED_PROJECT_STATUSES = new Set(['completed', 'cancelled']);

const normalizeId = (value) => {
  if (!value) return '';
  if (typeof value === 'object') return String(value._id || value.id || value.user || '').trim();
  return String(value).trim();
};

const idsEqual = (a, b) => Boolean(normalizeId(a) && normalizeId(b) && normalizeId(a) === normalizeId(b));

const normalizeCompanyCode = (value) => String(value || '').trim().toUpperCase();

const normalizeStatusLower = (value) => String(value || '').trim().toLowerCase();

const normalizeEntityType = (raw) => {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'personal' || value === 'self') return 'self';
  if (value === 'assigned') return 'assigned';
  if (value === 'project_task' || value === 'project-task' || value === 'projecttask') return 'project_task';
  if (value === 'client') return 'client';
  if (value === 'project') return 'project';
  return '';
};

const getUserCompanyId = (user = {}) => normalizeId(user.company?._id || user.company || user.companyId);

const getUserCompanyCode = (user = {}) => normalizeCompanyCode(user.companyCode || user.company?.companyCode);

const isSameTenant = (user, { companyId = '', companyCode = '' } = {}) => {
  const userCompId = getUserCompanyId(user);
  const userCompCode = getUserCompanyCode(user);
  const targetCompId = normalizeId(companyId);
  const targetCompCode = normalizeCompanyCode(companyCode);

  if (userCompId && targetCompId) return userCompId === targetCompId;
  if (userCompCode && targetCompCode) return userCompCode === targetCompCode;
  return false;
};

/**
 * Parses an incoming date or date-only string.
 * Date-only inputs ("YYYY-MM-DD") map to 23:59:59.999 local time so same-day
 * selections stay valid instead of resolving to midnight in the past.
 */
const parseRequestedDateInput = (raw) => {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split('-').map(Number);
    const parsed = new Date(year, month - 1, day, 23, 59, 59, 999);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const computeDueDateChoice = ({ requestedDueDateRaw, daysRaw, currentDueDate }) => {
  const now = new Date();
  const baseTime = currentDueDate && new Date(currentDueDate).getTime() > now.getTime()
    ? new Date(currentDueDate).getTime()
    : now.getTime();

  let requestedDueDate = parseRequestedDateInput(requestedDueDateRaw);
  let extraDays = Number(daysRaw);

  if (!requestedDueDate && Number.isFinite(extraDays) && extraDays >= 1 && extraDays <= MAX_EXTENSION_DAYS) {
    extraDays = Math.round(extraDays);
    requestedDueDate = new Date(baseTime + extraDays * DAY_MS);
  } else if (requestedDueDate) {
    extraDays = Math.max(1, Math.min(MAX_EXTENSION_DAYS, Math.ceil((requestedDueDate.getTime() - baseTime) / DAY_MS)));
  }

  if (!requestedDueDate) {
    return { error: 'Select a new due date or number of extra days.' };
  }
  if (requestedDueDate.getTime() <= now.getTime()) {
    return { error: 'Requested due date must be in the future.' };
  }
  if (currentDueDate && new Date(currentDueDate).getTime() > now.getTime() && requestedDueDate.getTime() <= new Date(currentDueDate).getTime()) {
    return { error: 'New due date must be later than the current due date.' };
  }
  return { requestedDueDate, extraDays };
};

const isPrivilegedRole = (user = {}) => isCompanyOwner(user) || isPlatformOwner(user);

const getCompanyAllTaskPageDoc = async (companyId) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) return null;
  return PagePermission.findOne({
    company: companyId,
    $or: [{ path: '/ciisUser/company-all-task' }, { pageKey: 'company-all-task' }],
  })
    .select('approvers viewUsers editUsers deleteUsers userAccessScopes')
    .lean();
};

const getUserActionScope = (pageDoc, userId, accessType) => {
  if (!pageDoc || !userId) return null;
  const scopes = (pageDoc.userAccessScopes || []).filter(
    (s) => normalizeStatusLower(s?.accessType) === normalizeStatusLower(accessType) && idsEqual(s?.user, userId)
  );
  if (!scopes.length) return { branchIds: [], departmentIds: [] };

  const collectExplicit = (field) => {
    if (scopes.some((s) => !(s[field] || []).length || (s[field] || []).some((v) => String(v).toLowerCase() === 'all'))) {
      return [];
    }
    return [...new Set(scopes.flatMap((s) => (s[field] || []).map(normalizeId).filter(Boolean)))];
  };

  return {
    branchIds: collectExplicit('branchIds'),
    departmentIds: collectExplicit('departmentIds'),
  };
};

const getAuthorityContext = async (user) => {
  const companyId = getUserCompanyId(user);
  const userId = normalizeId(user?._id || user?.id);
  const isOwner = isPrivilegedRole(user);

  const [canApprove, canView, pageDoc] = await Promise.all([
    hasPageAccess(user, { paths: COMPANY_ALL_TASK_PATHS, action: 'approve', allowOwner: true }),
    hasPageAccess(user, { paths: COMPANY_ALL_TASK_PATHS, action: 'view', allowOwner: true }),
    companyId ? getCompanyAllTaskPageDoc(companyId) : null,
  ]);

  const scope = isOwner
    ? { branchIds: [], departmentIds: [] }
    : getUserActionScope(pageDoc, userId, canApprove ? 'approve' : 'view');

  return { canApprove, canView, isOwner, scope, pageDoc };
};

const matchesScope = (record, scope) => {
  if (!scope) return true;
  if (scope.branchIds?.length) {
    const recBranch = normalizeId(record?.branch);
    if (!recBranch || !scope.branchIds.includes(recBranch)) return false;
  }
  if (scope.departmentIds?.length) {
    const recDept = normalizeId(record?.departmentId);
    if (!recDept || !scope.departmentIds.includes(recDept)) return false;
  }
  return true;
};

const resolveCompanyApproverUserIds = async ({ companyId, companyCode, excludeUserId }) => {
  try {
    const pageDoc = companyId ? await getCompanyAllTaskPageDoc(companyId) : null;
    const explicitApproverIds = (pageDoc?.approvers || []).map((entry) => normalizeId(entry?.user)).filter(Boolean);

    const ownerFilter = {
      isActive: true,
      $or: [
        { isCompanyOwner: true },
        { companyRole: /^(owner|company_owner|companyowner|super_admin|superadmin)$/i },
        { role: /^(owner|company_owner|companyowner|super_admin|superadmin)$/i },
      ],
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) ownerFilter.company = companyId;
    else if (companyCode) ownerFilter.companyCode = companyCode;

    const owners = await User.find(ownerFilter).select('_id').lean();
    const allIds = [...new Set([...explicitApproverIds, ...owners.map((u) => normalizeId(u._id))])];
    return allIds.filter((id) => id && id !== excludeUserId);
  } catch (err) {
    console.error('Failed to resolve extension approvers:', err.message);
    return [];
  }
};

const syncLegacyProjectSubRequest = (task, extReqId, legacySubRequestId, updater) => {
  if (!task || !Array.isArray(task.extensionRequests)) return;
  const match = task.extensionRequests.find(
    (item) => (legacySubRequestId && idsEqual(item._id, legacySubRequestId)) || idsEqual(item._id, extReqId)
  );
  if (match) updater(match);
};

const userBelongsToTaskGroups = async (task, userId) => {
  const groupIds = (task?.assignedGroups || []).map(normalizeId).filter(Boolean);
  if (!groupIds.length) return false;
  const match = await Group.exists({ _id: { $in: groupIds }, members: userId, isActive: { $ne: false } });
  return Boolean(match);
};

const resolveExtensionTarget = async ({ entityType, taskId, projectId, user }) => {
  const userId = normalizeId(user._id || user.id);
  const userCompanyId = getUserCompanyId(user);
  const userCompanyCode = getUserCompanyCode(user);

  if (entityType === 'self' || entityType === 'assigned') {
    if (!mongoose.Types.ObjectId.isValid(taskId)) return { status: 400, error: 'Valid taskId is required.' };
    const task = await Task.findById(taskId);
    if (!task || task.isActive === false) return { status: 404, error: 'Task not found.' };
    if (!isSameTenant(user, { companyCode: task.companyCode })) {
      return { status: 403, error: 'Task belongs to another company.' };
    }

    const isCreator = idsEqual(task.createdBy, userId);
    const isAssignee =
      (task.assignedUsers || []).some((u) => idsEqual(u, userId)) ||
      (task.statusByUser || []).some((s) => idsEqual(s.user, userId)) ||
      (await userBelongsToTaskGroups(task, userId));
    if (!isCreator && !isAssignee) {
      return { status: 403, error: 'Only the task assignee or creator can request a due date extension.' };
    }

    const statusLower = normalizeStatusLower(task.overallStatus);
    if (BLOCKED_TASK_STATUSES.has(statusLower)) {
      return { status: 409, error: 'Completed or cancelled tasks cannot be extended.' };
    }

    const ownerUserIds = [
      ...new Set([
        ...(task.assignedUsers || []).map(normalizeId),
        normalizeId(task.createdBy),
      ].filter(Boolean)),
    ];

    return {
      doc: task,
      company: userCompanyId || null,
      companyCode: normalizeCompanyCode(task.companyCode) || userCompanyCode,
      branch: task.branch || user.branch || null,
      departmentId: normalizeId(user.department),
      taskId: task._id,
      projectId: null,
      clientId: null,
      title: task.title || 'Untitled Task',
      currentStatus: statusLower || 'pending',
      currentDueDate: task.dueDateTime || null,
      ownerUserIds,
    };
  }

  if (entityType === 'client') {
    if (!mongoose.Types.ObjectId.isValid(taskId)) return { status: 400, error: 'Valid taskId is required.' };
    const task = await ClientTask.findById(taskId);
    if (!task) return { status: 404, error: 'Client task not found.' };
    const client = task.clientId ? await Client.findById(task.clientId).select('client company companyCode branch').lean() : null;
    const targetCompanyCode = normalizeCompanyCode(client?.companyCode);
    if (targetCompanyCode && userCompanyCode && targetCompanyCode !== userCompanyCode) {
      return { status: 403, error: 'Client task belongs to another company.' };
    }

    const isAssignee = !task.assigneeId || idsEqual(task.assigneeId, userId);
    if (!isAssignee && !isPrivilegedRole(user)) {
      return { status: 403, error: 'Only the assigned team member can request an extension for this client task.' };
    }

    const statusLower = normalizeStatusLower(task.completed ? 'completed' : task.status);
    if (BLOCKED_TASK_STATUSES.has(statusLower)) {
      return { status: 409, error: 'Completed or cancelled tasks cannot be extended.' };
    }

    return {
      doc: task,
      company: userCompanyId || null,
      companyCode: targetCompanyCode || userCompanyCode,
      branch: client?.branch || user.branch || null,
      departmentId: normalizeId(user.department),
      taskId: task._id,
      projectId: null,
      clientId: task.clientId || null,
      clientName: client?.client || client?.company || '',
      title: task.name || 'Client Task',
      currentStatus: statusLower || 'pending',
      currentDueDate: task.dueDate || null,
      ownerUserIds: [normalizeId(task.assigneeId) || userId].filter(Boolean),
    };
  }

  if (entityType === 'project_task') {
    if (!mongoose.Types.ObjectId.isValid(projectId) || !mongoose.Types.ObjectId.isValid(taskId)) {
      return { status: 400, error: 'Valid projectId and taskId are required.' };
    }
    const project = await Project.findById(projectId);
    if (!project) return { status: 404, error: 'Project not found.' };
    if (!isSameTenant(user, { companyId: project.company, companyCode: project.companyCode })) {
      return { status: 403, error: 'Project belongs to another company.' };
    }

    const task = project.tasks.id(taskId);
    if (!task) return { status: 404, error: 'Project task not found.' };

    const isAssignee =
      idsEqual(task.assignedTo, userId) ||
      (task.assignedUsers || []).some((u) => idsEqual(u, userId));
    const isProjectMember =
      idsEqual(project.createdBy, userId) ||
      (project.managers || []).some((m) => idsEqual(m, userId)) ||
      (project.users || []).some((u) => idsEqual(u, userId));
    if (!isAssignee && !isProjectMember) {
      return { status: 403, error: 'Only project members or assignees can request an extension.' };
    }

    const statusLower = normalizeStatusLower(task.status);
    if (BLOCKED_TASK_STATUSES.has(statusLower)) {
      return { status: 409, error: 'Completed or cancelled tasks cannot be extended.' };
    }

    const ownerUserIds = [
      ...new Set([
        normalizeId(task.assignedTo),
        ...(task.assignedUsers || []).map(normalizeId),
        normalizeId(task.createdBy),
      ].filter(Boolean)),
    ];

    return {
      doc: project,
      subTask: task,
      company: project.company || userCompanyId || null,
      companyCode: normalizeCompanyCode(project.companyCode) || userCompanyCode,
      branch: project.branch || user.branch || null,
      departmentId: normalizeId(user.department),
      taskId: task._id,
      projectId: project._id,
      clientId: null,
      projectName: project.projectName || '',
      title: task.title || 'Project Task',
      currentStatus: statusLower || 'pending',
      currentDueDate: task.dueDateTime || task.dueDate || null,
      ownerUserIds: ownerUserIds.length ? ownerUserIds : [userId],
    };
  }

  if (entityType === 'project') {
    if (!mongoose.Types.ObjectId.isValid(projectId)) {
      return { status: 400, error: 'Valid projectId is required.' };
    }
    const project = await Project.findById(projectId);
    if (!project) return { status: 404, error: 'Project not found.' };
    if (!isSameTenant(user, { companyId: project.company, companyCode: project.companyCode })) {
      return { status: 403, error: 'Project belongs to another company.' };
    }

    const isMember =
      idsEqual(project.createdBy, userId) ||
      (project.managers || []).some((m) => idsEqual(m, userId)) ||
      (project.users || []).some((u) => idsEqual(u, userId));
    if (!isMember && !isPrivilegedRole(user)) {
      return { status: 403, error: 'Only members or managers of this project can request an end date extension.' };
    }

    const statusLower = normalizeStatusLower(project.status);
    if (BLOCKED_PROJECT_STATUSES.has(statusLower)) {
      return { status: 409, error: 'Completed or cancelled projects cannot be extended.' };
    }

    const ownerUserIds = [
      ...new Set([
        ...(project.managers || []).map(normalizeId),
        ...(project.users || []).map(normalizeId),
        normalizeId(project.createdBy),
      ].filter(Boolean)),
    ];

    return {
      doc: project,
      company: project.company || userCompanyId || null,
      companyCode: normalizeCompanyCode(project.companyCode) || userCompanyCode,
      branch: project.branch || user.branch || null,
      departmentId: normalizeId(user.department),
      taskId: null,
      projectId: project._id,
      clientId: null,
      projectName: project.projectName || '',
      title: project.projectName || 'Untitled Project',
      currentStatus: statusLower || 'active',
      currentDueDate: project.endDate || null,
      ownerUserIds: ownerUserIds.length ? ownerUserIds : [userId],
    };
  }

  return { status: 400, error: 'Unsupported entityType.' };
};

/**
 * POST /api/tasks/all/extension-requests
 * Any authorized user asks to extend the due/end date of a task or project.
 */
exports.createExtensionRequest = async (req, res) => {
  try {
    const entityType = normalizeEntityType(req.body?.entityType);
    if (!entityType || !ENTITY_TYPES.includes(entityType)) {
      return res.status(400).json({ success: false, message: 'Invalid entityType.' });
    }

    const taskId = req.body?.taskId || null;
    const projectId = req.body?.projectId || null;
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    const userId = normalizeId(req.user?._id || req.user?.id);

    const target = await resolveExtensionTarget({ entityType, taskId, projectId, user: req.user });
    if (target.error) {
      return res.status(target.status || 400).json({ success: false, message: target.error });
    }

    const dueChoice = computeDueDateChoice({
      requestedDueDateRaw: req.body?.requestedDueDate,
      daysRaw: req.body?.days,
      currentDueDate: target.currentDueDate,
    });
    if (dueChoice.error) {
      return res.status(400).json({ success: false, message: dueChoice.error });
    }

    const duplicateFilter = {
      entityType,
      status: 'pending',
      ...(target.taskId ? { taskId: target.taskId } : { taskId: null }),
      ...(target.projectId ? { projectId: target.projectId } : { projectId: null }),
    };
    const existingPending = await ExtensionRequest.findOne(duplicateFilter).lean();
    if (existingPending) {
      return res.status(409).json({
        success: false,
        message: 'An extension request is already pending for this item.',
      });
    }

    let legacySubRequestId = null;
    if (entityType === 'project_task' && target.doc && target.subTask) {
      const subId = new mongoose.Types.ObjectId();
      legacySubRequestId = subId;
      target.subTask.extensionRequests = target.subTask.extensionRequests || [];
      target.subTask.extensionRequests.push({
        _id: subId,
        requestedBy: userId,
        days: Math.min(60, Math.max(1, dueChoice.extraDays)),
        reason,
        requestedDueDate: dueChoice.requestedDueDate,
        status: 'pending',
      });
      target.subTask.activityLogs.push({
        type: 'update',
        description: `Requested due date extension to ${dueChoice.requestedDueDate.toISOString().slice(0, 10)}`,
        performedBy: userId,
        remark: reason || undefined,
      });
      target.doc.markModified('tasks');
      await target.doc.save();
    }

    const requestDoc = await ExtensionRequest.create({
      company: target.company,
      companyCode: target.companyCode,
      branch: target.branch,
      departmentId: target.departmentId,
      entityType,
      taskId: target.taskId,
      projectId: target.projectId,
      clientId: target.clientId,
      legacySubRequestId,
      title: target.title,
      projectName: target.projectName || '',
      clientName: target.clientName || '',
      currentStatus: target.currentStatus,
      requestedBy: userId,
      ownerUserIds: target.ownerUserIds,
      currentDueDate: target.currentDueDate,
      requestedDueDate: dueChoice.requestedDueDate,
      extraDays: dueChoice.extraDays,
      reason,
      status: 'pending',
    });

    const companyApproverIds = await resolveCompanyApproverUserIds({
      companyId: target.company,
      companyCode: target.companyCode,
      excludeUserId: userId,
    });
    // Project managers hear about requests on their own project too. They get a link to the
    // project page: they may not have Company All Task access, and that link would show them 403.
    const projectManagerIds = (entityType === 'project' || entityType === 'project_task') && target.doc
      ? [...new Set([...(target.doc.managers || []).map(normalizeId), normalizeId(target.doc.createdBy)])]
          .filter((id) => id && id !== userId && !companyApproverIds.includes(id))
      : [];

    const itemLabel = entityType === 'project' ? `project "${target.title}"` : `"${target.title}"`;
    const baseNotification = {
      type: 'extension_request_created',
      title: 'Date extension requested',
      message: `${req.user?.name || 'An employee'} asked to extend ${itemLabel} by ${dueChoice.extraDays} day${dueChoice.extraDays === 1 ? '' : 's'}`,
      actor: userId,
      company: target.company,
      priority: 'medium',
    };
    const baseData = {
      extensionRequestId: requestDoc._id,
      entityType,
      taskId: target.taskId,
      projectId: target.projectId,
    };

    if (companyApproverIds.length) {
      const approverPath = '/ciisUser/company-all-task?tab=extension-requests';
      notifyDirectUsers({
        ...baseNotification,
        userIds: companyApproverIds,
        targetPath: approverPath,
        data: { ...baseData, targetPath: approverPath },
      }).catch((err) => console.error('Extension notification error:', err.message));
    }

    if (projectManagerIds.length && target.projectId) {
      const projectPath = `/ciisUser/project/${target.projectId}`;
      notifyDirectUsers({
        ...baseNotification,
        userIds: projectManagerIds,
        targetPath: projectPath,
        data: { ...baseData, targetPath: projectPath },
      }).catch((err) => console.error('Extension notification error:', err.message));
    }

    const populated = await ExtensionRequest.findById(requestDoc._id)
      .populate('requestedBy', 'name email jobRole companyRole department')
      .populate('decidedBy', 'name email')
      .lean();

    return res.status(201).json({
      success: true,
      message: 'Extension request sent to Company All Task approvers.',
      request: populated,
    });
  } catch (error) {
    console.error('Error creating extension request:', error);
    return res.status(500).json({ success: false, message: 'Could not submit extension request.' });
  }
};

/**
 * GET /api/tasks/all/extension-requests
 * Lists extension requests for Company All Task queue or for the requester (`?mine=1`).
 */
exports.listExtensionRequests = async (req, res) => {
  try {
    const userId = normalizeId(req.user?._id || req.user?.id);
    const companyId = getUserCompanyId(req.user);
    const companyCode = getUserCompanyCode(req.user);
    const mineOnly = req.query.mine === '1' || req.query.mine === 'true';
    const authority = await getAuthorityContext(req.user);

    if (!mineOnly && !authority.canView && !authority.canApprove) {
      return res.status(403).json({
        success: false,
        message: 'You do not have Company All Task permission to view extension requests.',
      });
    }

    const tenantClauses = [];
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) tenantClauses.push({ company: companyId });
    if (companyCode) tenantClauses.push({ companyCode });

    const baseQuery = tenantClauses.length ? { $or: tenantClauses } : { requestedBy: userId };

    if (mineOnly) {
      baseQuery.$and = [
        {
          $or: [{ requestedBy: userId }, { ownerUserIds: userId }],
        },
      ];
    }

    const statusParam = normalizeStatusLower(req.query.status || 'all');
    const entityTypeParam = normalizeEntityType(req.query.entityType) || normalizeStatusLower(req.query.entityType || 'all');
    const filterUserId = normalizeId(req.query.userId);
    const search = String(req.query.search || '').trim();

    const query = { ...baseQuery };
    if (['pending', 'approved', 'rejected'].includes(statusParam)) {
      query.status = statusParam;
    }
    if (ENTITY_TYPES.includes(entityTypeParam)) {
      query.entityType = entityTypeParam;
    }
    if (filterUserId && mongoose.Types.ObjectId.isValid(filterUserId)) {
      query.$and = [
        ...(query.$and || []),
        { $or: [{ requestedBy: filterUserId }, { ownerUserIds: filterUserId }] },
      ];
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query.$and = [
        ...(query.$and || []),
        { $or: [{ title: regex }, { projectName: regex }, { clientName: regex }, { reason: regex }] },
      ];
    }

    const allScopedDocs = await ExtensionRequest.find(query)
      .populate('requestedBy', 'name email jobRole companyRole department branch')
      .populate('ownerUserIds', 'name email')
      .populate('decidedBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    const scopedDocs = mineOnly
      ? allScopedDocs
      : allScopedDocs.filter((item) => matchesScope(item, authority.scope));

    // Also compute overall tab counts for the viewer (ignoring status filter)
    const countQuery = { ...baseQuery };
    if (filterUserId && mongoose.Types.ObjectId.isValid(filterUserId)) {
      countQuery.$and = [
        ...(countQuery.$and || []),
        { $or: [{ requestedBy: filterUserId }, { ownerUserIds: filterUserId }] },
      ];
    }
    const allForCountsRaw = await ExtensionRequest.find(countQuery)
      .select('status branch departmentId')
      .lean();
    const allForCounts = mineOnly
      ? allForCountsRaw
      : allForCountsRaw.filter((item) => matchesScope(item, authority.scope));

    const counts = {
      all: allForCounts.length,
      pending: allForCounts.filter((d) => d.status === 'pending').length,
      approved: allForCounts.filter((d) => d.status === 'approved').length,
      rejected: allForCounts.filter((d) => d.status === 'rejected').length,
    };

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const total = scopedDocs.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const start = (page - 1) * limit;
    const paginated = scopedDocs.slice(start, start + limit);

    return res.status(200).json({
      success: true,
      requests: paginated,
      counts,
      canApprove: authority.canApprove,
      pagination: { page, limit, total, totalPages },
    });
  } catch (error) {
    console.error('Error listing extension requests:', error);
    return res.status(500).json({ success: false, message: 'Could not load extension requests.' });
  }
};

/**
 * GET /api/tasks/all/extension-requests/my-status
 * Lightweight map of latest extension request per task/project for current user.
 */
exports.getMyExtensionRequests = async (req, res) => {
  try {
    const userId = normalizeId(req.user?._id || req.user?.id);
    if (!userId) return res.status(401).json({ success: false, message: 'Not authorized' });

    const rows = await ExtensionRequest.find({
      $or: [{ requestedBy: userId }, { ownerUserIds: userId }],
    })
      .select('entityType taskId projectId status requestedDueDate approvedDueDate extraDays reason decisionNote createdAt decidedAt')
      .sort({ createdAt: -1 })
      .limit(250)
      .lean();

    const byTarget = {};
    for (const row of rows) {
      const key =
        row.entityType === 'project'
          ? `project:${normalizeId(row.projectId)}`
          : row.entityType === 'project_task'
          ? `project_task:${normalizeId(row.projectId)}:${normalizeId(row.taskId)}`
          : `${row.entityType}:${normalizeId(row.taskId)}`;
      if (!byTarget[key]) {
        byTarget[key] = row;
      }
    }

    return res.status(200).json({
      success: true,
      requests: rows,
      byTarget,
    });
  } catch (error) {
    console.error('Error fetching my extension statuses:', error);
    return res.status(500).json({ success: false, message: 'Could not load extension status.' });
  }
};

const applyApprovedDueDateToTarget = async (requestDoc, finalDueDate, actorUser) => {
  const actorId = normalizeId(actorUser?._id || actorUser?.id);
  const actorName = actorUser?.name || 'Approver';
  const formattedDate = finalDueDate.toISOString().slice(0, 10);

  if (requestDoc.entityType === 'self' || requestDoc.entityType === 'assigned') {
    const task = await Task.findById(requestDoc.taskId);
    if (!task) return { missing: 'Original task no longer exists.' };

    task.dueDateTime = finalDueDate;
    task.markedOverdueAt = null;
    task.overdueNotified = false;
    if (task.reminderSettings && Array.isArray(task.reminderSettings.sentKeys)) {
      task.reminderSettings.sentKeys = [];
    }

    if (normalizeStatusLower(task.overallStatus) === 'overdue') {
      task.overallStatus = 'pending';
    }
    if (Array.isArray(task.statusByUser)) {
      task.statusByUser.forEach((entry) => {
        if (normalizeStatusLower(entry.status) === 'overdue') {
          entry.status = 'pending';
          entry.updatedAt = new Date();
          entry.statusChangedAt = new Date();
          entry.remarks = `Due date extended to ${formattedDate}`;
        }
      });
    }
    task.statusHistory = task.statusHistory || [];
    task.statusHistory.push({
      status: normalizeStatusLower(task.overallStatus) || 'pending',
      changedBy: actorId,
      changedByType: 'approver',
      remarks: `Due date extended to ${formattedDate} by ${actorName}`,
    });
    task.remarks = task.remarks || [];
    task.remarks.push({
      user: actorId,
      userName: actorName,
      text: `Approved due date extension to ${formattedDate}${requestDoc.decisionNote ? ` (${requestDoc.decisionNote})` : ''}`,
      createdAt: new Date(),
    });
    task.lastEditedBy = actorId;
    task.lastEditedByName = actorName;
    task.lastEditedAt = new Date();
    task.lastEditChanges = `Due date extended to ${formattedDate}`;
    task.lastActivityAt = new Date();
    await task.save();
    return { targetPath: '/ciisUser/task-management' };
  }

  if (requestDoc.entityType === 'client') {
    const task = await ClientTask.findById(requestDoc.taskId);
    if (!task) return { missing: 'Original client task no longer exists.' };

    task.dueDate = finalDueDate;
    task.dueDateSource = 'manual';
    if (task.reminderSettings && Array.isArray(task.reminderSettings.sentKeys)) {
      task.reminderSettings.sentKeys = [];
    }
    if (normalizeStatusLower(task.status) === 'overdue' && !task.completed) {
      task.status = 'pending';
      task.statusChangedAt = new Date();
    }
    task.remarks = task.remarks || [];
    task.remarks.push({
      text: `Approved due date extension to ${formattedDate}${requestDoc.decisionNote ? ` (${requestDoc.decisionNote})` : ''}`,
      user: actorId,
      userName: actorName,
      createdAt: new Date(),
    });
    task.activityLogs = task.activityLogs || [];
    task.activityLogs.push({
      action: 'due_date_extended',
      user: actorId,
      userName: actorName,
      description: `Due date extended to ${formattedDate}`,
      newValues: { dueDate: finalDueDate },
      createdAt: new Date(),
    });
    task.lastEditedBy = actorId;
    task.lastEditedByName = actorName;
    task.lastEditedAt = new Date();
    task.lastEditChanges = `Due date extended to ${formattedDate}`;
    await task.save();
    return { targetPath: '/ciisUser/task-management' };
  }

  if (requestDoc.entityType === 'project_task') {
    const project = await Project.findById(requestDoc.projectId);
    if (!project) return { missing: 'Original project no longer exists.' };
    const task = project.tasks.id(requestDoc.taskId);
    if (!task) return { missing: 'Original project task no longer exists.' };

    task.dueDate = finalDueDate;
    task.dueDateTime = finalDueDate;
    if (task.reminderSettings && Array.isArray(task.reminderSettings.sentKeys)) {
      task.reminderSettings.sentKeys = [];
    }
    if (['pending', 'overdue'].includes(normalizeStatusLower(task.status))) {
      task.status = finalDueDate < new Date() ? 'overdue' : 'pending';
    }
    syncLegacyProjectSubRequest(task, requestDoc._id, requestDoc.legacySubRequestId, (sub) => {
      sub.status = 'approved';
      sub.decidedBy = actorId;
      sub.decidedAt = new Date();
    });
    task.activityLogs.push({
      type: 'update',
      description: `Extension approved: new due date ${formattedDate}`,
      performedBy: actorId,
      remark: requestDoc.decisionNote || undefined,
    });
    task.updatedAt = new Date();
    project.markModified('tasks');
    await project.save();
    return { targetPath: `/ciisUser/project/${project._id}` };
  }

  if (requestDoc.entityType === 'project') {
    const project = await Project.findById(requestDoc.projectId);
    if (!project) return { missing: 'Original project no longer exists.' };

    project.endDate = finalDueDate;
    project.notifications = project.notifications || [];
    project.notifications.push({
      title: 'Project end date extended',
      message: `End date extended to ${formattedDate} by ${actorName}`,
      type: 'project_updated',
      relatedTo: 'project',
      referenceId: project._id,
      createdBy: actorId,
    });
    await project.save();
    return { targetPath: `/ciisUser/project/${project._id}` };
  }

  return { missing: 'Unsupported target type.' };
};

/**
 * PATCH /api/tasks/all/extension-requests/:requestId/decide
 * Approves or rejects a pending extension request. Requires PageManagement `approve`
 * access on Company All Task (`company-all-task`) or Company Owner role.
 */
exports.decideExtensionRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return res.status(400).json({ success: false, message: 'Invalid requestId.' });
    }

    const authority = await getAuthorityContext(req.user);
    if (!authority.canApprove) {
      return res.status(403).json({
        success: false,
        message: 'Only users granted Approve Extensions permission in Page Management (or Company Owner) can accept or reject requests.',
      });
    }

    const approve = req.body?.approve === true || req.body?.approve === 'true';
    const decisionNote = String(req.body?.decisionNote || '').trim().slice(0, 500);
    const adjustedDueDateRaw = req.body?.adjustedDueDate || null;

    const requestDoc = await ExtensionRequest.findById(requestId);
    if (!requestDoc) {
      return res.status(404).json({ success: false, message: 'Extension request not found.' });
    }
    if (!isSameTenant(req.user, { companyId: requestDoc.company, companyCode: requestDoc.companyCode })) {
      return res.status(403).json({ success: false, message: 'Extension request belongs to another company.' });
    }
    if (!authority.isOwner && !matchesScope(requestDoc, authority.scope)) {
      return res.status(403).json({
        success: false,
        message: 'This request is outside your configured branch or department approval scope.',
      });
    }
    if (requestDoc.status !== 'pending') {
      return res.status(409).json({ success: false, message: 'This extension request has already been decided.' });
    }

    let finalDueDate = requestDoc.requestedDueDate;
    if (approve && adjustedDueDateRaw) {
      const parsedAdjusted = parseRequestedDateInput(adjustedDueDateRaw);
      if (!parsedAdjusted || parsedAdjusted.getTime() <= Date.now()) {
        return res.status(400).json({ success: false, message: 'Adjusted due date must be in the future.' });
      }
      finalDueDate = parsedAdjusted;
    }

    const actorId = normalizeId(req.user?._id || req.user?.id);
    const decidedAt = new Date();
    // Claim the request atomically: if two approvers click at the same time, only one wins.
    const claimed = await ExtensionRequest.findOneAndUpdate(
      { _id: requestDoc._id, status: 'pending' },
      {
        $set: {
          status: approve ? 'approved' : 'rejected',
          decidedBy: actorId,
          decidedAt,
          decisionNote,
          approvedDueDate: approve ? finalDueDate : null,
        },
      },
      { new: true }
    );
    if (!claimed) {
      return res.status(409).json({ success: false, message: 'This extension request has already been decided.' });
    }
    requestDoc.status = claimed.status;
    requestDoc.decidedBy = actorId;
    requestDoc.decidedAt = decidedAt;
    requestDoc.decisionNote = decisionNote;
    requestDoc.approvedDueDate = claimed.approvedDueDate;

    let targetPath = requestDoc.entityType === 'project' || requestDoc.entityType === 'project_task'
      ? `/ciisUser/project/${requestDoc.projectId}`
      : '/ciisUser/task-management';

    if (approve) {
      let outcome;
      try {
        outcome = await applyApprovedDueDateToTarget(requestDoc, finalDueDate, req.user);
      } catch (applyErr) {
        await ExtensionRequest.updateOne(
          { _id: requestDoc._id },
          { $set: { status: 'pending', decidedBy: null, decidedAt: null, decisionNote: '', approvedDueDate: null } }
        );
        throw applyErr;
      }
      if (outcome.missing) {
        // The task/project is gone: put the request back so it isn't shown as approved.
        await ExtensionRequest.updateOne(
          { _id: requestDoc._id },
          { $set: { status: 'pending', decidedBy: null, decidedAt: null, decisionNote: '', approvedDueDate: null } }
        );
        return res.status(404).json({ success: false, message: outcome.missing });
      }
      if (outcome.targetPath) targetPath = outcome.targetPath;
    } else if (requestDoc.entityType === 'project_task' && requestDoc.projectId && requestDoc.taskId) {
      const project = await Project.findById(requestDoc.projectId);
      const task = project?.tasks?.id(requestDoc.taskId);
      if (project && task) {
        syncLegacyProjectSubRequest(task, requestDoc._id, requestDoc.legacySubRequestId, (sub) => {
          sub.status = 'rejected';
          sub.decidedBy = actorId;
          sub.decidedAt = new Date();
        });
        task.activityLogs.push({
          type: 'update',
          description: 'Due date extension request was rejected',
          performedBy: actorId,
          remark: decisionNote || undefined,
        });
        project.markModified('tasks');
        await project.save();
      }
    }

    const requesterId = normalizeId(requestDoc.requestedBy);
    if (requesterId && requesterId !== actorId) {
      const formattedNewDate = finalDueDate.toISOString().slice(0, 10);
      notifyDirectUsers({
        userIds: [requesterId],
        targetPath,
        type: 'extension_request_decided',
        title: approve ? 'Date extension approved' : 'Date extension rejected',
        message: approve
          ? `Your end date for "${requestDoc.title}" was extended to ${formattedNewDate}`
          : `Your extension request for "${requestDoc.title}" was rejected${decisionNote ? `: ${decisionNote}` : ''}`,
        actor: actorId,
        company: requestDoc.company,
        data: {
          extensionRequestId: requestDoc._id,
          entityType: requestDoc.entityType,
          taskId: requestDoc.taskId,
          projectId: requestDoc.projectId,
          targetPath,
        },
        priority: 'medium',
      }).catch((err) => console.error('Extension decision notification error:', err.message));
    }

    const populated = await ExtensionRequest.findById(requestDoc._id)
      .populate('requestedBy', 'name email jobRole companyRole department')
      .populate('ownerUserIds', 'name email')
      .populate('decidedBy', 'name email')
      .lean();

    return res.status(200).json({
      success: true,
      message: approve ? 'Extension request approved and due date updated.' : 'Extension request rejected.',
      request: populated,
    });
  } catch (error) {
    console.error('Error deciding extension request:', error);
    return res.status(500).json({ success: false, message: 'Could not process extension decision.' });
  }
};

exports._internal = {
  normalizeEntityType,
  computeDueDateChoice,
  parseRequestedDateInput,
  getCompanyApproveAuthority: getAuthorityContext,
  matchesScope,
  applyApprovedDueDateToTarget,
};

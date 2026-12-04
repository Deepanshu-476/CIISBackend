const mongoose = require('mongoose');
const { getCached, setCached, invalidateCache } = require('../../utils/inMemoryCache');

const {
  Task,
  ClientTask,
  Client,
  Project,
  Group,
  User,
  ActivityLog,
  parsePositiveInt,
  getCleanTaskDateRange,
  normalizeTaskStatus,
  isTaskOverdueForStatus,
  calculateUnifiedTaskStats,
  groupTasksByDate,
  sortTasksNewestFirst,
  paginateTasks,
  getRequestCompanyCode,
  applyCleanListFilters,
  sendCleanTaskList,
  normalizeProjectTaskStatus,
  getProjectTaskAssignedBy,
  getTaskCompletionDate,
  getTaskStatusChangeDate,
  getTaskReportDate,
  getTaskSourceAwareDate,
  TASK_USER_POPULATE_FIELDS,
  TASK_GROUP_POPULATE_FIELDS,
  TASK_CREATOR_POPULATE_FIELDS
} = require('./taskHelper');

const Attendance = require('../models/Attendance');
const PagePermission = require('../../models/PagePermission');

const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const getIndiaDayRange = (value = new Date()) => {
  const date = value instanceof Date ? value : new Date(value);
  const validDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const shifted = new Date(validDate.getTime() + INDIA_OFFSET_MS);
  const start = new Date(Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  ) - INDIA_OFFSET_MS);
  const end = new Date(start.getTime() + (24 * 60 * 60 * 1000) - 1);
  return { start, end };
};

const isPresentForTaskCards = (attendance) => {
  const status = String(attendance?.status || '').trim().toUpperCase();
  return Boolean(status && status !== 'ABSENT' && !status.includes('LEAVE'));
};

const normalizeIdList = (value) => {
  const input = Array.isArray(value) ? value : value ? [value] : [];
  return [...new Set(input
    .map(item => {
      if (!item) return '';
      if (typeof item === 'object') return String(item._id || item.id || item.value || '').trim();
      return String(item).trim();
    })
    .filter(Boolean)
  )];
};

const canViewAllBranchData = (user = {}) => {
  if (user.isCompanyOwner === true || user.isSuperAdmin === true || user.superAdmin === true) return true;
  const companyRole = String(user.companyRole || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const jobRole = String(user.jobRole || user.role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ['owner', 'company_owner', 'companyowner', 'admin', 'career_infowis_admin'].includes(companyRole) ||
    ['admin', 'career_infowis_admin'].includes(jobRole);
};

const getUserBranchIds = (user = {}) => normalizeIdList([
  user.branch,
  user.branchId,
  user.branchDetails,
  ...(Array.isArray(user.assignedBranches) ? user.assignedBranches : [])
]);

const applyBranchUserFilter = (query, req, currentUser = req.user || {}) => {
  const requestedBranch = req.query?.branch || req.query?.branchId;
  const appendBranchCondition = condition => {
    query.$and = Array.isArray(query.$and) ? [...query.$and, condition] : [condition];
    return query;
  };

  if (!requestedBranch) {
    const accessibleBranchIds = getUserBranchIds(currentUser);
    if (!canViewAllBranchData(currentUser)) {
      if (accessibleBranchIds.length === 0) {
        query._id = null;
        return query;
      }
      return appendBranchCondition({
        $or: [
          { branch: { $in: accessibleBranchIds } },
          { assignedBranches: { $in: accessibleBranchIds } }
        ]
      });
    }
    return query;
  }

  const requestedBranchId = String(requestedBranch);
  const accessibleBranchIds = getUserBranchIds(req.user || {});
  if (!canViewAllBranchData(req.user) && !accessibleBranchIds.includes(requestedBranchId)) {
    query._id = null;
    return query;
  }

  return appendBranchCondition({
    $or: [
      { branch: requestedBranchId },
      { assignedBranches: requestedBranchId }
    ]
  });
};

// Company All Task is configured in Page Management. For a user explicitly
// granted access there, its branch/department scope must take precedence over
// the default employee-only (own department) filter.
const getCompanyAllTaskPageScope = async (currentUser = {}) => {
  const companyId = currentUser.company?._id || currentUser.company || currentUser.companyId;
  const userId = String(currentUser._id || currentUser.id || '');
  if (!companyId || !userId) return null;

  const page = await PagePermission.findOne({
    company: companyId,
    $or: [
      { path: '/ciisUser/company-all-task' },
      { pageKey: 'company-all-task' }
    ]
  }).select('viewUsers editUsers deleteUsers approvers userAccessScopes').lean();
  if (!page) return null;

  const userMatches = entry => String(entry?.user?._id || entry?.user || entry || '') === userId;
  const hasDirectAccess = ['viewUsers', 'editUsers', 'deleteUsers', 'approvers']
    .some(field => (page[field] || []).some(userMatches));
  const scopes = (page.userAccessScopes || []).filter(scope => userMatches(scope));
  if (!hasDirectAccess && scopes.length === 0) return null;

  // A direct access entry without an explicit scope is global. Empty arrays in
  // an explicit scope likewise mean "All Branches / All Departments".
  if (scopes.length === 0) return { branchIds: [], departmentIds: [] };

  const branchIds = [...new Set(scopes.flatMap(scope => (scope.branchIds || [])
    .map(value => String(value?._id || value || '')).filter(Boolean)))];
  const departmentIds = [...new Set(scopes.flatMap(scope => (scope.departmentIds || [])
    .map(value => String(value?._id || value || '')).filter(Boolean)))];
  return {
    branchIds: scopes.some(scope => !(scope.branchIds || []).length) ? [] : branchIds,
    departmentIds: scopes.some(scope => !(scope.departmentIds || []).length) ? [] : departmentIds
  };
};

// Users the current user may see on Company All Task (web + app). Shared by the
// overview list and by the per-employee task/stats endpoints.
const buildCompanyAllTaskUserQuery = async (currentUser, req = {}) => {
  const isOwnerScope = canViewAllBranchData(currentUser);
  // Company All Task is an employee workspace. Client portal accounts must
  // never be returned here, otherwise they appear as a "Client" department.
  const query = {
    isActive: true,
    companyRole: { $not: /^client$/i }
  };

  if (currentUser.company) query.company = currentUser.company;
  else if (currentUser.companyCode) query.companyCode = currentUser.companyCode;

  const pageScope = isOwnerScope ? null : await getCompanyAllTaskPageScope(currentUser);
  if (pageScope) {
    if (pageScope.departmentIds.length > 0) {
      query.department = { $in: pageScope.departmentIds };
    }
    if (pageScope.branchIds.length > 0) {
      query.$and = [
        ...(Array.isArray(query.$and) ? query.$and : []),
        {
          $or: [
            { branch: { $in: pageScope.branchIds } },
            { assignedBranches: { $in: pageScope.branchIds } }
          ]
        }
      ];
    }
  } else {
    // Without a Page Management entry HR and Manager keep every department
    // (still limited to their branches below); other employees see their own.
    const roleText = String(currentUser.companyRole || currentUser.jobRole || currentUser.role || '').trim().toLowerCase();
    if (!isOwnerScope && !['hr', 'manager'].includes(roleText) && currentUser.department) {
      query.department = currentUser.department;
    }
  }
  // Page Management visibility can narrow access further, but it must never
  // let HR or Manager escape their profile's assigned branch scope.
  applyBranchUserFilter(query, req, currentUser);
  return query;
};

const loadTaskViewer = req => User.findById(req.user?.id || req.user?._id)
  .select('name role companyRole jobRole company companyCode department branch assignedBranches isCompanyOwner isSuperAdmin superAdmin')
  .lean();

// The subset of `userIds` the current user may see; self is always allowed.
const filterVisibleUserIds = async (req, userIds = []) => {
  const ids = [...new Set(userIds.map(id => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return [];
  const currentUser = await loadTaskViewer(req);
  if (!currentUser) return [];
  const selfId = String(currentUser._id);
  const others = ids.filter(id => id !== selfId && mongoose.Types.ObjectId.isValid(id));
  const visible = new Set(ids.includes(selfId) ? [selfId] : []);
  if (others.length) {
    const query = await buildCompanyAllTaskUserQuery(currentUser, { user: currentUser, query: {} });
    delete query.isActive; // finished/inactive employees keep their history visible
    const andParts = [query, { _id: { $in: others } }];
    const rows = await User.find({ $and: andParts }).select('_id').lean();
    rows.forEach(row => visible.add(String(row._id)));
  }
  return ids.filter(id => visible.has(id));
};

const denyIfUserNotVisible = async (req, res) => {
  if ((await filterVisibleUserIds(req, [req.params.userId])).length) return false;
  res.status(403).json({ success: false, message: 'You do not have access to this employee' });
  return true;
};

const escapeRegex = value => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getAssigneeNameAliases = value => {
  const name = String(value || '').trim();
  if (!name) return [];

  const aliases = new Set([name]);
  const firstName = name.split(/\s+/).find(Boolean);
  if (firstName && firstName.length >= 3) {
    aliases.add(firstName);
  }

  return [...aliases];
};

const buildAssigneeNameConditions = names => {
  const aliases = [...new Set(
    (Array.isArray(names) ? names : [names])
      .flatMap(getAssigneeNameAliases)
      .map(name => String(name || '').trim())
      .filter(Boolean)
  )];

  return aliases.flatMap(name => ([
    { assignee: name },
    { assignee: { $regex: `^${escapeRegex(name)}$`, $options: 'i' } }
  ]));
};


// Log fields read by getTaskStatusChangeDate / getTaskCompletionDate.
const STATS_LOG_FIELDS = ['type', 'action', 'field', 'previousStatus', 'newStatus', 'status', 'newValue', 'newValues.status',
  'description', 'remarks', 'performedAt', 'changedAt', 'createdAt'];

const queryAllUserTasks = async (userId, companyCode, queryOptions = {}, companyId = null) => {
  const targetUserId = userId.toString();
  const isStatsOnly = Boolean(queryOptions.onlyStats);

  const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
  const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

  let targetUser = queryOptions.prefetchedUser;
  let groupIds = queryOptions.prefetchedGroups;
  let clientIds = queryOptions.prefetchedClientIds;

  if (!targetUser && !isStatsOnly) {
    targetUser = await User.findById(userId).select('name email company companyCode').lean();
  }

  if (!groupIds) {
    const groups = await Group.find({ members: userId, isActive: true }).select('_id').lean();
    groupIds = groups.map(g => g._id);
  }

  if (!clientIds) {
    const clients = await Client.find(companyFilter ? { companyCode: companyFilter } : {}).select('_id').lean();
    clientIds = clients.map(c => c._id);
  }

  const range = getCleanTaskDateRange({
    period: queryOptions.fromDate || queryOptions.toDate ? 'all' : queryOptions.period,
    fromDate: queryOptions.fromDate,
    toDate: queryOptions.toDate
  });
  const priority = queryOptions.priority && queryOptions.priority !== 'all'
    ? String(queryOptions.priority).toLowerCase()
    : '';
  const hasSearch = String(queryOptions.search || '').trim();
  const dateOr = range ? [
    { dueDateTime: range },
    { dueDate: range },
    { completionDate: range },
    { completedAt: range },
    { inProgressSince: range },
    { 'statusHistory.changedAt': range }
  ] : null;

  const personalQuery = {
    isActive: true,
    companyCode: companyFilter,
    $or: [{ assignedUsers: userId }, { assignedGroups: { $in: groupIds } }, { createdBy: userId }]
  };
  if (dateOr) personalQuery.$and = [{ $or: dateOr }];
  if (priority) personalQuery.priority = new RegExp(`^${priority}$`, 'i');
  if (hasSearch) {
    personalQuery.$and = [
      ...(personalQuery.$and || []),
      { $or: [{ title: new RegExp(hasSearch, 'i') }, { description: new RegExp(hasSearch, 'i') }] }
    ];
  }

  const clientQuery = {
    ...(companyFilter ? { clientId: { $in: clientIds } } : {}),
    $or: [
      { assigneeId: userId },
      { assignee: targetUserId },
      ...buildAssigneeNameConditions([targetUser?.name, targetUser?.email])
    ].filter(condition => Object.values(condition)[0])
  };
  if (dateOr) {
    clientQuery.$and = [
      ...(clientQuery.$and || []),
      {
        $or: [
          { dueDate: range },
          { dueDateTime: range },
          { completionDate: range },
          { completedAt: range },
          { inProgressSince: range },
          { 'activityLogs.performedAt': range }
        ]
      }
    ];
  }
  if (priority) clientQuery.priority = new RegExp(`^${priority}$`, 'i');
  if (hasSearch) {
    clientQuery.$and = [
      ...(clientQuery.$and || []),
      { $or: [{ name: new RegExp(hasSearch, 'i') }, { description: new RegExp(hasSearch, 'i') }] }
    ];
  }

  const projectTaskElemMatch = {
    $and: [{
      $or: [{ assignedTo: userId }, { assignedUsers: userId }]
    }]
  };
  if (range) {
    projectTaskElemMatch.$and.push({
      $or: [
        { dueDate: range },
        { dueDateTime: range },
        { completionDate: range },
        { completedAt: range },
        { inProgressSince: range },
        { 'activityLogs.performedAt': range },
        {
          status: { $in: ['pending', 'in-progress', 'inprogress', 'onhold', 'on-hold', 'reopen'] },
          $or: [{ dueDate: { $exists: false } }, { dueDate: null }]
        }
      ]
    });
  }
  if (priority) projectTaskElemMatch.priority = new RegExp(`^${priority}$`, 'i');

  const projectCompanyIds = normalizeIdList([companyId, targetUser?.company]);
  const projectCompanyClauses = [
    ...(companyFilter ? [{ companyCode: companyFilter }] : []),
    ...(projectCompanyIds.length > 0 ? [{ company: { $in: projectCompanyIds } }] : []),
    { users: userId }
  ];
  const projectQuery = {
    ...(projectCompanyClauses.length > 0 ? { $or: projectCompanyClauses } : {}),
    tasks: { $elemMatch: projectTaskElemMatch }
  };

  let personalQueryExec = Task.find(personalQuery);
  let clientQueryExec = ClientTask.find(clientQuery);
  let projectQueryExec = Project.find(projectQuery);

  if (isStatsOnly) {
    // Logs only decide a task's report date for a date range (getTaskReportDate);
    // fetch just the fields those helpers read, and none without a range.
    // Full logs made a 20-user stats request move megabytes per user.
    const filterFrom = queryOptions.fromDate || queryOptions.startDate;
    const filterTo = queryOptions.toDate || queryOptions.endDate;
    const filterRange = getCleanTaskDateRange({ period: filterFrom || filterTo ? 'all' : queryOptions.period, fromDate: filterFrom, toDate: filterTo });
    const logFields = prefix => filterRange
      ? STATS_LOG_FIELDS.map(field => `${prefix}.${field}`).join(' ')
      : '';
    // Without a range only this user's status is read, and the first entry is
    // the one used (statusByUser.find below). Some tasks carry thousands of
    // repeated status entries, so the full arrays are fetched only for ranges.
    const userIdValues = mongoose.Types.ObjectId.isValid(targetUserId)
      ? [new mongoose.Types.ObjectId(targetUserId), targetUserId]
      : [targetUserId];
    personalQueryExec = personalQueryExec
      .select(filterRange
        ? 'createdBy assignedUsers overallStatus statusByUser statusHistory dueDate dueDateTime priority inProgressSince completionDate completedAt'
        : {
          createdBy: 1, assignedUsers: 1, overallStatus: 1, dueDate: 1, dueDateTime: 1, priority: 1,
          inProgressSince: 1, completionDate: 1, completedAt: 1,
          statusByUser: { $elemMatch: { user: { $in: userIdValues } } },
        })
      .lean();
    clientQueryExec = clientQueryExec
      .select(`assignee assigneeId status completed dueDate priority inProgressSince completionDate completedAt ${logFields('activityLogs')}`)
      .lean();
    projectQueryExec = projectQueryExec
      .select(`tasks._id tasks.assignedTo tasks.assignedUsers tasks.status tasks.dueDate tasks.priority tasks.inProgressSince tasks.completionDate tasks.completedAt ${logFields('tasks.activityLogs')}`)
      .lean();
  } else {
    personalQueryExec = personalQueryExec
      .select('title description dueDate dueDateTime priority overallStatus statusByUser statusHistory completionDate assignedUsers assignedGroups createdBy companyCode taskFor onHoldReleasedAt createdAt updatedAt remarks checkpoints lastEditedBy lastEditedByName lastEditedAt lastEditChanges')
      .populate('assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('assignedGroups', TASK_GROUP_POPULATE_FIELDS)
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .populate('statusHistory.changedBy', TASK_USER_POPULATE_FIELDS)
      .populate('remarks.user', TASK_USER_POPULATE_FIELDS)
      .sort({ createdAt: -1 })
      .lean();

    clientQueryExec = clientQueryExec
      .select('name description dueDate priority status completed clientId service createdAt updatedAt assignee assigneeId activityLogs remarks checkpoints lastEditedBy lastEditedByName lastEditedAt lastEditChanges')
      .populate('clientId', 'client name email company phone companyCode')
      .populate('assigneeId', TASK_USER_POPULATE_FIELDS)
      .populate('activityLogs.user', TASK_USER_POPULATE_FIELDS)
      .populate('remarks.user', TASK_USER_POPULATE_FIELDS)
      .sort({ createdAt: -1 })
      .lean();

    projectQueryExec = projectQueryExec
      .select([
        'projectName',
        'description',
        'createdBy',
        'createdAt',
        'updatedAt',
        'tasks._id',
        'tasks.title',
        'tasks.description',
        'tasks.assignedTo',
        'tasks.assignedUsers',
        'tasks.dueDate',
        'tasks.priority',
        'tasks.status',
        'tasks.createdBy',
        'tasks.createdAt',
        'tasks.updatedAt',
        'tasks.activityLogs',
        'tasks.remarks',
        'tasks.checkpoints',
        'tasks.lastEditedBy',
        'tasks.lastEditedByName',
        'tasks.lastEditedAt',
        'tasks.lastEditChanges'
      ].join(' '))
      .populate('createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .populate('tasks.assignedTo', TASK_USER_POPULATE_FIELDS)
      .populate('tasks.assignedUsers', TASK_USER_POPULATE_FIELDS)
      .populate('tasks.createdBy', TASK_CREATOR_POPULATE_FIELDS)
      .populate('tasks.activityLogs.performedBy', TASK_USER_POPULATE_FIELDS)
      .lean();
  }

  const [personalTasks, clientTasks, projectTasks] = await Promise.all([
    personalQueryExec,
    clientQueryExec,
    projectQueryExec
  ]);

  const personalFormatted = personalTasks.map(t => {
    const userStatus = normalizeTaskStatus(
      t.statusByUser?.find(item => item.user?.toString() === userId.toString())?.status || t.overallStatus || 'pending'
    );
    const createdById = (t.createdBy?._id || t.createdBy)?.toString();
    const taskSource = createdById === userId.toString() ? 'self' : 'assigned';
    const isOverdue = isTaskOverdueForStatus(t.dueDateTime || t.dueDate, userStatus, t);
    const displayStatus = isOverdue ? 'overdue' : userStatus;

    return {
      ...t,
      title: t.title || 'Untitled Task',
      description: t.description || '',
      dueDate: t.dueDateTime || t.dueDate,
      dueDateTime: t.dueDateTime || t.dueDate,
      priority: String(t.priority || 'Medium').toLowerCase(),
      status: displayStatus,
      userStatus,
      source: taskSource,
      taskSource,
      __taskSource: taskSource,
      remarks: Array.isArray(t.remarks) ? t.remarks : []
    };
  });

  const clientFormatted = clientTasks.map(t => {
    const clientStatus = t.completed ? 'completed' : normalizeTaskStatus(t.status || 'pending');
    const isOverdue = isTaskOverdueForStatus(t.dueDate, clientStatus, t);
    const displayStatus = isOverdue ? 'overdue' : clientStatus;

    return {
      _id: t._id,
      title: t.name || 'Untitled Task',
      description: t.description || t.name || '',
      dueDate: t.dueDate,
      dueDateTime: t.dueDate,
      completed: t.completed,
      priority: String(t.priority || 'Medium').toLowerCase(),
      status: displayStatus,
      userStatus: clientStatus,
      clientName: t.clientId?.client || t.clientId?.name || t.clientId?.company || 'Unknown Client',
      clientCompany: t.clientId?.company || '',
      service: t.service || '',
      createdAt: t.createdAt,
      activityLogs: Array.isArray(t.activityLogs) ? t.activityLogs : [],
      remarks: Array.isArray(t.remarks) ? t.remarks : [],
      source: 'client',
      taskSource: 'client',
      __taskSource: 'client'
    };
  });

  const projectFormatted = [];
  projectTasks.forEach(project => {
    (project.tasks || []).forEach(task => {
      const assignedTo = task.assignedTo?._id || task.assignedTo;
      const isAssignedToUser = assignedTo?.toString() === targetUserId
        || (task.assignedUsers || []).some(user => String(user?._id || user) === targetUserId);
      if (!isAssignedToUser) return;

      const projectStatus = normalizeProjectTaskStatus(task.status);
      const isOverdue = isTaskOverdueForStatus(task.dueDate, projectStatus, task);
      const displayStatus = isOverdue ? 'overdue' : projectStatus;
      const assignedBy = getProjectTaskAssignedBy(task, project);

      projectFormatted.push({
        _id: task._id,
        projectId: project._id,
        title: task.title || 'Untitled Project Task',
        description: task.description || project.description || '',
        dueDate: task.dueDate,
        dueDateTime: task.dueDate,
        completionDate: task.completionDate || null,
        completedAt: task.completedAt || task.completionDate || null,
        priority: String(task.priority || 'medium').toLowerCase(),
        status: displayStatus,
        userStatus: projectStatus,
        projectName: project.projectName,
        projectTaskId: task._id,
        activityLogs: Array.isArray(task.activityLogs) ? task.activityLogs : [],
        remarks: Array.isArray(task.remarks) ? task.remarks : [],
        checkpoints: Array.isArray(task.checkpoints) ? task.checkpoints : [],
        createdAt: task.createdAt || project.createdAt,
        updatedAt: task.updatedAt || project.updatedAt,
        lastActivityAt: task.updatedAt || task.createdAt || project.updatedAt || project.createdAt,
        source: 'project',
        taskSource: 'project',
        __taskSource: 'project'
      });
    });
  });

  return [...personalFormatted, ...clientFormatted, ...projectFormatted];
};


const getFilterDate = (task, dateField) => {
  const normalizedField = String(dateField || '').toLowerCase();
  if (normalizedField === 'createdat' || normalizedField === 'createddate') return task.createdAt;
  if (normalizedField === 'completedat' || normalizedField === 'completiondate') return getTaskCompletionDate(task) || task.completionDate || task.completedAt;
  return getTaskReportDate(task);
};

const getFilterStatus = (task) => {
  const status = normalizeTaskStatus(task.userStatus || task.status || task.overallStatus || 'pending');
  return isTaskOverdueForStatus(task.dueDateTime || task.dueDate, status, task) ? 'overdue' : status;
};

const filterUserTasks = (tasks, queryParams) => {
  const fromDate = queryParams.fromDate || queryParams.startDate;
  const toDate = queryParams.toDate || queryParams.endDate;
  const { status, search, period, priority, dateField, taskType } = queryParams;
  const range = getCleanTaskDateRange({ period: fromDate || toDate ? 'all' : period, fromDate, toDate });
  const query = search ? String(search).trim().toLowerCase() : '';

  return tasks.filter(t => {
    if (status && status !== 'all') {
      const requestedStatus = normalizeTaskStatus(status);
      if (getFilterStatus(t) !== requestedStatus) return false;
    }
    if (priority && priority !== 'all' && String(t.priority || '').toLowerCase() !== String(priority).toLowerCase()) {
      return false;
    }
    if (taskType && taskType !== 'all') {
      const requestedType = String(taskType).toLowerCase().trim();
      const actualType = String(t.source || t.taskSource || t.__taskSource || 'personal').toLowerCase();
      if (requestedType === 'personal' && !['self', 'personal'].includes(actualType)) return false;
      if (requestedType === 'project' && actualType !== 'project') return false;
      if (requestedType === 'client' && actualType !== 'client') return false;
    }
    if (query) {
      const haystack = [t.title, t.description, t.clientName, t.projectName].map(v => String(v || '').toLowerCase()).join(' ');
      if (!haystack.includes(query)) return false;
    }
    if (range) {
      const field = String(dateField || '').trim().toLowerCase();
      if (field === 'createdat' || field === 'createddate') {
        const d = t.createdAt ? new Date(t.createdAt) : null;
        if (!d || isNaN(d.getTime())) return false;
        if (range.$gte && d < range.$gte) return false;
        if (range.$lte && d > range.$lte) return false;
        return true;
      }
      if (field === 'duedate' || field === 'duedatetime') {
        const d = (t.dueDateTime || t.dueDate) ? new Date(t.dueDateTime || t.dueDate) : null;
        if (!d || isNaN(d.getTime())) return false;
        if (range.$gte && d < range.$gte) return false;
        if (range.$lte && d > range.$lte) return false;
        return true;
      }
      if (field === 'completedat' || field === 'completiondate') {
        const d = (t.completionDate || t.completedAt) ? new Date(t.completionDate || t.completedAt) : null;
        if (!d || isNaN(d.getTime())) return false;
        if (range.$gte && d < range.$gte) return false;
        if (range.$lte && d > range.$lte) return false;
        return true;
      }

      const reportDate = getTaskReportDate(t);
      const reportDateValue = reportDate ? new Date(reportDate) : null;
      const hasMatchingDate = reportDateValue && !isNaN(reportDateValue.getTime()) &&
        (!range.$gte || reportDateValue >= range.$gte) &&
        (!range.$lte || reportDateValue <= range.$lte);

      if (!hasMatchingDate) {
        return false;
      }
    }
    return true;
  });
};

const mapWithConcurrency = async (items, limit, mapper) => {
  const results = new Array(items.length);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  });

  await Promise.all(workers);
  return results;
};

const calculateUserStatusCounts = (filtered) => {
  const counts = {
    total: filtered.length,
    pending: 0,
    'in-progress': 0,
    completed: 0,
    overdue: 0,
    rejected: 0,
    onhold: 0,
    reopen: 0,
    cancelled: 0
  };

  let personalCount = 0;
  let projectCount = 0;
  let clientCount = 0;

  filtered.forEach(task => {
    let rawStatus = task.userStatus || task.status || task.overallStatus || 'pending';
    let status = normalizeTaskStatus(rawStatus);
    if (isTaskOverdueForStatus(task.dueDateTime || task.dueDate, status, task)) {
      status = 'overdue';
    }
    if (counts[status] !== undefined) {
      counts[status] += 1;
    } else {
      counts.pending += 1;
    }

    const src = String(task.source || task.taskSource || task.__taskSource || '').toLowerCase();
    if (src === 'project') projectCount += 1;
    else if (src === 'client') clientCount += 1;
    else personalCount += 1;
  });

  const total = filtered.length;
  const toStat = (count) => ({
    count,
    percentage: total > 0 ? Math.round((count / total) * 100) : 0
  });

  return {
    total,
    pending: toStat(counts.pending),
    inProgress: toStat(counts['in-progress']),
    completed: toStat(counts.completed),
    overdue: toStat(counts.overdue),
    rejected: toStat(counts.rejected),
    onhold: toStat(counts.onhold),
    onHold: toStat(counts.onhold),
    reopen: toStat(counts.reopen),
    cancelled: toStat(counts.cancelled),
    personal: toStat(personalCount),
    project: toStat(projectCount),
    client: toStat(clientCount),
    work: toStat(projectCount + clientCount)
  };
};


// /tasks/all and /tasks/all/stats both rebuild the user's whole merged list from four sources
// (personal, assigned, client and project tasks) on every request, including each page change.
// The filtered list is kept for 5s per user and filter set, so the list, its stats and its
// pages share one build; any task/project/client write clears it (see server.js), so a user's
// own change shows at once. The app and web backends are separate processes, and cron jobs
// write directly, so their changes show within 5s.
const TASK_LIST_CACHE_TTL_MS = 5 * 1000;
const TASK_LIST_CACHE_PREFIX = 'task-list|';
const pendingTaskLists = new Map();
const PAGE_QUERY_KEYS = new Set(['page', 'limit', 'all', 'noPagination', '_', 't']);

const getMergedTaskList = (req, view, fetchers) => {
  const query = Object.keys(req.query || {})
    .filter(key => !PAGE_QUERY_KEYS.has(key))
    .sort()
    .map(key => `${key}=${String(req.query[key])}`)
    .join('&');
  const key = `${TASK_LIST_CACHE_PREFIX}${String(req.user?._id || req.user?.id)}|${view}|${query}`;
  const cached = getCached(key);
  if (cached) return Promise.resolve(cached);
  if (pendingTaskLists.has(key)) return pendingTaskLists.get(key);

  const build = (async () => {
    const {
      fetchPersonalTaskList,
      fetchAssignedToMeTaskList,
      fetchAssignedClientTaskList,
      fetchAssignedProjectTaskList
    } = require('./taskHelper');
    const list = view === 'all'
      ? (await Promise.all([
        fetchPersonalTaskList(req),
        fetchAssignedToMeTaskList(req),
        fetchAssignedClientTaskList(req),
        fetchAssignedProjectTaskList(req)
      ])).flat()
      : await fetchers[view](req);
    return setCached(key, applyCleanListFilters(list, req), TASK_LIST_CACHE_TTL_MS);
  })().finally(() => pendingTaskLists.delete(key));
  pendingTaskLists.set(key, build);
  return build;
};

exports.invalidateTaskListCache = () => invalidateCache(TASK_LIST_CACHE_PREFIX);

exports.getAllMyTaskViews = async (req, res) => {
  try {
    const {
      fetchPersonalTaskList,
      fetchAssignedToMeTaskList,
      fetchAssignedClientTaskList,
      fetchAssignedProjectTaskList
    } = require('./taskHelper');

    const requestedView = String(req.query.view || req.query.taskType || req.query.type || 'all').trim().toLowerCase();
    const fetchers = {
      self: fetchPersonalTaskList,
      personal: fetchPersonalTaskList,
      'my-personal-task': fetchPersonalTaskList,
      'my-personal-tasks': fetchPersonalTaskList,
      assigned: fetchAssignedToMeTaskList,
      'assigned-to-me': fetchAssignedToMeTaskList,
      client: fetchAssignedClientTaskList,
      'client-tasks': fetchAssignedClientTaskList,
      project: fetchAssignedProjectTaskList,
      'project-tasks': fetchAssignedProjectTaskList
    };
    const view = requestedView === 'all' || Object.prototype.hasOwnProperty.call(fetchers, requestedView)
      ? requestedView
      : 'all';
    const filteredList = await getMergedTaskList(req, view, fetchers);
    return sendCleanTaskList(res, filteredList, view, 'source-aware', req);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


exports.getAllMyTaskStats = async (req, res) => {
  try {
    const {
      fetchPersonalTaskList,
      fetchAssignedToMeTaskList,
      fetchAssignedClientTaskList,
      fetchAssignedProjectTaskList
    } = require('./taskHelper');

    const requestedView = String(req.query.view || req.query.taskType || req.query.type || 'all').trim().toLowerCase();
    const fetchers = {
      self: fetchPersonalTaskList,
      personal: fetchPersonalTaskList,
      'my-personal-task': fetchPersonalTaskList,
      'my-personal-tasks': fetchPersonalTaskList,
      assigned: fetchAssignedToMeTaskList,
      'assigned-to-me': fetchAssignedToMeTaskList,
      client: fetchAssignedClientTaskList,
      'client-tasks': fetchAssignedClientTaskList,
      project: fetchAssignedProjectTaskList,
      'project-tasks': fetchAssignedProjectTaskList
    };
    const view = requestedView === 'all' || Object.prototype.hasOwnProperty.call(fetchers, requestedView)
      ? requestedView
      : 'all';
    const filteredList = await getMergedTaskList(req, view, fetchers);
    return res.json({ success: true, view, stats: calculateUnifiedTaskStats(filteredList) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};


const enrichTasksWithActivityAndRemarks = async (tasks) => {
  if (!Array.isArray(tasks) || tasks.length === 0) return tasks;

  const personalTaskIds = tasks
    .filter(t => !t.source || t.source === 'personal' || t.source === 'assigned' || t.source === 'self')
    .map(t => t._id)
    .filter(Boolean);

  let activityLogsByTaskId = {};
  if (personalTaskIds.length > 0) {
    try {
      const dbLogs = await ActivityLog.find({ task: { $in: personalTaskIds } })
        .populate('user', 'name role email')
        .sort({ createdAt: -1 })
        .lean();

      dbLogs.forEach(log => {
        const tId = log.task?.toString();
        if (!activityLogsByTaskId[tId]) activityLogsByTaskId[tId] = [];
        activityLogsByTaskId[tId].push({
          _id: log._id,
          action: log.action || 'update',
          user: log.user,
          userName: log.user?.name || log.userName || 'User',
          description: log.description || 'Task activity',
          oldValues: log.oldValues,
          newValues: log.newValues,
          createdAt: log.createdAt
        });
      });
    } catch (logErr) {
      console.error('Error fetching ActivityLogs in allTaskController:', logErr);
    }
  }

  return tasks.map(task => {
    let activityLogs = [];

    if (task.source === 'client') {
      activityLogs = (Array.isArray(task.activityLogs) ? task.activityLogs : []).map(log => ({
        _id: log._id,
        action: log.action || 'update',
        user: log.user,
        userName: log.userName || log.user?.name || 'User',
        description: log.description || 'Task activity',
        oldValues: log.oldValues,
        newValues: log.newValues,
        createdAt: log.createdAt || task.updatedAt
      }));
      if (activityLogs.length === 0 && task.createdAt) {
        activityLogs.push({
          _id: `create_${task._id}`,
          action: 'task_created',
          userName: task.assigneeName || 'System',
          description: `Task created for client ${task.clientName || 'Client'}`,
          createdAt: task.createdAt
        });
      }
    } else if (task.source === 'project') {
      activityLogs = (Array.isArray(task.activityLogs) ? task.activityLogs : []).map(log => ({
        _id: log._id,
        action: log.type || log.action || 'update',
        user: log.performedBy || log.user,
        userName: log.performedBy?.name || log.userName || 'User',
        description: log.remarks || log.description || 'Project task activity',
        createdAt: log.performedAt || log.createdAt || task.updatedAt
      }));
      if (activityLogs.length === 0 && task.createdAt) {
        activityLogs.push({
          _id: `create_${task._id}`,
          action: 'task_created',
          userName: task.assignedByName || 'System',
          description: `Project task created for ${task.projectName || 'Project'}`,
          createdAt: task.createdAt
        });
      }
    } else {
      const tId = task._id?.toString();
      const logs = activityLogsByTaskId[tId] || [];
      if (logs.length > 0) {
        activityLogs = logs;
      } else {
        const fallback = [];
        if (Array.isArray(task.statusHistory) && task.statusHistory.length > 0) {
          task.statusHistory.forEach(sh => {
            fallback.push({
              _id: `sh_${sh._id || Math.random()}`,
              action: 'status_updated',
              user: sh.changedBy,
              userName: sh.changedBy?.name || 'User',
              description: sh.remarks || `Status changed to ${sh.status}`,
              createdAt: sh.changedAt || task.updatedAt
            });
          });
        }
        if (task.createdAt) {
          fallback.push({
            _id: `create_${task._id}`,
            action: task.taskFor === 'self' ? 'self_task_created' : 'task_created',
            user: task.createdBy,
            userName: task.createdBy?.name || 'User',
            description: `Task created: ${task.title || 'Task'}`,
            createdAt: task.createdAt
          });
        }
        activityLogs = fallback;
      }
    }

    activityLogs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    return {
      ...task,
      activityLogs,
      remarks: Array.isArray(task.remarks) ? task.remarks : []
    };
  });
};

exports.getUserAllTasksPaginated = async (req, res) => {
  try {
    const { userId } = req.params;
    if (await denyIfUserNotVisible(req, res)) return;
    const isExport = req.query.export === 'true' || req.query.all === 'true';
    const page = parsePositiveInt(req.query.page, 1);
    const limit = isExport
      ? parsePositiveInt(req.query.limit, 5000, 10000)
      : parsePositiveInt(req.query.limit, 10, 50);

    const allTasks = await queryAllUserTasks(userId, req.user.companyCode, req.query, req.user.company?._id || req.user.company);
    const filtered = filterUserTasks(allTasks, req.query);
    const statsFiltered = filterUserTasks(allTasks, { ...req.query, status: 'all' });

    const sortedFiltered = sortTasksNewestFirst(filtered);

    const total = sortedFiltered.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const start = (safePage - 1) * limit;
    const tasks = sortedFiltered.slice(start, start + limit);
    const enrichedTasks = await enrichTasksWithActivityAndRemarks(tasks);

    const calculatedStats = calculateUserStatusCounts(statsFiltered);

    res.json({
      success: true,
      userId,
      tasks: enrichedTasks,
      pagination: {
        page: safePage,
        limit,
        total,
        pages,
        hasNext: safePage * limit < total,
        hasPrev: safePage > 1
      },
      statusCounts: calculatedStats
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};


exports.getUserTaskStats = async (req, res) => {
  try {
    const { userId } = req.params;
    if (await denyIfUserNotVisible(req, res)) return;
    const allTasks = await queryAllUserTasks(userId, req.user.companyCode, req.query, req.user.company?._id || req.user.company);
    const filtered = filterUserTasks(allTasks, req.query);

    const statusCounts = calculateUserStatusCounts(filtered);

    res.json({
      success: true,
      statusCounts
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getUsersTaskStatsBatch = async (req, res) => {
  try {
    const userIds = await filterVisibleUserIds(req, Array.isArray(req.body?.userIds) ? req.body.userIds : []);

    if (userIds.length === 0) {
      return res.json({ success: true, statsByUser: {} });
    }

    const companyCode = req.user.companyCode;
    const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
    const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

    const [prefetchedClients, allGroups, prefetchedUsers] = await Promise.all([
      Client.find(companyFilter ? { companyCode: companyFilter } : {}).select('_id').lean(),
      Group.find({ members: { $in: userIds }, isActive: true }).select('_id members').lean(),
      User.find({ _id: { $in: userIds } }).select('name email company companyCode').lean()
    ]);

    const prefetchedClientIds = prefetchedClients.map(c => c._id);
    const groupIdsByUser = new Map();
    userIds.forEach(uId => groupIdsByUser.set(uId, []));
    allGroups.forEach(g => {
      (g.members || []).forEach(m => {
        const mStr = String(m._id || m);
        if (groupIdsByUser.has(mStr)) groupIdsByUser.get(mStr).push(g._id);
      });
    });
    const usersMap = new Map(prefetchedUsers.map(u => [String(u._id), u]));

    const queryParams = {
      ...req.query,
      ...(req.body?.filters || {}),
      onlyStats: true,
      prefetchedClientIds
    };

    const entries = await mapWithConcurrency(userIds, 10, async (userId) => {
      try {
        const userOpts = {
          ...queryParams,
          prefetchedGroups: groupIdsByUser.get(userId),
          prefetchedUser: usersMap.get(userId)
        };
        const allTasks = await queryAllUserTasks(userId, companyCode, userOpts, req.user.company?._id || req.user.company);
        const filtered = filterUserTasks(allTasks, queryParams);
        return [userId, calculateUserStatusCounts(filtered)];
      } catch (err) {
        return [userId, calculateUserStatusCounts([])];
      }
    });

    res.json({
      success: true,
      statsByUser: Object.fromEntries(entries)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getCompanyAllTaskOverview = async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id || req.user._id).lean();
    if (!currentUser) {
      return res.status(401).json({ success: false, message: 'User not found' });
    }

    const query = await buildCompanyAllTaskUserQuery(currentUser, req);

    const users = await User.find(query)
      .select('name email phone role companyRole jobRole employeeType employeeId company department companyCode branch assignedBranches isActive dateOfJoining createdAt')
      .sort({ name: 1 })
      .lean();
    const { start: todayStart, end: todayEnd } = getIndiaDayRange();
    const attendanceRecords = await Attendance.find({
      user: { $in: users.map(user => user._id) },
      date: { $gte: todayStart, $lte: todayEnd }
    }).select('user status inTime outTime date isClockedIn').lean();
    const attendanceByUser = new Map(
      attendanceRecords.map(record => [String(record.user), record])
    );
    const usersWithAttendance = users
      .map(user => ({
        ...user,
        todayAttendance: attendanceByUser.get(String(user._id)) || null
      }));

    const includeStats = String(req.query.includeStats || '').toLowerCase() === 'true';
    if (!includeStats) {
      return res.json({
        success: true,
        users: usersWithAttendance,
        statsByUser: {},
        summary: {
          totalUsers: usersWithAttendance.length,
          totalTasks: 0,
          statsDeferred: true,
        }
      });
    }

    const companyCode = req.user.companyCode || currentUser.companyCode;
    const baseCode = typeof companyCode === 'string' ? companyCode.split('-')[0].trim() : '';
    const companyFilter = baseCode ? { $regex: new RegExp('^' + baseCode + '(-|$)', 'i') } : companyCode;

    const userIds = usersWithAttendance.map(u => String(u._id));
    const [prefetchedClients, allGroups] = await Promise.all([
      Client.find(companyFilter ? { companyCode: companyFilter } : {}).select('_id').lean(),
      Group.find({ members: { $in: userIds }, isActive: true }).select('_id members').lean()
    ]);

    const prefetchedClientIds = prefetchedClients.map(c => c._id);
    const groupIdsByUser = new Map();
    userIds.forEach(uId => groupIdsByUser.set(uId, []));
    allGroups.forEach(g => {
      (g.members || []).forEach(m => {
        const mStr = String(m._id || m);
        if (groupIdsByUser.has(mStr)) groupIdsByUser.get(mStr).push(g._id);
      });
    });
    const usersMap = new Map(usersWithAttendance.map(u => [String(u._id), u]));

    const queryParams = {
      period: req.query.fromDate || req.query.toDate ? 'all' : (req.query.period || 'today'),
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      status: req.query.status || 'all',
      priority: req.query.priority || 'all',
      taskType: req.query.taskType || 'all',
      search: req.query.search || '',
      branch: req.query.branch,
      branchId: req.query.branchId,
      onlyStats: true,
      prefetchedClientIds,
    };

    const entries = await mapWithConcurrency(usersWithAttendance, 10, async (user) => {
      const userId = String(user._id);
      try {
        const userOpts = {
          ...queryParams,
          prefetchedGroups: groupIdsByUser.get(userId),
          prefetchedUser: usersMap.get(userId)
        };
        const allTasks = await queryAllUserTasks(
          userId,
          companyCode,
          userOpts,
          req.user.company?._id || req.user.company || currentUser.company
        );
        const filtered = filterUserTasks(allTasks, queryParams);
        return [userId, calculateUserStatusCounts(filtered)];
      } catch {
        return [userId, calculateUserStatusCounts([])];
      }
    });

    const statsByUser = Object.fromEntries(entries);
    const usersWithStats = usersWithAttendance.map(user => ({
      ...user,
      taskStats: statsByUser[String(user._id)]
    }));

    res.json({
      success: true,
      users: usersWithStats,
      statsByUser,
      summary: {
        totalUsers: usersWithStats.length,
        totalTasks: Object.values(statsByUser).reduce((sum, item) => sum + Number(item?.total || 0), 0),
      }
    });
  } catch (err) {
    console.error('Company all task overview error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.queryAllUserTasks = queryAllUserTasks;
exports.filterUserTasks = filterUserTasks;
exports.calculateUserStatusCounts = calculateUserStatusCounts;

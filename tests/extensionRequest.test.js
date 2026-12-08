process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { ExtensionRequest } = require('../HR-CDS/models/ExtensionRequest');
const Task = require('../HR-CDS/models/Task');
const ClientTask = require('../HR-CDS/models/ClientTask');
const Client = require('../HR-CDS/models/Client');
const { Project } = require('../HR-CDS/models/Project');
const Company = require('../models/Company');
const Plan = require('../models/Plan');
const PagePermission = require('../models/PagePermission');
const User = require('../models/User');
const notificationService = require('../HR-CDS/utils/systemNotificationService');
notificationService.notifyDirectUsers = async () => ({});

const controller = require('../HR-CDS/controllers/extensionRequestController');
const { invalidateCache } = require('../utils/inMemoryCache');

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    return res;
  };
  return res;
};

const chainQuery = (result) => ({
  select() { return this; },
  populate() { return this; },
  sort() { return this; },
  limit() { return this; },
  lean: async () => result,
});

const companyId = new mongoose.Types.ObjectId().toString();
const branchA = new mongoose.Types.ObjectId().toString();
const branchB = new mongoose.Types.ObjectId().toString();
const requesterId = new mongoose.Types.ObjectId().toString();
const editorOnlyId = new mongoose.Types.ObjectId().toString();
const approverId = new mongoose.Types.ObjectId().toString();
const ownerId = new mongoose.Types.ObjectId().toString();

test('normalizeEntityType and computeDueDateChoice validate dates cleanly', () => {
  const { normalizeEntityType, computeDueDateChoice } = controller._internal;
  assert.equal(normalizeEntityType('personal'), 'self');
  assert.equal(normalizeEntityType('project-task'), 'project_task');
  assert.equal(normalizeEntityType('project'), 'project');
  assert.equal(normalizeEntityType('invalid'), '');

  const past = computeDueDateChoice({ requestedDueDateRaw: '2020-01-01', currentDueDate: null });
  assert.ok(past.error);

  const futureBase = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
  const earlierThanCurrent = computeDueDateChoice({
    requestedDueDateRaw: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    currentDueDate: futureBase,
  });
  assert.ok(earlierThanCurrent.error);

  const validDays = computeDueDateChoice({ daysRaw: 4, currentDueDate: futureBase });
  assert.equal(validDays.error, undefined);
  assert.equal(validDays.extraDays, 4);
  assert.ok(validDays.requestedDueDate.getTime() > futureBase.getTime());
});

test('createExtensionRequest works for personal task, client task, and project end date', async (t) => {
  invalidateCache('pagePermissions');
  const taskId = new mongoose.Types.ObjectId().toString();
  const clientTaskId = new mongoose.Types.ObjectId().toString();
  const clientId = new mongoose.Types.ObjectId().toString();
  const projectId = new mongoose.Types.ObjectId().toString();
  const createdPayloads = [];

  t.mock.method(Task, 'findById', async (id) => (
    String(id) === taskId
      ? {
          _id: taskId,
          title: 'Daily Audit',
          companyCode: 'CIIS',
          branch: branchA,
          createdBy: requesterId,
          assignedUsers: [requesterId],
          overallStatus: 'overdue',
          dueDateTime: new Date(Date.now() - 86400000),
        }
      : null
  ));
  t.mock.method(ClientTask, 'findById', async (id) => (
    String(id) === clientTaskId
      ? {
          _id: clientTaskId,
          name: 'GST Filing',
          clientId,
          assigneeId: requesterId,
          status: 'pending',
          completed: false,
          dueDate: new Date(Date.now() + 86400000),
        }
      : null
  ));
  t.mock.method(Client, 'findById', () => chainQuery({ _id: clientId, client: 'Acme Corp', companyCode: 'CIIS', branch: branchA }));
  t.mock.method(Project, 'findById', async (id) => (
    String(id) === projectId
      ? {
          _id: projectId,
          projectName: 'HRMS v2',
          company: companyId,
          companyCode: 'CIIS',
          branch: branchA,
          status: 'active',
          endDate: new Date(Date.now() + 2 * 86400000),
          users: [requesterId],
          managers: [],
          createdBy: ownerId,
        }
      : null
  ));
  t.mock.method(ExtensionRequest, 'findOne', () => chainQuery(null));
  t.mock.method(ExtensionRequest, 'create', async (doc) => {
    const id = new mongoose.Types.ObjectId();
    createdPayloads.push({ _id: id, ...doc });
    return { _id: id, ...doc };
  });
  t.mock.method(ExtensionRequest, 'findById', (id) => chainQuery(createdPayloads.find((p) => String(p._id) === String(id))));
  t.mock.method(PagePermission, 'findOne', () => chainQuery({ approvers: [{ user: approverId }] }));
  t.mock.method(User, 'find', () => chainQuery([{ _id: ownerId }]));

  const reqUser = { _id: requesterId, company: companyId, companyCode: 'CIIS', branch: branchA, name: 'Vansh' };

  // 1. Personal task extension
  const resTask = makeRes();
  await controller.createExtensionRequest(
    {
      user: reqUser,
      body: { entityType: 'personal', taskId, days: 3, reason: 'Need client confirmation' },
    },
    resTask
  );
  assert.equal(resTask.statusCode, 201);
  assert.equal(resTask.body.request.entityType, 'self');
  assert.equal(resTask.body.request.status, 'pending');

  // 2. Client task extension
  const resClient = makeRes();
  await controller.createExtensionRequest(
    {
      user: reqUser,
      body: {
        entityType: 'client',
        taskId: clientTaskId,
        requestedDueDate: new Date(Date.now() + 5 * 86400000).toISOString(),
        reason: 'Documents delayed',
      },
    },
    resClient
  );
  assert.equal(resClient.statusCode, 201);
  assert.equal(resClient.body.request.entityType, 'client');
  assert.equal(resClient.body.request.clientName, 'Acme Corp');

  // 3. Project end date extension
  const resProj = makeRes();
  await controller.createExtensionRequest(
    {
      user: reqUser,
      body: { entityType: 'project', projectId, days: 7, reason: 'QA cycle extended' },
    },
    resProj
  );
  assert.equal(resProj.statusCode, 201);
  assert.equal(resProj.body.request.entityType, 'project');
});

test('decideExtensionRequest enforces PageManagement approve grant and updates task/project on approval', async (t) => {
  invalidateCache('pagePermissions');
  const reqIdTask = new mongoose.Types.ObjectId().toString();
  const reqIdProj = new mongoose.Types.ObjectId().toString();
  const taskId = new mongoose.Types.ObjectId().toString();
  const projectId = new mongoose.Types.ObjectId().toString();
  const newDue = new Date(Date.now() + 5 * 86400000);

  t.mock.method(Company, 'findById', () => chainQuery({
    selectedPlan: new mongoose.Types.ObjectId(),
    allowedPages: ['company-all-task'],
  }));
  t.mock.method(Plan, 'findById', () => chainQuery({ allowedPages: ['company-all-task'] }));

  const permDoc = {
    path: '/ciisUser/company-all-task',
    pageKey: 'company-all-task',
    viewUsers: [{ user: editorOnlyId }],
    editUsers: [{ user: editorOnlyId }],
    approvers: [{ user: approverId }],
    userAccessScopes: [{ user: approverId, accessType: 'approve', branchIds: [branchA], departmentIds: [] }],
  };
  t.mock.method(PagePermission, 'find', () => chainQuery([permDoc]));
  t.mock.method(PagePermission, 'findOne', () => chainQuery(permDoc));

  const taskDoc = {
    _id: taskId,
    title: 'Fix Bug',
    dueDateTime: new Date(Date.now() - 86400000),
    overallStatus: 'overdue',
    statusByUser: [{ user: requesterId, status: 'overdue' }],
    reminderSettings: { enabled: true, sentKeys: ['k1'] },
    statusHistory: [],
    remarks: [],
    save: async function save() { return this; },
  };
  const projectDoc = {
    _id: projectId,
    projectName: 'Portal Launch',
    endDate: new Date(Date.now() + 86400000),
    notifications: [],
    save: async function save() { return this; },
  };

  const extTaskReq = {
    _id: reqIdTask,
    company: companyId,
    companyCode: 'CIIS',
    branch: branchA,
    entityType: 'assigned',
    taskId,
    title: 'Fix Bug',
    requestedBy: requesterId,
    requestedDueDate: newDue,
    status: 'pending',
    save: async function save() { return this; },
  };
  const extBranchBReq = {
    _id: reqIdProj,
    company: companyId,
    companyCode: 'CIIS',
    branch: branchB,
    entityType: 'project',
    projectId,
    title: 'Branch B Project',
    requestedBy: requesterId,
    requestedDueDate: newDue,
    status: 'pending',
    save: async function save() { return this; },
  };

  t.mock.method(ExtensionRequest, 'findById', (id) => {
    if (String(id) === reqIdTask) {
      return Object.assign(extTaskReq, {
        populate() { return this; },
        lean: async () => extTaskReq,
      });
    }
    if (String(id) === reqIdProj) {
      return Object.assign(extBranchBReq, {
        populate() { return this; },
        lean: async () => extBranchBReq,
      });
    }
    return chainQuery(null);
  });
  t.mock.method(Task, 'findById', async (id) => (String(id) === taskId ? taskDoc : null));
  t.mock.method(Project, 'findById', async (id) => (String(id) === projectId ? projectDoc : null));

  // 1. User with ONLY Edit/View (no Approve Extensions grant) gets 403
  const resForbidden = makeRes();
  await controller.decideExtensionRequest(
    {
      user: { _id: editorOnlyId, company: companyId, companyCode: 'CIIS', companyRole: 'employee' },
      params: { requestId: reqIdTask },
      body: { approve: true },
    },
    resForbidden
  );
  assert.equal(resForbidden.statusCode, 403);

  // 2. Approver scoped to branchA gets 403 on branchB request
  const resOutOfScope = makeRes();
  await controller.decideExtensionRequest(
    {
      user: { _id: approverId, company: companyId, companyCode: 'CIIS', companyRole: 'employee' },
      params: { requestId: reqIdProj },
      body: { approve: true },
    },
    resOutOfScope
  );
  assert.equal(resOutOfScope.statusCode, 403);

  // 3. Approver scoped to branchA approves branchA task -> clears overdue & sets new dueDateTime
  const resApproved = makeRes();
  await controller.decideExtensionRequest(
    {
      user: { _id: approverId, company: companyId, companyCode: 'CIIS', companyRole: 'employee', name: 'Manager' },
      params: { requestId: reqIdTask },
      body: { approve: true, decisionNote: 'Approved for QA' },
    },
    resApproved
  );
  assert.equal(resApproved.statusCode, 200);
  assert.equal(extTaskReq.status, 'approved');
  assert.equal(taskDoc.overallStatus, 'pending');
  assert.equal(taskDoc.statusByUser[0].status, 'pending');
  assert.equal(taskDoc.dueDateTime.getTime(), newDue.getTime());
  assert.deepEqual(taskDoc.reminderSettings.sentKeys, []);
});

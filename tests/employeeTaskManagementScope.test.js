const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
process.env.NODE_ENV = 'test';

const { Task, Client, ClientTask, Group, Project, User } = require('../HR-CDS/controllers/taskHelper');
const taskManagement = require('../HR-CDS/controllers/allTaskController');
const employeeTasks = require('../HR-CDS/controllers/taskController');

const id = () => new mongoose.Types.ObjectId();

async function call(handler, user, query, userId = user._id) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  await handler({ user, query, params: { userId: String(userId) } }, res);
  return res;
}

test('Employee Tasks shares Task Management membership and status counts', async t => {
  const mongo = await MongoMemoryServer.create();
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  await mongoose.connect(mongo.getUri());

  const company = id();
  const companyCode = 'TASKPARITY';
  const employee = { _id: id(), name: 'Test Employee', email: 'employee@example.com', company, companyCode };
  const coworker = { _id: id(), name: 'Coworker', company, companyCode };
  const outsider = { _id: id(), name: 'Other Company', company: id(), companyCode: 'OTHERTASKPARITY' };
  const groupId = id();
  const clientId = id();
  await Promise.all([
    User.collection.insertMany([employee, coworker, outsider]),
    Group.collection.insertOne({ _id: groupId, members: [employee._id], isActive: true, company, companyCode }),
    Client.collection.insertOne({ _id: clientId, client: 'Test Client', companyCode }),
    Task.collection.insertMany([
      { companyCode, isActive: true, title: 'Personal', createdBy: employee._id, taskFor: 'self',
        overallStatus: 'pending' },
      { companyCode, isActive: true, title: 'Direct assignment', createdBy: coworker._id, taskFor: 'others',
        assignedUsers: [employee._id], overallStatus: 'pending',
        statusByUser: [{ user: employee._id, status: 'pending' }, { user: employee._id, status: 'completed' }] },
      { companyCode, isActive: true, title: 'Group assignment', createdBy: coworker._id, taskFor: 'others',
        assignedGroups: [groupId], overallStatus: 'pending', dueDateTime: new Date(Date.now() - 60_000) },
      { companyCode, isActive: true, title: 'Created for coworker', createdBy: employee._id, taskFor: 'others',
        assignedUsers: [coworker._id], overallStatus: 'completed' },
      { companyCode, isActive: true, title: 'Legacy assignment', createdBy: coworker._id,
        assignedUsers: [employee._id], overallStatus: 'pending' }
    ]),
    ClientTask.collection.insertMany([
      { clientId, name: 'Client assignment', assignee: employee.email, completed: true },
      { clientId, name: 'Similar assignee name', assignee: 'Test Another', completed: true }
    ]),
    Project.collection.insertOne({
      projectName: 'Test Project', company, companyCode, createdBy: coworker._id,
      tasks: [
        { _id: id(), title: 'Project assignment', assignedTo: employee._id, status: 'pending' },
        { _id: id(), title: 'Secondary assignee only', assignedTo: coworker._id, assignedUsers: [employee._id], status: 'pending' }
      ]
    })
  ]);

  const params = { period: 'all', page: '1', limit: '50' };
  const [main, mainStats, employeeView, coworkerView] = await Promise.all([
    call(taskManagement.getAllMyTaskViews, employee, params),
    call(taskManagement.getAllMyTaskStats, employee, params),
    call(employeeTasks.getUserAllTasksPaginated, employee, { ...params, scope: 'task-management' }),
    call(employeeTasks.getUserAllTasksPaginated, coworker, { ...params, scope: 'task-management' }, employee._id)
  ]);
  assert.equal(main.statusCode, 200, JSON.stringify(main.body));
  assert.equal(mainStats.statusCode, 200, JSON.stringify(mainStats.body));
  assert.deepEqual(main.body.tasks.map(task => task.title).sort(),
    ['Client assignment', 'Direct assignment', 'Group assignment', 'Personal', 'Project assignment']);
  for (const view of [employeeView, coworkerView]) {
    assert.equal(view.statusCode, 200, JSON.stringify(view.body));
    assert.deepEqual(view.body.tasks.map(task => String(task._id)).sort(),
      main.body.tasks.map(task => String(task._id)).sort());
    assert.equal(view.body.pagination.total, main.body.pagination.total);
    for (const status of ['total', 'pending', 'inProgress', 'completed', 'overdue', 'onHold']) {
      assert.deepEqual(view.body.statusCounts[status], mainStats.body.stats[status], status);
    }
  }

  const paginated = await call(employeeTasks.getUserAllTasksPaginated, employee,
    { ...params, scope: 'task-management', limit: '2' });
  assert.equal(paginated.body.tasks.length, 2);
  assert.equal(paginated.body.pagination.total, 5);
  assert.equal(paginated.body.statusCounts.total, 5);

  const multiStatus = await call(employeeTasks.getUserAllTasksPaginated, employee,
    { ...params, scope: 'task-management', status: 'completed,overdue' });
  assert.deepEqual(multiStatus.body.tasks.map(task => task.title).sort(),
    ['Client assignment', 'Direct assignment', 'Group assignment']);
  assert.equal(multiStatus.body.pagination.total, 3);
  assert.equal(multiStatus.body.statusCounts.total, 5);

  const overdueView = await call(employeeTasks.getUserAllTasksPaginated, employee,
    { ...params, scope: 'task-management', status: 'overdue' });
  const pendingView = await call(employeeTasks.getUserAllTasksPaginated, employee,
    { ...params, scope: 'task-management', status: 'pending' });
  assert.deepEqual(overdueView.body.tasks.map(task => task.title), ['Group assignment']);
  assert.equal(overdueView.body.pagination.total, overdueView.body.statusCounts.overdue.count);
  assert.ok(!pendingView.body.tasks.some(task => task.title === 'Group assignment'));
  assert.equal(pendingView.body.pagination.total, pendingView.body.statusCounts.pending.count);

  const todayParams = { ...params, period: 'today' };
  const mainToday = await call(taskManagement.getAllMyTaskViews, employee, todayParams);
  const employeeToday = await call(employeeTasks.getUserAllTasksPaginated, employee,
    { ...todayParams, scope: 'task-management' });
  assert.ok(mainToday.body.tasks.some(task => task.title === 'Personal'));
  assert.deepEqual(employeeToday.body.tasks.map(task => String(task._id)).sort(),
    mainToday.body.tasks.map(task => String(task._id)).sort());

  const legacyView = await call(employeeTasks.getUserAllTasksPaginated, employee, params);
  assert.ok(legacyView.body.tasks.some(task => task.title === 'Created for coworker'));

  const assigned = await call(employeeTasks.getUserAssignedByTasks, employee, { ...params, status: 'completed', search: 'coworker' });
  assert.equal(assigned.statusCode, 200);
  assert.equal(assigned.body.stats.completed, 1);
  assert.equal(assigned.body.pagination.total, 1);
  assert.equal(assigned.body.tasks[0].title, 'Created for coworker');
  assert.equal(assigned.body.tasks[0].assignedUsers[0].name, coworker.name);

  const assignedWithoutGrant = await call(employeeTasks.getUserAssignedByTasks, coworker, params, employee._id);
  assert.equal(assignedWithoutGrant.statusCode, 403);
  const assignedAcrossCompany = await call(employeeTasks.getUserAssignedByTasks, outsider, params, employee._id);
  assert.equal(assignedAcrossCompany.statusCode, 404);

  const outgoingAdmin = await call(employeeTasks.getAssignedTasks, employee, params);
  assert.equal(outgoingAdmin.statusCode, 200);
  assert.deepEqual(outgoingAdmin.body.tasks.map(task => task.title), ['Created for coworker']);

  const denied = await call(employeeTasks.getUserAllTasksPaginated, outsider,
    { ...params, scope: 'task-management' }, employee._id);
  assert.equal(denied.statusCode, 404);
});

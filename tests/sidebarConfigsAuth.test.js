const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const Company = require('../models/Company');
const PagePermission = require('../models/PagePermission');
const Plan = require('../models/Plan');
const { requireSidebarAction } = require('../routes/sidebarConfigs');

const id = () => new Types.ObjectId();
const query = value => ({
  select() { return this; },
  lean: async () => value,
});

const runMiddleware = async (middleware, user) => {
  let nextCalled = false;
  let nextErr = null;
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await middleware({ user }, res, err => {
    if (err) nextErr = err;
    else nextCalled = true;
  });
  return { nextCalled, nextErr, res };
};

test('Sidebar Management allows Page Management edit/delete grants on entitled companies and keeps Owner/Admin access', async t => {
  const companyId = id();
  const userId = id();
  const staffUser = { _id: userId, company: companyId, companyRole: 'employee', jobRole: 'HR' };

  t.mock.method(Company, 'findById', () => query({ isActive: true, allowedPages: ['SidebarManagement'] }));
  t.mock.method(Plan, 'findById', () => query(null));

  // No PagePermission grant -> 403 on both edit and delete
  t.mock.method(PagePermission, 'find', () => query([]));
  const deniedEdit = await runMiddleware(requireSidebarAction('edit'), staffUser);
  assert.equal(deniedEdit.nextCalled, false);
  assert.equal(deniedEdit.res.statusCode, 403);

  const deniedDelete = await runMiddleware(requireSidebarAction('delete'), staffUser);
  assert.equal(deniedDelete.nextCalled, false);
  assert.equal(deniedDelete.res.statusCode, 403);

  // Granted View + Edit via Page Management -> edit passes, delete stays 403
  t.mock.method(PagePermission, 'find', () => query([{
    company: companyId,
    path: '/ciisUser/SidebarManagement',
    viewUsers: [{ user: userId }],
    editUsers: [{ user: userId }],
    deleteUsers: [],
    userAccessScopes: [{ user: userId, accessType: 'edit', branchIds: [], departmentIds: [] }],
  }]));
  const allowedEdit = await runMiddleware(requireSidebarAction('edit'), staffUser);
  assert.equal(allowedEdit.nextCalled, true);
  assert.equal(allowedEdit.nextErr, null);

  const stillDeniedDelete = await runMiddleware(requireSidebarAction('delete'), staffUser);
  assert.equal(stillDeniedDelete.nextCalled, false);
  assert.equal(stillDeniedDelete.res.statusCode, 403);

  // Granted Delete via Page Management -> delete passes
  t.mock.method(PagePermission, 'find', () => query([{
    company: companyId,
    path: '/ciisUser/SidebarManagement',
    deleteUsers: [{ user: userId }],
  }]));
  const allowedDelete = await runMiddleware(requireSidebarAction('delete'), staffUser);
  assert.equal(allowedDelete.nextCalled, true);

  // Outside company plan -> 403 even with grant
  t.mock.method(Company, 'findById', () => query({ isActive: true, allowedPages: ['emp-details'] }));
  const outsidePlan = await runMiddleware(requireSidebarAction('delete'), staffUser);
  assert.equal(outsidePlan.nextCalled, false);
  assert.equal(outsidePlan.res.statusCode, 403);

  // Company Owner and Company Admin always pass
  for (const privileged of [
    { _id: id(), company: companyId, companyRole: 'owner', isCompanyOwner: true },
    { _id: id(), company: companyId, companyRole: 'admin' },
  ]) {
    const ownerEdit = await runMiddleware(requireSidebarAction('edit'), privileged);
    const ownerDelete = await runMiddleware(requireSidebarAction('delete'), privileged);
    assert.equal(ownerEdit.nextCalled, true);
    assert.equal(ownerDelete.nextCalled, true);
  }
});

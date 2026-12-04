const { test } = require('node:test');
const assert = require('node:assert/strict');
const Company = require('../models/Company');
const Plan = require('../models/Plan');
const PagePermission = require('../models/PagePermission');
const CompanyAsset = require('../models/CompanyAsset');
const { checkAssetPermission } = require('../routes/companyAssetRoutes');
const { updateCompanyAssetStatus, deleteCompanyAsset } = require('../controllers/companyAssetController');

const companyId = '507f1f77bcf86cd799439001';
const userId = '507f1f77bcf86cd799439002';
const branchA = '507f1f77bcf86cd799439003';
const branchB = '507f1f77bcf86cd799439004';
const user = { _id: userId, company: companyId, companyCode: 'TEST', role: 'employee' };
const query = value => ({ select() { return this; }, lean: async () => value });
const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });

test('asset permission requires entitlement and explicit action grants, and applies per-action branch scopes', async t => {
  let allowed = true;
  t.mock.method(Company, 'findById', () => query({ allowedPages: allowed ? ['company-assets'] : ['emp-assets'] }));
  t.mock.method(Plan, 'findById', () => query(null));
  let page = { viewUsers: [{ user: userId }], editUsers: [{ user: userId }], userAccessScopes: [
    { user: userId, accessType: 'view', branchIds: [branchA] },
    { user: userId, accessType: 'edit', branchIds: [branchB] },
  ] };
  t.mock.method(PagePermission, 'findOne', () => query(page));
  assert.deepEqual(await checkAssetPermission(user, 'view'), { allowed: true, branchScope: [branchA] });
  assert.deepEqual(await checkAssetPermission(user, 'edit'), { allowed: true, branchScope: [branchB] });
  assert.equal((await checkAssetPermission(user, 'delete')).allowed, false);
  allowed = false;
  assert.equal((await checkAssetPermission(user, 'edit')).allowed, false);
  assert.equal((await checkAssetPermission({ ...user, companyRole: 'owner' }, 'view')).allowed, false);
  allowed = true;
  page = null;
  assert.equal((await checkAssetPermission({ ...user, role: 'admin' }, 'edit')).allowed, false);
  assert.equal((await checkAssetPermission({ ...user, role: 'client' }, 'view')).allowed, false);
});

test('branch-restricted asset updates and deletes cannot target another branch or an unbranched asset', async t => {
  let asset = { companyCode: 'TEST', branch: branchB };
  t.mock.method(CompanyAsset, 'findById', async () => asset);
  for (const branch of [branchB, null]) {
    asset = { companyCode: 'TEST', branch };
    const req = { params: { id: '507f1f77bcf86cd799439005' }, body: { status: 'Available' }, user, userBranchScope: [branchA] };
    const edit = response();
    await updateCompanyAssetStatus(req, edit);
    assert.equal(edit.code, 403);
    const del = response();
    await deleteCompanyAsset(req, del);
    assert.equal(del.code, 403);
  }
});

test('company owner cannot update another company asset', async t => {
  t.mock.method(CompanyAsset, 'findById', async () => ({ companyCode: 'OTHER', branch: branchA }));
  const res = response();
  await updateCompanyAssetStatus({ params: { id: '507f1f77bcf86cd799439005' }, body: { status: 'Available' }, user: { ...user, companyRole: 'owner', jobRole: 'super_admin' } }, res);
  assert.equal(res.code, 403);
});

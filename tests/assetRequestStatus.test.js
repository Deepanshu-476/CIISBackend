const assert = require('node:assert/strict');
const test = require('node:test');

const AssetRequest = require('../HR-CDS/models/AssetRequest');
const CompanyAsset = require('../models/CompanyAsset');
const Department = require('../models/Department');
const User = require('../models/User');
const PagePermission = require('../models/PagePermission');
const notificationHelper = require('../HR-CDS/utils/notificationHelper');
const systemNotificationService = require('../HR-CDS/utils/systemNotificationService');
const sendEmailUtil = require('../utils/sendEmail');
const { getCached, setCached, invalidateCache } = require('../utils/inMemoryCache');

notificationHelper.sendNotification = async () => null;
notificationHelper.notifyCompanyOwners = async () => [];
systemNotificationService.notifyPageUsers = async () => [];
systemNotificationService.notifyDirectUsers = async () => [];
sendEmailUtil.sendEmail = async () => null;

const assetRequestController = require('../HR-CDS/controllers/assetRequestController');
const assetRequestRoutes = require('../HR-CDS/routes/assetRequestRoutes');

const userId = '507f1f77bcf86cd799439011';
const adminId = '507f1f77bcf86cd799439012';
const companyId = '507f1f77bcf86cd799439013';
const assetId = '507f1f77bcf86cd799439014';
const requestId = '507f1f77bcf86cd799439015';

const makeRes = () => {
  let statusCode = 200;
  let payload = null;
  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
    get result() {
      return { statusCode, payload };
    }
  };
};

const chainQuery = value => ({
  select() { return this; },
  populate() { return this; },
  sort() { return this; },
  skip() { return this; },
  limit() { return this; },
  distinct: async () => value,
  lean: async () => value,
  then(resolve, reject) {
    return Promise.resolve(value).then(resolve, reject);
  }
});

test('assetRequestRoutes mounts cancel endpoints for pending requests', () => {
  const hasPostCancel = assetRequestRoutes.stack.some(
    layer => layer.route?.path === '/:id/cancel' && layer.route.methods.post
  );
  const hasPatchCancel = assetRequestRoutes.stack.some(
    layer => layer.route?.path === '/:id/cancel' && layer.route.methods.patch
  );
  assert.equal(hasPostCancel, true);
  assert.equal(hasPatchCancel, true);
});

test('requestAsset distinguishes pending vs approved and allows re-request when no pending/approved exists', async t => {
  t.mock.method(CompanyAsset, 'findOne', async () => ({
    _id: assetId,
    name: 'Mobile Phone',
    status: 'Available',
    quantity: 2,
    companyCode: 'CIIS'
  }));
  t.mock.method(Department, 'findOne', () => chainQuery({ name: 'Sales' }));
  t.mock.method(User, 'find', () => ({ distinct: async () => [] }));

  // 1. Existing pending request -> 409 with pending message
  t.mock.method(AssetRequest, 'findOne', async (query) => {
    assert.ok(query.status?.$regex);
    return { _id: requestId, status: 'pending' };
  });
  let res = makeRes();
  await assetRequestController.requestAsset(
    {
      user: { _id: userId, name: 'Test User', company: companyId, companyCode: 'ciis', department: 'Sales' },
      body: { assetId, reason: 'Need phone' }
    },
    res
  );
  assert.equal(res.result.statusCode, 409);
  assert.equal(res.result.payload.error, 'You already have a pending request for this asset');
  assert.equal(res.result.payload.existingStatus, 'pending');

  // 2. Existing approved request -> 409 with approved message
  t.mock.method(AssetRequest, 'findOne', async () => ({ _id: requestId, status: 'approved' }));
  res = makeRes();
  await assetRequestController.requestAsset(
    {
      user: { _id: userId, name: 'Test User', company: companyId, companyCode: 'CIIS', department: 'Sales' },
      body: { assetId, reason: 'Need phone' }
    },
    res
  );
  assert.equal(res.result.statusCode, 409);
  assert.equal(res.result.payload.error, 'You already have an approved request for this asset');
  assert.equal(res.result.payload.existingStatus, 'approved');

  // 3. No active request (e.g. previous request was rejected) -> 201 created & badge cache cleared
  setCached(`badges|${userId}|`, { assets: 1 }, 30000);
  t.mock.method(AssetRequest, 'findOne', async (query) => {
    // Rejected requests do not match /^(pending|approved|...)/i
    assert.equal(query.status.$regex.test('rejected'), false);
    assert.equal(query.status.$regex.test('cancelled'), false);
    assert.equal(query.status.$regex.test('deposited'), false);
    return null;
  });
  t.mock.method(AssetRequest.prototype, 'save', async function saveMock() {
    return this;
  });
  t.mock.method(AssetRequest.prototype, 'populate', async function populateMock() {
    return this;
  });

  res = makeRes();
  await assetRequestController.requestAsset(
    {
      user: { _id: userId, name: 'Test User', company: companyId, companyCode: 'CIIS', department: 'Sales' },
      body: { assetId, reason: 'Re-requesting after rejection' }
    },
    res
  );
  assert.equal(res.result.statusCode, 201);
  assert.equal(getCached(`badges|${userId}|`), null);
});

test('updateRequestStatus rejects with case-insensitive companyCode, sets rejectedBy, and clears badge cache', async t => {
  invalidateCache('badges|');
  setCached(`badges|${userId}|`, { assets: 1 }, 30000);

  t.mock.method(PagePermission, 'findOne', () => chainQuery(null));

  const mockDoc = {
    _id: requestId,
    user: { _id: userId, name: 'Employee', email: 'emp@example.com' },
    asset: { _id: assetId, name: 'Mobile Phone', quantity: 2, status: 'Available' },
    assetName: 'Mobile Phone',
    companyCode: 'CIIS',
    status: 'pending',
    adminComments: [],
    updateHistory: [],
    approvalDetails: {},
    saved: false,
    async save() {
      this.saved = true;
      return this;
    }
  };

  t.mock.method(AssetRequest, 'findOne', () => chainQuery(mockDoc));

  const res = makeRes();
  await assetRequestController.updateRequestStatus(
    {
      params: { id: requestId },
      body: { status: 'Rejected' },
      user: { _id: adminId, name: 'Admin', company: companyId, companyCode: 'ciis', companyRole: 'admin' }
    },
    res
  );

  assert.equal(res.result.statusCode, 200);
  assert.equal(mockDoc.saved, true);
  assert.equal(mockDoc.status, 'rejected');
  assert.equal(mockDoc.rejectedBy, adminId);
  assert.equal(mockDoc.approvedBy, undefined);
  assert.equal(getCached(`badges|${userId}|`), null);
});

test('cancelRequest marks pending request as cancelled and clears badge cache', async t => {
  invalidateCache('badges|');
  setCached(`badges|${userId}|`, { assets: 1 }, 30000);

  const mockDoc = {
    _id: requestId,
    user: userId,
    status: 'pending',
    saved: false,
    async save() {
      this.saved = true;
      return this;
    }
  };

  t.mock.method(AssetRequest, 'findOne', async (query) => {
    assert.equal(query._id, requestId);
    assert.equal(query.user, userId);
    assert.equal(query.status.test('pending'), true);
    assert.equal(query.status.test('rejected'), false);
    return mockDoc;
  });

  const res = makeRes();
  await assetRequestController.cancelRequest(
    { params: { id: requestId }, user: { _id: userId } },
    res
  );

  assert.equal(res.result.statusCode, 200);
  assert.equal(mockDoc.saved, true);
  assert.equal(mockDoc.status, 'cancelled');
  assert.equal(getCached(`badges|${userId}|`), null);
});

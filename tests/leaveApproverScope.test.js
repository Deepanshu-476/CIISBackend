process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { _internal } = require('../HR-CDS/controllers/LeaveController');
const { approverCoversApplicant, getScopedApproverIds, applyApproverScopeToSteps } = _internal;

const id = () => new mongoose.Types.ObjectId().toString();
const urvashi = id();
const headOffice = id();
const skin = id();
const hair = id();

const allScopeApprover = id();      // no scope row -> every branch/department
const urvashiAllDept = id();        // URVASHI BANGA / All Departments
const headOfficeOnly = id();        // Head Office only
const urvashiHairOnly = id();       // URVASHI BANGA / HAIR only
const applicantId = id();

const pagePermission = {
  approvers: [allScopeApprover, urvashiAllDept, headOfficeOnly, urvashiHairOnly, applicantId].map(user => ({ user })),
  userAccessScopes: [
    { user: urvashiAllDept, accessType: 'approve', branchIds: [urvashi], departmentIds: [] },
    { user: headOfficeOnly, accessType: 'approve', branchIds: [headOffice], departmentIds: [] },
    { user: urvashiHairOnly, accessType: 'approve', branchIds: [urvashi], departmentIds: [hair] },
    // a view scope must not limit approval
    { user: allScopeApprover, accessType: 'view', branchIds: [headOffice], departmentIds: [] },
  ],
};

const skinEmployee = { _id: applicantId, branch: urvashi, department: skin };

test('only approvers whose branch/department scope covers the employee are chosen', () => {
  const ids = getScopedApproverIds(pagePermission, skinEmployee);
  assert.deepEqual(ids.sort(), [allScopeApprover, urvashiAllDept].sort());
});

test('department scope is respected', () => {
  assert.equal(approverCoversApplicant(pagePermission, urvashiHairOnly, { branch: urvashi, department: hair }), true);
  assert.equal(approverCoversApplicant(pagePermission, urvashiHairOnly, skinEmployee), false);
  assert.equal(approverCoversApplicant(pagePermission, headOfficeOnly, skinEmployee), false);
});

test('pending leave: out-of-scope pending steps dropped, missing in-scope approvers added', () => {
  const leave = {
    status: 'Pending',
    approvalSteps: [
      { user: { _id: headOfficeOnly, name: 'HO' }, status: 'Pending' },
      { user: { _id: urvashiAllDept, name: 'Anu Rani' }, status: 'Pending' },
    ],
  };
  const missing = new Set();
  const steps = applyApproverScopeToSteps(leave, skinEmployee, pagePermission, missing);
  const stepIds = steps.map(s => String(s.user?._id || s.user));
  assert.deepEqual(stepIds.sort(), [urvashiAllDept, allScopeApprover].sort());
  assert.deepEqual([...missing], [allScopeApprover]);
});

test('finalized leave keeps actioned history, drops out-of-scope pending, adds nobody', () => {
  const leave = {
    status: 'Rejected',
    approvalSteps: [
      { user: { _id: headOfficeOnly }, status: 'Rejected' },
      { user: { _id: urvashiHairOnly }, status: 'Pending' },
      { user: { _id: urvashiAllDept }, status: 'Pending' },
      { user: null, status: 'Pending' },
    ],
  };
  const missing = new Set();
  const steps = applyApproverScopeToSteps(leave, skinEmployee, pagePermission, missing);
  assert.deepEqual(steps.map(s => String(s.user._id)), [headOfficeOnly, urvashiAllDept]);
  assert.equal(missing.size, 0);
});

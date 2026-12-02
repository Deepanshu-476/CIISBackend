const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isTaskCreationStatusQuery,
  parseTaskRequest,
  verifyCreatedTaskReceipt,
} = require('../services/ai/taskAgentService');

const USER_ID = '64b000000000000000000001';
const COMPANY_CODE = 'TECH334753';
const TASK_ID = '64b000000000000000000002';

const queryResult = (value) => ({
  select() { return this; },
  lean: async () => value,
});

test('recognizes narrow English, Hinglish, and Hindi task creation status questions', () => {
  for (const phrase of [
    'task bana diya?',
    'kya task ban gaya hai?',
    'task create kiya kya',
    'did you create the task?',
    'is the task created?',
    'टास्क बन गया है?',
  ]) {
    assert.equal(isTaskCreationStatusQuery(phrase), true, phrase);
  }
  for (const phrase of ['create a task', 'task bana do', 'hello, task bana diya?', 'please create task']) {
    assert.equal(isTaskCreationStatusQuery(phrase), false, phrase);
  }
});

test('answers a status follow-up through the local path without invoking the LLM or creating a preview', async () => {
  let llmCalls = 0;
  const result = await parseTaskRequest({
    req: { user: { _id: USER_ID, companyCode: COMPANY_CODE } },
    message: 'task bana diya?',
    language: 'hinglish',
    lastCreatedTask: null,
  }, { callGroqChatFn: async () => { llmCalls += 1; } });

  assert.equal(llmCalls, 0);
  assert.equal(result.field, 'task_creation_status');
  assert.equal(result.status, 'open');
  assert.equal(result.draft, null);
  assert.equal(result.preview, undefined);
  assert.match(result.reply, /koi naya task create nahi kiya/i);
});

test('verifies a personal task only inside the authenticated user and company scope', async () => {
  let query;
  const Task = {
    findOne(value) { query = value; return queryResult({ title: 'QA task', status: 'in-progress' }); },
  };
  const task = await verifyCreatedTaskReceipt({ id: TASK_ID, taskType: 'task' }, {
    user: { _id: USER_ID, companyCode: COMPANY_CODE },
  }, { Task });

  assert.equal(task.title, 'QA task');
  assert.deepEqual(query, { _id: TASK_ID, companyCode: COMPANY_CODE, createdBy: USER_ID });
});

test('returns unverified for missing or invalid receipts and never queries by title', async () => {
  let calls = 0;
  const Task = { findOne() { calls += 1; return queryResult(null); } };
  const req = { user: { _id: USER_ID, companyCode: COMPANY_CODE } };
  assert.equal(await verifyCreatedTaskReceipt(null, req, { Task }), null);
  assert.equal(await verifyCreatedTaskReceipt({ id: 'not-an-id', taskType: 'task', title: 'Secret' }, req, { Task }), null);
  assert.equal(calls, 0);
});

test('project task verification requires same-company project membership or task access', async () => {
  let query;
  const Project = {
    findOne(value) {
      query = value;
      return queryResult({ tasks: [{ _id: TASK_ID, title: 'Project task', status: 'pending' }] });
    },
  };
  const task = await verifyCreatedTaskReceipt({ id: TASK_ID, taskType: 'project_task' }, {
    user: { _id: USER_ID, companyCode: COMPANY_CODE },
  }, { Project });

  assert.equal(task.title, 'Project task');
  assert.equal(query.companyCode, COMPANY_CODE);
  assert.equal(query['tasks._id'], TASK_ID);
  assert.ok(query.$or.some(condition => condition.users === USER_ID));
});

test('client task verification checks task user access and its client company', async () => {
  const clientId = '64b000000000000000000003';
  let taskQuery;
  let clientQuery;
  const ClientTask = {
    findOne(value) { taskQuery = value; return queryResult({ _id: TASK_ID, name: 'Client QA task', status: 'pending', clientId }); },
  };
  const Client = {
    findOne(value) { clientQuery = value; return queryResult({ _id: clientId }); },
  };
  const task = await verifyCreatedTaskReceipt({ id: TASK_ID, taskType: 'client_task' }, {
    user: { _id: USER_ID, companyCode: COMPANY_CODE },
  }, { ClientTask, Client });

  assert.equal(task.name, 'Client QA task');
  assert.equal(taskQuery._id, TASK_ID);
  assert.ok(taskQuery.$or.some(condition => condition.assigneeId === USER_ID));
  assert.deepEqual(clientQuery, { _id: clientId, companyCode: COMPANY_CODE });
});

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');

const Company = require('../models/Company');
const User = require('../models/User');
const AiUsage = require('../models/AiUsage');
const AiChatSession = require('../models/AiChatSession');
const controller = require('../controllers/aiSuperadminChatReviewController');
const aiChatHistory = require('../controllers/aiChatHistoryController');
const { initTurnTelemetry, recordLlmTurnEvent, finalizeTurnMeta } = require('../services/ai/turnTelemetry');

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

describe('AI Superadmin Chat Review & Turn Execution Telemetry', () => {
  it('turnTelemetry marks deterministic turns as code (0 tokens) even if model name exists, and marks LLM turns accurately', () => {
    const reqLocal = { user: { _id: new Types.ObjectId() } };
    initTurnTelemetry(reqLocal);
    const localOut = finalizeTurnMeta(reqLocal, {
      success: true,
      reply: 'Hello! Main task bana sakti hoon.',
      meta: { model: 'llama-3.3-70b-versatile' },
    });
    assert.equal(localOut.meta.executionSource, 'code');
    assert.equal(localOut.meta.llmUsed, false);
    assert.equal(localOut.meta.llmCalls, 0);
    assert.equal(localOut.meta.totalTokens, 0);
    assert.equal(localOut.meta.model, 'local');

    const reqLlm = { user: { _id: new Types.ObjectId() } };
    initTurnTelemetry(reqLlm);
    recordLlmTurnEvent(reqLlm, { phase: 'agent_orchestrator', model: 'qwen/qwen3.8-27b', tokens: 642 });
    const llmOut = finalizeTurnMeta(reqLlm, {
      success: true,
      reply: 'Done.',
      meta: { agentic: true, model: 'qwen/qwen3.8-27b', totalTokens: 642 },
    });
    assert.equal(llmOut.meta.executionSource, 'llm');
    assert.equal(llmOut.meta.llmUsed, true);
    assert.equal(llmOut.meta.llmCalls, 1);
    assert.equal(llmOut.meta.totalTokens, 642);
    assert.deepEqual(llmOut.meta.phases, ['agent_orchestrator']);
  });

  it('aiChatHistory.upsertSession preserves normalized per-message execution telemetry', async t => {
    const userId = new Types.ObjectId();
    const companyId = new Types.ObjectId();
    const user = { _id: userId, company: companyId };

    t.mock.method(AiChatSession, 'findOneAndUpdate', (filter, update) => ({
      async lean() {
        return { _id: new Types.ObjectId(), user: filter.user, sessionId: filter.sessionId, ...update.$set };
      },
    }));
    t.mock.method(AiChatSession, 'find', () => ({
      sort() { return this; },
      skip() { return this; },
      select() { return this; },
      async lean() { return []; },
    }));

    const res = mockRes();
    await aiChatHistory.upsertSession({
      user,
      params: { sessionId: 'session_exec_1' },
      body: {
        messages: [
          { id: 'u1', role: 'user', text: 'Create a task tomorrow' },
          {
            id: 'a1',
            role: 'assistant',
            text: 'Task title batayein?',
            execution: {
              executionSource: 'llm',
              llmUsed: true,
              llmCalls: 1,
              totalTokens: 512,
              model: 'qwen/qwen3.8-27b',
              phases: ['agent_orchestrator'],
            },
          },
          { id: 'u2', role: 'user', text: 'Cancel' },
          {
            id: 'a2',
            role: 'assistant',
            text: 'Theek hai, cancel kar diya.',
            execution: { executionSource: 'code', llmUsed: false, llmCalls: 0, totalTokens: 0, phases: ['local_code'] },
          },
        ],
      },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.session.messages[1].execution.executionSource, 'llm');
    assert.equal(res.body.session.messages[1].execution.totalTokens, 512);
    assert.equal(res.body.session.messages[3].execution.executionSource, 'code');
    assert.equal(res.body.session.messages[3].execution.totalTokens, 0);
  });

  it('listEmployees excludes inactive employees and attaches token usage from AiUsage', async t => {
    const companyId = new Types.ObjectId();
    const activeId = new Types.ObjectId();
    const inactiveId = new Types.ObjectId();
    let capturedUserFilter = null;

    t.mock.method(Company, 'exists', async () => ({ _id: companyId }));
    t.mock.method(User, 'find', filter => {
      capturedUserFilter = filter;
      return {
        select() { return this; },
        sort() { return this; },
        limit() { return this; },
        async lean() {
          return [
            { _id: activeId, name: 'Kanika Rana', email: 'kanika@example.com', isActive: true },
            { _id: inactiveId, name: 'Former Emp', email: 'former@example.com', isActive: false },
          ];
        },
      };
    });
    t.mock.method(AiUsage, 'aggregate', async () => [
      { _id: activeId, totalTokens: 4320, todayTokens: 650, platformTokens: 4320, byokTokens: 0, totalCalls: 8, todayCalls: 2 },
    ]);

    const res = mockRes();
    await controller.listEmployees({ query: { companyId: String(companyId) } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(capturedUserFilter.isActive, { $ne: false });
    assert.equal(res.body.employees.length, 1);
    assert.equal(res.body.employees[0].name, 'Kanika Rana');
    assert.equal(res.body.employees[0].totalTokens, 4320);
    assert.equal(res.body.employees[0].todayTokens, 650);
  });

  it('listEmployeeSessions returns employee token usage breakdown and per-message LLM vs Code tags', async t => {
    const companyId = new Types.ObjectId();
    const employeeId = new Types.ObjectId();

    t.mock.method(User, 'findOne', () => ({
      select() { return this; },
      async lean() { return { _id: employeeId, name: 'Kanika Rana', email: 'kanika@example.com', isActive: true }; },
    }));
    t.mock.method(AiUsage, 'aggregate', async () => [
      { _id: 'task_agent', totalTokens: 2100, todayTokens: 500, platformTokens: 2100, byokTokens: 0, totalCalls: 4, todayCalls: 1 },
      { _id: 'performance_report', totalTokens: 1200, todayTokens: 1200, platformTokens: 0, byokTokens: 1200, totalCalls: 1, todayCalls: 1 },
    ]);
    t.mock.method(AiChatSession, 'find', () => ({
      select() { return this; },
      sort() { return this; },
      limit() { return this; },
      async lean() {
        return [
          {
            sessionId: 'sess_1',
            title: 'Assign bug fix task',
            timestamp: 1700000000000,
            language: 'hinglish',
            status: 'ready',
            messages: [
              { id: 'u1', role: 'user', text: 'Assign bug fix task to Rahul' },
              {
                id: 'a1',
                role: 'assistant',
                text: 'Priority kya rakhein?',
                execution: { executionSource: 'llm', llmUsed: true, llmCalls: 1, totalTokens: 540, model: 'qwen/qwen3.8-27b', phases: ['agent_orchestrator'] },
              },
              { id: 'u2', role: 'user', text: 'High' },
              {
                id: 'a2',
                role: 'assistant',
                text: 'Due date kab ki hai?',
                execution: { executionSource: 'code', llmUsed: false, llmCalls: 0, totalTokens: 0, phases: ['local_code'] },
              },
              { id: 'u3', role: 'user', text: 'Create a personal task.' },
              { id: 'a3', role: 'assistant', text: 'What should be the task title?' },
              { id: 'u4', role: 'user', text: 'Tell me about project deadlines' },
              { id: 'a4', role: 'assistant', text: 'I can help check your open project deadlines across tasks.' },
              { id: 'u5', role: 'user', text: 'szdf' },
              { id: 'a5', role: 'assistant', text: 'Aaj ka daily AI token limit (29,000 tokens) exceed ho gaya hai.', isError: true },
            ],
          },
        ];
      },
    }));

    const res = mockRes();
    await controller.listEmployeeSessions({
      query: { companyId: String(companyId), employeeId: String(employeeId) },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.employeeUsage.totalTokens, 3300);
    assert.equal(res.body.employeeUsage.todayTokens, 1700);
    // 1 tracked LLM + 1 inferred LLM (a4) = 2; 1 tracked Code + 2 inferred Code (a3, a5) = 3
    assert.equal(res.body.employeeUsage.sessionSummary.llmMessages, 2);
    assert.equal(res.body.employeeUsage.sessionSummary.codeMessages, 3);
    assert.equal(res.body.employeeUsage.sessionSummary.sessionTokens, 540);

    const msgs = res.body.sessions[0].messages;
    assert.equal(msgs[0].responseExecution.executionSource, 'llm');
    assert.equal(msgs[0].responseExecution.totalTokens, 540);
    assert.equal(msgs[1].execution.executionSource, 'llm');
    assert.equal(msgs[2].responseExecution.executionSource, 'code');
    assert.equal(msgs[3].execution.executionSource, 'code');
    assert.equal(msgs[4].responseExecution.executionSource, 'code');
    assert.equal(msgs[5].execution.executionSource, 'code');
    assert.equal(msgs[5].execution.inferred, true);
    assert.equal(msgs[6].responseExecution.executionSource, 'llm');
    assert.equal(msgs[7].execution.executionSource, 'llm');
    assert.equal(msgs[7].execution.inferred, true);
    assert.equal(msgs[8].responseExecution.executionSource, 'code');
    assert.equal(msgs[9].execution.executionSource, 'code');
  });
});

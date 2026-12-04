require('dotenv').config();
process.env.DISABLE_SCHEDULED_JOBS = 'true';
const { describe, it } = require('node:test');
const test = it;
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { parseTaskRequest, formatHumanIstDate, formatAssigneeLabel } = require('../services/ai/taskAgentService');
const { mergeDraft, extractTaskDraft, normaliseExtracted, classifyAndLogGroqError } = require('../services/ai/taskExtractor');
const { ChatGroq } = require('@langchain/groq');
const { DEFAULT_MODEL } = require('../services/ai/llm');
const { resolveAssignee } = require('../services/ai/assigneeResolver');
const { parseTask } = require('../controllers/aiController');
const { parseHinglishSlots, applyTitleFallback, isInvalidOrCommandTitle } = require('../services/ai/hinglishParser');
const { transcribeAudio } = require('../services/ai/transcribeService');
const { runPortalAgentTurn } = require('../services/ai/agentOrchestrator');
const { DEVANAGARI_RE } = require('../services/ai/devanagariToHinglish');
const Task = require('../HR-CDS/models/Task');

describe('AI Task Agent Suite', () => {
  // Global spy to guarantee Task model is NEVER written or instantiated
  let taskCreateCalled = false;
  let taskSaveCalled = false;
  Task.create = (...args) => {
    taskCreateCalled = true;
    throw new Error('ILLEGAL: Task.create was called during AI task agent execution!');
  };
  Task.prototype.save = function (...args) {
    taskSaveCalled = true;
    throw new Error('ILLEGAL: Task.prototype.save was called during AI task agent execution!');
  };

  // Fixed reference time for deterministic testing: 2026-10-12 10:00:00 UTC = 2026-10-12 15:30:00 IST
  const fixedNow = new Date('2026-10-12T10:00:00.000Z');
  const companyId = new mongoose.Types.ObjectId();
  const requesterId = new mongoose.Types.ObjectId();

  const mockRequester = {
    _id: requesterId,
    id: requesterId,
    name: 'Test Employee',
    company: companyId,
    companyCode: 'COMP-01',
    companyRole: 'employee',
    jobRole: 'Developer',
  };

  const mockReq = {
    user: mockRequester,
  };

  const mockScope = { hasAccess: false, isOwner: false, branchIds: [], departmentIds: [] };

  it('treats typed repeat answers like the repeat chips', async () => {
    const deps = { now: fixedNow, getScopeInfo: async () => mockScope, extractFn: async () => ({}) };
    const draft = {
      intent: 'self_task',
      taskFor: 'self',
      title: 'Review the portal',
      description: 'Check the dashboard',
      dueDateTime: '2026-10-13T18:00:00+05:30',
      priority: 'high',
      status: 'pending',
      reminder: false,
      priorityDays: '1',
      asked: ['title', 'dueDateTime', 'description', 'priority', 'status', 'reminder', 'priorityDays'],
    };
    const ask = await parseTaskRequest({ req: mockReq, message: '1', draft, language: 'en' }, deps);
    assert.equal(ask.field, 'repeatPattern');

    for (const [value, answers] of [
      ['none', ['No', 'No repeat.', 'Nahi', 'Repeat mat karo']],
      ['daily', ['Yes', 'Repeat daily', 'Haan', 'Roz']],
    ]) {
      const action = ask.chips.find(chip => chip.action?.field === 'repeatPattern' && chip.action.value === value).action;
      const chip = await parseTaskRequest({ req: mockReq, draft: structuredClone(ask.draft), action, language: 'en' }, deps);
      for (const message of answers) {
        const typed = await parseTaskRequest({ req: mockReq, draft: structuredClone(ask.draft), message, language: 'en' }, deps);
        assert.equal(typed.draft.repeatPattern, value, message);
        assert.equal(typed.field, chip.field, message);
        assert.equal(typed.draft.title, draft.title, message);
      }
    }
  });

  it('reads task lists and moves a task between pending and in progress in English and Hinglish', async () => {
    const task = {
      _id: new mongoose.Types.ObjectId(),
      taskFor: 'self',
      title: 'Invoice Review',
      createdBy: requesterId,
      status: 'pending',
      overallStatus: 'pending',
    };
    const deps = { tasks: [task], getScopeInfo: async () => mockScope, extractFn: async () => ({}) };
    const transitions = [
      ['Move Invoice Review from pending to in progress', 'en', 'in-progress'],
      ['Move Invoice Review from in progress to pending', 'en', 'pending'],
      ['Invoice Review task ko pending se in progress kar do', 'hinglish', 'in-progress'],
      ['Invoice Review task ko in progress se pending kar do', 'hinglish', 'pending'],
    ];
    for (const [message, language, status] of transitions) {
      const result = await parseTaskRequest({ req: mockReq, message, language }, deps);
      assert.equal(result.taskUpdated, true, result.reply);
      assert.equal(task.overallStatus, status);
      assert.equal(task.statusByUser[0].status, status);
      assert.equal(task.statusHistory.at(-1).status, status);
      assert.equal(new Task(task).validateSync(['overallStatus', 'statusByUser', 'statusHistory']), undefined);
    }
    const listing = await parseTaskRequest({ req: mockReq, message: 'Mere saare tasks dikha do', language: 'hinglish' }, deps);
    assert.match(listing.reply, /1\. \*\*Invoice Review\*\* — \*pending\*/);
  });

  it('updates the exact personal task in a named command and stops on equally good matches', async () => {
    const partial = { _id: new mongoose.Types.ObjectId(), title: 'Invoice Review Draft', taskFor: 'self', overallStatus: 'pending' };
    const exact = { _id: new mongoose.Types.ObjectId(), title: 'Invoice Review', taskFor: 'self', overallStatus: 'pending' };
    const deps = {
      getScopeInfo: async () => mockScope,
      accessibleClients: [{ _id: 'client-1', client: 'An unrelated client', company: 'Review Digital' }],
      tasks: [partial, exact],
    };
    const result = await parseTaskRequest({ req: mockReq, message: 'Mark my task Invoice Review as completed', language: 'en' }, deps);
    assert.equal(result.taskUpdated, true, result.reply);
    assert.equal(exact.overallStatus, 'completed');
    assert.equal(partial.overallStatus, 'pending');
    assert.doesNotMatch(result.reply, /Client:/);

    const duplicate = { ...partial, _id: new mongoose.Types.ObjectId() };
    const ambiguous = await parseTaskRequest({ req: mockReq, message: 'Mark my task Invoice Review Draft as completed', language: 'en' }, { ...deps, tasks: [partial, duplicate] });
    assert.ok(!ambiguous.taskUpdated);
    assert.equal(partial.overallStatus, 'pending');
    assert.equal(duplicate.overallStatus, 'pending');
  });

  it('1. missing title -> needs_input asks title in Hinglish and Hindi speech', async () => {
    const result = await parseTaskRequest({
      req: mockReq,
      message: 'shaam 6 baje tak',
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => ({
        title: null,
        description: null,
        checkpoints: [],
        priority: null,
        dueDateTime: '2026-10-12T18:00:00+05:30',
        assigneeName: null,
      }),
      getScopeInfo: async () => mockScope,
    });

    assert.equal(result.status, 'needs_input');
    assert.deepEqual(result.missing, ['title']);
    assert.equal(result.field, 'title');
    assert.equal(result.reply, 'Task ka naam kya rakhna hai?');
    assert.equal(result.speech, 'टास्क का नाम क्या रखना है?');
    assert.equal(result.payload, undefined);
  });

  it('2. title provided, no due -> needs_input asks due date + chips with +05:30', async () => {
    const result = await parseTaskRequest({
      req: mockReq,
      message: 'Prepare quarterly sales report',
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => ({
        title: 'Prepare quarterly sales report',
        description: null,
        checkpoints: [],
        priority: null,
        dueDateTime: null,
        assigneeName: null,
      }),
      getScopeInfo: async () => mockScope,
    });

    assert.equal(result.status, 'needs_input');
    assert.deepEqual(result.missing, ['dueDateTime']);
    assert.equal(result.field, 'dueDateTime');
    assert.match(result.reply, /specify the date and time/i);
    assert.ok(result.chips.length > 0);
    result.chips.forEach(chip => {
      assert.ok(chip.label);
      assert.ok(chip.value.includes('+05:30'), `Expected +05:30 timezone in ${chip.value}`);
      const chipDate = new Date(chip.value);
      assert.ok(chipDate.getTime() > fixedNow.getTime(), `Expected future time for chip ${chip.label}`);
    });
  });

  it('3. exact failing sentence extracts title, description, and tomorrow 10:00 IST', async () => {
    const msg = 'Mera task create karo uska naam yah voice change ho aur uska description pipeline connection and vah cal Subah 10:00 complete ho jaega';
    const det = parseHinglishSlots(msg, fixedNow);
    assert.equal(det.title, 'Voice change');
    assert.equal(det.description, 'Pipeline connection');
    assert.equal(det.dueDateTime, '2026-10-13T10:00:00+05:30');

    const result = await parseTaskRequest({
      req: mockReq,
      message: msg,
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => ({
        title: 'Voice change',
        description: 'Pipeline connection',
        dueDateTime: '2026-10-13T10:00:00+05:30',
        priority: null,
        checkpoints: [],
        assigneeName: null,
      }),
      getScopeInfo: async () => mockScope,
    });

    assert.equal(result.draft.title, 'Voice change');
    assert.equal(result.draft.description, 'Pipeline connection');
    assert.equal(result.draft.dueDateTime, '2026-10-13T10:00:00+05:30');
    // Next optional field is priority
    assert.equal(result.field, 'priority');
    assert.ok(result.reply.includes('Priority kya rakhein? Low, Medium ya High?'));
    assert.match(result.reply, /Samajh gaya.*Voice change/s);
    assert.match(result.reply, /Pipeline connection/);
  });

  it('4. skip words keep a required description pending', async () => {
    // Current draft has title and dueDateTime; currently asking description
    const draft = {
      title: 'Voice change',
      dueDateTime: '2026-10-13T10:00:00+05:30',
      asked: ['title', 'dueDateTime', 'description'],
    };

    let extractCalled = false;
    const result = await parseTaskRequest({
      req: mockReq,
      message: 'koi nahi',
      language: 'hinglish',
      draft,
    }, {
      now: fixedNow,
      extractFn: async () => {
        extractCalled = true;
        return {};
      },
      getScopeInfo: async () => mockScope,
    });

    assert.equal(extractCalled, false, 'Skip words must not invoke LLM extractor');
    assert.ok(!result.draft.skipped.includes('description'));
    assert.equal(result.draft.description, null);
    assert.equal(result.field, 'description');
    assert.match(result.reply, /description zaroori hai/);
  });

  it('5. "baaki sab default" skips all remaining optional fields and reaches ready', async () => {
    const draft = {
      title: 'Voice change',
      description: 'Update the pipeline recording',
      dueDateTime: '2026-10-13T10:00:00+05:30',
      asked: ['title', 'dueDateTime'],
    };

    let extractCalled = false;
    const result = await parseTaskRequest({
      req: mockReq,
      message: 'baaki sab default',
      language: 'hinglish',
      draft,
    }, {
      now: fixedNow,
      extractFn: async () => {
        extractCalled = true;
        return {};
      },
      getScopeInfo: async () => mockScope,
    });

    assert.equal(extractCalled, false, 'Skip-all must not invoke LLM extractor');
    assert.equal(result.status, 'ready');
    assert.equal(result.field, 'ready');
    assert.ok(result.payload);
    assert.equal(result.payload.endpoint, '/tasks/self/create');
    assert.equal(result.payload.multipart, true);
    assert.equal(result.payload.fields.title, 'Voice change');
    assert.equal(result.payload.fields.description, draft.description);
    assert.equal(result.payload.fields.priority, 'medium');
    assert.equal(result.payload.fields.priorityDays, '1');
    assert.equal(result.payload.fields.repeatPattern, 'none');
  });

  it('6. action chips (set, skip, skip_all, attachments) work without LLM', async () => {
    let extractCalled = false;
    const extractFn = async () => {
      extractCalled = true;
      return {};
    };

    // (a) Action set priority
    const resA = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'priority', value: 'high' },
      draft: { title: 'T', dueDateTime: '2026-10-13T10:00:00+05:30', description: '' },
    }, { now: fixedNow, extractFn, getScopeInfo: async () => mockScope });

    assert.equal(extractCalled, false);
    assert.equal(resA.draft.priority, 'high');

    // (b) Action attachments
    const resB = await parseTaskRequest({
      req: mockReq,
      action: { type: 'attachments', count: 2 },
      draft: { ...resA.draft, asked: ['attachments'] },
    }, { now: fixedNow, extractFn, getScopeInfo: async () => mockScope });

    assert.equal(extractCalled, false);
    assert.equal(resB.draft.attachmentsCount, 2);
  });

  it('7. LLM failure falls back smoothly to deterministic parser result', async () => {
    const msg = 'Mera task create karo uska naam yah voice change ho aur uska description pipeline connection and vah cal Subah 10:00 complete ho jaega';

    const result = await parseTaskRequest({
      req: mockReq,
      message: msg,
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => {
        const err = new Error('Groq 500 internal server error');
        err.code = 'LLM_BAD_OUTPUT';
        throw err;
      },
      getScopeInfo: async () => mockScope,
    });

    // Should NOT throw 500/502; deterministic slots should fill title, description, dueDateTime!
    assert.equal(result.draft.title, 'Voice change');
    assert.equal(result.draft.description, 'Pipeline connection');
    assert.equal(result.draft.dueDateTime, '2026-10-13T10:00:00+05:30');
    assert.equal(result.status, 'needs_input');
    assert.equal(result.field, 'priority');
  });

  it('8. payload.fields matches real form submit contract and has NO identity keys', async () => {
    const futureIso = '2026-10-13T18:00:00+05:30';
    const draft = {
      title: 'Submit quarterly GST report',
      description: 'Review the statement and submit the report',
      dueDateTime: futureIso,
      priority: 'high',
      status: 'in-progress',
      reminder: true,
      reminderOption: 'hourly',
      priorityDays: '2',
      repeatPattern: 'none',
      repeatDays: [],
      checkpoints: [{ title: 'Check bank statement', completed: false }],
      attachmentsCount: 1,
      skipped: [],
      asked: ['title', 'dueDateTime', 'description', 'priority', 'status', 'reminder', 'reminderOption', 'priorityDays', 'repeatPattern', 'checkpoints', 'attachments'],
    };

    const result = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'attachments', value: 1 },
      draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });

    assert.equal(result.status, 'ready');
    const p = result.payload;
    assert.equal(p.endpoint, '/tasks/self/create');
    assert.equal(p.method, 'POST');
    assert.equal(p.multipart, true);
    assert.equal(p.fileField, 'files');

    // Fields checks
    assert.equal(p.fields.title, 'Submit quarterly GST report');
    assert.equal(p.fields.description, draft.description);
    assert.equal(p.fields.dueDateTime, futureIso);
    assert.equal(p.fields.priority, 'high');
    assert.equal(p.fields.status, 'in-progress');
    assert.equal(result.preview.status, 'in-progress');
    assert.equal(result.preview.statusLabel, 'In Progress');
    assert.equal(p.fields.priorityDays, '2');
    assert.equal(p.fields.repeatPattern, 'none');
    assert.equal(p.fields.repeatDays, '[]');
    assert.equal(p.fields.checkpoints, JSON.stringify([{ title: 'Check bank statement', completed: false }]));
    assert.ok(p.fields.reminderSettings.includes('"enabled":true'));
    assert.ok(p.fields.reminderSettings.includes('"hourly"'));

    // Identity keys MUST NOT be present
    assert.equal(p.fields.user, undefined);
    assert.equal(p.fields.company, undefined);
    assert.equal(p.fields.companyCode, undefined);
    assert.equal(p.fields.createdBy, undefined);
  });

  it('9. assignee handling: non-privileged employee is denied without silently creating a personal task', async () => {
    const employeeReq = {
      user: {
        _id: new mongoose.Types.ObjectId(),
        company: companyId,
        companyCode: 'COMP-01',
        companyRole: 'employee',
      },
    };

    const result = await parseTaskRequest({
      req: employeeReq,
      message: 'Assign to Rahul',
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => ({
        title: null,
        description: null,
        dueDateTime: null,
        priority: null,
        checkpoints: [],
        assigneeName: 'Rahul',
      }),
      getScopeInfo: async () => ({ hasAccess: false, isOwner: false, branchIds: [], departmentIds: [] }),
      strictPermissions: true,
    });

    assert.equal(result.draft, null);
    assert.equal(result.intent.type, 'permission_denied');
    assert.match(result.reply, /permission nahi hai|do not have permission/i);
  });

  it('10. multiple assignees -> needs_disambiguation with candidates for admin', async () => {
    const adminReq = {
      user: {
        _id: requesterId,
        company: companyId,
        companyCode: 'COMP-01',
        companyRole: 'manager',
      },
    };
    const user1Id = new mongoose.Types.ObjectId().toString();
    const user2Id = new mongoose.Types.ObjectId().toString();

    const result = await parseTaskRequest({
      req: adminReq,
      message: 'Assign to Ashutosh',
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => ({
        title: null,
        description: null,
        dueDateTime: null,
        priority: null,
        checkpoints: [],
        assigneeName: 'Ashutosh',
      }),
      resolveAssignee: async () => ({
        status: 'multiple',
        candidates: [
          { id: user1Id, _id: user1Id, name: 'Ashutosh Sharma', employeeId: 'EMP-01', jobRole: 'Developer' },
          { id: user2Id, _id: user2Id, name: 'Ashutosh Verma', employeeId: 'EMP-02', jobRole: 'QA' },
        ],
      }),
      getScopeInfo: async () => ({ hasAccess: true, isOwner: true, branchIds: ['all'], departmentIds: ['all'] }),
    });

    assert.equal(result.status, 'needs_disambiguation');
    assert.equal(result.candidates.length, 2);
    assert.equal(result.candidates[0].name, 'Ashutosh Sharma');
    assert.equal(result.candidates[1].name, 'Ashutosh Verma');
  });

  it('updates the named project from both screenshot commands while a task draft is open', async (t) => {
    const originalIo = global.io;
    t.after(() => { global.io = originalIo; });
    const events = [];
    global.io = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };
    const tenant = 'fixture-company';
    const projectId = String(new mongoose.Types.ObjectId());
    const otherProject = {
      _id: String(new mongoose.Types.ObjectId()), company: tenant,
      projectName: 'Previous context', status: 'active', createdBy: requesterId,
    };
    const project = {
      _id: projectId, company: tenant, projectName: 'TechSoft Core Platform',
      status: 'active', priority: 'high', createdBy: requesterId,
    };
    let matchedCount = 1;
    const writes = [];
    const deps = {
      accessibleProjects: [otherProject, project],
      accessibleClients: [],
      getScopeInfo: async () => ({ ...mockScope, isOwner: true, hasAccess: true }),
      extractFn: async () => { throw new Error('Named project status must be deterministic'); },
      Project: {
        updateOne: async (filter, update, options) => {
          writes.push({ filter, update, options });
          return { matchedCount };
        },
      },
    };
    const user = { ...mockRequester, company: tenant, companyRole: 'owner' };
    const draft = { intent: 'task_project', asked: ['title'], lastProjectId: otherProject._id };
    const run = async (message, requester = user) => {
      const response = {
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      await parseTask({ user: requester, body: { message, draft, language: 'en' } }, response, deps);
      assert.equal(response.statusCode, 200);
      return response.body;
    };
    for (const message of [
      'Change status of project TechSoft Core Platform to planning',
      'Change status of TechSoft Core Platform project to planning',
    ]) {
      project.status = 'active';
      const result = await run(message);
      assert.equal(result.projectUpdated, true);
      assert.equal(result.updatedProjectId, projectId);
      assert.match(result.reply, /TechSoft Core Platform.*Planning/);
      assert.equal(project.status, 'planning');
      assert.equal(otherProject.status, 'active');
    }
    assert.deepEqual(writes[0], {
      filter: { _id: projectId, company: tenant },
      update: { $set: { status: 'planning' } },
      options: { runValidators: true },
    });
    assert.deepEqual(events.filter(({event}) => event === 'ai:project-updated'), [
      { room: `user:${requesterId}`, event: 'ai:project-updated', payload: { projectId } },
      { room: `user:${requesterId}`, event: 'ai:project-updated', payload: { projectId } },
    ]);

    for (const [message, actor] of [
      ['Change status of project Unknown project to planning', user],
      ['Change status of project TechSoft Core Platform to pending', user],
      ['Change status of project TechSoft Core Platform to planning', {
        ...user, company: 'other-fixture-company', companyCode: 'OTHER',
      }],
    ]) {
      const result = await run(message, actor);
      assert.equal(result.success, false);
      assert.equal(result.projectUpdated, undefined);
    }
    assert.equal(writes.length, 2);
    matchedCount = 0;
    const failed = await run('Change status of project TechSoft Core Platform to active');
    assert.equal(failed.success, false);
    assert.equal(project.status, 'planning');
    assert.equal(events.filter(({event}) => event === 'ai:project-updated').length, 2);
  });

  it('only reports and broadcasts a project task update after a matching database write', async (t) => {
    const originalIo = global.io;
    t.after(() => { global.io = originalIo; });
    const events = [];
    global.io = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };

    const projectId = String(new mongoose.Types.ObjectId());
    const taskId = String(new mongoose.Types.ObjectId());
    const project = {
      _id: projectId,
      company: companyId,
      createdBy: requesterId,
      projectName: 'Portal',
      tasks: [{ _id: taskId, title: 'Invoice Review', status: 'pending' }],
    };
    const writes = [];
    let matchedCount = 0;
    const deps = {
      accessibleProjects: [project],
      getScopeInfo: async () => mockScope,
      Project: {
        findById: async () => project,
        updateOne: async (filter, update) => {
          writes.push({ filter, update });
          return { matchedCount };
        },
      },
    };
    const action = { type: 'update_project_task_status', projectId, taskId, targetStatus: 'in-progress' };
    for (const expectedUpdate of [false, true]) {
      matchedCount = Number(expectedUpdate);
      const response = {
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      await parseTask({ user: mockRequester, body: { action, language: 'en' } }, response, deps);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.success, expectedUpdate);
      assert.equal(response.body.taskUpdated, expectedUpdate);
      if (expectedUpdate) assert.equal(response.body.updatedTask.status, 'in progress');
      assert.equal(events.filter(event => event.event === 'ai:task-updated').length, Number(expectedUpdate));
    }
    assert.equal(writes.length, 2);
    assert.equal(writes[1].update.$push['tasks.$.activityLogs'].oldValue, 'pending');
    assert.deepEqual(events.find(event => event.event === 'ai:task-updated'), {
      room: `user:${requesterId}`,
      event: 'ai:task-updated',
      payload: { taskId },
    });
  });

  it('11. controller error mapping tests (no buffering timeouts)', async () => {
    const origKey = process.env.GROQ_API_KEY;
    delete process.env.GROQ_API_KEY;

    const createMockRes = () => {
      const res = {
        statusCode: 200,
        body: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          this.body = data;
          return this;
        },
      };
      return res;
    };

    try {
      const res = createMockRes();
      const req = { user: mockRequester, body: { message: 'Create task' } };
      await parseTask(req, res, { getScopeInfo: async () => mockScope });
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, 'LLM_NOT_CONFIGURED');
    } finally {
      if (origKey !== undefined) {
        process.env.GROQ_API_KEY = origKey;
      } else {
        delete process.env.GROQ_API_KEY;
      }
    }
  });

  it('12. Task.create and Task.prototype.save were never called', () => {
    assert.equal(taskCreateCalled, false, 'Task.create must never be called by AI layer');
    assert.equal(taskSaveCalled, false, 'Task.prototype.save must never be called by AI layer');
  });

  it('13. deterministic self words (EN/Hinglish/Devanagari) mark assignee as self and never ask again', async () => {
    const adminReq = { user: { ...mockRequester, companyRole: 'owner' } };
    const adminScope = { hasAccess: true, isOwner: true, branchIds: ['all'], departmentIds: ['all'] };

    const selfPhrases = [
      'khud ke liye',
      'apne liye',
      'mere liye',
      'mujhe',
      'self',
      'me',
      'myself',
      'for me',
      'खुद के लिए',
      'अपने लिए',
      'मेरे लिए',
      'मैं',
    ];

    for (const phrase of selfPhrases) {
      const res = await parseTaskRequest({
        req: adminReq,
        message: phrase,
      }, {
        now: fixedNow,
        getScopeInfo: async () => adminScope,
        extractFn: async () => ({}),
      });

      assert.equal(res.draft.taskFor, 'self', `Failed for phrase: ${phrase}`);
      assert.equal(res.draft.skipped.includes('assignee'), true, `Assignee should be in skipped for: ${phrase}`);
      // Should ask title, NOT assignee!
      assert.equal(res.field, 'title', `Next field should be title, not assignee for: ${phrase}`);
    }
  });

  it('14. an unknown assignee prompts for the full name and keeps assignment controls', async () => {
    const adminReq = { user: { ...mockRequester, companyRole: 'owner' } };
    const adminScope = { hasAccess: true, isOwner: true, branchIds: ['all'], departmentIds: ['all'] };

    // Admin user initiates others flow
    const turn1 = await parseTaskRequest({
      req: adminReq,
      action: { type: 'set', field: 'taskFor', value: 'others' },
    }, {
      now: fixedNow,
      getScopeInfo: async () => adminScope,
    });
    assert.equal(turn1.field, 'assignee');

    // Turn 2: User provides gibberish or unknown name
    const turn2 = await parseTaskRequest({
      req: adminReq,
      message: 'koi anjaan vyakti',
      draft: turn1.draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => adminScope,
      extractFn: async () => ({}),
      resolveAssignee: async () => ({ status: 'none', candidates: [] }),
    });

    assert.equal(turn2.field, 'assignee');
    assert.match(turn2.reply, /poora naam|full name/i);
    assert.ok(turn2.chips.some(c => c.action.type === 'cancel'));
    assert.notEqual(turn2.reply, turn1.reply, 'Should not repeat identical message');
  });

  it('15. generic anti-loop rule for ALL fields: asks with specific hint and examples on 2nd attempt', async () => {
    // Turn 1: user provides date only, agent asks title
    const turn1 = await parseTaskRequest({
      req: mockReq,
      message: 'kal subah 10 baje',
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({}),
    });
    assert.equal(turn1.field, 'title');

    // Turn 2: message fails to provide title again
    const turn2 = await parseTaskRequest({
      req: mockReq,
      message: 'haan theek hai',
      draft: turn1.draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({}),
    });

    assert.equal(turn2.field, 'title');
    assert.notEqual(turn2.reply, turn1.reply, 'Title re-ask reply must be different and more specific');
    assert.ok(turn2.chips.length > 0, 'Re-ask title must provide example chips');
  });

  it('16. exact bug sentence extracts all 4 fields, acknowledges them, asks status next', async () => {
    const bugSentence = "Hello, my name is Kanika and task name is A Voice Assistant, description, creating pipeline of A Voice Assistant, priority high due date, jn tomorrow 10:10 am";

    const res = await parseTaskRequest({
      req: mockReq,
      message: bugSentence,
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({
        title: "A Voice Assistant",
        description: "Creating pipeline of A Voice Assistant",
        dueDateTime: "2026-10-13T10:10:00+05:30",
        priority: "high",
        assigneeName: null,
      }),
    });

    assert.equal(res.status, 'needs_input');
    assert.equal(res.field, 'status');
    assert.equal(res.draft.title, 'A Voice Assistant');
    assert.equal(res.draft.description, 'Creating pipeline of A Voice Assistant');
    assert.equal(res.draft.priority, 'high');
    assert.equal(res.draft.dueDateTime, '2026-10-13T10:10:00+05:30');
    assert.equal(res.draft.assigneeName, null);

    assert.match(res.reply, /noted the details.*A Voice Assistant.*Priority.*Due date/s);
    assert.match(res.reply, /What should be the task status/);

    // Verify chips for status
    assert.ok(res.chips.some(c => c.label === 'Pending'));
    assert.ok(res.chips.some(c => c.label === 'In Progress'));
    assert.ok(res.chips.some(c => c.label === 'Completed'));
    assert.ok(res.chips.some(c => c.label === 'On Hold'));
    assert.ok(!res.chips.some(c => c.action?.field === 'dueDateTime'));
  });

  it('17. variants and self-intro testing', async () => {
    // Variant A: "task name is Database backup, priority low, deadline today 6 pm"
    const slotsA = parseHinglishSlots("task name is Database backup, priority low, deadline today 6 pm", fixedNow);
    assert.equal(slotsA.title, 'Database backup');
    assert.equal(slotsA.priority, 'low');
    assert.equal(slotsA.dueDateTime, '2026-10-12T18:00:00+05:30');

    // Variant B: "title: GST report description: Q3 filing due tomorrow 10 am"
    const slotsB = parseHinglishSlots("title: GST report description: Q3 filing due tomorrow 10 am", fixedNow);
    assert.equal(slotsB.title, 'GST report');
    assert.equal(slotsB.description, 'Q3 filing');
    assert.equal(slotsB.dueDateTime, '2026-10-13T10:00:00+05:30');

    // Variant C: Hinglish "uska naam X, priority high, kal subah 10 baje"
    const slotsC = parseHinglishSlots("uska naam X, priority high, kal subah 10 baje", fixedNow);
    assert.equal(slotsC.title, 'X');
    assert.equal(slotsC.priority, 'high');
    assert.equal(slotsC.dueDateTime, '2026-10-13T10:00:00+05:30');

    // Variant D: Devanagari variant "टास्क का नाम सर्वर बैकअप, प्रायोरिटी हाई, कल सुबह 10 बजे"
    const slotsD = parseHinglishSlots("टास्क का नाम सर्वर बैकअप, प्रायोरिटी हाई, कल सुबह 10 बजे", fixedNow);
    assert.ok(slotsD.dueDateTime);
    assert.equal(slotsD.dueDateTime, '2026-10-13T10:00:00+05:30');
    assert.equal(slotsD.priority, 'high');

    // Variant E: Pure self introduction "hello my name is Kanika"
    const selfTurn = await parseTaskRequest({
      req: mockReq,
      message: "hello my name is Kanika",
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({
        title: null,
        description: null,
        dueDateTime: null,
        priority: null,
        assigneeName: null,
      }),
    });
    assert.equal(selfTurn.field, 'welcome');
    assert.equal(selfTurn.draft, null);
    assert.ok(selfTurn.chips.some(c => c.action.intent === 'self_task'));
  });

  it('18. multi-turn draft is preserved across turns and chips never reset filled fields', async () => {
    // Turn 1: rich sentence -> fills title, description, priority, dueDateTime; asks status
    const turn1 = await parseTaskRequest({
      req: mockReq,
      message: "Hello, my name is Kanika and task name is A Voice Assistant, description, creating pipeline of A Voice Assistant, priority high due date, jn tomorrow 10:10 am",
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({
        title: "A Voice Assistant",
        description: "Creating pipeline of A Voice Assistant",
        dueDateTime: "2026-10-13T10:10:00+05:30",
        priority: "high",
        assigneeName: null,
      }),
    });
    assert.equal(turn1.field, 'status');
    assert.equal(turn1.draft.title, 'A Voice Assistant');

    // Turn 2: User responds to status by selecting chip [In Progress]
    const turn2 = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'status', value: 'in-progress' },
      draft: turn1.draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(turn2.field, 'reminder');
    assert.equal(turn2.draft.status, 'in-progress');

    // Turn 3: User responds to reminder by selecting chip [Haan]
    const turn3 = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'reminder', value: true },
      draft: turn2.draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    // With default option (oneHourBefore), reminder is fulfilled and agent moves to priorityDays
    assert.equal(turn3.field, 'priorityDays');
    assert.equal(turn3.draft.title, 'A Voice Assistant', 'Title must not be lost');
    assert.equal(turn3.draft.description, 'Creating pipeline of A Voice Assistant', 'Description must not be lost');
    assert.equal(turn3.draft.priority, 'high', 'Priority must not be lost');
    assert.equal(turn3.draft.status, 'in-progress', 'Status must not be lost');
    assert.equal(turn3.draft.dueDateTime, '2026-10-13T10:10:00+05:30', 'Due date must not be lost');
    assert.equal(turn3.draft.reminder, true);
    assert.equal(turn3.draft.reminderOption, 'oneHourBefore');
    // Chips on turn 3 must not contain due date, priority, or status chips
    assert.ok(!turn3.chips.some(c => c.action?.field === 'dueDateTime'));
    assert.ok(!turn3.chips.some(c => c.action?.field === 'priority'));
    assert.ok(!turn3.chips.some(c => c.action?.field === 'status'));
  });

  it('19. BUG B: Reminder parsing tests for Haan, No, and chip actions with preview & payload verification', async () => {
    const baseDraft = {
      title: 'Voice Pipeline',
      description: 'Test description',
      dueDateTime: '2026-10-13T10:00:00+05:30',
      priority: 'high',
      status: 'pending',
      asked: ['title', 'dueDateTime', 'description', 'priority', 'status', 'reminder'],
      skipped: ['priorityDays', 'repeatPattern', 'checkpoints', 'attachments'],
    };

    // 19a: User types "Haan" to reminder question
    const haanResult = await parseTaskRequest({
      req: mockReq,
      message: 'Haan',
      draft: baseDraft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(haanResult.draft.reminder, true);
    assert.equal(haanResult.draft.reminderOption, 'oneHourBefore');
    assert.equal(haanResult.status, 'ready');
    assert.equal(haanResult.preview.reminder, '1 hour before');
    const haanPayload = JSON.parse(haanResult.payload.fields.reminderSettings);
    assert.equal(haanPayload.enabled, true);
    assert.deepEqual(haanPayload.options, ['oneHourBefore']);

    // 19b: User types variations "ha", "yes", "on", "kar do", "हाँ", "हां"
    for (const affirmative of ['ha', 'yes', 'on', 'kar do', 'हाँ', 'हां']) {
      const res = await parseTaskRequest({
        req: mockReq,
        message: affirmative,
        draft: baseDraft,
      }, {
        now: fixedNow,
        getScopeInfo: async () => mockScope,
      });
      assert.equal(res.draft.reminder, true, `Expected reminder=true for "${affirmative}"`);
      assert.equal(res.draft.reminderOption, 'oneHourBefore');
    }

    // 19c: User types "nahi" / "no" / "off"
    const nahiResult = await parseTaskRequest({
      req: mockReq,
      message: 'nahi',
      draft: baseDraft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(nahiResult.draft.reminder, false);
    assert.equal(nahiResult.draft.reminderOption, null);
    assert.equal(nahiResult.status, 'ready');
    assert.equal(nahiResult.preview.reminder, 'Nahi (No)');
    const nahiPayload = JSON.parse(nahiResult.payload.fields.reminderSettings);
    assert.equal(nahiPayload.enabled, false);
    assert.deepEqual(nahiPayload.options, []);

    // 19d: Chip action { type: 'set', field: 'reminder', value: true } persists
    const chipOnResult = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'reminder', value: true },
      draft: baseDraft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(chipOnResult.draft.reminder, true);
    assert.equal(chipOnResult.draft.reminderOption, 'oneHourBefore');
    assert.equal(chipOnResult.status, 'ready');
    assert.equal(chipOnResult.preview.reminder, '1 hour before');
    const chipOnPayload = JSON.parse(chipOnResult.payload.fields.reminderSettings);
    assert.equal(chipOnPayload.enabled, true);
    assert.deepEqual(chipOnPayload.options, ['oneHourBefore']);

    // 19e: Chip action { type: 'set', field: 'reminder', value: false } persists
    const chipOffResult = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'reminder', value: false },
      draft: baseDraft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(chipOffResult.draft.reminder, false);
    assert.equal(chipOffResult.draft.reminderOption, null);
    assert.equal(chipOffResult.status, 'ready');
    assert.equal(chipOffResult.preview.reminder, 'Nahi (No)');
    const chipOffPayload = JSON.parse(chipOffResult.payload.fields.reminderSettings);
    assert.equal(chipOffPayload.enabled, false);
    assert.deepEqual(chipOffPayload.options, []);

    // 19f: User responds to reminder question with relative time: "1 hour baad", "1 ghante baad", "1 hour pehle"
    for (const phrase of ['1 hour baad', '1 ghante baad', '1 hour pehle', '1 hour baad ka', 'ek ghante baad']) {
      const res = await parseTaskRequest({
        req: mockReq,
        message: phrase,
        draft: baseDraft,
      }, {
        now: fixedNow,
        getScopeInfo: async () => mockScope,
      });
      assert.equal(res.draft.reminder, true, `Expected reminder=true for "${phrase}"`);
      assert.equal(res.draft.reminderOption, 'oneHourBefore', `Expected oneHourBefore for "${phrase}"`);
      assert.equal(res.status, 'ready');
      assert.equal(res.preview.reminder, '1 hour before');
      const payload = JSON.parse(res.payload.fields.reminderSettings);
      assert.equal(payload.enabled, true);
      assert.deepEqual(payload.options, ['oneHourBefore']);
    }
  });

  it('20. BUG C: Exact sentence "Task naam Voice Assistant. Description creating pipeline. Priority high. Kal subah 10 baje." cuts at sentence boundaries and field keywords', async () => {
    const rawSentence = 'Task naam Voice Assistant. Description creating pipeline. Priority high. Kal subah 10 baje.';

    // Deterministic parser test
    const slots = parseHinglishSlots(rawSentence, fixedNow);
    assert.equal(slots.title, 'Voice Assistant');
    assert.equal(slots.description, 'Creating pipeline');
    assert.equal(slots.priority, 'high');
    assert.equal(slots.dueDateTime, '2026-10-13T10:00:00+05:30');

    // Full parseTaskRequest flow test
    const result = await parseTaskRequest({
      req: mockReq,
      message: rawSentence,
      draft: {},
    }, {
      now: fixedNow,
      extractFn: async () => ({
        title: 'Voice Assistant',
        description: 'Creating pipeline',
        priority: 'high',
        dueDateTime: '2026-10-13T10:00:00+05:30',
      }),
      getScopeInfo: async () => mockScope,
    });

    assert.equal(result.draft.title, 'Voice Assistant');
    assert.equal(result.draft.description, 'Creating pipeline');
    assert.equal(result.draft.priority, 'high');
    assert.equal(result.draft.dueDateTime, '2026-10-13T10:00:00+05:30');
    // Title must not contain the subsequent sentences
    assert.ok(!result.draft.title.toLowerCase().includes('description'));
    assert.ok(!result.draft.title.toLowerCase().includes('pipeline'));
    assert.ok(!result.draft.title.toLowerCase().includes('priority'));
    // Description must not contain priority or due date
    assert.ok(!result.draft.description.toLowerCase().includes('priority'));
    assert.ok(!result.draft.description.toLowerCase().includes('kal'));
  });

  it('21. Groq extraction sends only extractable fields and decodes the response offline', async () => {
    const requests = [];
    const model = new ChatGroq({
      apiKey: 'offline-test-placeholder',
      model: DEFAULT_MODEL,
      maxRetries: 0,
      fetch: async (url, options) => {
        requests.push({ url: String(url), body: JSON.parse(options.body) });
        return Response.json({
          id: 'fixture-completion',
          model: DEFAULT_MODEL,
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'fixture-tool-call',
                type: 'function',
                function: {
                  name: 'task_draft',
                  arguments: JSON.stringify({ title: 'Voice Assistant', priority: 'high' }),
                },
              }],
            },
          }],
        });
      },
    });
    const draft = await extractTaskDraft({
      message: 'Task name Voice Assistant, priority high',
      now: fixedNow,
      model,
    });

    assert.equal(requests.length, 1);
    const [{ url, body }] = requests;
    assert.equal(new URL(url).pathname, '/openai/v1/chat/completions');
    assert.match(body.messages.at(-1).content, /Task name Voice Assistant, priority high/);
    assert.equal(body.tool_choice.function.name, 'task_draft');
    const { name, parameters } = body.tools[0].function;
    assert.equal(name, 'task_draft');
    assert.ok(parameters.properties.title);
    assert.ok(parameters.properties.priority);
    assert.doesNotMatch(JSON.stringify(parameters), /"propertyNames"\s*:/);
    for (const field of ['askCounts', 'skipped', 'asked', 'attachmentsCount', 'taskFor', 'wantsOthers']) {
      assert.equal(Object.hasOwn(parameters.properties, field), false, field);
    }
    assert.equal(draft?.title, 'Voice Assistant');
    assert.equal(draft?.priority, 'high');
  });

  if (process.env.GROQ_API_KEY?.trim() && process.env.GROQ_API_KEY.trim() !== 'undefined') {
    it('Groq accepts the task extraction request with a configured key', async () => {
      const draft = await extractTaskDraft({
        message: 'Task name Voice Assistant',
        now: fixedNow,
      });
      assert.equal(draft?.title, 'Voice Assistant');
    });
  }

  it('22. ERROR 1: Failed LLM extraction call is logged with error code and falls back cleanly to deterministic parser slots', async () => {
    let errorLogged = false;
    const originalConsoleError = console.error;
    console.error = (...args) => {
      const msg = args.join(' ');
      if (msg.includes('[ai] llm extraction failed')) {
        errorLogged = true;
      }
      originalConsoleError.apply(console, args);
    };

    try {
      const result = await parseTaskRequest({
        req: mockReq,
        message: 'Task naam Voice Assistant, priority high',
        draft: {},
      }, {
        now: fixedNow,
        getScopeInfo: async () => mockScope,
        extractFn: async () => {
          const err = new Error('Groq structured output schema rejected');
          err.code = 'LLM_SCHEMA_ERROR';
          throw err;
        },
      });

      assert.equal(errorLogged, true, 'Error must be logged once per turn when LLM extraction fails');
      // Deterministic parser fallback must preserve the slots
      assert.equal(result.draft.title, 'Voice Assistant');
      assert.equal(result.draft.priority, 'high');
      assert.equal(result.status, 'needs_input');
    } finally {
      console.error = originalConsoleError;
    }
  });

  it('23. Status extraction, direct answer, skip default, payload and preview verification', async () => {
    // 23a: Direct extraction of status from utterance
    const resA = await parseTaskRequest({
      req: mockReq,
      message: 'Task naam Bug Fix. Description Fix the bug. Kal sham 5 baje. Priority high. Status in progress.',
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({
        title: 'Bug Fix',
        description: 'Fix the bug',
        dueDateTime: '2026-10-13T17:00:00+05:30',
        priority: 'high',
        status: 'in-progress',
      }),
    });
    assert.equal(resA.draft.title, 'Bug Fix');
    assert.equal(resA.draft.description, 'Fix the bug');
    assert.equal(resA.draft.priority, 'high');
    assert.equal(resA.draft.status, 'in-progress');
    // Status is filled, so next asked field should be reminder
    assert.equal(resA.field, 'reminder');

    // 23b: Direct answer when status is asked
    const resB = await parseTaskRequest({
      req: mockReq,
      message: 'Completed',
      draft: {
        title: 'Report submit',
        description: 'Test desc',
        dueDateTime: '2026-10-13T17:00:00+05:30',
        priority: 'medium',
        asked: ['title', 'dueDateTime', 'description', 'priority', 'status'],
      },
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resB.draft.status, 'completed');
    assert.equal(resB.field, 'reminder');

    // 23c: Skip status -> defaults to pending
    const resC = await parseTaskRequest({
      req: mockReq,
      action: { type: 'skip', field: 'status' },
      draft: {
        title: 'Report submit',
        dueDateTime: '2026-10-13T17:00:00+05:30',
        priority: 'medium',
        asked: ['title', 'dueDateTime', 'priority', 'status'],
      },
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resC.draft.status, 'pending');

    // 23d: Skip all -> defaults status to pending and sets ready
    const resD = await parseTaskRequest({
      req: mockReq,
      action: { type: 'skip_all' },
      draft: {
        title: 'Report submit',
        description: 'Submit the revised report',
        dueDateTime: '2026-10-13T17:00:00+05:30',
        asked: ['title', 'dueDateTime'],
      },
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resD.status, 'ready');
    assert.equal(resD.draft.status, 'pending');
    assert.equal(resD.payload.fields.status, 'pending');
    assert.equal(resD.preview.status, 'pending');
    assert.equal(resD.preview.statusLabel, 'Pending');

    // 23e: Ready state with explicit onhold status
    const resE = await parseTaskRequest({
      req: mockReq,
      action: { type: 'skip_all' },
      draft: {
        title: 'Report submit',
        description: 'Submit the revised report',
        dueDateTime: '2026-10-13T17:00:00+05:30',
        status: 'onhold',
        asked: ['title', 'dueDateTime', 'status'],
      },
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resE.status, 'ready');
    assert.equal(resE.draft.status, 'onhold');
    assert.equal(resE.payload.fields.status, 'onhold');
    assert.equal(resE.preview.status, 'onhold');
    assert.equal(resE.preview.statusLabel, 'On Hold');
  });

  it('24. Dynamic reminder intervals (every 10 min, 15 min before due) and parameter extraction', async () => {
    // 24a: Direct answer to reminder question with "every 10 min"
    const draftForReminder = {
      title: 'testing of CRM',
      description: 'Test CRM features',
      dueDateTime: '2026-10-22T18:00:00+05:30',
      priority: 'medium',
      status: 'pending',
      asked: ['title', 'dueDateTime', 'description', 'priority', 'status', 'reminder'],
      skipped: ['priorityDays', 'repeatPattern', 'checkpoints', 'attachments'],
    };

    const res10m = await parseTaskRequest({
      req: mockReq,
      message: 'every 10 min',
      draft: draftForReminder,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });

    assert.equal(res10m.draft.reminder, true);
    assert.equal(res10m.draft.repeatIntervalMinutes, 10);
    assert.equal(res10m.draft.reminderOption, 'interval');
    assert.equal(res10m.preview.reminder, 'Every 10 min');
    const p10m = JSON.parse(res10m.payload.fields.reminderSettings);
    assert.equal(p10m.enabled, true);
    assert.equal(p10m.repeatIntervalMinutes, 10);
    assert.ok(p10m.options.includes('interval'));

    // 24b: Direct answer to reminder question in Hinglish: "har 10 minute me"
    const resHar10 = await parseTaskRequest({
      req: mockReq,
      message: 'har 10 minute me',
      draft: draftForReminder,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resHar10.draft.reminder, true);
    assert.equal(resHar10.draft.repeatIntervalMinutes, 10);
    assert.equal(resHar10.preview.reminder, 'Every 10 min');

    // 24c: Direct answer with "15 min pehle" (minutesBeforeDue)
    const res15Pehle = await parseTaskRequest({
      req: mockReq,
      message: '15 min pehle',
      draft: draftForReminder,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(res15Pehle.draft.reminder, true);
    assert.equal(res15Pehle.draft.minutesBeforeDue, 15);
    assert.equal(res15Pehle.draft.reminderOption, 'beforeDue');
    assert.equal(res15Pehle.preview.reminder, '15 min before due');
    const p15 = JSON.parse(res15Pehle.payload.fields.reminderSettings);
    assert.equal(p15.enabled, true);
    assert.equal(p15.minutesBeforeDue, 15);
    assert.ok(p15.options.includes('beforeDue'));

    // 24d: Direct utterance with reminder every 10 min extracted upfront
    const resCombined = await parseTaskRequest({
      req: mockReq,
      message: 'testing of CRM kal shaam 6 baje reminder every 10 min',
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resCombined.draft.reminder, true);
    assert.equal(resCombined.draft.repeatIntervalMinutes, 10);
    assert.equal(resCombined.draft.reminderOption, 'interval');

    // 24e: Chip action with repeatIntervalMinutes: 10
    const resChip = await parseTaskRequest({
      req: mockReq,
      action: { type: 'set', field: 'repeatIntervalMinutes', value: 10 },
      draft: draftForReminder,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });
    assert.equal(resChip.draft.reminder, true);
    assert.equal(resChip.draft.repeatIntervalMinutes, 10);
    assert.equal(resChip.preview.reminder, 'Every 10 min');
  });

  it('25. parseTask controller accepts remove_pending_assignee chip action and preserves assigneeLedger without 400 Validation failed', async () => {
    let statusCode = 200;
    let jsonBody = null;
    const req = {
      user: { _id: 'admin1', companyCode: 'TEST', role: 'admin' },
      body: {
        action: { type: 'remove_pending_assignee', name: 'simran' },
        draft: {
          intent: 'task_project',
          projectName: 'demo 1',
          projectId: '60c72b2f9b1d8b0015b6d511',
          title: 'cds crm',
          assigneeLedger: [
            { rawName: 'simran', displayName: 'Simran', status: 'not_member' },
            { rawName: 'gaurav', displayName: 'Gaurav', status: 'open' }
          ]
        }
      }
    };
    const res = {
      status: (c) => { statusCode = c; return res; },
      json: (j) => { jsonBody = j; return res; }
    };
    const mockDeps = {
      getAccessibleProjects: async () => [{
        _id: '60c72b2f9b1d8b0015b6d511',
        projectName: 'Demo 1 Project',
        users: [
          { _id: 'u1', name: 'Gaurav Verma', role: 'Developer' },
          { _id: 'u2', name: 'Vansh Test', role: 'Developer' }
        ]
      }]
    };

    await parseTask(req, res, mockDeps);
    assert.equal(statusCode, 200);
    assert.equal(jsonBody.success, true);
    assert.equal(jsonBody.draft.assigneeLedger[0].status, 'removed_by_user');
    assert.equal(jsonBody.draft.assigneeLedger[1].status, 'resolved');
    assert.equal(jsonBody.draft.assignees.length, 1);
    assert.equal(jsonBody.draft.assignees[0].name, 'Gaurav Verma');
  });

  it('26. Typing "Edit" manually on a ready draft enters awaitingEdit and asks what to change', async () => {
    const readyDraft = {
      intent: 'self_task',
      taskFor: 'self',
      title: 'Kgxitsutbk',
      description: 'Ice fgkiguf',
      dueDateTime: '2026-12-01T18:00:00+05:30',
      priority: 'High',
      status: 'In Progress',
      priorityDays: '1',
      reminder: false,
      repeatPattern: 'none',
      checkpoints: [],
      asked: ['title', 'description', 'dueDateTime', 'priority', 'status', 'priorityDays', 'reminder', 'repeatPattern', 'checkpoints', 'attachments'],
      skipped: ['attachments'],
    };

    const resEn = await parseTaskRequest({
      req: mockReq,
      message: 'Edit',
      language: 'en',
      draft: readyDraft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });

    assert.equal(resEn.status, 'ready');
    assert.equal(resEn.draft.awaitingEdit, true);
    assert.match(resEn.reply, /what changes you would like to make/i);
    assert.ok(Array.isArray(resEn.chips) && resEn.chips.some(c => c.action?.type === 'ask'));

    const resHi = await parseTaskRequest({
      req: mockReq,
      message: 'edit karna hai',
      language: 'hinglish',
      draft: readyDraft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });

    assert.equal(resHi.status, 'ready');
    assert.equal(resHi.draft.awaitingEdit, true);
    assert.match(resHi.reply, /kya changes karne hain/i);
  });

  it('27. Skip remaining and "baaki sab default" preserve existing attachmentsCount > 0', async () => {
    const draftWithAttachment = {
      intent: 'self_task',
      taskFor: 'self',
      title: 'Attach test',
      description: 'Check image preservation',
      dueDateTime: '2026-12-01T18:00:00+05:30',
      attachmentsCount: 1,
      asked: ['title', 'description', 'dueDateTime', 'attachments'],
      skipped: [],
    };

    const resSkipAction = await parseTaskRequest({
      req: mockReq,
      action: { type: 'skip_all' },
      draft: draftWithAttachment,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });

    assert.equal(resSkipAction.status, 'ready');
    assert.equal(resSkipAction.draft.attachmentsCount, 1);
    assert.equal(resSkipAction.preview.attachmentsCount, 1);

    const resSkipText = await parseTaskRequest({
      req: mockReq,
      message: 'baaki sab default',
      draft: draftWithAttachment,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
    });

    assert.equal(resSkipText.status, 'ready');
    assert.equal(resSkipText.draft.attachmentsCount, 1);
    assert.equal(resSkipText.preview.attachmentsCount, 1);
  });

  it('routes explicit task status commands including typo "chaneg" even when a title draft is open', async () => {
    const openTitleDraft = {
      intent: 'self_task',
      taskFor: 'self',
      asked: ['title'],
      skipped: [],
    };
    const makeTask = (status = 'in-progress') => ({
      _id: String(new mongoose.Types.ObjectId()),
      title: 'chat GPT testing',
      status,
      overallStatus: status,
    });

    for (const msg of [
      'chaneg status of chat GPT testing to completed',
      'change status of chat GPT testing to completed',
      'chaneg status of chat GPT testing task to completed',
      'change status of task chat GPT testing to completed',
    ]) {
      const task = makeTask('in progress');
      const res = await parseTaskRequest({
        req: mockReq,
        message: msg,
        draft: openTitleDraft,
      }, {
        now: fixedNow,
        getScopeInfo: async () => mockScope,
        tasks: [task],
      });

      assert.equal(res.taskUpdated, true, `Expected taskUpdated for: ${msg}`);
      assert.equal(res.draft, null);
      assert.equal(task.status, 'completed');
    }
  });

  it('handles Hinglish "ta" typo even when a project shares the task name, and falls back to LLM for noisy typos', async () => {
    const collidingProject = {
      _id: String(new mongoose.Types.ObjectId()),
      projectName: 'chat GPT testing',
      status: 'active',
      createdBy: mockReq.user._id,
    };
    const taskWithCollidingProject = {
      _id: String(new mongoose.Types.ObjectId()),
      title: 'chat GPT testing',
      status: 'in progress',
      overallStatus: 'in progress',
    };

    const resTa = await parseTaskRequest({
      req: mockReq,
      message: 'chat GPT testing task ta status completed kardo',
      draft: null,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      accessibleProjects: [collidingProject],
      tasks: [taskWithCollidingProject],
    });

    assert.equal(resTa.taskUpdated, true);
    assert.equal(taskWithCollidingProject.status, 'completed');

    const taskForLlmFallback = {
      _id: String(new mongoose.Types.ObjectId()),
      title: 'chat GPT testing',
      status: 'in progress',
      overallStatus: 'in progress',
    };
    let llmCalled = 0;
    const resLlm = await parseTaskRequest({
      req: mockReq,
      message: 'vo chatgpt tstng wala kam ho gya usko cmpltd krdo',
      draft: null,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      tasks: [taskForLlmFallback],
      llmUpdateFn: async ({ taskTitles }) => {
        llmCalled += 1;
        assert.ok(taskTitles.includes('chat GPT testing'));
        return JSON.stringify({ targetTitle: 'chat GPT testing', status: 'completed', priority: null });
      },
    });

    assert.equal(llmCalled, 1);
    assert.equal(resLlm.taskUpdated, true);
    assert.equal(taskForLlmFallback.status, 'completed');
  });

  it('assigns to compound name "Vansh Test" cleanly from Devanagari "को assign करो" without defaulting to self', async () => {
    const vanshId = String(new mongoose.Types.ObjectId());
    const companyUsers = [
      { _id: mockReq.user._id, name: 'Test Admin', role: 'admin', companyCode: mockReq.user.companyCode },
      { _id: vanshId, name: 'Vansh Test', role: 'employee', companyCode: mockReq.user.companyCode },
    ];
    const msg = 'अच्छा अभी ने एक task बनाओ वो task Vansh test को assign करो और उसका नाम रखना checking all employee task, description रख देना उसका checking of task of all employees.';

    const res1 = await parseTaskRequest({
      req: { user: { ...mockReq.user, role: 'admin', companyRole: 'admin' } },
      message: msg,
    }, {
      now: fixedNow,
      getScopeInfo: async () => ({ ...mockScope, isOwner: true, isAdmin: true, hasAccess: true }),
      companyUsers,
      extractFn: async () => ({
        title: 'Checking all employee task',
        description: 'Checking of task of all employees',
      }),
    });

    assert.equal(res1.draft.intent, 'task_assigned_user');
    assert.equal(res1.draft.taskFor, 'others');
    assert.equal(res1.draft.assigneeId, vanshId);
    assert.equal(res1.draft.assigneeName, 'Vansh Test');
  });

  it('routes Hindi-script assignment wording through the deterministic task parser', async () => {
    const vanshId = String(new mongoose.Types.ObjectId());
    let groqCalls = 0;
    const res = await parseTaskRequest({
      req: { user: { ...mockReq.user, role: 'admin', companyRole: 'admin' } },
      message: 'एक टास्क बनाओ, टास्क Vansh को असाइन करो, नाम टेस्टिंग ऑफ पोर्टल रखो',
      language: 'hi',
    }, {
      now: fixedNow,
      getScopeInfo: async () => ({ ...mockScope, isOwner: true, isAdmin: true, hasAccess: true }),
      companyUsers: [
        { _id: mockReq.user._id, name: 'Test Admin', role: 'admin', companyCode: mockReq.user.companyCode },
        { _id: vanshId, name: 'Vansh', role: 'employee', companyCode: mockReq.user.companyCode },
      ],
      callGroqChatFn: async () => {
        groqCalls += 1;
        return { content: 'Create a personal task?', toolCalls: [] };
      },
      extractFn: async () => ({ title: 'Testing of portal', description: null }),
    });

    assert.equal(groqCalls, 0);
    assert.equal(res.draft.intent, 'task_assigned_user');
    assert.equal(res.draft.taskFor, 'others');
    assert.equal(res.draft.assigneeId, vanshId);
  });

  it('never treats typo personal-task commands like "create my personsal task" as task title and asks for title', async () => {
    assert.equal(isInvalidOrCommandTitle('Create my personsal task', 'create my personsal task'), true);
    assert.equal(isInvalidOrCommandTitle('crete my prsonal taks', 'crete my prsonal taks'), true);
    assert.equal(isInvalidOrCommandTitle('Prepare personal tax summary', 'Prepare personal tax summary'), false);

    const resTypo = await parseTaskRequest({
      req: mockReq,
      message: 'create my personsal task',
      language: 'en',
      draft: null,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      extractFn: async () => ({
        title: 'Create my personsal task',
        description: null,
      }),
    });

    assert.equal(resTypo.status, 'needs_input');
    assert.equal(resTypo.field, 'title');
    assert.equal(resTypo.draft.title, null);
  });

  it('invokes agentic orchestrator when caller passes no offline mocks (even though deps.clientTasks hydrates internally)', async () => {
    let groqCalls = 0;
    const resAgent = await parseTaskRequest({
      req: mockReq,
      message: 'create my personsal task',
      language: 'en',
      draft: null,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      accessibleProjects: [],
      companyUsers: [{ _id: mockReq.user._id, name: 'Test', role: 'employee', companyCode: mockReq.user.companyCode }],
      callGroqChatFn: async () => {
        groqCalls += 1;
        return {
          model: 'openai/gpt-oss-120b',
          content: 'Sure! What should the task title be?',
          toolCalls: [],
          usage: { total_tokens: 120 },
        };
      },
    });

    assert.equal(groqCalls, 1);
    assert.equal(resAgent.meta?.agentic, true);
    assert.match(resAgent.reply, /task title/i);
  });

  it('parses date/time follow-ups against an active draft without spending a Groq turn', async () => {
    let groqCalls = 0;
    const draft = {
      intent: 'self_task',
      taskFor: 'self',
      wantsOthers: false,
      title: 'Report testing',
      description: 'testing',
      assigneeName: null,
      assigneeId: null,
      assignees: [],
      asked: ['title', 'assignee', 'dueDateTime'],
      skipped: [],
      dueDateTime: null,
      priority: 'High',
      status: 'in-progress',
    };
    const result = await parseTaskRequest({
      req: mockReq,
      message: 'आज शाम 7 बजे',
      language: 'hi',
      draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      callGroqChatFn: async () => {
        groqCalls += 1;
        return { content: 'Please provide more details.', toolCalls: [] };
      },
      companyUsers: [{ _id: 'vansh-1', name: 'Vansh', role: 'employee', companyCode: mockReq.user.companyCode }],
    });

    assert.equal(groqCalls, 0);
    assert.ok(result.draft.dueDateTime, 'due date/time should be captured from the follow-up');
    assert.equal(result.draft.title, 'Report testing');
    assert.equal(result.draft.taskFor, 'self');
  });

  it('understands natural Hinglish mid-draft cancellation without falling into task listing', async () => {
    const openDraft = {
      intent: 'self_task',
      taskFor: 'self',
      title: 'Testing of portal',
      asked: ['title', 'dueDateTime'],
      lastAskedField: 'dueDateTime',
    };

    for (const msg of [
      'cancel task mujhe task nhi banna abhi',
      'chhodo yaar abhi ye task nahi banana hai',
      'rehne do mujhe abhi nahi banana',
    ]) {
      const res = await parseTaskRequest({
        req: mockReq,
        message: msg,
        language: 'hinglish',
        draft: openDraft,
      }, {
        now: fixedNow,
        getScopeInfo: async () => mockScope,
      });
      assert.equal(res.status, 'cancelled', `Expected "${msg}" to cancel draft cleanly`);
      assert.equal(res.intent?.type, 'cancel');
    }
  });

  it('transcribeAudio converts Devanagari Whisper transcript into clean Roman Hinglish', async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        text: 'मेरा टास्क बना दो प्रायोरिटी हाई स्टेटस पेंडिंग आज शाम ५ बजे।',
        duration: 2.5,
        language: 'hi',
      }),
    });

    const result = await transcribeAudio(
      Buffer.alloc(256, 1),
      {
        language: 'hi',
        mimetype: 'audio/webm',
        originalname: 'voice.webm',
        company: { aiApiKeySource: 'client', customGroqApiKey: 'gsk-test-mock-key' },
      },
      { fetchFn: mockFetch, apiKey: 'gsk-test-mock-key' }
    );

    assert.equal(DEVANAGARI_RE.test(result.text), false, `Expected zero Devanagari in "${result.text}"`);
    assert.match(result.text, /\btask\b/i);
    assert.match(result.text, /\bpriority\b/i);
    assert.match(result.text, /\bhigh\b/i);
    assert.match(result.text, /\bstatus\b/i);
    assert.match(result.text, /\bpending\b/i);
    assert.match(result.text, /\b5 baje\b/i);
  });

  it('parseTaskRequest keeps visible field labels strictly in English even in Hindi/Hinglish mode', async () => {
    const res = await parseTaskRequest({
      req: mockReq,
      message: 'mera task testing bug fix priority medium status pending reminder nahi',
      language: 'hi',
      draft: {
        intent: 'self_task',
        taskFor: 'self',
        wantsOthers: false,
        title: 'Testing bug fix',
        asked: ['title'],
        skipped: [],
      },
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      companyUsers: [],
    });

    assert.equal(DEVANAGARI_RE.test(res.reply), false, `Expected zero Devanagari in reply: ${res.reply}`);
    assert.match(res.reply, /\*\*Priority\*\*/);
    assert.match(res.reply, /\*\*Status\*\*/);
    assert.match(res.reply, /\*\*Reminder\*\*/);
    assert.doesNotMatch(res.reply, /प्रायोरिटी|स्टेटस|रिमाइंडर/);
  });

  it('runPortalAgentTurn converts Devanagari LLM output into Roman Hinglish', async () => {
    const turn = await runPortalAgentTurn({
      message: 'aaj ke tasks dikhao',
      req: mockReq,
      userLang: 'hinglish',
      now: fixedNow,
      deps: {
        callGroqChatFn: async () => ({
          content: 'आज के सभी टास्क कम्प्लीट हैं। • **प्रायोरिटी**: हाई',
          toolCalls: [],
          usage: { total_tokens: 42 },
        }),
      },
    });

    assert.ok(turn);
    assert.equal(DEVANAGARI_RE.test(turn.reply), false, `Expected zero Devanagari in LLM reply: ${turn.reply}`);
    assert.match(turn.reply, /\bpriority\b/i);
    assert.match(turn.reply, /\bhigh\b/i);
  });

  it('extracts "assign it to Gaurav Rajput" cleanly and completes assigned task across multi-turn follow-ups (never self_task)', async () => {
    const companyUsers = [
      { _id: 'user-vansh', name: 'Vansh', role: 'admin', companyCode: mockReq.user.companyCode },
      { _id: 'user-gaurav', name: 'Gaurav Rajput', role: 'employee', companyCode: mockReq.user.companyCode, department: 'Tech' },
    ];
    const adminReq = {
      user: { ...mockReq.user, name: 'Vansh', companyRole: 'admin', role: 'admin' },
    };
    const adminScope = { hasAccess: true, isOwner: true, branchIds: ['all'], departmentIds: ['all'], users: companyUsers };

    // Turn 1: user's exact screenshot prompt
    const turn1 = await parseTaskRequest({
      req: adminReq,
      message: 'Create a task and assign it to Gaurav Rajput and task title testing of portal description testing.',
      language: 'en',
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => adminScope,
      companyUsers,
    });

    assert.equal(turn1.draft.intent, 'task_assigned_user');
    assert.equal(turn1.draft.taskFor, 'others');
    assert.equal(turn1.draft.title, 'Testing of portal');
    assert.equal(turn1.draft.description, 'Testing');
    assert.equal(turn1.draft.assigneeId, 'user-gaurav');

    // Turn 2: follow-up slots + skip remaining
    const turn2 = await parseTaskRequest({
      req: adminReq,
      message: 'Due date today at 7 pm, priority high, status in progress, and skip remaining.',
      language: 'en',
      draft: turn1.draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => adminScope,
      companyUsers,
    });

    // Ready directly OR asks reminder -> skip remaining finishes ready
    let finalTurn = turn2;
    if (turn2.status !== 'ready') {
      finalTurn = await parseTaskRequest({
        req: adminReq,
        message: 'Skip remaining',
        language: 'en',
        draft: turn2.draft,
      }, {
        now: fixedNow,
        getScopeInfo: async () => adminScope,
        companyUsers,
      });
    }

    assert.equal(finalTurn.status, 'ready');
    assert.equal(finalTurn.preview.taskFor, 'others');
    assert.equal(finalTurn.draft.assigneeId, 'user-gaurav');
    assert.match(finalTurn.reply, /Gaurav Rajput/i);
    assert.doesNotMatch(finalTurn.reply, /Personal task/i);
  });

  it('runPortalAgentTurn hydratePartialTaskDraft preserves "assign it to Gaurav Rajput" so Turn 2/3 never downgrades to Personal task', async () => {
    const companyUsers = [
      { _id: 'user-gaurav', name: 'Gaurav Rajput', role: 'employee', companyCode: mockReq.user.companyCode, department: 'Tech' },
    ];
    const adminReq = {
      user: { ...mockReq.user, name: 'Vansh', companyRole: 'admin', role: 'admin' },
    };
    const adminScope = { hasAccess: true, isOwner: true, branchIds: ['all'], departmentIds: ['all'], users: companyUsers };

    const turn1 = await runPortalAgentTurn({
      message: 'Create a task and assign it to Gaurav Rajput and task title testing of portal description testing.',
      req: adminReq,
      userLang: 'en',
      now: fixedNow,
      deps: {
        callGroqChatFn: async () => ({
          content: 'Got it! I will set up the task "testing of portal" with description "testing" for Gaurav Rajput. What is the due date and time?',
          toolCalls: [],
          usage: { total_tokens: 55 },
        }),
      },
    });

    assert.ok(turn1?.draft);
    assert.equal(turn1.draft.intent, 'task_assigned_user');
    assert.equal(turn1.draft.taskFor, 'others');
    assert.equal(turn1.draft.wantsOthers, true);
    assert.equal(turn1.draft.assigneeName, 'Gaurav Rajput');

    const turn2 = await parseTaskRequest({
      req: adminReq,
      message: 'Due date today at 7 pm, priority high, status in progress, and skip remaining.',
      language: 'en',
      draft: turn1.draft,
    }, {
      now: fixedNow,
      getScopeInfo: async () => adminScope,
      companyUsers,
    });

    let finalTurn = turn2;
    if (turn2.status !== 'ready') {
      finalTurn = await parseTaskRequest({
        req: adminReq,
        message: 'Skip remaining',
        language: 'en',
        draft: turn2.draft,
      }, {
        now: fixedNow,
        getScopeInfo: async () => adminScope,
        companyUsers,
      });
    }

    assert.equal(finalTurn.status, 'ready');
    assert.equal(finalTurn.preview.taskFor, 'others');
    assert.equal(finalTurn.draft.assigneeId, 'user-gaurav');
    assert.doesNotMatch(finalTurn.reply, /Personal task/i);
  });

  it('never downgrades an explicit "assign it to" command into a personal task when caller lacks assign permission', async () => {
    const companyUsers = [
      { _id: 'user-gaurav', name: 'Gaurav Rajput', role: 'employee', companyCode: mockReq.user.companyCode },
    ];
    const employeeReq = {
      ...mockReq,
      user: { ...mockReq.user, role: 'employee', companyRole: 'employee' },
    };

    const res = await parseTaskRequest({
      req: employeeReq,
      message: 'Create a task and assign it to Gaurav Rajput and task title testing of portal description testing.',
      language: 'en',
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => ({ hasAccess: false, isOwner: false, branchIds: [], departmentIds: [] }),
      companyUsers,
      strictPermissions: true,
    });

    assert.notEqual(res.preview?.taskFor, 'self');
    assert.equal(res.intent?.type, 'permission_denied');
    assert.match(res.reply, /permission/i);
  });

  it('retains identical title & description across turns and captures "aaj shaam 7 baje" dueDateTime without re-asking description', async () => {
    const turn1Msg = 'mere ek parasting task riyat karodas ke naam rakho testing, description rakho, testing';
    const slots = parseHinglishSlots(turn1Msg, fixedNow, null, null);
    assert.equal(slots.title, 'Testing');
    assert.equal(slots.description, 'Testing');

    // Orchestrator Turn 1 hydrates draft cleanly even with Whisper STT noise
    const t1 = await runPortalAgentTurn({
      message: turn1Msg,
      req: mockReq,
      userLang: 'hinglish',
      now: fixedNow,
      deps: {
        callGroqChatFn: async () => ({
          content: 'Sure, I have the title "Testing" and the description "Testing". What is the due date & time?',
          toolCalls: [],
          usage: { total_tokens: 40 },
        }),
      },
    });
    assert.equal(t1.draft.title, 'Testing');
    assert.equal(t1.draft.description, 'Testing');
    assert.equal(t1.draft.intent, 'self_task');

    // Orchestrator Turn 2 when LLM calls create_personal_task with title="testing" & description="testing" after "aaj shaam 7 baje":
    // TASK_DESC_REQUIRED_TOOLS must check history/draft and MUST NOT wipe description or re-ask it!
    const t2 = await runPortalAgentTurn({
      message: 'aaj shaam 7 baje',
      req: mockReq,
      currentDraft: {}, // even if draft was empty and only chat history has Turn 1
      history: [
        { role: 'user', content: turn1Msg },
        { role: 'assistant', content: t1.reply },
      ],
      userLang: 'hinglish',
      now: fixedNow,
      deps: {
        callGroqChatFn: async () => ({
          content: '',
          toolCalls: [{
            id: 'call_due_1',
            function: {
              name: 'create_personal_task',
              arguments: JSON.stringify({
                title: 'Testing',
                description: 'Testing',
                dueDateTime: '2026-10-12T19:00:00+05:30',
                confirmed: false,
              }),
            },
          }],
          usage: { total_tokens: 45 },
        }),
      },
    });

    assert.equal(t2.status, 'ready');
    assert.equal(t2.preview.title, 'Testing');
    assert.equal(t2.preview.description, 'Testing');
    assert.match(t2.preview.dueDateTime || '', /7:00 pm/i);
    assert.match(t2.payload.fields.dueDateTime || '', /19:00:00\+05:30/);
  });

  it('forces get_employee_performance with lean token footprint, preserves tool in short follow-ups, and retries stalling text', async () => {
    let seenToolNames = [];
    let seenToolChoice = null;
    let seenSystemPrompt = '';

    const res = await runPortalAgentTurn({
      message: 'my yesterday performance ?',
      req: mockReq,
      userLang: 'en',
      now: fixedNow,
      deps: {
        companyUsers: [{ name: 'Kanika Rana' }, { name: 'Vansh Gupta' }],
        callGroqChatFn: async ({ tools, toolChoice, messages }) => {
          seenToolNames = (tools || []).map((t) => t?.function?.name);
          seenToolChoice = toolChoice;
          seenSystemPrompt = String(messages?.[0]?.content || '');
          return {
            content: 'Yesterday performance report summary ready.',
            toolCalls: [],
            usage: { total_tokens: 30 },
          };
        },
      },
    });

    assert.ok(res);
    assert.ok(seenToolNames.includes('get_employee_performance'), `Expected get_employee_performance in tools: ${seenToolNames.join(', ')}`);
    assert.ok(seenToolNames.length <= 2, `Expected lean <=2 tools for pure perf query, got: ${seenToolNames.join(', ')}`);
    assert.equal(seenToolChoice?.function?.name, 'get_employee_performance');
    assert.equal(seenSystemPrompt.includes('Team Members:'), false, 'Expected own performance query to omit large Workspace Directory');

    // Short follow-up ("yes tell me ?") after performance turn must still keep performance tools AND retry stalling text
    let followUpTools = [];
    let callCount = 0;
    const followUpRes = await runPortalAgentTurn({
      message: 'yes tell me ?',
      req: mockReq,
      userLang: 'en',
      now: fixedNow,
      history: [
        { role: 'user', content: 'my yesterday performance' },
        { role: 'assistant', content: 'Sure, I will pull your performance details.' },
      ],
      deps: {
        callGroqChatFn: async ({ tools }) => {
          callCount += 1;
          followUpTools = (tools || []).map((t) => t?.function?.name);
          if (callCount === 1) {
            return {
              content: 'Sure, I will pull your performance details for yesterday. One moment, please...',
              toolCalls: [],
              usage: { total_tokens: 20 },
            };
          }
          return {
            content: 'Yesterday score: 85/100 with 2 completed tasks.',
            toolCalls: [],
            usage: { total_tokens: 25 },
          };
        },
      },
    });

    assert.ok(followUpTools.includes('get_employee_performance'));
    assert.equal(callCount, 2);
    assert.match(followUpRes.reply, /Yesterday score: 85\/100/);

    let attToolNames = [];
    await runPortalAgentTurn({
      message: 'show my yesterday attendance',
      req: mockReq,
      userLang: 'en',
      now: fixedNow,
      deps: {
        callGroqChatFn: async ({ tools }) => {
          attToolNames = (tools || []).map((t) => t?.function?.name);
          return { content: 'Attendance checked.', toolCalls: [], usage: { total_tokens: 20 } };
        },
      },
    });
    assert.ok(attToolNames.includes('get_my_attendance'), `Expected get_my_attendance in tools: ${attToolNames.join(', ')}`);

    // CRITICAL END-TO-END CHECK: parseTaskRequest (which normalizes draft={} to intent:'self_task', taskFor:'self')
    // MUST still pass get_employee_performance with forced toolChoice for "meri kal di performance batao"
    let e2eTools = [];
    let e2eToolChoice = null;
    const e2eRes = await parseTaskRequest({
      req: mockReq,
      message: 'meri kal di performance batao',
      language: 'hinglish',
      draft: {},
    }, {
      now: fixedNow,
      getScopeInfo: async () => mockScope,
      companyUsers: [],
      callGroqChatFn: async ({ tools, toolChoice }) => {
        e2eTools = (tools || []).map((t) => t?.function?.name);
        e2eToolChoice = toolChoice;
        return {
          content: 'Aapki kal ki performance score 82/100 thi.',
          toolCalls: [],
          usage: { total_tokens: 35 },
        };
      },
    });
    assert.ok(e2eTools.includes('get_employee_performance'), `Expected parseTaskRequest to pass get_employee_performance, got: ${e2eTools.join(', ')}`);
    assert.equal(e2eToolChoice?.function?.name, 'get_employee_performance');
    assert.match(e2eRes.reply, /82\/100/);
  });
});


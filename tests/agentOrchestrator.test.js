const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { parseTaskRequest } = require('../services/ai/taskAgentService');
const { buildPortalAgentContext, formatToolsForGroq, runPortalAgentTurn } = require('../services/ai/agentOrchestrator');
const { getAvailableTools, executeTool } = require('../mcp/tools');

describe('Agentic Tool-Calling Orchestrator', () => {
  const employeeReq = {
    user: {
      _id: String(new mongoose.Types.ObjectId()),
      name: 'Kanika Rana',
      email: 'kanika@test.com',
      role: 'employee',
      companyRole: 'employee',
      companyCode: 'TECH334753',
      company: String(new mongoose.Types.ObjectId()),
    },
  };

  const adminReq = {
    user: {
      _id: String(new mongoose.Types.ObjectId()),
      name: 'Ashutosh Rai',
      email: 'admin@test.com',
      role: 'admin',
      companyRole: 'admin',
      companyCode: 'TECH334753',
      company: employeeReq.user.company,
    },
  };

  it('filters exposed Groq tool schemas strictly by user role via MCP permissions', () => {
    const empCtx = buildPortalAgentContext(employeeReq);
    const empTools = formatToolsForGroq(getAvailableTools(empCtx)).map(t => t.function.name);
    assert.ok(empTools.includes('create_personal_task'));
    assert.ok(empTools.includes('update_task_status'));
    assert.ok(!empTools.includes('create_client_plan'));
    assert.ok(!empTools.includes('get_attendance_summary'));

    const adminCtx = buildPortalAgentContext(adminReq);
    const adminTools = formatToolsForGroq(getAvailableTools(adminCtx)).map(t => t.function.name);
    assert.ok(adminTools.includes('create_client_plan'));
    assert.ok(adminTools.includes('get_attendance_summary'));
    assert.ok(!adminTools.includes('preview_task'));
  });

  it('preserves an active structured draft when Groq replies without a tool call', async () => {
    const activeDraft = {
      intent: 'task_assigned_user',
      title: 'Report testing',
      taskFor: 'others',
      assigneeName: 'Vansh',
      asked: ['title', 'assignee', 'dueDateTime'],
      lastAskedField: 'dueDateTime',
    };
    const result = await runPortalAgentTurn({
      message: 'आज शाम 7 बजे',
      req: adminReq,
      currentDraft: activeDraft,
      userLang: 'hinglish',
      deps: {
        callGroqChatFn: async () => ({ content: 'Got it.', toolCalls: [] }),
      },
    });

    assert.equal(result.draft, activeDraft);
    assert.equal(result.field, 'dueDateTime');
    assert.equal(result.draft.assigneeName, 'Vansh');
  });

  it('returns Preview Card from tool call, confirms on "add kr do isko", and starts fresh on "bna do task ek or new"', async () => {
    const executedCalls = [];
    const mockAdminScope = async () => ({ isOwner: false, isAdmin: true, hasAccess: true });

    // Turn 1: User asks in Hinglish to add a client task -> LLM emits tool call with confirmed: false
    const turn1 = await parseTaskRequest({
      req: adminReq,
      message: 'test client ki meta ads service mein efvb task add karo',
    }, {
      getScopeInfo: mockAdminScope,
      callGroqChatFn: async () => ({
        content: '',
        toolCalls: [{
          id: 'call_1',
          function: {
            name: 'create_client_service_task',
            arguments: JSON.stringify({
              clientNameOrId: 'test',
              serviceName: 'meta ads',
              title: 'efvb',
              description: 'werfg',
              priority: 'High',
              confirmed: false,
            }),
          },
        }],
        usage: { total_tokens: 450 },
        model: 'qwen/qwen3.8-27b',
      }),
      executeToolFn: async (name, args) => {
        executedCalls.push({ name, args });
        return {
          requiresConfirmation: true,
          previewCard: 'Preview',
          taskData: { ...args, confirmed: true },
        };
      },
    });

    assert.equal(turn1.status, 'ready');
    assert.equal(turn1.preview.title, 'efvb');
    assert.equal(turn1.preview.client, 'test');
    assert.equal(turn1.draft.pendingToolCall.name, 'create_client_service_task');

    // Turn 2: User types "add kr do isko" while preview card is open -> LLM confirms via pendingToolCall (confirmed: true)
    let turn2Step = 0;
    const turn2 = await parseTaskRequest({
      req: adminReq,
      message: 'add kr do isko',
      draft: turn1.draft,
    }, {
      getScopeInfo: mockAdminScope,
      callGroqChatFn: async () => {
        turn2Step += 1;
        if (turn2Step === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'call_2',
              function: {
                name: 'create_client_service_task',
                arguments: JSON.stringify({ ...turn1.draft.pendingToolCall.args, confirmed: true }),
              },
            }],
            usage: { total_tokens: 320 },
          };
        }
        return {
          content: '"efvb" task "test" ki "meta ads" service mein add ho gaya hai! ✅',
          toolCalls: [],
          usage: { total_tokens: 120 },
        };
      },
      executeToolFn: async (name, args) => {
        executedCalls.push({ name, args });
        return {
          success: true,
          message: "Task 'efvb' created successfully.",
          task: { id: 'ct_123', title: 'efvb', status: 'pending' },
        };
      },
    });

    assert.equal(turn2.status, 'open');
    assert.equal(turn2.draft, null);
    assert.equal(turn2.taskUpdated, true);
    assert.equal(turn2.updatedTaskId, 'ct_123');
    assert.match(turn2.reply, /efvb/);
    assert.equal(executedCalls.at(-1).args.confirmed, true);

    // Turn 3: User says "bna do task ek or new" -> starts fresh instead of replaying old "efvb" card
    const turn3 = await parseTaskRequest({
      req: adminReq,
      message: 'bna do task ek or new',
      draft: turn2.draft,
    }, {
      getScopeInfo: mockAdminScope,
      callGroqChatFn: async ({ messages }) => {
        const sys = messages[0].content;
        assert.match(sys, /Current Open State: None/);
        return {
          content: 'Zaroor! Naye task ka title ya details batayein — personal task banana hai ya kisi client/team member ke liye?',
          toolCalls: [],
          usage: { total_tokens: 210 },
        };
      },
    });

    assert.equal(turn3.status, 'open');
    assert.equal(turn3.preview, undefined);
    assert.match(turn3.reply, /Naye task/);
  });

  it('handles typo-heavy Hinglish status update via agent tool call and propagates taskUpdated', async () => {
    const res = await parseTaskRequest({
      req: employeeReq,
      message: 'chat GPT testing task ta status completed kardo',
    }, {
      getScopeInfo: async () => ({ isOwner: false, isAdmin: false, hasAccess: true }),
      callGroqChatFn: async ({ messages }) => {
        if (messages.length === 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'call_upd',
              function: {
                name: 'update_task_status',
                arguments: JSON.stringify({ taskTitle: 'chat GPT testing', status: 'completed' }),
              },
            }],
          };
        }
        return {
          content: 'Task "chat GPT testing" ka status completed update kar diya gaya hai! ✅',
          toolCalls: [],
        };
      },
      executeToolFn: async () => ({
        success: true,
        task: { id: 't_99', title: 'chat GPT testing', status: 'completed' },
      }),
    });

    assert.equal(res.taskUpdated, true);
    assert.equal(res.updatedTaskId, 't_99');
    assert.match(res.reply, /completed/);
  });

  it('enforces MCP RBAC double-check when an employee attempts an admin tool call', async () => {
    let sawPermissionError = false;
    const res = await parseTaskRequest({
      req: employeeReq,
      message: 'Gold Plan create karo 5000 ka',
    }, {
      callGroqChatFn: async ({ messages }) => {
        if (messages.length === 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'call_denied',
              function: {
                name: 'create_client_plan',
                arguments: JSON.stringify({ name: 'Gold Plan', price: 5000 }),
              },
            }],
          };
        }
        const toolMsg = messages.find(m => m.role === 'tool');
        sawPermissionError = Boolean(toolMsg && toolMsg.content.includes('Permission Denied'));
        return {
          content: 'Aapke role par client plan banane ki permission nahi hai.',
          toolCalls: [],
        };
      },
      executeToolFn: executeTool,
    });

    assert.equal(sawPermissionError, true);
    assert.match(res.reply, /permission nahi hai/i);
  });

  it('tracks real Groq token usage using full req (not bare req.user) across both preview and final reply', async () => {
    const budgetCalls = [];
    const expectedSummary = { tokensUsed: 770, tokenLimit: 10000, percentUsed: 8 };

    const previewTurn = await parseTaskRequest({
      req: adminReq,
      message: 'ek personal task Review Docs banao',
    }, {
      getScopeInfo: async () => ({ isOwner: false, isAdmin: true, hasAccess: true }),
      consumeTaskBudget: async (passedReq, tokensUsed) => {
        budgetCalls.push({ passedReq, tokensUsed });
        return null;
      },
      getEmployeeTokenUsageSummary: async () => expectedSummary,
      callGroqChatFn: async () => ({
        content: '',
        toolCalls: [{
          id: 'call_p1',
          function: {
            name: 'create_personal_task',
            arguments: JSON.stringify({ title: 'Review Docs', description: 'Review all pending docs', confirmed: false }),
          },
        }],
        usage: { total_tokens: 420 },
      }),
      executeToolFn: async (_name, args) => ({
        requiresConfirmation: true,
        previewCard: 'Preview',
        taskData: { ...args, confirmed: true },
      }),
    });

    assert.equal(budgetCalls.length, 1);
    assert.equal(budgetCalls[0].passedReq, adminReq);
    assert.equal(budgetCalls[0].tokensUsed, 420);
    assert.deepEqual(previewTurn.tokenUsage, expectedSummary);

    const finalTurn = await parseTaskRequest({
      req: employeeReq,
      message: 'hloo kya task baan gya ?',
    }, {
      getScopeInfo: async () => ({ isOwner: false, isAdmin: false, hasAccess: true }),
      consumeTaskBudget: async (passedReq, tokensUsed) => {
        budgetCalls.push({ passedReq, tokensUsed });
        return null;
      },
      getEmployeeTokenUsageSummary: async () => ({ tokensUsed: 350, tokenLimit: 10000, percentUsed: 4 }),
      callGroqChatFn: async () => ({
        content: 'Haan, task ban gaya hai.',
        toolCalls: [],
        usage: { total_tokens: 350 },
      }),
    });

    assert.equal(budgetCalls.length, 2);
    assert.equal(budgetCalls[1].passedReq, employeeReq);
    assert.equal(budgetCalls[1].tokensUsed, 350);
    assert.equal(finalTurn.tokenUsage.percentUsed, 4);
  });

  it('includes workspace directory hints and prunes niche tools so assign_task runs in 1 step', async () => {
    let seenSystemPrompt = '';
    let seenToolNames = [];

    const res = await runPortalAgentTurn({
      req: adminReq,
      message: 'एक task बनाओ वो task Vansh test को assign करो',
      deps: {
        getScopeInfo: async () => ({ isOwner: false, isAdmin: true, hasAccess: true }),
        companyUsers: [{ _id: 'v1', name: 'Vansh Test' }],
        accessibleProjects: [{ _id: 'p1', projectName: 'Portal Rebuild' }],
        accessibleClients: [{ _id: 'c1', client: 'Bloom and Blush' }],
        callGroqChatFn: async ({ messages, tools }) => {
          seenSystemPrompt = messages[0].content;
          seenToolNames = tools.map(t => t.function.name);
          return {
            content: '',
            toolCalls: [{
              id: 'call_assign_direct',
              function: {
                name: 'assign_task',
                arguments: JSON.stringify({
                  title: 'Checking task',
                  description: 'Check portal tasks',
                  assigneeNameOrEmail: 'Vansh Test',
                  confirmed: false,
                }),
              },
            }],
          };
        },
        executeToolFn: async (_name, args) => ({
          requiresConfirmation: true,
          previewCard: 'Preview',
          taskData: { ...args, confirmed: true },
        }),
      },
    });

    assert.match(seenSystemPrompt, /Team Members: Vansh Test/);
    assert.match(seenSystemPrompt, /Projects: Portal Rebuild/);
    assert.ok(!seenToolNames.includes('get_attendance_summary'));
    assert.ok(!seenToolNames.includes('export_portal_report'));
    assert.equal(res.status, 'ready');
    assert.equal(res.preview.assigneeLabel, 'Vansh Test');
  });

  it('enforces mandatory Description server-side when tool call omits description and prunes personal task context', async () => {
    let seenSystemPrompt = '';
    let seenToolNames = [];
    const res = await runPortalAgentTurn({
      req: adminReq,
      message: 'Create personal task, task name, testing of portal',
      deps: {
        getScopeInfo: async () => ({ isOwner: false, isAdmin: true, hasAccess: true }),
        companyUsers: [{ _id: 'v1', name: 'Vansh Test' }],
        accessibleProjects: [{ _id: 'p1', projectName: 'Bugs & Whiteboard' }],
        accessibleClients: [{ _id: 'c1', client: 'Bloom and Blush' }],
        callGroqChatFn: async ({ messages, tools }) => {
          seenSystemPrompt = messages[0].content;
          seenToolNames = tools.map(t => t.function.name);
          return {
            content: '',
            toolCalls: [{
              id: 'call_preview_only_title',
              function: {
                name: 'create_personal_task',
                arguments: JSON.stringify({
                  title: 'testing of portal',
                  confirmed: false,
                }),
              },
            }],
          };
        },
        executeToolFn: async (_name, args) => ({
          requiresConfirmation: true,
          previewCard: 'Preview',
          taskData: { ...args, confirmed: true },
        }),
      },
    });

    assert.match(seenSystemPrompt, /do NOT call the create tool yet/i);
    assert.match(seenSystemPrompt, /"task name, X"/i);
    assert.ok(!seenSystemPrompt.includes('Workspace Directory'), 'Personal task must omit workspace directory bloat');
    assert.ok(!seenToolNames.includes('create_project'), 'Personal task must prune unrelated project creation tools');
    assert.equal(res.status, 'needs_input');
    assert.equal(res.field, 'description');
    assert.equal(res.draft.title, 'testing of portal');
    assert.equal(res.preview, undefined);
  });

  it('retains Turn 1 title in draft and resolves Turn 2 follow-up deterministically with 0 extra Groq calls', async () => {
    let groqCalls = 0;
    const t1 = await parseTaskRequest({
      req: adminReq,
      message: 'Create personal task, task name, testing of portal.',
      language: 'hinglish',
    }, {
      getScopeInfo: async () => ({ isOwner: false, isAdmin: true, hasAccess: true }),
      callGroqChatFn: async () => {
        groqCalls += 1;
        return {
          content: 'Title "testing of portal" note kar liya hai. Kripya description aur due date & time batayein.',
          toolCalls: [],
          usage: { total_tokens: 720 },
        };
      },
    });

    assert.equal(groqCalls, 1);
    assert.equal(t1.draft?.title, 'Testing of portal');
    assert.equal(t1.draft?.intent, 'self_task');

    const t2 = await parseTaskRequest({
      req: adminReq,
      message: 'Description, testing, due date, aaj shaam 7 baje, Priority High, Status in Progress',
      language: 'hinglish',
      draft: t1.draft,
    }, {
      getScopeInfo: async () => ({ isOwner: false, isAdmin: true, hasAccess: true }),
      callGroqChatFn: async () => {
        groqCalls += 1;
        return { content: 'Should not run LLM on structured follow-up', toolCalls: [] };
      },
    });

    assert.equal(groqCalls, 1, 'Structured Turn 2 follow-up must spend 0 extra Groq tokens');
    assert.equal(t2.draft.title, 'Testing of portal');
    assert.equal(t2.draft.description, 'Testing');
    assert.equal(t2.draft.priority, 'high');
    assert.equal(t2.draft.status, 'in-progress');
    assert.ok(t2.draft.dueDateTime);
  });
});

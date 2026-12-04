/**
 * services/ai/agentOrchestrator.js
 *
 * Agentic Groq Tool-Calling brain for the in-app CIIS AI Assistant.
 * Connects free-text/voice messages directly to the role-gated MCP tool suite
 * so Hindi, Hinglish, English, typos, and multi-intent requests work like ChatGPT.
 */

const mongoose = require('mongoose');
const { buildMcpAuthContext } = require('../../mcp/auth');
const { getAvailableTools, executeTool } = require('../../mcp/tools');
const { callGroqChat, trackGroqTokenUsage } = require('./groqCrmHelper');
const { recordLlmTurnEvent } = require('./turnTelemetry');
const { getModelName } = require('./llm');
const { parseHinglishSlots, extractMultipleAssignees, hasExplicitAssignPhrase } = require('./hinglishParser');
const { transliterateDevanagariToHinglish } = require('./devanagariToHinglish');

const MAX_TOOL_ITERATIONS = 4;
const MAX_HISTORY_TURNS = 8;

const CREATION_TOOLS = new Set([
  'create_personal_task',
  'assign_task',
  'create_project',
  'create_project_task',
  'create_client_service_task',
  'create_client',
  'create_client_plan',
]);

const WRITE_OR_MUTATION_TOOLS = new Set([
  'update_task_status',
  'update_task',
  'attach_file_to_task',
]);

/**
 * Builds an MCP-compatible authenticated context from the Express user & permissions.
 */
function buildPortalAgentContext(req, deps = {}) {
  if (!req?.user) return null;
  const user = req.user;
  const companyCode = user.companyCode || user.company?.companyCode;
  if (!companyCode) return null;

  const allowedPages = Array.isArray(deps.allowedPages)
    ? deps.allowedPages
    : (Array.isArray(user.allowedPages) ? user.allowedPages : null);

  return buildMcpAuthContext({
    user,
    companyCode,
    companyId: user.company?._id || user.company || user.companyId,
    allowedPages,
    authMethod: 'portal_ai',
  });
}

/**
 * Converts role-filtered MCP tools into ultra-compact Groq function tool schemas (~80% fewer tokens)
 * so every turn stays well under Groq's strict 7,000 ITPM ceiling and responds fast.
 */
function compactParametersSchema(schema = {}) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const skipProps = new Set(['attachmentPaths', 'hasAttachment', 'gst', 'pan', 'website', 'pincode', 'address', 'state', 'country', 'industry', 'phone', 'notes', 'repeatDays', 'repeatEndDate', 'branch']);
  const obviousDescProps = new Set(['title', 'description', 'priority', 'status', 'name', 'price', 'months', 'confirmed', 'city', 'email', 'company', 'services', 'remarks', 'taskId', 'taskTitle', 'projectId']);
  const props = {};
  for (const [k, v] of Object.entries(schema.properties || {})) {
    if (skipProps.has(k)) continue;
    const cleanProp = { type: v.type || 'string' };
    if (v.enum) cleanProp.enum = v.enum;
    if (v.items) cleanProp.items = v.items.properties ? { type: 'object' } : { type: v.items.type || 'string' };
    if (v.description && !obviousDescProps.has(k)) {
      cleanProp.description = String(v.description).slice(0, 45);
    }
    props[k] = cleanProp;
  }
  const out = { type: 'object', properties: props };
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

function compactToolDescription(rawDesc = '') {
  return String(rawDesc || '')
    .replace(/^\[Company:[^\]]+\]\s*/i, '')
    .replace(/\[VOICE MODE READY:[^\]]*\]\s*/gi, '')
    .replace(/\(Keywords:[^)]+\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function formatToolsForGroq(mcpTools = []) {
  return mcpTools
    .filter(t => t && t.name && t.name !== 'preview_task' && t.name !== 'attach_file_to_task')
    .map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: compactToolDescription(t.description),
        parameters: compactParametersSchema(t.inputSchema),
      },
    }));
}

function isPersonalSelfTaskTurn(message = '', currentDraft = null) {
  if (hasExplicitAssignPhrase(message)) {
    return false;
  }
  if (extractMultipleAssignees(message).names.length > 0) {
    return false;
  }
  const msgLow = String(message || '').toLowerCase();
  const nonPersonalDomainRx = /\b(?:assign\w*|kisko|kaun|kon|team|member|staff|project|client|plan|export|attend\w*|perform\w*|workload|productivity|score|rating|reports?|present|absent|late|leaves?|holidays?|clock|check[\s-]?in)\b|प्रोजेक्ट|क्लाइंट|असाइन|हाजिरी|छुट्टी/iu;
  if (nonPersonalDomainRx.test(msgLow)) {
    return false;
  }

  // normalizeDraft({}) sets intent:'self_task' / taskFor:'self' even on fresh empty drafts;
  // only treat draft as an active self-task turn when real task fields/prompts exist.
  const hasActiveSelfDraft = Boolean(
    currentDraft &&
    typeof currentDraft === 'object' &&
    (
      currentDraft.pendingToolCall ||
      (currentDraft.title && String(currentDraft.title).trim()) ||
      (Array.isArray(currentDraft.asked) && currentDraft.asked.length > 0)
    )
  );
  if (hasActiveSelfDraft && (currentDraft?.intent === 'self_task' || currentDraft?.taskFor === 'self')) {
    return true;
  }

  const mentionsPersonal = /\b(?:personal|parsonal|parasting|self|mera\s+(?:ek\s+)?task|mere\s+(?:ek\s+)?(?:[a-z]+\s+)?task|mere\s+liye|apne\s+liye)\b/i.test(msgLow);
  return mentionsPersonal;
}

/**
 * Builds a structured partial task draft when Groq responds conversationally without a tool call,
 * preserving extracted Title / Description / Due Date / Priority / Assignees so follow-up turns
 * never forget Title or Assignee and never downgrade an assigned task to self_task.
 */
function hydratePartialTaskDraft(message = '', currentDraft = null, now = new Date(), lastMutation = null, lastExportLinks = null) {
  if (lastMutation || lastExportLinks) return null;

  const msg = String(message || '').trim();
  const multiAssignees = extractMultipleAssignees(msg);
  const extractedNames = Array.isArray(multiAssignees?.names) ? multiAssignees.names : [];
  const explicitAssign = hasExplicitAssignPhrase(msg);

  const hasOpenDraft = Boolean(
    currentDraft &&
    typeof currentDraft === 'object' &&
    (
      currentDraft.pendingToolCall ||
      (currentDraft.title && String(currentDraft.title).trim()) ||
      (currentDraft.name && String(currentDraft.name).trim()) ||
      (currentDraft.client && String(currentDraft.client).trim()) ||
      (Array.isArray(currentDraft.asked) && currentDraft.asked.length > 0)
    )
  );
  if (hasOpenDraft) {
    if ((explicitAssign || extractedNames.length > 0) &&
      currentDraft.intent !== 'create_project' &&
      currentDraft.intent !== 'create_client' &&
      currentDraft.intent !== 'create_client_plan' &&
      currentDraft.intent !== 'task_project') {
      return {
        ...currentDraft,
        intent: 'task_assigned_user',
        taskFor: 'others',
        wantsOthers: true,
        ...(extractedNames.length > 0 ? {
          assigneeName: currentDraft.assigneeName || extractedNames[0],
          pendingAssigneeNames: Array.from(new Set([...(currentDraft.pendingAssigneeNames || []), ...extractedNames])),
        } : {}),
      };
    }
    return currentDraft;
  }

  const looksLikeQuery = msg.includes('?') || /\b(?:kya\s+chal|kitne|how\s+many|list|show|dikhao|batao|batayein|attendance|export|sheet|pdf|workload|performance)\b/i.test(msg);
  const isCreationStart = /\b(?:create|make|add|start|banao|bana\s*do|banayein|assign|naya|new)\b.*\b(?:task|tasks|kaam|टास्क)\b|\b(?:task|tasks|kaam|टास्क)\b.*\b(?:banao|bana\s*do|create|assign)\b/iu.test(msg) && !looksLikeQuery;

  let parsedSlots = {};
  try {
    parsedSlots = parseHinglishSlots(msg, now, null, null) || {};
  } catch {
    parsedSlots = {};
  }

  const hasTaskSlotCues = !looksLikeQuery && /\b(?:task|tasks|kaam|टास्क)\b/iu.test(msg) &&
    Boolean(parsedSlots.title || parsedSlots.description || /\b(?:naam|title|description|rakh|rakho|due|priority)\b/i.test(msg));

  if (!isCreationStart && !explicitAssign && !hasTaskSlotCues) {
    return null;
  }

  const slotNames = Array.isArray(parsedSlots.pendingAssigneeNames) && parsedSlots.pendingAssigneeNames.length > 0
    ? parsedSlots.pendingAssigneeNames
    : extractedNames;
  const effectiveAssignNames = slotNames.length > 0 ? slotNames : (parsedSlots.assigneeName ? [parsedSlots.assigneeName] : []);

  const nextDraft = {};
  const isPersonal = !explicitAssign && effectiveAssignNames.length === 0 && isPersonalSelfTaskTurn(msg, nextDraft);
  if (explicitAssign || effectiveAssignNames.length > 0) {
    nextDraft.intent = 'task_assigned_user';
    nextDraft.taskFor = 'others';
    nextDraft.wantsOthers = true;
    if (effectiveAssignNames.length > 0) {
      nextDraft.assigneeName = effectiveAssignNames[0];
      nextDraft.pendingAssigneeNames = effectiveAssignNames;
    }
  } else if (isPersonal) {
    nextDraft.intent = 'self_task';
    nextDraft.taskFor = 'self';
    nextDraft.wantsOthers = false;
  }
  if (parsedSlots.title) nextDraft.title = parsedSlots.title;
  if (parsedSlots.description) nextDraft.description = parsedSlots.description;
  if (parsedSlots.dueDateTime) nextDraft.dueDateTime = parsedSlots.dueDateTime;
  if (parsedSlots.priority) nextDraft.priority = parsedSlots.priority;
  if (parsedSlots.status) nextDraft.status = parsedSlots.status;

  if (!nextDraft.intent && !nextDraft.title) return null;

  const askedSet = new Set();
  if (nextDraft.title) askedSet.add('title');
  if (effectiveAssignNames.length > 0) askedSet.add('assignee');
  if (!nextDraft.title) {
    nextDraft.lastAskedField = 'title';
    askedSet.add('title');
  } else if (nextDraft.intent === 'task_assigned_user' && !nextDraft.assigneeName) {
    nextDraft.lastAskedField = 'assignee';
    askedSet.add('assignee');
  } else if (!nextDraft.dueDateTime) {
    nextDraft.lastAskedField = 'dueDateTime';
    askedSet.add('dueDateTime');
  } else if (!nextDraft.description) {
    nextDraft.lastAskedField = 'description';
    askedSet.add('description');
  }
  nextDraft.asked = Array.from(askedSet);

  return nextDraft;
}

/**
 * Selects core + domain-matched tools per turn to keep Groq token footprint small and prevent 429 ITPM throttling.
 */
function selectToolsForTurn(mcpTools = [], message = '', currentDraft = null, history = []) {
  if (currentDraft?.pendingToolCall?.name) {
    const pendingName = currentDraft.pendingToolCall.name;
    const matched = mcpTools.filter(t => t.name === pendingName || ['create_personal_task', 'assign_task', 'create_project_task', 'create_client_service_task', 'list_tasks'].includes(t.name));
    if (matched.length > 0) return { tools: matched, forceToolName: null };
  }

  if (isPersonalSelfTaskTurn(message, currentDraft)) {
    const personalCore = new Set(['create_personal_task', 'list_tasks', 'update_task', 'update_task_status']);
    const matchedPersonal = mcpTools.filter(t => personalCore.has(t.name));
    if (matchedPersonal.length > 0) return { tools: matchedPersonal, forceToolName: null };
  }

  const msg = String(message || '').toLowerCase();
  const recentHistoryText = Array.isArray(history)
    ? history.slice(-3).map(h => String(h?.content || '')).join(' ').toLowerCase()
    : '';
  const isShortFollowUp = msg.split(/\s+/).filter(Boolean).length <= 6 && !/\b(?:create|make|add|banao|assign|client|project|export)\b/i.test(msg);
  const contextMsg = isShortFollowUp ? `${msg} ${recentHistoryText}` : msg;

  const wantsTaskAction = /\b(?:create|make|add|banao|bana\s*do|assign|update|change|chaneg|status|delete|edit|tasks?|pending|completed|overdue|project|client)\b/i.test(msg);
  const wantsTeam = /\b(?:members?|team|staff|employees?|assign\w*|kisko|kaun|kon|director|list)\b|कौन|मेंबर/iu.test(contextMsg);
  const wantsClient = /\b(?:clients?|plans?|services?|subscriptions?|meta|seo|web|price|package)\b|क्लाइंट/iu.test(contextMsg);
  const wantsAttendance = /\b(?:attend\w*|present|absent|late|leaves?|half[\s-]?day|clock(?:\s*in|\s*out)?|check[\s-]?in|holidays?)\b|हाजिरी|छुट्टी/iu.test(contextMsg);
  const wantsPerf = /\b(?:perform\w*|workload|load|busy|free|productivity|reports?|scores?|ratings?|kpis?|efficiency|summary)\b/iu.test(contextMsg);
  const wantsExport = /\b(?:export\w*|excel|pdf|csv|download|sheet)\b/iu.test(contextMsg);

  // Pure performance query -> send ONLY performance tools (saves ~60-70% tokens + forces immediate tool execution)
  if (wantsPerf && !wantsTaskAction && !wantsExport && !wantsClient) {
    const perfTools = mcpTools.filter(t => ['get_employee_performance', 'get_team_workload'].includes(t.name));
    if (perfTools.length > 0) {
      const asksWorkloadOnly = /\b(?:workload|team\s+load|busy|free)\b/i.test(contextMsg) && !/\b(?:perform\w*|score|report|productivity|rating)\b/i.test(contextMsg);
      const hasPerfTool = perfTools.some(t => t.name === 'get_employee_performance');
      return {
        tools: perfTools,
        forceToolName: (!asksWorkloadOnly && hasPerfTool) ? 'get_employee_performance' : null,
      };
    }
  }

  // Pure attendance query -> send ONLY attendance tools (saves ~60% tokens)
  if (wantsAttendance && !wantsTaskAction && !wantsPerf && !wantsExport && !wantsClient) {
    const attTools = mcpTools.filter(t => ['get_my_attendance', 'get_attendance_summary', 'get_employee_attendance'].includes(t.name));
    if (attTools.length > 0) {
      return { tools: attTools, forceToolName: null };
    }
  }

  const alwaysCore = new Set([
    'create_personal_task',
    'assign_task',
    'create_project',
    'create_project_task',
    'create_client_service_task',
    'list_tasks',
    'update_task_status',
    'update_task',
  ]);

  const filtered = mcpTools.filter(t => {
    if (t.name === 'preview_task' || t.name === 'attach_file_to_task') return false;
    if (alwaysCore.has(t.name)) return true;
    if (wantsTeam && t.name === 'list_team_members') return true;
    if (wantsClient && ['create_client', 'create_client_plan', 'get_client_plans', 'list_client_tasks', 'list_clients_overview'].includes(t.name)) return true;
    if (wantsAttendance && ['get_my_attendance', 'get_attendance_summary', 'get_employee_attendance'].includes(t.name)) return true;
    if (wantsPerf && ['get_employee_performance', 'get_team_workload'].includes(t.name)) return true;
    if (wantsExport && t.name === 'export_portal_report') return true;
    return false;
  });

  return { tools: filtered, forceToolName: null };
}

function buildWorkspaceDirectoryHint(deps = {}, message = '', currentDraft = null, turnTools = []) {
  if (isPersonalSelfTaskTurn(message, currentDraft)) {
    return '';
  }
  // Skip large team/project/client directory lists when querying own performance/attendance to save tokens
  const msg = String(message || '').toLowerCase();
  const isPerfOrAttOnly = Array.isArray(turnTools) && turnTools.length > 0 &&
    turnTools.every(t => ['get_employee_performance', 'get_team_workload', 'get_my_attendance', 'get_attendance_summary', 'get_employee_attendance'].includes(t.name));
  const asksSelfOnly = /\b(?:my|mera|meri|mujhe|apna|apni|khud)\b/i.test(msg);
  if (isPerfOrAttOnly && asksSelfOnly) {
    return '';
  }

  const parts = [];
  if (Array.isArray(deps.companyUsers) && deps.companyUsers.length > 0) {
    const names = deps.companyUsers.slice(0, 25).map(u => u.name || u.userName).filter(Boolean);
    if (names.length > 0) parts.push(`Team Members: ${names.join(', ')}`);
  }
  if (Array.isArray(deps.accessibleProjects) && deps.accessibleProjects.length > 0) {
    const projNames = deps.accessibleProjects.slice(0, 15).map(p => p.projectName || p.name).filter(Boolean);
    if (projNames.length > 0) parts.push(`Projects: ${projNames.join(', ')}`);
  }
  if (Array.isArray(deps.accessibleClients) && deps.accessibleClients.length > 0) {
    const clientNames = deps.accessibleClients.slice(0, 20).map(c => c.client || c.name).filter(Boolean);
    if (clientNames.length > 0) parts.push(`Clients: ${clientNames.join(', ')}`);
  }
  return parts.length > 0 ? `\nWorkspace Directory (use these exact names directly without calling list_team_members first):\n${parts.join('\n')}` : '';
}

/**
 * Compacts large MCP list outputs so follow-up LLM turns stay fast and within TPM limits.
 */
function compactToolOutputForLlm(toolName, toolOutput) {
  if (typeof toolOutput === 'string') return toolOutput.slice(0, 2200);
  if (!toolOutput || typeof toolOutput !== 'object') return JSON.stringify(toolOutput);

  if (toolName === 'get_employee_performance') {
    const cur = toolOutput.current || {};
    const signals = Array.isArray(cur.taskSignals) ? cur.taskSignals : [];
    const trimmedSignals = signals.slice(0, 8).map(s => ({
      title: String(s.title || '').slice(0, 80),
      description: String(s.description || '').slice(0, 100),
      status: s.status,
      priority: s.priority,
      activeHours: s.activeTrackedHours ?? 0,
      elapsedHours: s.elapsedTurnaroundHours ?? 0,
      expectedHours: s.expectedRangeHours || null,
      metDeadline: s.metDeadline,
      reviewOutcome: s.reviewOutcome || null,
    }));
    return JSON.stringify({
      period: toolOutput.period,
      compositeScore: cur.compositeScore,
      previousScore: toolOutput.previous?.compositeScore ?? null,
      status: cur.status,
      pillars: cur.pillars,
      attendance: cur.attendance,
      coverage: toolOutput.coverage,
      comparison: toolOutput.comparison,
      evidence: Array.isArray(toolOutput.evidence) ? toolOutput.evidence.slice(0, 5) : [],
      taskPacingHints: Array.isArray(toolOutput.taskPacingHints) ? toolOutput.taskPacingHints.slice(0, 6) : [],
      taskSignals: trimmedSignals,
    });
  }

  if (Array.isArray(toolOutput.tasks)) {
    const trimmed = toolOutput.tasks.slice(0, 15).map(t => ({
      id: t.id || t._id,
      title: t.title || t.name,
      status: t.overallStatus || t.status,
      priority: t.priority,
      due: t.dueDateTime || t.dueDate,
      assignee: t.assignedTo || t.assignee,
      project: t.project || t.projectName,
    }));
    return JSON.stringify({
      total: toolOutput.total ?? toolOutput.tasks.length,
      showingLatest: trimmed.length,
      tasks: trimmed,
    });
  }
  if (Array.isArray(toolOutput.clients)) {
    return JSON.stringify({
      total: toolOutput.total ?? toolOutput.clients.length,
      clients: toolOutput.clients.slice(0, 20).map(c => ({
        id: c.id || c._id,
        client: c.client || c.name,
        company: c.company,
        services: c.services,
        status: c.status,
      })),
    });
  }
  const serialized = JSON.stringify(toolOutput);
  return serialized.length > 2600 ? JSON.stringify({ truncated: true, preview: serialized.slice(0, 2400) }) : serialized;
}

function getCurrentIstContext(now = new Date()) {
  try {
    const formatter = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      weekday: 'long',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
    return formatter.format(now);
  } catch {
    return now.toISOString();
  }
}

function summarizeDraftForPrompt(draft) {
  if (!draft || typeof draft !== 'object') return 'None (fresh conversation turn)';
  if (draft.pendingToolCall) {
    return JSON.stringify({
      state: 'AWAITING_PREVIEW_CONFIRMATION',
      tool: draft.pendingToolCall.name,
      args: draft.pendingToolCall.args,
    });
  }
  const hasRealContent = Boolean(
    draft.title ||
    draft.name ||
    draft.client ||
    draft.projectName ||
    draft.dueDateTime ||
    (Array.isArray(draft.asked) && draft.asked.length > 0)
  );
  if (!hasRealContent && !draft.lastClientId && !draft.lastProjectId) {
    return 'None (fresh conversation turn)';
  }
  const summary = {};
  for (const key of ['intent', 'title', 'name', 'client', 'service', 'projectName', 'dueDateTime', 'priority', 'status', 'lastClientId', 'lastClientName', 'lastProjectId', 'lastProjectName']) {
    if (draft[key]) summary[key] = draft[key];
  }
  return Object.keys(summary).length > 0 ? JSON.stringify(summary) : 'None (fresh conversation turn)';
}

function formatDueDateDisplay(rawDue) {
  if (!rawDue) return null;
  const d = new Date(rawDue);
  if (Number.isNaN(d.getTime())) return String(rawDue);
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(d);
  } catch {
    return String(rawDue);
  }
}

/**
 * Resolves REST endpoint + preview card shape so React Preview Card buttons ([Add Task], [Edit], [Cancel])
 * work seamlessly even when initiated by a tool call.
 */
async function buildPreviewBridge(toolName, rawArgs = {}, toolResult = {}, req = {}, deps = {}) {
  const user = req.user || {};
  const companyCode = user.companyCode || user.company?.companyCode;
  const isDbReady = Boolean(mongoose?.connection?.readyState === 1);
  const confirmedArgs = toolResult.taskData || toolResult.projectData || toolResult.clientData || toolResult.planData || { ...rawArgs, confirmed: true };
  const capPriority = p => {
    const low = String(p || 'medium').trim().toLowerCase();
    return low === 'high' ? 'High' : (low === 'low' ? 'Low' : 'Medium');
  };

  if (toolName === 'create_client_service_task') {
    let clientId = null;
    const ClientModel = deps.Client || (isDbReady ? require('../../HR-CDS/models/Client') : null);
    if (ClientModel && rawArgs.clientNameOrId) {
      try {
        const isId = mongoose.Types.ObjectId.isValid(String(rawArgs.clientNameOrId));
        const found = isId
          ? await ClientModel.findById(rawArgs.clientNameOrId).lean()
          : await ClientModel.findOne({ companyCode, client: { $regex: new RegExp(String(rawArgs.clientNameOrId).trim(), 'i') } }).lean();
        if (found) clientId = String(found._id);
      } catch {}
    }

    const preview = {
      intent: 'create_client_task',
      title: rawArgs.title,
      description: rawArgs.description || rawArgs.title,
      client: rawArgs.clientNameOrId,
      clientId,
      service: rawArgs.serviceName,
      assigneeLabel: rawArgs.assigneeNameOrEmail || user.name || 'Self',
      priority: capPriority(rawArgs.priority),
      status: rawArgs.status || 'pending',
      dueDate: rawArgs.dueDate || null,
      dueDateTime: formatDueDateDisplay(rawArgs.dueDate),
    };
    const payload = clientId ? {
      endpoint: '/tasks/client-tasks',
      method: 'POST',
      multipart: false,
      fields: {
        clientId,
        service: rawArgs.serviceName,
        name: rawArgs.title,
        description: rawArgs.description || rawArgs.title,
        priority: capPriority(rawArgs.priority),
        status: rawArgs.status || 'pending',
        dueDate: rawArgs.dueDate || undefined,
      },
    } : null;

    return {
      intent: 'create_client_task',
      preview,
      payload,
      confirmedArgs,
      replyHi: `Client "${rawArgs.clientNameOrId}" ki "${rawArgs.serviceName}" service ke liye task "${rawArgs.title}" tayar hai. Kya ise create kar doon?`,
      replyEn: `Task "${rawArgs.title}" for ${rawArgs.clientNameOrId} (${rawArgs.serviceName}) is ready. Shall I create it?`,
    };
  }

  if (toolName === 'create_project') {
    const preview = {
      intent: 'create_project',
      name: rawArgs.projectName,
      title: rawArgs.projectName,
      description: rawArgs.description || '—',
      priority: capPriority(rawArgs.priority),
      status: rawArgs.status || 'active',
      startDate: rawArgs.startDate || null,
      endDate: rawArgs.endDate || null,
    };
    return {
      intent: 'create_project',
      preview,
      payload: {
        endpoint: '/projects',
        method: 'POST',
        multipart: false,
        fields: {
          projectName: rawArgs.projectName,
          description: rawArgs.description || rawArgs.projectName,
          priority: String(rawArgs.priority || 'medium').toLowerCase(),
          status: String(rawArgs.status || 'active').toLowerCase(),
          startDate: rawArgs.startDate || new Date().toISOString().slice(0, 10),
          endDate: rawArgs.endDate || undefined,
        },
      },
      confirmedArgs,
      replyHi: `Naya project "${rawArgs.projectName}" ka draft tayar hai. Kya main create kar doon?`,
      replyEn: `New project "${rawArgs.projectName}" draft is ready. Shall I create it?`,
    };
  }

  if (toolName === 'create_client_plan') {
    const preview = {
      intent: 'create_client_plan',
      name: rawArgs.name,
      title: rawArgs.name,
      price: Number(rawArgs.price) || 0,
      months: Number(rawArgs.months) || 1,
      description: rawArgs.description || '',
      services: Array.isArray(rawArgs.services) ? rawArgs.services : [],
    };
    return {
      intent: 'create_client_plan',
      preview,
      payload: {
        endpoint: '/client-plans',
        method: 'POST',
        multipart: false,
        fields: preview,
      },
      confirmedArgs,
      replyHi: `Client Plan "${rawArgs.name}" ka draft tayar hai. Kya main create kar doon?`,
      replyEn: `Client Plan "${rawArgs.name}" draft is ready. Shall I create it?`,
    };
  }

  if (toolName === 'create_client') {
    const preview = {
      intent: 'create_client',
      client: rawArgs.client,
      company: rawArgs.company,
      city: rawArgs.city,
      email: rawArgs.email || '',
      services: Array.isArray(rawArgs.services) ? rawArgs.services : [],
      status: rawArgs.status || 'Active',
    };
    return {
      intent: 'create_client',
      preview,
      payload: {
        endpoint: '/clientsservice',
        method: 'POST',
        multipart: false,
        fields: preview,
      },
      confirmedArgs,
      replyHi: `Client "${rawArgs.client}" (${rawArgs.company}) ka draft tayar hai. Kya main create kar doon?`,
      replyEn: `Client "${rawArgs.client}" (${rawArgs.company}) draft is ready. Shall I create it?`,
    };
  }

  // Personal task, assigned task, or project task
  const isSelf = toolName === 'create_personal_task';
  const isProjTask = toolName === 'create_project_task';
  let assigneeIds = [String(user._id || user.id || '')].filter(Boolean);
  let resolvedProjectId = rawArgs.projectId || null;
  let resolvedProjectName = rawArgs.projectNameOrId || null;

  if (isDbReady && !isSelf) {
    const UserModel = deps.User || require('../../models/User');
    if (rawArgs.assigneeNameOrEmail && UserModel) {
      try {
        const cleanA = String(rawArgs.assigneeNameOrEmail).trim();
        const foundU = await UserModel.findOne({
          companyCode,
          $or: [
            { email: { $regex: new RegExp(`^${cleanA}$`, 'i') } },
            { name: { $regex: new RegExp(cleanA, 'i') } },
          ],
        }).select('_id name').lean();
        if (foundU) assigneeIds = [String(foundU._id)];
      } catch {}
    }
    if (isProjTask && rawArgs.projectNameOrId && !resolvedProjectId) {
      try {
        const ProjectModelRef = deps.Project || require('../../HR-CDS/models/Project').Project;
        const foundP = await ProjectModelRef.findOne({
          companyCode,
          projectName: { $regex: new RegExp(String(rawArgs.projectNameOrId).trim(), 'i') },
        }).select('_id projectName').lean();
        if (foundP) {
          resolvedProjectId = String(foundP._id);
          resolvedProjectName = foundP.projectName;
        }
      } catch {}
    }
  }

  const intent = isProjTask ? 'task_project' : (isSelf ? 'self_task' : 'task_assigned_user');
  const preview = {
    intent,
    taskFor: isProjTask ? 'project' : (isSelf ? 'self' : 'others'),
    title: rawArgs.title,
    description: rawArgs.description || '',
    priority: capPriority(rawArgs.priority),
    status: rawArgs.status || 'pending',
    dueDateTime: formatDueDateDisplay(rawArgs.dueDateTime) || rawArgs.dueDateTime || null,
    assigneeLabel: isSelf ? (user.name || 'You (Self)') : (rawArgs.assigneeNameOrEmail || user.name || 'Team Member'),
    projectName: resolvedProjectName,
    checkpoints: Array.isArray(rawArgs.checkpoints) ? rawArgs.checkpoints : [],
  };

  const payload = isProjTask
    ? (resolvedProjectId ? {
        endpoint: `/projects/${resolvedProjectId}/tasks`,
        method: 'POST',
        multipart: true,
        fields: {
          title: rawArgs.title,
          description: rawArgs.description || rawArgs.title,
          priority: String(rawArgs.priority || 'medium').toLowerCase(),
          status: rawArgs.status || 'pending',
          dueDateTime: rawArgs.dueDateTime || undefined,
          assignedUsers: JSON.stringify(assigneeIds),
          projectId: resolvedProjectId,
        },
      } : null)
    : {
        endpoint: isSelf ? '/tasks/self-task' : '/tasks/assign',
        method: 'POST',
        multipart: isSelf ? false : true,
        fields: {
          title: rawArgs.title,
          description: rawArgs.description || rawArgs.title,
          priority: capPriority(rawArgs.priority),
          status: rawArgs.status || 'pending',
          dueDateTime: rawArgs.dueDateTime || undefined,
          ...(isSelf ? {} : { assignedUsers: JSON.stringify(assigneeIds) }),
        },
      };

  return {
    intent,
    preview,
    payload,
    confirmedArgs,
    replyHi: `${isSelf ? 'Personal task' : 'Task'} "${rawArgs.title}" tayar hai. Kya main create kar doon?`,
    replyEn: `${isSelf ? 'Personal task' : 'Task'} "${rawArgs.title}" is ready. Shall I create it?`,
  };
}

/**
 * Runs a ChatGPT-style Groq tool-calling turn scoped by the user's CIIS permissions.
 * Returns null cleanly if Groq keys are unavailable or call fails so deterministic fallback can catch it.
 */
async function runPortalAgentTurn({
  message,
  req,
  currentDraft = {},
  history = null,
  userLang = 'hinglish',
  now = new Date(),
  deps = {},
} = {}) {
  if (!message || typeof message !== 'string') return null;

  let agentCtx;
  try {
    agentCtx = buildPortalAgentContext(req, deps);
  } catch (authErr) {
    console.warn('[agentOrchestrator] Auth context error:', authErr?.message || authErr);
    return null;
  }
  if (!agentCtx) return null;

  const rawHistory = Array.isArray(history) && history.length > 0
    ? history
    : (Array.isArray(currentDraft?.history) ? currentDraft.history : []);
  const allowedMcpTools = getAvailableTools(agentCtx);
  const { tools: turnTools, forceToolName } = selectToolsForTurn(allowedMcpTools, message, currentDraft, rawHistory);
  const groqTools = formatToolsForGroq(turnTools);
  if (groqTools.length === 0) return null;

  const companyObj = req?.user?.company || null;
  const userName = req?.user?.name || req?.user?.email || 'User';
  const isEn = userLang === 'en';
  const istNow = getCurrentIstContext(now);
  const draftSummary = summarizeDraftForPrompt(currentDraft);
  const directoryHint = buildWorkspaceDirectoryHint(deps, message, currentDraft, turnTools);

  const systemPrompt = `You are the CIIS AI Portal Assistant chatting naturally like ChatGPT with "${userName}" (Role: ${agentCtx.permissions.role}, Company: ${agentCtx.companyCode}).
Current IST Date/Time: ${istNow}
Current Open State: ${draftSummary}${directoryHint}

Core Instructions:
1. Understand ANY Hinglish, Hindi, or English phrasing — including typos like "kr do", "add kr do isko", "bna do", "ta", "chaneg", "cmpltd", "ho gya".
2. Always use the provided tools for portal facts and actions. Never invent tasks, clients, projects, attendance, or status updates. NEVER reply with stalling text like "One moment, please...", "Let me pull that", or "Sure, I'll check" — call the tool immediately in the same turn. Never use the word "CRM" in replies; say "portal".
3. Creation & Preview Card Rules:
   - Understand natural voice/Hindi/English label phrasing: "task name, X" / "task name is X" / "iska naam X" / "name X" means title = X (never set title literally to "task name" or "naam").
   - CRITICAL ASSIGNMENT RULE: Whenever the user mentions assigning to another person (e.g. "assign it to <Name>", "assign to <Name>", "delegate to <Name>", "<Name> ko assign"), ALWAYS treat it as an assigned task (assign_task with assigneeNameOrEmail) and NEVER downgrade it to a personal task (create_personal_task). Acknowledge both the assignee name AND captured fields when asking for missing details.
   - REQUIRED task fields (NEVER skip these, and NEVER offer "skip" for Description!): (a) Title, (b) Description (must be a real description provided by the user — never copy title into description), and (c) Due Date & Time (unless user explicitly asks to use default for due date).
   - OPTIONAL task fields (skippable via "skip" or "baaki sab default"): Priority (Low/Medium/High), Status, Reminder, Checkpoints.
   - Before calling create_personal_task, assign_task, or create_project_task, if Description or Due Date & Time is missing, do NOT call the create tool yet! Acknowledge the captured fields (e.g. Title) and ask for the missing required details cleanly.
   - Once required fields are provided, ALWAYS call the create tool with confirmed: false FIRST so the user sees the Preview Card (or re-call with confirmed: false if user edits fields on an awaiting preview).
   - If Current Open State is AWAITING_PREVIEW_CONFIRMATION and the user confirms in ANY natural phrasing ("add kr do isko", "create kr do", "haan bana do", "yes do it", "ok save"), immediately call that SAME tool with confirmed: true using the pending args!
   - If Current Open State has a pending/completed task and the user asks to create ANOTHER or NEW task ("bna do task ek or new", "add one more task", "create another task"), treat it as a BRAND-NEW request (ignore the old title/details and start fresh or ask only for the new task's details).
4. Status updates & queries (like "chat GPT testing ta status completed kardo", "aaj ke tasks batao", "Neha client ke tasks dikhao", "team workload dikhao", "export tasks excel"):
   - For direct follow-up questions about the chat ("kya task ban gaya?", "what happened just now?"), check the recent conversation history first and answer directly without dumping a long list unless the user asks for a list.
   - For listing tasks/clients/projects, pass concise filters (e.g. search/limit: 10) instead of fetching everything, then answer cleanly matching ONLY what the user asked.
   - Reply concisely in ${isEn ? 'clear English' : 'friendly conversational Roman Hinglish (Latin alphabet ONLY — NEVER output Devanagari/Hindi script)'} with clean bullet points. Always keep all portal/task field labels strictly in English (e.g. Title, Description, Priority, Status, Due Date, Assignee, Reminder, Checkpoints, Project).
5. Employee performance questions:
   - Always call get_employee_performance (it returns score, attendance, previous period comparison, AND current.taskSignals with every task's title, description, activeTrackedHours, elapsedTurnaroundHours, checkpoints, and deadline status).
   - Use YOUR FULL ANALYTICAL BRAIN — never give generic robotic bullets! Read each task's title + description to judge its real complexity and typical completion time, then compare against how much time the employee actually took (activeTrackedHours / elapsedTurnaroundHours), the full-day task flow, and attendance (present/late/halfDay/absent, excluding approved leaves/holidays/week-offs).
   - Explicitly praise specific named tasks completed fast or well before deadline.
   - For any task taking noticeably longer than normal OR still in-progress/overdue, give crisp, senior-level practical coaching naming that task: e.g. mention roughly what that kind of task normally takes vs time already spent, suggest logging extra mid-task additions as Checkpoints or splitting them into a New Task so performance isn't penalized, and suggest taking a quick push/help from a senior if stuck on an issue. Keep suggestions tight, specific, and grounded strictly in returned metrics.`;

  const historyMessages = [];
  for (const h of rawHistory.slice(-MAX_HISTORY_TURNS)) {
    if (!h || !h.content) continue;
    historyMessages.push({
      role: h.role === 'assistant' ? 'assistant' : 'user',
      content: String(h.content).slice(0, 400),
    });
  }
  // Avoid duplicating the current user message if the frontend already appended it to history
  if (historyMessages.length > 0 && historyMessages[historyMessages.length - 1].role === 'user' && historyMessages[historyMessages.length - 1].content.trim() === message.trim()) {
    historyMessages.pop();
  }

  const messages = [
    { role: 'system', content: systemPrompt },
    ...historyMessages,
    { role: 'user', content: message.trim() },
  ];

  const callChatFn = deps.callGroqChatFn || callGroqChat;
  const execToolFn = deps.executeToolFn || executeTool;

  let totalTokensUsed = 0;
  let usedModel = getModelName ? getModelName() : 'qwen/qwen3.8-27b';
  let lastMutation = null;
  let lastExportLinks = null;
  let retriedStall = false;

  for (let step = 0; step < MAX_TOOL_ITERATIONS; step++) {
    const stepToolChoice = (step === 0 && forceToolName && groqTools.some(t => t?.function?.name === forceToolName))
      ? { type: 'function', function: { name: forceToolName } }
      : 'auto';

    const llmRes = await callChatFn({
      messages,
      tools: groqTools,
      toolChoice: stepToolChoice,
      maxTokens: 650,
      temperature: 0.15,
      company: companyObj,
    });

    if (!llmRes) return null;
    if (llmRes.model) usedModel = llmRes.model;
    const stepTokens = Number(llmRes.usage?.total_tokens) || 0;
    if (stepTokens) {
      totalTokensUsed += stepTokens;
    }
    recordLlmTurnEvent(req, {
      phase: 'agent_orchestrator',
      model: llmRes.model || usedModel,
      tokens: stepTokens,
    });

    const toolCalls = Array.isArray(llmRes.toolCalls) ? llmRes.toolCalls : [];
    if (toolCalls.length === 0) {
      const rawReplyText = String(llmRes.content || '').trim();
      if (!rawReplyText) return null;

      // Never return useless stalling replies ("One moment, please...") when tools are available
      if (
        !retriedStall &&
        groqTools.length > 0 &&
        /\b(?:one\s+moment|just\s+a\s+(?:moment|sec|second)|i(?:'ll|\s+will)\s+(?:pull|fetch|check|get|retrieve)|let\s+me\s+(?:pull|fetch|check|get|retrieve))\b/i.test(rawReplyText)
      ) {
        retriedStall = true;
        messages.push({ role: 'assistant', content: rawReplyText });
        messages.push({ role: 'user', content: 'Do not stall — call the required tool right now and return the real result.' });
        continue;
      }

      const replyText = transliterateDevanagariToHinglish(rawReplyText);

      const canRecordBudget = !deps.callGroqChatFn || typeof deps.consumeTaskBudget === 'function';
      const updatedTokenUsage = (totalTokensUsed > 0 && canRecordBudget)
        ? await trackGroqTokenUsage(req, totalTokensUsed, deps)
        : null;

      const preservedDraft = hydratePartialTaskDraft(message, currentDraft, now, lastMutation, lastExportLinks);

      return {
        success: true,
        status: 'open',
        field: lastMutation ? 'welcome' : (currentDraft?.lastAskedField || preservedDraft?.lastAskedField || 'welcome'),
        reply: replyText,
        speech: replyText.split('\n')[0].replace(/[*_`#]/g, '').slice(0, 220),
        speakText: replyText,
        speakTextHi: isEn ? null : replyText.split('\n')[0].replace(/[*_`#]/g, '').slice(0, 220),
        language: userLang,
        // Preserve active or newly started structured draft so Turn 2 never forgets Title
        // and routes deterministic slot follow-ups cleanly with 0 extra Groq tokens.
        draft: preservedDraft,
        chips: preservedDraft && !lastMutation
          ? []
          : [{ label: 'Main menu', action: { type: 'reset' } }],
        candidates: [],
        notices: [],
        ...(lastMutation || {}),
        ...(lastExportLinks ? { exportLinks: lastExportLinks } : {}),
        ...(updatedTokenUsage ? { tokenUsage: updatedTokenUsage } : {}),
        meta: { model: usedModel, agentic: true, totalTokens: totalTokensUsed },
      };
    }

    messages.push({
      role: 'assistant',
      content: llmRes.content || '',
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const toolName = tc?.function?.name || tc?.name;
      let parsedArgs = {};
      try {
        const rawArgsStr = tc?.function?.arguments;
        parsedArgs = typeof rawArgsStr === 'string'
          ? JSON.parse(rawArgsStr || '{}')
          : (rawArgsStr || {});
      } catch {
        parsedArgs = {};
      }

      // Mandatory Description server guard: prevent Preview Card creation if task description is missing.
      // IMPORTANT: Allow identical title & description if user explicitly gave a description in this turn,
      // saved draft, or earlier conversation history (e.g. Turn 1: "title testing, description testing", Turn 2: "aaj shaam 7 baje").
      const TASK_DESC_REQUIRED_TOOLS = new Set(['create_personal_task', 'assign_task', 'create_project_task']);
      const rawDesc = String(parsedArgs.description || '').trim();
      const rawTitleStr = String(parsedArgs.title || '').trim();
      const hasUserDescriptionInTurnOrHistory =
        /\b(?:description|desc|detail|details|vivaran)\b|डिस्क्रिप्शन|विवरण/iu.test(message) ||
        Boolean(currentDraft?.description && String(currentDraft.description).trim()) ||
        historyMessages.some((h) => h.role === 'user' && /\b(?:description|desc|detail|details|vivaran)\b|डिस्क्रिप्शन|विवरण/iu.test(String(h.content || '')));
      if (
        TASK_DESC_REQUIRED_TOOLS.has(toolName) &&
        parsedArgs.confirmed !== true &&
        (!rawDesc || (rawTitleStr && rawDesc.toLowerCase() === rawTitleStr.toLowerCase() && !hasUserDescriptionInTurnOrHistory))
      ) {
        const isSelf = toolName === 'create_personal_task';
        const isProj = toolName === 'create_project_task';
        const pendingDraft = {
          ...(currentDraft && typeof currentDraft === 'object' ? currentDraft : {}),
          intent: isProj ? 'task_project' : (isSelf ? 'self_task' : 'task_assigned_user'),
          taskFor: isProj ? 'project' : (isSelf ? 'self' : 'others'),
          wantsOthers: !isSelf,
          title: rawTitleStr || currentDraft?.title || null,
          description: null,
          dueDateTime: parsedArgs.dueDateTime || currentDraft?.dueDateTime || null,
          priority: parsedArgs.priority ? String(parsedArgs.priority).toLowerCase() : (currentDraft?.priority || null),
          status: parsedArgs.status || currentDraft?.status || null,
          assigneeName: parsedArgs.assigneeNameOrEmail || currentDraft?.assigneeName || null,
          pendingAssigneeNames: parsedArgs.assigneeNameOrEmail
            ? Array.from(new Set([...(currentDraft?.pendingAssigneeNames || []), parsedArgs.assigneeNameOrEmail]))
            : (currentDraft?.pendingAssigneeNames || []),
          projectName: parsedArgs.projectNameOrId || currentDraft?.projectName || null,
          asked: Array.from(new Set([...(Array.isArray(currentDraft?.asked) ? currentDraft.asked : []), 'title', 'description'])),
          lastAskedField: 'description',
        };
        const askDescReply = isEn
          ? `Got it${pendingDraft.title ? ` — title "${pendingDraft.title}"` : ''}. Task description is required and cannot be skipped. Please share a brief description${pendingDraft.dueDateTime ? '' : ' and due date & time'}:`
          : `Samajh gaya${pendingDraft.title ? ` — title "${pendingDraft.title}" note kar liya hai` : ''}. Task ka description zaroori hai (skip nahi kar sakte). Kripya description${pendingDraft.dueDateTime ? '' : ' aur due date & time'} batayein:`;
        const canRecordBudget = !deps.callGroqChatFn || typeof deps.consumeTaskBudget === 'function';
        const descTokenUsage = (totalTokensUsed > 0 && canRecordBudget)
          ? await trackGroqTokenUsage(req, totalTokensUsed, deps)
          : null;
        return {
          success: true,
          status: 'needs_input',
          field: 'description',
          reply: askDescReply,
          speech: askDescReply,
          speakText: askDescReply,
          speakTextHi: isEn ? null : askDescReply,
          language: userLang,
          draft: pendingDraft,
          missing: ['description'],
          chips: [],
          candidates: [],
          notices: [],
          ...(descTokenUsage ? { tokenUsage: descTokenUsage } : {}),
          meta: { model: usedModel, agentic: true, totalTokens: totalTokensUsed },
        };
      }

      let toolOutput;
      try {
        toolOutput = await execToolFn(toolName, parsedArgs, agentCtx);
      } catch (toolErr) {
        toolOutput = {
          error: true,
          message: toolErr?.message || `Failed to execute ${toolName}`,
        };
      }

      // Preview Card Bridge: immediately return UI Preview Card so user can click or speak confirmation
      if (toolOutput && toolOutput.requiresConfirmation === true && CREATION_TOOLS.has(toolName)) {
        const bridge = await buildPreviewBridge(toolName, parsedArgs, toolOutput, req, deps);
        const replyText = isEn ? bridge.replyEn : bridge.replyHi;
        const readyChips = isEn
          ? [
              { label: 'Yes, create it', action: { type: 'confirm' } },
              { label: 'Edit', action: { type: 'edit' } },
              { label: 'Cancel', action: { type: 'cancel' } },
            ]
          : [
              { label: 'Create', action: { type: 'confirm' } },
              { label: 'Edit', action: { type: 'edit' } },
              { label: 'Cancel', action: { type: 'cancel' } },
            ];

        const canRecordBudget = !deps.callGroqChatFn || typeof deps.consumeTaskBudget === 'function';
        const previewTokenUsage = (totalTokensUsed > 0 && canRecordBudget)
          ? await trackGroqTokenUsage(req, totalTokensUsed, deps)
          : null;

        return {
          success: true,
          status: 'ready',
          field: 'ready',
          reply: replyText,
          speech: replyText,
          speakText: replyText,
          speakTextHi: isEn ? null : replyText,
          language: userLang,
          draft: {
            intent: bridge.intent,
            ...bridge.preview,
            pendingToolCall: { name: toolName, args: bridge.confirmedArgs },
          },
          missing: [],
          chips: readyChips,
          candidates: [],
          notices: [],
          payload: bridge.payload,
          preview: bridge.preview,
          ...(previewTokenUsage ? { tokenUsage: previewTokenUsage } : {}),
          meta: { model: usedModel, agentic: true, totalTokens: totalTokensUsed },
        };
      }

      // Track live DB updates/creations for UI cache/socket refreshes
      if (toolOutput && !toolOutput.error && CREATION_TOOLS.has(toolName) && parsedArgs.confirmed === true) {
        if (toolOutput.task?.id) {
          lastMutation = {
            ...(lastMutation || {}),
            taskUpdated: true,
            updatedTaskId: String(toolOutput.task.id),
            updatedTask: toolOutput.task,
          };
        } else if (toolOutput.project?.id) {
          lastMutation = {
            ...(lastMutation || {}),
            projectUpdated: true,
            updatedProjectId: String(toolOutput.project.id),
          };
        }
      }

      if (toolOutput && !toolOutput.error && WRITE_OR_MUTATION_TOOLS.has(toolName)) {
        const mutTaskId = toolOutput.task?.id || toolOutput.task?._id;
        if (mutTaskId) {
          lastMutation = {
            taskUpdated: true,
            updatedTaskId: String(mutTaskId),
            updatedTask: toolOutput.task,
          };
        }
      }

      if (toolOutput && !toolOutput.error && toolName === 'export_portal_report' && toolOutput.downloadUrl) {
        lastExportLinks = [{ label: toolOutput.fileName || 'Download Report', url: toolOutput.downloadUrl }];
      }

      messages.push({
        role: 'tool',
        tool_call_id: tc.id || `call_${step}_${toolName}`,
        content: compactToolOutputForLlm(toolName, toolOutput),
      });
    }
  }

  return null;
}

module.exports = {
  buildPortalAgentContext,
  formatToolsForGroq,
  buildPreviewBridge,
  runPortalAgentTurn,
};

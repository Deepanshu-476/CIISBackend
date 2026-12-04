const axios = require('axios');

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const PRIMARY_MODEL = 'qwen/qwen3.8-27b';
const FALLBACK_MODEL = 'openai/gpt-oss-20b';

const path = require('path');
const {
  executeWithGroqFallback,
  getGroqApiKeys,
  getFreshPerformanceAiConfig,
  PERFORMANCE_PROVIDER_CONFIGS,
} = require('./groqKeyManager');
const { consumeTaskBudget, getEmployeeTokenUsageSummary } = require('../../middleware/aiTaskBudget');
const { recordLlmTurnEvent } = require('./turnTelemetry');

async function trackGroqTokenUsage(req, tokensUsed, deps = {}) {
  if (!req?.user?._id || !(Number(tokensUsed) > 0)) return null;
  try {
    const feature = String(deps?.feature || 'task_agent').trim() || 'task_agent';
    const consumeFn = deps.consumeTaskBudget || req?._deps?.consumeTaskBudget || consumeTaskBudget;
    await consumeFn(req, tokensUsed, { feature });
    const summaryFn = deps.getEmployeeTokenUsageSummary || getEmployeeTokenUsageSummary;
    if (typeof summaryFn === 'function') {
      return await summaryFn(req.user);
    }
  } catch {}
  return null;
}

function getGroqApiKey() {
  const keys = getGroqApiKeys();
  return keys[0] || '';
}

/**
 * Call Groq chat completions (plain or tool-calling) with key rotation, BYOK support, and fallback models.
 */
async function callGroqChat({
  messages = [],
  tools = null,
  toolChoice = 'auto',
  maxTokens = 450,
  temperature = 0.2,
  timeoutMs = 12000,
  company = null,
} = {}) {
  const isClientApiKey = company?.aiApiKeySource === 'client';
  const customGroqKey = company?.customGroqApiKey;
  const keyOptions = isClientApiKey
    ? { customApiKey: customGroqKey, strictCustomOnly: true }
    : {};

  if (!isClientApiKey && getGroqApiKeys().length === 0) return null;
  if (isClientApiKey && (!customGroqKey || !String(customGroqKey).trim())) return null;

  const hasTools = Array.isArray(tools) && tools.length > 0;
  // Prioritize higher-ITPM tool-capable models first to avoid qwen's strict 7k ITPM 429 cooldowns
  const modelsToTry = hasTools
    ? ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', PRIMARY_MODEL, FALLBACK_MODEL]
    : [PRIMARY_MODEL, 'openai/gpt-oss-120b', FALLBACK_MODEL];

  try {
    return await executeWithGroqFallback(async (apiKey) => {
      for (const model of modelsToTry) {
        try {
          const body = {
            model,
            messages,
            max_tokens: maxTokens,
            temperature,
          };
          if (hasTools) {
            body.tools = tools;
            body.tool_choice = toolChoice || 'auto';
          }

          const res = await axios.post(
            GROQ_CHAT_URL,
            body,
            {
              headers: {
                Authorization: `Bearer ${String(apiKey).trim()}`,
                'Content-Type': 'application/json'
              },
              timeout: timeoutMs
            }
          );

          const choiceMsg = res.data?.choices?.[0]?.message;
          const content = typeof choiceMsg?.content === 'string' ? choiceMsg.content.trim() : '';
          const toolCalls = Array.isArray(choiceMsg?.tool_calls) ? choiceMsg.tool_calls : [];
          if (content || toolCalls.length > 0) {
            return {
              message: choiceMsg,
              content,
              toolCalls,
              usage: res.data?.usage || null,
              model,
            };
          }
        } catch (err) {
          const status = err.response?.status;
          // If 429 or auth error, throw so executeWithGroqFallback rotates to secondary key
          if (status === 429 || status === 401 || status === 403) {
            throw err;
          }
          console.warn(`[groqCrmHelper] Model ${model} failed:`, err.response?.data?.error?.message || err.message);
        }
      }
      return null;
    }, keyOptions);
  } catch (err) {
    console.warn('[groqCrmHelper] All keys/models failed:', err.response?.data?.error?.message || err.message);
    return null;
  }
}

/**
 * Simple text completion helper built on top of callGroqChat.
 */
async function callGroq({ systemPrompt, userMessage, maxTokens = 250, temperature = 0.2, company = null }) {
  const result = await callGroqChat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ],
    maxTokens,
    temperature,
    timeoutMs: 7000,
    company,
  });
  return result?.content || null;
}

/**
 * Intelligent CRM Query & Chit-Chat Handler powered by Groq.
 * Returns null if LLM fails or is disabled, allowing deterministic fallback.
 */
async function answerWithGroqCRM({
  message,
  user = {},
  accessibleProjects = [],
  accessibleClients = [],
  companyUsers = [],
  tasks = [],
  clientPlans = [],
  services = [],
  clientTasks = [],
  language = 'hinglish',
  req = null,
}) {
  const companyObj = req?.user?.company || user?.company || null;
  const apiKey = companyObj?.aiApiKeySource === 'client' ? companyObj?.customGroqApiKey : getGroqApiKey();
  if (!apiKey || !message || typeof message !== 'string') return null;

  const rawName = String(user?.name || user?.userName || '').trim();
  const userName = rawName ? rawName.split(/\s+/)[0] : 'User';

  // Build compact member map
  const userMap = new Map();
  if (Array.isArray(companyUsers)) {
    for (const u of companyUsers) {
      const id = String(u._id || u.id || '');
      if (id) userMap.set(id, u.name || u.userName || 'Member');
    }
  }

  // Format projects
  const projectSummary = Array.isArray(accessibleProjects) && accessibleProjects.length > 0
    ? accessibleProjects.slice(0, 50).map(p => {
        const pName = p.projectName || p.name || 'Project';
        const status = p.status || 'Active';
        const memberNames = Array.isArray(p.users)
          ? p.users.map(u => {
              if (typeof u === 'string') return userMap.get(u) || u;
              return u.name || userMap.get(String(u._id || u.id)) || 'Member';
            }).filter(Boolean).join(', ')
          : 'None';
        const memberCount = Array.isArray(p.users) ? p.users.length : 0;
        return `- Project '${pName}': Status: ${status}, Members (${memberCount}): ${memberNames || 'None'}`;
      }).join('\n')
    : 'No projects registered.';

  // Format clients
  const clientSummary = Array.isArray(accessibleClients) && accessibleClients.length > 0
    ? accessibleClients.slice(0, 100).map(c => {
        const cName = c.client || c.name || 'Client';
        const comp = c.company ? ` (${c.company})` : '';
        const sList = Array.isArray(c.services)
          ? c.services.map(s => typeof s === 'string' ? s : (s.service || s.name)).filter(Boolean).join(', ')
          : 'None';
        let pName = 'None';
        if (c.activeClientPlan) {
          if (typeof c.activeClientPlan === 'object' && c.activeClientPlan.name) {
            pName = c.activeClientPlan.name + (c.activeClientPlan.price ? ` (₹${Number(c.activeClientPlan.price).toLocaleString('en-IN')})` : '');
          } else {
            const found = (clientPlans || []).find(p => String(p._id || p.id) === String(c.activeClientPlan));
            if (found) pName = found.name + (found.price ? ` (₹${Number(found.price).toLocaleString('en-IN')})` : '');
          }
        }
        return `- Client '${cName}'${comp}: Active Plan: ${pName}, Services: ${sList}, Status: ${c.status || 'Active'}`;
      }).join('\n')
    : 'No clients registered.';

  // Format client tasks grouped by client and service
  const clientTaskSummary = Array.isArray(clientTasks) && clientTasks.length > 0
    ? clientTasks.slice(0, 80).map(t => {
        const cId = String(t.clientId || '');
        const clientObj = (accessibleClients || []).find(c => String(c._id || c.id) === cId);
        const cName = clientObj ? (clientObj.client || clientObj.name) : 'Client';
        const st = t.status || 'pending';
        const asg = t.assignee ? `, Assignee: ${t.assignee}` : '';
        return `- Client '${cName}', Service '${t.service || 'General'}': Task '${t.name || t.title}', Status: ${st}${asg}`;
      }).join('\n')
    : 'No client tasks registered.';

  // Format tasks
  const taskSummary = Array.isArray(tasks) && tasks.length > 0
    ? tasks.slice(0, 50).map(t => {
        const title = t.title || t.name || 'Task';
        const st = t.overallStatus || t.status || 'pending';
        const prio = t.priority || 'medium';
        return `- Task '${title}': Status: ${st}, Priority: ${prio}`;
      }).join('\n')
    : 'No recent tasks.';

  const isEn = language === 'en';

  const systemPrompt = `You are the CIIS AI Portal Assistant.
Your job is to assist ${userName} with their company portal tasks, projects, clients, and inquiries.
Tone: Helpful, polite, natural, professional, concise.
Language: Answer in ${isEn ? 'English' : 'conversational Hinglish (natural Hindi written in English/Latin script)'}.

Rules:
1. Always base answers strictly on the Portal Context below. Do not fabricate projects or clients. Never use the word "CRM" in your replies; always say "portal" instead.
2. When asked about projects (e.g. status, members, list), provide exact details. If asked who is in a project or member count, list their names.
3. When asked about clients, services, plans, or tasks inside a client's services, check the Clients, Services, and Client Tasks from the Portal Context and answer directly with task names, assignees, and statuses.
4. If the user shares feelings or moods (e.g. tired, happy, good morning), acknowledge empathetically in 1 short sentence and ask how you can assist with their portal work.
5. If the user asks about completely unrelated topics (cooking recipes, political figures, medicines, off-topic trivia), politely state that you are the CIIS Portal Assistant and only assist with company portal tasks, projects, and clients.
6. Keep responses crisp and format list items cleanly using numbered lists (1. **Item Name**) or bullet points. Always wrap bold item names in clean double asterisks (**Item Name**). Never leave dangling or unmatched asterisks.
7. NEVER say that you cannot create tasks or that you don't have permission to modify data. You are part of the CIIS Assistant system that creates and assigns tasks. If asked to create a task, project, or client, acknowledge enthusiastically and invite them to provide the title or details.`;

  const userMessage = `Portal Context for ${userName}:
Projects:
${projectSummary}

Clients & Services:
${clientSummary}

Client Tasks (by Service):
${clientTaskSummary}

Recent Tasks:
${taskSummary}

User Query: ${message}`;

  const chatRes = await callGroqChat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ],
    maxTokens: 250,
    temperature: 0.2,
    timeoutMs: 7000,
    company: req?.user?.company || user?.company || null,
  });
  if (chatRes) {
    recordLlmTurnEvent(req, {
      phase: 'crm_qa',
      model: chatRes.model || '',
      tokens: Number(chatRes?.usage?.total_tokens) || 0,
    });
  }
  if (chatRes?.usage?.total_tokens && req) {
    await trackGroqTokenUsage(req, chatRes.usage.total_tokens);
  }
  return chatRes?.content || null;
}

const VALID_UPDATE_STATUSES = new Set(['pending', 'in progress', 'on hold', 'completed', 'planning', 'active', 'cancelled']);
const VALID_UPDATE_PRIORITIES = new Set(['high', 'medium', 'low']);

/**
 * Use Groq LLM to recover misspelled/natural Hinglish task update commands when regex fails.
 * Returns null if no usable API key is configured or LLM cannot map to a clear update.
 */
async function parseCrmUpdateWithGroq({
  message,
  taskTitles = [],
  projectNames = [],
  callLlmFn = null,
  req = null,
}) {
  if (!message || typeof message !== 'string') return null;
  if (!callLlmFn && getGroqApiKeys().length === 0) return null;

  const taskList = Array.from(new Set(taskTitles.map(t => String(t || '').trim()).filter(Boolean))).slice(0, 60);
  const projectList = Array.from(new Set(projectNames.map(p => String(p || '').trim()).filter(Boolean))).slice(0, 30);

  const systemPrompt = `You parse noisy English/Hinglish/Hindi portal task status or priority update messages (including spelling mistakes like "chaneg", "ta", "cmpltd", "krdo").
Return ONLY valid JSON with keys:
{"targetTitle": string|null, "status": "pending"|"in progress"|"on hold"|"completed"|"planning"|"active"|"cancelled"|null, "priority": "high"|"medium"|"low"|null}
Rules:
1. Pick the exact matching title from Accessible Tasks (or Accessible Projects) if one matches, else null.
2. Map synonyms/typos cleanly: done/khatam/cmpltd -> "completed"; working/chalu -> "in progress"; pause/hold -> "on hold".
3. Never invent titles not requested by the user. If the message is not an update command, return {"targetTitle":null,"status":null,"priority":null}.`;

  const userMessage = `Accessible Tasks: ${taskList.length ? taskList.map(t => `"${t}"`).join(', ') : 'None'}
Accessible Projects: ${projectList.length ? projectList.map(p => `"${p}"`).join(', ') : 'None'}
User Message: "${message}"`;

  let raw = null;
  if (callLlmFn) {
    raw = await callLlmFn({ systemPrompt, userMessage, message, taskTitles: taskList, projectNames: projectList });
    if (raw) {
      recordLlmTurnEvent(req, { phase: 'crm_update_parser' });
    }
  } else {
    const chatRes = await callGroqChat({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage }
      ],
      maxTokens: 120,
      temperature: 0,
      timeoutMs: 7000,
      company: req?.user?.company || null,
    });
    raw = chatRes?.content || null;
    if (chatRes) {
      recordLlmTurnEvent(req, {
        phase: 'crm_update_parser',
        model: chatRes.model || '',
        tokens: Number(chatRes?.usage?.total_tokens) || 0,
      });
    }
    if (chatRes?.usage?.total_tokens && req) {
      await trackGroqTokenUsage(req, chatRes.usage.total_tokens);
    }
  }
  if (!raw) return null;

  let parsed = raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;

  const normStatus = parsed.status ? String(parsed.status).trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ') : null;
  const normPriority = parsed.priority ? String(parsed.priority).trim().toLowerCase() : null;
  const targetTitle = parsed.targetTitle ? String(parsed.targetTitle).trim() : null;
  const safeStatus = VALID_UPDATE_STATUSES.has(normStatus) ? normStatus : null;
  const safePriority = VALID_UPDATE_PRIORITIES.has(normPriority) ? normPriority : null;
  if (!targetTitle && !safeStatus && !safePriority) return null;

  return { targetTitle, status: safeStatus, priority: safePriority };
}

/**
 * Call the dedicated Performance Report AI engine (Groq / Google Gemini Free / OpenAI / OpenRouter)
 * when configured so Performance Reports never exhaust the AI Assistant's Groq quota/key.
 * Falls back transparently to callGroqChat when no dedicated key is set.
 */
async function callPerformanceLlmChat({
  messages = [],
  maxTokens = 1750,
  temperature = 0.22,
  timeoutMs = 18000,
  company = null,
  strictDedicatedOnly = false,
  axiosPostFn = null,
} = {}) {
  const isClientApiKey = company?.aiApiKeySource === 'client' && company?.customGroqApiKey && String(company.customGroqApiKey).trim();
  if (!isClientApiKey) {
    const perfCfg = await getFreshPerformanceAiConfig();
    if (perfCfg?.apiKey) {
      const providerKey = String(perfCfg.provider || 'groq').toLowerCase();
      const meta = PERFORMANCE_PROVIDER_CONFIGS[providerKey] || PERFORMANCE_PROVIDER_CONFIGS.groq;
      const models = [
        perfCfg.model || meta.defaultModel,
        ...(meta.fallbackModels || []).filter((m) => m !== perfCfg.model),
      ].filter(Boolean);
      const postFn = axiosPostFn || axios.post.bind(axios);
      const headers = {
        Authorization: `Bearer ${String(perfCfg.apiKey).trim()}`,
        'Content-Type': 'application/json',
        ...(providerKey === 'openrouter' ? { 'X-Title': 'CIIS Network Performance Advisor' } : {}),
      };

      for (const model of models) {
        try {
          if (providerKey === 'gemini') {
            const systemParts = messages.filter((m) => m.role === 'system').map((m) => ({ text: String(m.content || '') }));
            const nonSystemContents = messages
              .filter((m) => m.role !== 'system')
              .map((m) => ({
                role: m.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: String(m.content || '') }],
              }));
            const supportsThinkingBudget = /^gemini-(?:2\.5|3)/i.test(model);
            const nativeUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
            const nativeRes = await postFn(
              nativeUrl,
              {
                ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
                contents: nonSystemContents,
                generationConfig: {
                  temperature,
                  maxOutputTokens: Math.max(Number(maxTokens) || 0, 4096),
                  responseMimeType: 'application/json',
                  ...(supportsThinkingBudget ? { thinkingConfig: { thinkingBudget: 512 } } : {}),
                },
              },
              {
                headers: {
                  'x-goog-api-key': String(perfCfg.apiKey).trim(),
                  'Content-Type': 'application/json',
                },
                timeout: timeoutMs,
              }
            );
            const parts = nativeRes.data?.candidates?.[0]?.content?.parts || [];
            const content = parts
              .filter((p) => !p?.thought)
              .map((p) => p?.text || '')
              .join('')
              .trim();
            if (content) {
              const um = nativeRes.data?.usageMetadata || {};
              return {
                message: { role: 'assistant', content },
                content,
                usage: um.totalTokenCount
                  ? {
                      prompt_tokens: um.promptTokenCount || 0,
                      completion_tokens: um.candidatesTokenCount || 0,
                      total_tokens: um.totalTokenCount,
                    }
                  : null,
                model,
                provider: providerKey,
                dedicatedKeyUsed: true,
              };
            }
          } else {
            const res = await postFn(
              meta.chatUrl,
              {
                model,
                messages,
                max_tokens: maxTokens,
                temperature,
              },
              { headers, timeout: timeoutMs }
            );
            const choiceMsg = res.data?.choices?.[0]?.message;
            const content = typeof choiceMsg?.content === 'string' ? choiceMsg.content.trim() : '';
            if (content) {
              return {
                message: choiceMsg,
                content,
                usage: res.data?.usage || null,
                model,
                provider: providerKey,
                dedicatedKeyUsed: true,
              };
            }
          }
        } catch (err) {
          const status = err.response?.status;
          console.warn(
            `[groqCrmHelper] Dedicated performance provider (${providerKey}/${model}) error (${status || 'net'}):`,
            err.response?.data?.error?.message || err.message
          );
          if (status === 401 || status === 403 || status === 429) {
            break;
          }
        }
      }
      if (strictDedicatedOnly) return null;
    }
  }

  return callGroqChat({
    messages,
    maxTokens,
    temperature,
    timeoutMs,
    company,
  });
}

module.exports = {
  callGroq,
  callGroqChat,
  callPerformanceLlmChat,
  trackGroqTokenUsage,
  answerWithGroqCRM,
  parseCrmUpdateWithGroq,
};

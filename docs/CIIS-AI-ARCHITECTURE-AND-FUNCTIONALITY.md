# CIIS AI — Complete Functionality, Architecture & Token Usage Guide

Yeh document **CIIS AI** ke har module ko detail mein explain karta hai: AI kaise kaam karta hai, har request kis pipeline se guzarti hai, **kab LLM/Groq tokens lagte hain aur kab ZERO (0) tokens use hote hain**, Voice/Mic (Whisper & Browser STT) kaise chalta hai, aur **ChatGPT MCP Server** + **SuperAdmin Analytics** kaise work karte hain.

---

## 1. High-Level Request Flow (`parse-task`)

Jab user **CIIS AI** drawer/view mein message bhejta hai (type karke, bol kar, ya chip click karke):

```mermaid
flowchart TD
    A["User Input (Mic / Typed / Chip Click)"] --> B{"Mic Mode?"}
    B -- "Whisper (defaultEngine)" --> B1["POST /api/ai/transcribe -> Groq Whisper STT (STT count +1, 0 Chat Tokens)"]
    B -- "Browser Web Speech" --> B2["Local Browser SpeechRecognition (0 Groq Calls, 0 STT Quota)"]
    B1 --> C["POST /api/ai/parse-task"]
    B2 --> C
    A -- "Typed / Chip" --> C

    C --> D{"aiTaskBudget Middleware"}
    D -- "Chip / Action / Pick / Greeting / Skip / Cancel" --> E["Bypass Quota Check & Never Increment LLM Tokens"]
    D -- "Text Message" --> F["parseTaskRequest()"]

    F --> G{"Deterministic Fast Paths (0 Chat Tokens)"}
    G -- "action / pick / cancel / skip_all / ack / pause / export / CRM query / status update / approved PhraseRule" --> H["Return Reply / Preview / DB Update Directly (0 Tokens)"]
    G -- "Active Draft Follow-up (isDraftInProgress)" --> I["parseHinglishSlots() + TASK_FIELDS"]
    I -- "Resolved cleanly" --> H
    I -- "Needs smart extraction" --> J["taskExtractor.js (extractTaskDraft -> LLM)"]

    F -- "Open Query / New Free-Text Command / Typos" --> K{"canUsePortalAgentBrain?"}
    K -- "Yes (Live DB)" --> L["agentOrchestrator.js: runPortalAgentTurn() (Groq Tool Calling)"]
    K -- "No / Rate-Limit Fallback" --> I

    L --> M["trackGroqTokenUsage() -> AiUsage (+tokens)"]
    J --> M
```

---

## 2. Kab Tokens USE Nahi Hote (0 Chat Tokens) vs Kab Hote Hain

### A. Zero Chat Token Operations (`0` LLM Tokens)
In sabhi cases mein **Groq Chat/LLM ko koi call nahi jaati**:

1. **Chips, Buttons & Picks (`req.body.action` / `req.body.pick` / `req.body.pickProject`):**
   - Quick-reply chips (`Today 6:00 PM`, `Tomorrow 10:00 AM`, `Low / Medium / High`, `Skip`, `Baaki sab default`, `Create`, `Edit`, `Cancel`, assignee/project picker cards) directly `taskAgentService.js` mein deterministic handlers chalate hain.
   - `aiTaskBudget.js` mein `isDeterministicOrFreeMessage()` inhe **quota-exhausted state mein bhi allow** karta hai.
2. **Greetings, Acknowledgements, Pauses & Control Commands (`FREE_DETERMINISTIC_TEXT_RX` & routers):**
   - `"hi"`, `"hello"`, `"namaste"`, `"good morning"`, `"thank you"`, `"ok"`, `"ok wait"`, `"ruko"`, `"skip"`, `"cancel"`, `"edit"`, `"main menu"`, `"bye"`.
   - Chit-chat greeting router (`isChitChatOrGreeting`) aur out-of-scope guardrail (`isOutOfScopeQuery`) **0 tokens** mein response dete hain.
3. **Active Task Draft Follow-Ups (`isDraftInProgress === true`):**
   - Jab Turn 1 par task ka draft start ho jaata hai (e.g., `title: "Testing of portal"` save ho gaya), tab agle turns mein structured answers (`Description, testing, due date, aaj shaam 7 baje, Priority High, Status in Progress`) **`parseHinglishSlots()` (`hinglishParser.js`)** se locally parse hote hain → **0 LLM tokens**.
4. **Mid-Draft Natural Cancel & Skip-All (`sttNormalizer.js`):**
   - `"cancel task mujhe task nhi banna abhi"`, `"chhodo yaar abhi ye task nahi banana hai"`, `"rehne do..."` → `status: 'cancelled'` (**0 tokens**).
   - `"baaki sab default"`, `"baaki sab default rehne do"`, `"skip remaining"` → optional fields ko defaults par set karta hai (**0 tokens**).
5. **Explicit Employee Assignment Commands (`isExplicitAssignCommand`):**
   - Hinglish/Hindi phrases jahan clear assignment marker ho (`"Vansh test को assign करो"`, `"assign to Priya"`) local parser (`assigneeResolver.js` + `hinglishParser.js`) se resolve hote hain taaki LLM unhe galti se `self_task` na banaye.
6. **Deterministic Portal Read Queries, Status Updates & Report Exports:**
   - Standard patterns (`handleCrmQuery`, `isInfoMsg`, `parseProjectStatusChange`, `isExplicitStatusMutation`, `handleExportRequest` via Excel/PDF `aiExportReportHandler.js`) DB se direct answer/links nikalte hain (**0 tokens**, jab tak ambiguous query par Groq CRM fallback na chahiye ho).
7. **Approved Phrase Rules (`AiPhraseRule`):**
   - SuperAdmin dwara test & approve kiye gaye safe signatures (`findApprovedPhraseRule`) directly intent route karte hain.
8. **Session Sync, Entitlement Check & Browser STT:**
   - `GET /api/ai/task-agent/entitlement`, Chat history CRUD (`GET/PUT/DELETE /api/ai/task-agent/sessions`), aur **Browser SpeechRecognition** mode koi Groq call nahi karte.

---

### B. Kab Tokens USE Hote Hain (Groq LLM Calls)
Har real LLM call ke baad actual `usage.total_tokens` **`consumeTaskBudget` / `trackGroqTokenUsage`** ke through user aur company ke `AiUsage` record mein add hota hai (aur header ke circular `%` ring mein update hota hai):

| Feature / Path | Module | Kab Call Hota Hai | Model & Token Behavior |
|---|---|---|---|
| **Agentic Tool-Calling Brain** | `services/ai/agentOrchestrator.js` (`runPortalAgentTurn`) | Free-text / voice queries, typo commands (`"create my personsal task"`), open-ended workspace questions, confirmation on awaiting `pendingToolCall` (`"add kr do isko"`), aur fresh multi-intent commands | `callGroqChat` (`openai/gpt-oss-120b` → `llama-3.3-70b-versatile` → `qwen/qwen3.8-27b` → `openai/gpt-oss-20b`), `max_tokens: 650`, max `4` tool iterations |
| **Structured Slot Extraction Fallback** | `services/ai/taskExtractor.js` (`extractTaskDraft`) | Jab active draft ke andar `actionHandled` false ho aur deterministic parser (`parseHinglishSlots`) user sentence se fields na nikal paaye | LangChain `ChatGroq` (`getModelName()`, default `qwen/qwen3.8-27b`) + fallback `780` tokens if usage header missing |
| **Noisy CRM Answer / Update Recovery** | `services/ai/groqCrmHelper.js` (`answerWithGroqCRM`, `parseCrmUpdateWithGroq`) | Jab `runPortalAgentTurn` skip/fallback ho aur CRM question ya typo-heavy status update (`"vo chatgpt tstng wala kam cmpltd krdo"`) deterministic match na kare | `qwen/qwen3.8-27b` → `openai/gpt-oss-120b` → `openai/gpt-oss-20b` |
| **Employee Performance Narrative** | `services/ai/employeePerformanceNarrative.js` | `GET /api/ai/performance/report` par narrative summary generate karne ke liye | `callGroq` via `groqCrmHelper.js` |
| **Executive CEO Radar** | `controllers/aiExecutiveController.js` | `GET /api/ai/executive-insights` (Owner/Admin only) | `aiSchemas.js` (`executiveNarrativeSchema`) + LLM call |
| **Groq Whisper Voice STT** | `services/ai/transcribeService.js` | `POST /api/ai/transcribe` jab mic **Whisper** mode mein ho | **Chat tokens nahi**, balki **daily STT voice count** (`feature: 'stt'`) use hota hai (`whisper-large-v3` default / active STT model) |

---

### C. Token Control Optimizations (Already Built-In)
1. **Personal Task Pruning (`isPersonalSelfTaskTurn`):** Personal task bolne par 60-name `Workspace Directory` (Team/Projects/Clients) system prompt se omit ho jaata hai aur sirf 4 personal/task tools bheje jaate hain.
2. **Compact Tool Schemas (`compactParametersSchema`, `compactToolDescription`):** Groq ke 7,000 ITPM limit ke andar rehne ke liye optional/unused keys strip hoti hain aur list responses `15` tasks / `20` clients tak compact kiye jaate hain.
3. **Partial Draft Hydration (`hydratePartialTaskDraft`):** Turn 1 par extracted `title` aur `intent` `draft` mein save ho jaate hain taaki Turn 2 par AI title na bhoole aur follow-ups **0 extra Groq tokens** mein local slot parser se resolve ho jayein.

---

## 3. Core AI Capabilities & Workflows

### 1. In-Portal Workflows (`taskAgentService.js`, `taskFields.js`, `formRegistry.js`)
Assistant 7 main portal flows aur CSV bulk creation support karta hai:
- **`self_task`:** Apne liye personal task (`POST /tasks/self/create`).
- **`task_assigned_user`:** Team members ko assign karna (`POST /tasks/assign`, multi-assignee & `assigneeLedger` support).
- **`task_project`:** Kisi project ke andar task (`POST /projects/:projectId/tasks`, document/file support).
- **`create_project`:** Naya project + members (`Admin/Owner` scoped).
- **`create_client`:** Client onboarding (`company`, `city`, `email`, `services`, `clientPlanId`, `subscriptionStartDate`).
- **`create_client_plan`:** Manual plan builder + services selection.
- **`create_client_task`:** Client service ke liye task (`POST /tasks/client-tasks`).
- **Bulk CSV/Excel Import (`bulkTaskCsvService.js`):** `/api/ai/task-agent/parse-csv` & `/bulk-create` par file upload karke chat ke through rows edit, add, ya delete kiye ja sakte hain.

#### Field Rules (Required vs Optional)
- **Strictly Required (Skip nahi kar sakte):**
  1. `title` — `isInvalidOrCommandTitle` aur `COMMAND_TYPO_MAP` (`"create my personsal task"`, `"task name, X"`, greetings) command sentences ko title banne se rokte hain.
  2. `description` — **Mandatory**; `"skip"` ya `"baaki sab default"` bolne par bhi blank nahi chhoda jaata, aur `agentOrchestrator.js` Preview Card dikhane se pehle description maangta hai (title ko kabhi silently description mein copy nahi karta).
  3. `dueDateTime` — IST (`+05:30`) timezone mein normalize hota hai (`"kal subah 10 baje"`, `"aaj shaam 7 baje"`, chips).
- **Optional (Skip / `"baaki sab default"` supported):**
  - `priority` (`Low` / `Medium` / `High`, default `Medium`), `status` (`pending`, `in-progress`, `completed`, `onhold`, etc.), `reminder` (`halfHourly`, `hourly`, `beforeDue`, custom interval), `repeatPattern` / `repeatDays` / `recurrenceEndDate`, `checkpoints`, `attachments`.

#### Preview Card Lifecycle (`useTaskAgentSession.js` & `taskAgentPureLogic.js`)
1. Jab sab required fields mil jaati hain, backend `status: 'ready'`, `preview`, aur `payload` bhejta hai (DB mein abhi save **nahi** hota).
2. Confirmation (`Create` button, `"add kr do isko"`, `"create kr do"`, `"haan bana do"`) par **Single-Flight Lock** (`canAcceptConfirm`) duplicate creates rokta hai.
3. Creation ke baad **`syncPostCreateState`** `draftRef.current`, `resultRef.current`, aur `pendingToolCall` clear karta hai taaki `"ek aur naya task banao"` par purana task repeat na ho.

---

### 2. Voice, Mic VAD & TTS System (`useSpeech.js`, `transcribeService.js`, `sttNormalizer.js`)

| Component | Behaviour & Settings |
|---|---|
| **Audio Capture (`useSpeech.js`)** | `MediaRecorder` `250ms` timeslice (`audioChunksRef`) + `stop()` par explicit `requestData()` flush; 48kHz mono with `echoCancellation`, `noiseSuppression`, `autoGainControl`. |
| **VAD Noise Calibration & Cutoff (`evaluateVadSilenceFrame`)** | Startup par `400ms` p40 noise floor calibration; `silenceThreshold = Math.max(floor + 2.5, 5.5)`. **3 consecutive active frames** ke baad hi silence timer reset hota hai (1-frame noise spike 10–15s delay nahi kar sakta). Post-speech auto-stop: **`1500ms`** (Whisper VAD) / **`1800ms`** (Browser Web Speech). Hard recording cap: `20s`. No-speech auto-pause: `5.5s` (prompt at `3.5s`). |
| **STT Upload Cap** | Har conversation session mein max `12` Whisper uploads (`maxSttUploads = 12`); cap poora hone par browser mode fallback. |
| **Dynamic Vocabulary & Repair (`transcribeService.js`)** | Company users/projects/clients (60s TTL cache) → `buildDynamicWhisperPrompt` (`<= 880` chars, Groq `896` cap ke andar). `repairTranscriptEntities` aur `sanitizeTranscript` phonetic mishears (`"Wansh text"` → `"Vansh Test"`, `"Aasham Satpriji"` → `"aaj shaam 7 baje"`) **0 chat tokens** mein theek karte hain. |
| **Script & Hallucination Guard** | `isSilenceHallucination` empty/low-RMS noise drops karta hai; `ARABIC_URDU_SCRIPT_REGEX` auto mode mein Urdu output aane par Hindi retry karta hai. |
| **Half-Duplex & Female TTS** | Agent bolte waqt (`window.__ciisVoiceSpeaking` / `isSpeakingRef`) mic capture muted rehta hai; echo guard assistant ki apni aawaz drop karta hai; female voice priority (`Neerja`, `Swara`, `Heera`, etc.) + TTS end watchdog. |

---

### 3. External ChatGPT / Claude / Cursor MCP Server (`mcp/*`)

Same permanent HTTPS endpoint sabhi employees use kar sakte hain: `https://<backend-domain>/api/mcp`.

- **Transports (`mcp/sseHandler.js`):**
  - `ALL /api/mcp` — Stateless Streamable HTTP (`StreamableHTTPServerTransport`, `enableJsonResponse: true`, gzip disabled).
  - `GET /api/mcp/sse` + `POST /api/mcp/messages` — Legacy SSE transport.
- **Authentication (`mcp/auth.js`, `mcp/oauthRouter.js`):**
  1. **OAuth 2.1 + PKCE (`S256`):** Discovery endpoints (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`), Dynamic Client Registration (`POST /api/mcp/oauth/register`), interactive employee login (`GET/POST /api/mcp/oauth/authorize`), aur `24h` access + `30d` refresh tokens. Company AI Settings ([McpConnectSection.jsx](file:///c:/Users/ranak/Music/ciisnetwork/CIIS/src/components/McpConnectSection.jsx)) se active sessions dekhe aur revoke kiye ja sakte hain.
  2. **API Keys (`routes/apiKeyRoutes.js`):** `ciis_live_...` keys desktop clients (Claude / Cursor) ke liye header `x-ciis-api-key` ya `Bearer` token se kaam karti hain.

#### Role-Gated MCP Tools (23 Tools — `mcp/tools/*`)
| Category | Tool Names | Permission Gate |
|---|---|---|
| **Menu** | `get_portal_main_menu` | All authenticated users |
| **Tasks & Projects** | `preview_task`, `create_personal_task`, `list_tasks`, `update_task_status`, `update_task`, `attach_file_to_task` | All users (employees scoped to own `assignedUsers`/`createdBy` tasks) |
| **Team & Project Mgmt** | `assign_task`, `list_team_members`, `create_project`, `create_project_task` | `canAssignTeamTasks` (Owner / Admin / HR / Manager — strict RBAC check, `jobRole` string se escalation blocked) |
| **Clients & Plans** | `create_client_service_task`, `list_client_tasks`, `list_clients_overview` | All workspace users (client accounts blocked) |
| **Client Admin** | `create_client`, `get_client_plans`, `create_client_plan` | `canManageClients` / `canCreateClientPlans` |
| **Attendance** | `get_my_attendance` | All users |
| **Team Attendance** | `get_attendance_summary`, `get_employee_attendance` | `canViewAllAttendance` |
| **Performance** | `get_employee_performance`, `get_team_workload` | `canUsePerformanceTool` / `canAssignTeamTasks` |
| **Exports** | `export_portal_report` | Scope-checked per report type (`projects_*` → `canAssignTeamTasks`, `clients_*` → `canManageClients`) |

---

## 4. Access Control, Budgets, Key Vault & Analytics

### A. Budgets & Rate Limits (`aiTaskBudget.js`, `routes/aiRoutes.js`, `aiTimeGate.js`)
- **Platform Mode vs BYOK Mode (`aiApiKeySource: 'platform' | 'client'`):**
  - Platform mode mein company ka active Plan / Company override (`aiDailyTokenLimit`, `aiDailyCallLimit`, `aiDailySttLimit`) + Top-Up pool (`aiExtraTokens`, `aiExtraCalls`, `aiExtraStt`) lagta hai.
  - Client BYOK mode mein company apni custom Groq API key use karti hai; Owner/Admin/Unlimited users unmetered rehte hain, jabki employees par `byokDefaultEmployeeDailyTokens` (`10000` default) / `byokDefaultEmployeeDailyCalls` (`30` default) ya custom per-user limits lagti hain.
  - Agar `totalAllowedTokens <= 0` (non-BYOK) → `403 AI_SUBSCRIPTION_REQUIRED`. Agar admin ne `user.aiConfig.enabled === false` kiya ho → `403 AI_ACCESS_DISABLED_BY_ADMIN`.
- **Groq Key Rotation (`groqKeyManager.js`):** Database Key Vault se Primary + Secondary keys manage hoti hain; `429` / `401` / `403` par auto-rotation hota hai. Client BYOK keys kabhi platform vault keys par fallback nahi kartin (`strictCustomOnly: true`).
- **Rate Limiters (per user / min):** `/task-agent/parse` = `20/min`, `/transcribe` = `100/min` (failed skipped), `/daily-summary` & `/executive-insights` & `/performance/report` = `10/min`.
- **Daily Summary Time Gate (`aiTimeGate.js`):** `/api/ai/daily-summary` employees ke liye **5:00 PM – 7:00 PM IST** par restricted hai (Owner/Admin 24/7). Voice Task Agent (`/task-agent/parse`) par time-gate nahi lagta.

### B. Privacy-Safe Analytics & Phrase Learning (`aiAssistantAnalytics.js`, `requirePlatformOwner`)
- Har turn par sirf anonymized aggregates save hote hain (`company`, `date`, `intent`, `language`, `path`, `pattern`, `tokens`, `audioSeconds`) — sirf allowlisted generic words (`SAFE_TERMS`) store hote hain, **employees/clients ke naam, emails, numbers ya chat text kabhi pattern mein store nahi hote**.
- Naye unknown words (`AiUnknownTermAnalytics`) kam se kam **3 baar** repeat hone ke baad hi Platform Owner unhe `AiPhraseRule` ke roop mein test + enable kar sakta hai.
- SuperAdmin Analytics & Chat Review endpoints (`/api/ai/superadmin/*`) strictly `requirePlatformOwner` se gated hain.

---

## 5. Complete API Endpoints (`routes/aiRoutes.js` & `server.js`)

| Endpoint | Method | Auth / Gate | Purpose |
|---|---|---|---|
| `/api/ai/task-agent/entitlement` | `GET` | `protect` | Access check + daily `tokenUsage` percentage ring |
| `/api/ai/task-agent/parse` | `POST` | `protect`, `20/min`, `aiTaskBudget` | Main conversational AI & slot parser |
| `/api/ai/transcribe` | `POST` | `protect`, `100/min`, `aiSttBudget` | Audio (`<= 5MB`) → Whisper transcript |
| `/api/ai/task-agent/parse-csv` | `POST` | `protect`, `20/min`, `aiTaskBudget` | Bulk CSV/XLSX (`<= 10MB`) parse preview |
| `/api/ai/task-agent/bulk-create` | `POST` | `protect`, `20/min`, `aiTaskBudget` | Bulk tasks save to DB |
| `/api/ai/task-agent/sessions` | `GET/PUT/DELETE` | `protect` | Persistent AI chat sessions sync |
| `/api/ai/performance/report` | `GET` | `protect`, `10/min`, `aiTaskBudget` | Performance metrics + LLM narrative |
| `/api/ai/daily-summary` | `GET` | `protect`, `10/min`, `aiTimeGate` | End-of-day wrap-up summary |
| `/api/ai/executive-insights` | `GET` | `protect`, `restrictTo('Owner','Admin')` | Executive radar narrative |
| `/api/ai/superadmin/*` | `GET/POST/DELETE` | `protect`, `requirePlatformOwner` | Aggregate analytics, phrase rules, chat review |
| `/api/mcp` & `/api/mcp/sse` | `ALL` / `GET` | OAuth Bearer / `x-ciis-api-key` | External ChatGPT / Claude MCP server |
| `/api/mcp/oauth/*` & `/.well-known/*` | `GET/POST` | Public + PKCE / Portal `protect` | OAuth 2.1 discovery, login & session revoke |

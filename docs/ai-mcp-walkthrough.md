# Walkthrough: AI Assistant & ChatGPT MCP Changes (`kanika` branch vs `origin/main`)

This document summarizes every new feature, bug fix, security hardening, and UI addition implemented on the **`kanika`** branch across **`CIISBackend`** (20 code/test files + this doc) and **`CIIS`** (5 files) compared to `origin/main`.

---

## Part 1: CIIS AI Assistant (In-Portal AI) — Fixes & New Features

### 1. Date & Period Task Filters + Natural Hinglish Handling
- **Commits:** `0eb3d22`, `aac5f1c`, `c3ece7076`, `c882bcd`
- **Backend (`CIISBackend/services/ai/taskAgentService.js`):**
  - Specific day/period task queries (`today`, `yesterday`, `tomorrow`, `this week`, `last week`, `this month`, exact date) properly filter tasks instead of returning all historical tasks.
  - Added strict `awaitingEdit` & conversational intent guards so replying `"ok"`, `"ok wait"`, `"theek hai"`, or `"hmm"` after clicking Edit does **not** accidentally create a task until the user explicitly confirms creation.
  - Preserved Hinglish conversational responses and fixed missing `isEnTurn` ReferenceError inside `wantsEditPrompt`.
  - Fixed false `Client:` label on personal task updates and added leading filler-word stripping with fuzzy token matching.
- **Frontend (`CIIS/src/hooks/useTaskAgentSession.js`):**
  - Synchronized edit/confirm state guard so bare `"ok"` / `"wait"` turns after Edit never trigger single-flight confirm submission.

### 2. Per-Employee Daily AI Token Quota Indicator (Ring Badge)
- **Commits:** `7eeb903`, `778e571f4`, `79fd7557b`
- **Backend (`CIISBackend/controllers/aiController.js`, `CIISBackend/routes/aiRoutes.js`):**
  - Entitlement and parse responses return per-employee `tokenUsage` summary (`tokensUsed`, `tokenLimit`, `remainingTokens`, `percentUsed`, `isUnlimited`).
- **Frontend (`CIIS/src/components/ai/MyAiChatView.jsx`, `CIIS/src/components/ai/MyAiChatView.css`):**
  - Replaced horizontal bar with a compact circular percentage ring in the chat header showing real-time daily AI token usage.

### 3. Extra Top-Up Tokens / Calls / Voice STT Fix + Free Greeting Bypass
- **Commits:** `991d11d`, `af6677531`
- **Backend (`CIISBackend/middleware/aiTaskBudget.js`, `CIISBackend/middleware/authMiddleware.js`, `CIISBackend/controllers/companyController.js`):**
  - **Extra top-up accounting fix:** Even when daily usage already exceeded base quota + extra top-up (e.g., `35,880` used vs `25,000 + 4,000`), newly added `aiExtraTokens`, `aiExtraCalls`, and `aiExtraStt` remain immediately usable based on remaining balance (`dailyRemaining + extraAvailable`), deducting only newly spent overage delta (no double-counting).
  - **`aiSttBudget` / `consumeSttBudget`:** Enforces and deducts `aiExtraStt` (`-1` per voice call when base STT quota is exhausted).
  - **Free greeting / acknowledgement bypass:** Deterministic greetings and short acknowledgements (`"Thank you."`, `"ok"`, `"ok wait"`, etc. via `FREE_DETERMINISTIC_TEXT_RX`) bypass daily request/token exhaustion blocks.
  - **Cache invalidation:** `loadAuthUser` populates nested `company.selectedPlan`, `invalidateAuthUsersByCompany` clears cached auth entries on `updateCompany` / `renewCompanySubscription`, and `getEffectiveCompanyLimits` fetches fresh Company limits in live DB mode.
- **Frontend (`CIIS/src/hrCds/pages/CompanyAiSettings.jsx`):**
  - Shows **`Extra Top-Up Active`** badge when base daily quota is exhausted while `companyExtraTokens > 0` remain.

---

## Part 2: ChatGPT & External MCP Server (Multi-Employee OAuth 2.1 + Tools)

### 1. Stateless Streamable HTTP & Cloudflare Compatibility
- **Commit:** `aa4a0c8`
- **Backend (`CIISBackend/mcp/sseHandler.js`, `CIISBackend/server.js`):**
  - Added stateless Streamable HTTP endpoint `ALL /api/mcp` (`StreamableHTTPServerTransport`, `enableJsonResponse: true`) for ChatGPT Custom MCP.
  - Disabled gzip compression on `/api/mcp` routes for streaming/Cloudflare Tunnel stability.
  - Fixed `POST /api/mcp/messages` to pass `req.body` as the 3rd argument (`session.transport.handlePostMessage(req, res, req.body)`).

### 2. Multi-Employee Universal URL via OAuth 2.1 + PKCE (`S256`)
- **Commits:** `63c16b2`, `a7b261e67`
- **Single Universal Permanent URL:** All employees connect to the exact same MCP URL (`https://backendcds.ciisnetwork.in/api/mcp`) and log in individually via CIIS OAuth to receive personal role-scoped Bearer tokens (`ciis_oauth_...`). Existing desktop `ciis_live_...` API keys remain supported.
- **New Models:**
  - `CIISBackend/models/McpOAuthClient.js` — Dynamic Client Registration records with hashed secrets and trusted `redirect_uris`.
  - `CIISBackend/models/McpOAuthCode.js` — Single-use, 5-minute TTL authorization codes bound to PKCE `S256` challenge.
  - `CIISBackend/models/McpOAuthToken.js` — Hashed per-employee access (`24h`) and refresh (`30d`) tokens with `lastUsedAt` tracking and revocation.
- **OAuth Router & Discovery (`CIISBackend/mcp/oauthRouter.js`, `CIISBackend/server.js`):**
  - RFC 9728 (`/.well-known/oauth-protected-resource`) and RFC 8414 (`/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`).
  - Dynamic Client Registration (`POST /api/mcp/oauth/register`) restricted to trusted HTTPS redirect hosts (`chatgpt.com`, `chat.openai.com`, `openai.com`, `claude.ai`, `localhost`).
  - CIIS Login & Consent UI (`GET`/`POST /api/mcp/oauth/authorize`) with CSRF HMAC verification, password lockout enforcement, active user/company checks, and `aiConfig.enabled` verification.
  - PKCE `S256` token exchange & refresh rotation (`POST /api/mcp/oauth/token`) + `WWW-Authenticate` `401` challenge header in `mcp/sseHandler.js`.
  - Session management APIs (`GET /api/mcp/oauth/sessions`, `DELETE /api/mcp/oauth/sessions/:id`).
- **Portal UI (`CIIS/src/components/McpConnectSection.jsx`, `CIIS/src/hrCds/pages/CompanyAiSettings.jsx`):**
  - Added **ChatGPT & MCP Connect** tab showing the universal MCP URL, employee setup guide, active connected OAuth sessions (**Disconnect** button), and personal `ciis_live_...` API key generator/revoker.

### 3. New MCP Tools, Bug Fixes & Security Hardening
- **Commits:** `c7d034b`, `6ae50e5`, `a05d704`, `ea3dff1`, `1613747`, `51c6c39`, `ddb8558`
- **Team Directory & Task Tools (`CIISBackend/mcp/tools/taskTools.js`):**
  - **`list_team_members` (New Tool):** Strictly gated to `canAssignTeamTasks` (Admin / Owner / HR / Manager), scoped to the caller's `companyCode`, returning active non-client team members (`name`, `email`, `department`, `role`, `jobRole`).
  - **Project Tasks Support:** `create_project_task`, `list_tasks`, `update_task_status`, `update_task`, and `attach_file_to_task` support embedded `Project.tasks` cleanly without false fallback to unrelated tasks.
  - **`update_task` Enhancements:** Added `reminder` (`every 30 min`, `halfHourly`, `hourly`, `beforeDue`, `none`), `repeatPattern`, `repeatDays`, `repeatEndDate` (supporting `DD-MM-YYYY` like `2-12-2026` via `parseFlexibleDate`), and `checkpoints`.
- **Client Service Tasks (`CIISBackend/mcp/tools/clientTools.js`):**
  - Fixed `'Pending'` -> `'pending'` enum validation failure on `create_client_service_task`, fixed returned `title` (`clientTask.name`), populated `subscriptionId` / `planId` / `planName` / `dueDateSource` / `activityLogs`, and normalized `list_client_tasks` status filtering + safe `findClientByNameOrId`.
- **RBAC & Strict Isolation (`CIISBackend/mcp/auth.js`, `CIISBackend/mcp/tools/exportTools.js`, `taskTools.js`, `clientTools.js`):**
  - Prevented privilege escalation via `jobRole` string; blocked `client` role from internal MCP tools.
  - Restricted regular employees (`!isAdmin && !isManager`) to viewing/updating only their own assigned/created tasks (`findTaskOrProjectTask` `selfUserId`, `list_tasks`, `preview_task`).
  - Gated `export_portal_report` by report type (`attendance` -> `canViewAllAttendance`, `clients_master`/`client_tasks` -> `canManageClients || canManageClientServices`, `projects_master`/`project_tasks` -> `canAssignTeamTasks`).
- **Dev Watch (`CIISBackend/nodemon.json`):** Added `"mcp"` directory to `watch` so MCP tool updates auto-restart the local dev server.

---

## Complete Changed & New Files (`origin/main..kanika`)

### Backend (`CIISBackend` — 21 files including this doc)
- `[NEW]` `models/McpOAuthClient.js`
- `[NEW]` `models/McpOAuthCode.js`
- `[NEW]` `models/McpOAuthToken.js`
- `[NEW]` `mcp/oauthRouter.js`
- `[NEW]` `tests/mcpOAuthFlow.test.js`
- `[NEW]` `docs/ai-mcp-walkthrough.md`
- `[MODIFY]` `mcp/auth.js`
- `[MODIFY]` `mcp/sseHandler.js`
- `[MODIFY]` `mcp/tools/taskTools.js`
- `[MODIFY]` `mcp/tools/clientTools.js`
- `[MODIFY]` `mcp/tools/exportTools.js`
- `[MODIFY]` `middleware/aiTaskBudget.js`
- `[MODIFY]` `middleware/authMiddleware.js`
- `[MODIFY]` `controllers/aiController.js`
- `[MODIFY]` `controllers/companyController.js`
- `[MODIFY]` `routes/aiRoutes.js`
- `[MODIFY]` `services/ai/taskAgentService.js`
- `[MODIFY]` `server.js`
- `[MODIFY]` `nodemon.json`
- `[MODIFY]` `tests/aiTaskBudget.test.js`
- `[MODIFY]` `tests/mcpServerIntegration.test.js`

### Frontend (`CIIS` — 5 files)
- `[NEW]` `src/components/McpConnectSection.jsx`
- `[MODIFY]` `src/hrCds/pages/CompanyAiSettings.jsx`
- `[MODIFY]` `src/hooks/useTaskAgentSession.js`
- `[MODIFY]` `src/components/ai/MyAiChatView.jsx`
- `[MODIFY]` `src/components/ai/MyAiChatView.css`

---

## Automated Verification Summary

| Check | Scope | Result |
|---|---|---|
| Backend Tests (`node --test`) | `tests/aiTaskBudget.test.js` (24/24), `tests/aiTimeGate.test.js` (6/6), `tests/mcpOAuthFlow.test.js` (3/3), `tests/mcpServerIntegration.test.js` (12/12) + suite summaries | **48/48 Passed** |
| Frontend Unit Tests (`node --test`) | `CIIS/src/hooks/taskAgentPureLogic.test.js` | **65/65 Passed** |
| Frontend Production Build | `node ./node_modules/vite/bin/vite.js build` | **Built cleanly (`2m 4s`)** |

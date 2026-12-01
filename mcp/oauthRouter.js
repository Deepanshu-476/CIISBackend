const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { protect } = require('../middleware/authMiddleware');
const User = require('../models/User');
const Company = require('../models/Company');
const McpOAuthClient = require('../models/McpOAuthClient');
const McpOAuthCode = require('../models/McpOAuthCode');
const McpOAuthToken = require('../models/McpOAuthToken');

const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const REFRESH_TOKEN_TTL_DAYS = 30;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CSRF_TTL_MS = 15 * 60 * 1000;

const DEFAULT_TRUSTED_REDIRECT_HOSTS = [
  'chatgpt.com',
  'chat.openai.com',
  'openai.com',
  'claude.ai',
  'localhost',
  '127.0.0.1',
];

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getPublicBaseUrl(req) {
  if (process.env.MCP_PUBLIC_BASE_URL) {
    return String(process.env.MCP_PUBLIC_BASE_URL).replace(/\/+$/, '');
  }
  const forwardedHost = req.headers['x-forwarded-host'];
  const rawHost = (forwardedHost || req.get('host') || '').split(',')[0].trim();
  const forwardedProto = req.headers['x-forwarded-proto'];
  let proto = (forwardedProto || req.protocol || 'https').split(',')[0].trim().toLowerCase();
  if (rawHost && !rawHost.startsWith('localhost') && !rawHost.startsWith('127.0.0.1') && proto === 'http') {
    proto = 'https';
  }
  if (rawHost) {
    return `${proto}://${rawHost}`;
  }
  return String(process.env.BASE_URL || 'https://backendcds.ciisnetwork.in').replace(/\/+$/, '');
}

function isTrustedRedirectUri(uriString) {
  try {
    const parsed = new URL(String(uriString || '').trim());
    const hostname = parsed.hostname.toLowerCase();
    const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1';

    if (parsed.protocol !== 'https:' && !(isLocalhost && parsed.protocol === 'http:')) {
      return false;
    }

    const extraHosts = String(process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    const allowedHosts = [...DEFAULT_TRUSTED_REDIRECT_HOSTS, ...extraHosts];

    return allowedHosts.some(
      (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`)
    );
  } catch {
    return false;
  }
}

function computeS256Challenge(verifier) {
  return crypto
    .createHash('sha256')
    .update(String(verifier || ''))
    .digest('base64url');
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getCsrfSecret() {
  return process.env.JWT_SECRET || 'ciis_mcp_oauth_fallback_secret';
}

function createCsrfToken(payload) {
  const data = Buffer.from(JSON.stringify({
    ...payload,
    exp: Date.now() + CSRF_TTL_MS,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', getCsrfSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyCsrfToken(token, expectedFields) {
  try {
    const [data, sig] = String(token || '').split('.');
    if (!data || !sig) return false;
    const expectedSig = crypto.createHmac('sha256', getCsrfSecret()).update(data).digest('base64url');
    if (!timingSafeEqualStr(sig, expectedSig)) return false;
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || parsed.exp < Date.now()) return false;
    return (
      parsed.client_id === expectedFields.client_id &&
      parsed.redirect_uri === expectedFields.redirect_uri &&
      parsed.code_challenge === expectedFields.code_challenge
    );
  } catch {
    return false;
  }
}

function renderAuthorizeHtml({
  actionUrl,
  clientName,
  clientId,
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod,
  scope,
  csrfToken,
  errorMessage = '',
  prefillEmail = '',
  prefillCompanyCode = '',
}) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Connect to CIIS Network MCP</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg, #f1f5f9 0%, #e0e7ff 100%); padding: 20px; color: #0f172a; }
    .card { width: 100%; max-width: 420px; background: #ffffff; border-radius: 16px; box-shadow: 0 20px 45px rgba(15, 23, 42, 0.12); padding: 28px; border: 1px solid #e2e8f0; }
    .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
    .badge { width: 38px; height: 38px; border-radius: 10px; background: linear-gradient(135deg, #2563eb, #4f46e5); color: #fff; font-weight: 700; display: flex; align-items: center; justify-content: center; font-size: 16px; }
    h1 { font-size: 19px; margin: 0; color: #0f172a; }
    .sub { font-size: 13px; color: #475569; margin: 6px 0 18px; line-height: 1.45; }
    .client-pill { display: inline-block; background: #eff6ff; color: #1d4ed8; font-weight: 600; font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid #bfdbfe; margin-bottom: 16px; }
    .error { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 10px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; color: #334155; margin-bottom: 6px; }
    input[type="email"], input[type="password"], input[type="text"] { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 10px; font-size: 14px; margin-bottom: 14px; outline: none; }
    input:focus { border-color: #2563eb; box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15); }
    .perms { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 12px; font-size: 12px; color: #475569; margin-bottom: 18px; line-height: 1.5; }
    button { width: 100%; padding: 11px 16px; background: linear-gradient(135deg, #2563eb, #4f46e5); color: #fff; border: none; border-radius: 10px; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { opacity: 0.95; }
    .footer { margin-top: 14px; text-align: center; font-size: 11px; color: #64748b; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="badge">CI</div>
      <div>
        <h1>CIIS Network Portal</h1>
      </div>
    </div>
    <div class="client-pill">App: ${escapeHtml(clientName)}</div>
    <p class="sub">Sign in with your CIIS employee account to connect ChatGPT / MCP with <strong>your own role permissions</strong>.</p>
    ${errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : ''}
    <form method="POST" action="${escapeHtml(actionUrl)}">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
      <input type="hidden" name="csrfToken" value="${escapeHtml(csrfToken)}" />

      <label for="email">Work Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="you@company.com" value="${escapeHtml(prefillEmail)}" />

      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autocomplete="current-password" placeholder="Enter your CIIS password" />

      <label for="companyCode">Company Code (optional)</label>
      <input id="companyCode" name="companyCode" type="text" placeholder="e.g. TECH334753" value="${escapeHtml(prefillCompanyCode)}" />

      <div class="perms">
        <strong>Permissions granted:</strong> Access only the CIIS tasks, projects, attendance, or reports permitted for your user role. You can revoke access anytime from the CIIS Portal.
      </div>

      <button type="submit">Authorize &amp; Connect</button>
    </form>
    <div class="footer">Secured via OAuth 2.1 + PKCE &bull; CIIS Network</div>
  </div>
</body>
</html>`;
}

function createOAuthHandlers(deps = {}) {
  const models = {
    User: deps.User || User,
    Company: deps.Company || Company,
    McpOAuthClient: deps.McpOAuthClient || McpOAuthClient,
    McpOAuthCode: deps.McpOAuthCode || McpOAuthCode,
    McpOAuthToken: deps.McpOAuthToken || McpOAuthToken,
  };

  function getProtectedResourceMetadata(req, res) {
    const baseUrl = getPublicBaseUrl(req);
    return res.status(200).json({
      resource: `${baseUrl}/api/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools'],
      resource_name: 'CIIS Network MCP Server',
    });
  }

  function getAuthorizationServerMetadata(req, res) {
    const baseUrl = getPublicBaseUrl(req);
    return res.status(200).json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/api/mcp/oauth/authorize`,
      token_endpoint: `${baseUrl}/api/mcp/oauth/token`,
      registration_endpoint: `${baseUrl}/api/mcp/oauth/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:tools'],
      service_documentation: `${baseUrl}/api/mcp/openapi.json`,
    });
  }

  const router = express.Router();

  // Dynamic Client Registration (RFC 7591)
  router.post('/register', async (req, res) => {
    try {
      const {
        client_name = 'ChatGPT MCP Client',
        redirect_uris,
        grant_types = ['authorization_code', 'refresh_token'],
        response_types = ['code'],
        token_endpoint_auth_method = 'none',
      } = req.body || {};

      if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
        return res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uris must be a non-empty array.',
        });
      }

      const invalidUri = redirect_uris.find((u) => !isTrustedRedirectUri(u));
      if (invalidUri) {
        return res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: `Untrusted or invalid redirect_uri: ${invalidUri}`,
        });
      }

      const authMethod = token_endpoint_auth_method === 'client_secret_post'
        ? 'client_secret_post'
        : 'none';

      const clientId = models.McpOAuthClient.generateClientId();
      let clientSecret = null;
      let clientSecretHash = null;

      if (authMethod === 'client_secret_post') {
        clientSecret = `ciis_sec_${crypto.randomBytes(24).toString('hex')}`;
        clientSecretHash = models.McpOAuthClient.hashSecret(clientSecret);
      }

      await models.McpOAuthClient.create({
        clientId,
        clientName: String(client_name || 'ChatGPT MCP Client').slice(0, 120),
        redirectUris: redirect_uris.map((u) => String(u).trim()),
        grantTypes: Array.isArray(grant_types) && grant_types.length > 0 ? grant_types : ['authorization_code', 'refresh_token'],
        responseTypes: Array.isArray(response_types) && response_types.length > 0 ? response_types : ['code'],
        tokenEndpointAuthMethod: authMethod,
        clientSecretHash,
        isActive: true,
      });

      const responsePayload = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: String(client_name || 'ChatGPT MCP Client').slice(0, 120),
        redirect_uris,
        grant_types: Array.isArray(grant_types) ? grant_types : ['authorization_code', 'refresh_token'],
        response_types: Array.isArray(response_types) ? response_types : ['code'],
        token_endpoint_auth_method: authMethod,
      };
      if (clientSecret) {
        responsePayload.client_secret = clientSecret;
        responsePayload.client_secret_expires_at = 0;
      }

      return res.status(201).json(responsePayload);
    } catch (error) {
      console.error('[MCP OAuth Register Error]', error);
      return res.status(500).json({
        error: 'server_error',
        error_description: 'Failed to register OAuth client',
      });
    }
  });

  // Authorization Endpoint (GET shows CIIS Login & Consent form)
  router.get('/authorize', async (req, res) => {
    try {
      res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
      const {
        client_id,
        redirect_uri,
        response_type = 'code',
        state = '',
        code_challenge,
        code_challenge_method = 'S256',
        scope = 'mcp:tools',
      } = req.query;

      if (!client_id || !redirect_uri) {
        return res.status(400).send('Missing required OAuth parameters: client_id and redirect_uri.');
      }
      if (response_type !== 'code') {
        return res.status(400).send('Unsupported response_type. Only "code" is supported.');
      }
      if (!code_challenge || code_challenge_method !== 'S256') {
        return res.status(400).send('PKCE code_challenge with S256 method is required.');
      }

      const client = await models.McpOAuthClient.findOne({ clientId: String(client_id), isActive: true }).lean();
      if (!client || !client.redirectUris.includes(String(redirect_uri))) {
        return res.status(400).send('Invalid OAuth client_id or unregistered redirect_uri.');
      }

      const csrfToken = createCsrfToken({
        client_id: String(client_id),
        redirect_uri: String(redirect_uri),
        code_challenge: String(code_challenge),
      });

      const baseUrl = getPublicBaseUrl(req);
      return res.status(200).type('html').send(renderAuthorizeHtml({
        actionUrl: `${baseUrl}/api/mcp/oauth/authorize`,
        clientName: client.clientName || 'ChatGPT MCP Client',
        clientId: String(client_id),
        redirectUri: String(redirect_uri),
        state: String(state || ''),
        codeChallenge: String(code_challenge),
        codeChallengeMethod: String(code_challenge_method),
        scope: String(scope || 'mcp:tools'),
        csrfToken,
      }));
    } catch (error) {
      console.error('[MCP OAuth Authorize GET Error]', error);
      return res.status(500).send('Failed to initialize OAuth authorization page.');
    }
  });

  // Authorization Endpoint (POST verifies CIIS employee credentials & issues auth code)
  router.post('/authorize', async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
    const {
      client_id,
      redirect_uri,
      state = '',
      code_challenge,
      code_challenge_method = 'S256',
      scope = 'mcp:tools',
      csrfToken,
      email = '',
      password = '',
      companyCode = '',
    } = req.body || {};

    const baseUrl = getPublicBaseUrl(req);
    const failWithForm = (statusCode, errorMessage, clientName = 'ChatGPT MCP Client') => {
      const freshCsrf = createCsrfToken({
        client_id: String(client_id || ''),
        redirect_uri: String(redirect_uri || ''),
        code_challenge: String(code_challenge || ''),
      });
      return res.status(statusCode).type('html').send(renderAuthorizeHtml({
        actionUrl: `${baseUrl}/api/mcp/oauth/authorize`,
        clientName,
        clientId: String(client_id || ''),
        redirectUri: String(redirect_uri || ''),
        state: String(state || ''),
        codeChallenge: String(code_challenge || ''),
        codeChallengeMethod: String(code_challenge_method || 'S256'),
        scope: String(scope || 'mcp:tools'),
        csrfToken: freshCsrf,
        errorMessage,
        prefillEmail: email,
        prefillCompanyCode: companyCode,
      }));
    };

    try {
      if (!client_id || !redirect_uri || !code_challenge || code_challenge_method !== 'S256') {
        return res.status(400).send('Invalid OAuth authorization request.');
      }

      const client = await models.McpOAuthClient.findOne({ clientId: String(client_id), isActive: true }).lean();
      if (!client || !client.redirectUris.includes(String(redirect_uri))) {
        return res.status(400).send('Invalid OAuth client_id or unregistered redirect_uri.');
      }

      if (!verifyCsrfToken(csrfToken, { client_id, redirect_uri, code_challenge })) {
        return failWithForm(403, 'Authorization session expired. Please submit again.', client.clientName);
      }

      const cleanEmail = String(email || '').toLowerCase().trim();
      if (!cleanEmail || !password) {
        return failWithForm(400, 'Please enter both email and password.', client.clientName);
      }

      const userQuery = { email: cleanEmail };
      const cleanComp = String(companyCode || '').trim().toUpperCase();

      const user = await models.User.findOne(userQuery)
        .select('+password +isActive +failedLoginAttempts +lockUntil')
        .lean();

      if (!user || !user.password) {
        return failWithForm(401, 'Invalid email or password.', client.clientName);
      }
      if (user.registrationStatus === 'pending' || user.registrationStatus === 'rejected') {
        return failWithForm(403, 'Your account registration is not approved yet.', client.clientName);
      }
      if (user.isActive === false) {
        return failWithForm(403, 'Your CIIS account is deactivated. Contact your admin.', client.clientName);
      }
      if (user.lockUntil && new Date(user.lockUntil).getTime() > Date.now()) {
        return failWithForm(429, 'Account temporarily locked due to failed attempts. Try again later.', client.clientName);
      }

      const passwordMatches = await bcrypt.compare(String(password), user.password);
      if (!passwordMatches) {
        const attempts = (user.failedLoginAttempts || 0) + 1;
        const updatePayload = { failedLoginAttempts: attempts };
        if (attempts >= 5) {
          updatePayload.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
        }
        await models.User.findByIdAndUpdate(user._id, { $set: updatePayload }).catch(() => {});
        return failWithForm(401, 'Invalid email or password.', client.clientName);
      }

      // Reset failed attempts on valid password
      if (user.failedLoginAttempts || user.lockUntil) {
        await models.User.findByIdAndUpdate(user._id, {
          $set: { failedLoginAttempts: 0, lockUntil: null },
        }).catch(() => {});
      }

      const companyDoc = user.company ? await models.Company.findById(user.company).lean() : null;
      const resolvedCompanyCode = String(user.companyCode || companyDoc?.companyCode || cleanComp || '').toUpperCase();

      if (cleanComp && resolvedCompanyCode && cleanComp !== resolvedCompanyCode) {
        return failWithForm(403, `Company code '${cleanComp}' does not match your account.`, client.clientName);
      }
      if (companyDoc && companyDoc.isActive === false) {
        return failWithForm(403, 'Your company account is deactivated.', client.clientName);
      }

      const role = String(user.companyRole || user.role || user.jobRole || '').toLowerCase();
      const isPrivileged = user.isSuperAdmin === true || user.isOwner === true || role.includes('owner') || role.includes('admin');
      if (!isPrivileged && user.aiConfig && user.aiConfig.enabled === false) {
        return failWithForm(403, 'Your company administrator has disabled AI / MCP access for your account.', client.clientName);
      }

      if (!user.company || !resolvedCompanyCode) {
        return failWithForm(403, 'User is not linked to an active company workspace.', client.clientName);
      }

      const { rawCode, codeHash } = models.McpOAuthCode.generateCode();
      await models.McpOAuthCode.create({
        codeHash,
        clientId: client.clientId,
        user: user._id,
        company: user.company,
        companyCode: resolvedCompanyCode,
        redirectUri: String(redirect_uri),
        codeChallenge: String(code_challenge),
        codeChallengeMethod: 'S256',
        scope: String(scope || 'mcp:tools'),
        expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
      });

      const redirectTarget = new URL(String(redirect_uri));
      redirectTarget.searchParams.set('code', rawCode);
      if (state) {
        redirectTarget.searchParams.set('state', String(state));
      }
      return res.redirect(302, redirectTarget.toString());
    } catch (error) {
      console.error('[MCP OAuth Authorize POST Error]', error);
      return failWithForm(500, 'Internal error during authorization. Please try again.');
    }
  });

  // Token Endpoint (Authorization Code + PKCE S256 & Refresh Token)
  router.post('/token', async (req, res) => {
    try {
      const {
        grant_type,
        code,
        redirect_uri,
        client_id,
        client_secret,
        code_verifier,
        refresh_token,
      } = req.body || {};

      if (grant_type === 'authorization_code') {
        if (!code || !code_verifier || !redirect_uri) {
          return res.status(400).json({
            error: 'invalid_request',
            error_description: 'Missing required fields: code, redirect_uri, code_verifier.',
          });
        }

        const codeHash = models.McpOAuthCode.hashCode(code);
        const codeDoc = await models.McpOAuthCode.findOneAndUpdate(
          { codeHash, usedAt: null },
          { $set: { usedAt: new Date() } },
          { new: true }
        ).lean();

        if (!codeDoc || new Date(codeDoc.expiresAt).getTime() <= Date.now()) {
          return res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Authorization code is invalid, used, or expired.',
          });
        }

        if (client_id && String(client_id) !== codeDoc.clientId) {
          return res.status(400).json({
            error: 'invalid_grant',
            error_description: 'client_id mismatch.',
          });
        }
        if (String(redirect_uri) !== codeDoc.redirectUri) {
          return res.status(400).json({
            error: 'invalid_grant',
            error_description: 'redirect_uri mismatch.',
          });
        }

        const client = await models.McpOAuthClient.findOne({ clientId: codeDoc.clientId, isActive: true }).lean();
        if (!client) {
          return res.status(401).json({ error: 'invalid_client', error_description: 'Unknown OAuth client.' });
        }

        if (client.tokenEndpointAuthMethod === 'client_secret_post') {
          if (!client_secret || models.McpOAuthClient.hashSecret(client_secret) !== client.clientSecretHash) {
            return res.status(401).json({ error: 'invalid_client', error_description: 'Invalid client_secret.' });
          }
        }

        const expectedChallenge = computeS256Challenge(code_verifier);
        if (!timingSafeEqualStr(expectedChallenge, codeDoc.codeChallenge)) {
          return res.status(400).json({
            error: 'invalid_grant',
            error_description: 'PKCE code_verifier verification failed.',
          });
        }

        const user = await models.User.findById(codeDoc.user).select('+isActive').lean();
        const company = await models.Company.findById(codeDoc.company).lean();
        if (!user || user.isActive === false || !company || company.isActive === false) {
          return res.status(403).json({
            error: 'access_denied',
            error_description: 'User or company account is inactive.',
          });
        }

        const pair = models.McpOAuthToken.generateTokenPair();
        const now = Date.now();
        await models.McpOAuthToken.create({
          accessTokenHash: pair.accessTokenHash,
          refreshTokenHash: pair.refreshTokenHash,
          accessPrefix: pair.accessPrefix,
          clientId: client.clientId,
          clientName: client.clientName || 'ChatGPT MCP Client',
          user: codeDoc.user,
          company: codeDoc.company,
          companyCode: codeDoc.companyCode,
          scope: codeDoc.scope || 'mcp:tools',
          accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000),
          refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
          isActive: true,
        });

        return res.status(200).json({
          access_token: pair.accessToken,
          token_type: 'Bearer',
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: pair.refreshToken,
          scope: codeDoc.scope || 'mcp:tools',
        });
      }

      if (grant_type === 'refresh_token') {
        if (!refresh_token) {
          return res.status(400).json({
            error: 'invalid_request',
            error_description: 'Missing refresh_token.',
          });
        }

        const refreshTokenHash = models.McpOAuthToken.hashToken(refresh_token);
        const existingToken = await models.McpOAuthToken.findOne({
          refreshTokenHash,
          isActive: true,
        });

        if (!existingToken || new Date(existingToken.refreshExpiresAt).getTime() <= Date.now()) {
          return res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Refresh token is invalid or expired.',
          });
        }

        if (client_id && String(client_id) !== existingToken.clientId) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch.' });
        }

        const user = await models.User.findById(existingToken.user).select('+isActive').lean();
        const company = await models.Company.findById(existingToken.company).lean();
        if (!user || user.isActive === false || !company || company.isActive === false) {
          existingToken.isActive = false;
          await existingToken.save();
          return res.status(403).json({
            error: 'access_denied',
            error_description: 'User or company account is inactive.',
          });
        }

        const pair = models.McpOAuthToken.generateTokenPair();
        const now = Date.now();
        existingToken.accessTokenHash = pair.accessTokenHash;
        existingToken.refreshTokenHash = pair.refreshTokenHash;
        existingToken.accessPrefix = pair.accessPrefix;
        existingToken.accessExpiresAt = new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000);
        existingToken.refreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
        existingToken.lastUsedAt = new Date(now);
        await existingToken.save();

        return res.status(200).json({
          access_token: pair.accessToken,
          token_type: 'Bearer',
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: pair.refreshToken,
          scope: existingToken.scope || 'mcp:tools',
        });
      }

      return res.status(400).json({
        error: 'unsupported_grant_type',
        error_description: 'Supported grant types: authorization_code, refresh_token.',
      });
    } catch (error) {
      console.error('[MCP OAuth Token Error]', error);
      return res.status(500).json({
        error: 'server_error',
        error_description: 'Failed to process token request.',
      });
    }
  });

  // List active connected ChatGPT / MCP OAuth sessions (user's own or company-wide for Admin/Owner)
  router.get('/sessions', protect, async (req, res) => {
    try {
      const companyCode = String(req.user?.companyCode || '').toUpperCase();
      const roleStr = String(req.user?.companyRole || req.user?.role || '').toLowerCase();
      const isOwnerOrAdmin = req.user?.isOwner === true ||
        req.user?.isSuperAdmin === true ||
        roleStr.includes('owner') ||
        roleStr.includes('admin');

      const query = { companyCode, isActive: true, refreshExpiresAt: { $gt: new Date() } };
      if (!isOwnerOrAdmin) {
        query.user = req.user._id;
      }

      const sessions = await models.McpOAuthToken.find(query)
        .populate('user', 'name email companyRole role')
        .sort({ lastUsedAt: -1, createdAt: -1 })
        .lean();

      return res.status(200).json({
        success: true,
        sessions: sessions.map((s) => ({
          id: s._id,
          clientName: s.clientName,
          accessPrefix: `${s.accessPrefix}...`,
          userId: s.user?._id || s.user,
          userName: s.user?.name || 'Unknown',
          userEmail: s.user?.email || 'Unknown',
          userRole: s.user?.companyRole || s.user?.role || 'employee',
          scope: s.scope,
          lastUsedAt: s.lastUsedAt,
          accessExpiresAt: s.accessExpiresAt,
          createdAt: s.createdAt,
        })),
      });
    } catch (error) {
      console.error('[MCP OAuth Sessions List Error]', error);
      return res.status(500).json({ success: false, message: 'Failed to load MCP OAuth sessions' });
    }
  });

  // Revoke a connected OAuth session immediately
  router.delete('/sessions/:id', protect, async (req, res) => {
    try {
      const companyCode = String(req.user?.companyCode || '').toUpperCase();
      const sessionDoc = await models.McpOAuthToken.findOne({ _id: req.params.id, companyCode });
      if (!sessionDoc) {
        return res.status(404).json({ success: false, message: 'Connected session not found' });
      }

      const roleStr = String(req.user?.companyRole || req.user?.role || '').toLowerCase();
      const isOwnerOrAdmin = req.user?.isOwner === true ||
        req.user?.isSuperAdmin === true ||
        roleStr.includes('owner') ||
        roleStr.includes('admin');

      if (!isOwnerOrAdmin && String(sessionDoc.user) !== String(req.user._id)) {
        return res.status(403).json({ success: false, message: 'You can only revoke your own connected sessions.' });
      }

      sessionDoc.isActive = false;
      await sessionDoc.save();

      return res.status(200).json({
        success: true,
        message: 'Connected session revoked successfully.',
      });
    } catch (error) {
      console.error('[MCP OAuth Session Revoke Error]', error);
      return res.status(500).json({ success: false, message: 'Failed to revoke session' });
    }
  });

  return {
    router,
    getProtectedResourceMetadata,
    getAuthorizationServerMetadata,
  };
}

const defaultHandlers = createOAuthHandlers();

module.exports = {
  createOAuthHandlers,
  oauthRouter: defaultHandlers.router,
  getProtectedResourceMetadata: defaultHandlers.getProtectedResourceMetadata,
  getAuthorizationServerMetadata: defaultHandlers.getAuthorizationServerMetadata,
  getPublicBaseUrl,
  isTrustedRedirectUri,
  computeS256Challenge,
};

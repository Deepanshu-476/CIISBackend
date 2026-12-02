const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const {
  createOAuthHandlers,
  isTrustedRedirectUri,
  computeS256Challenge,
} = require('../mcp/oauthRouter');
const { authenticateMcpKey } = require('../mcp/auth');
const sseRouter = require('../mcp/sseHandler');
const McpOAuthClient = require('../models/McpOAuthClient');
const McpOAuthCode = require('../models/McpOAuthCode');
const McpOAuthToken = require('../models/McpOAuthToken');

function createMockStores() {
  const clients = new Map();
  const codes = new Map();
  const tokens = new Map();
  const users = new Map();
  const companies = new Map();

  const makeFindOneResult = (doc) => ({
    select() { return this; },
    populate() { return this; },
    lean: async () => (doc ? { ...doc } : null),
    then(resolve, reject) {
      return Promise.resolve(doc).then(resolve, reject);
    },
  });

  const MockUser = {
    async create(doc) {
      users.set(String(doc._id), { ...doc });
      return doc;
    },
    findOne(query) {
      const found = [...users.values()].find((u) => !query.email || u.email === query.email) || null;
      return makeFindOneResult(found);
    },
    findById(id) {
      const found = users.get(String(id)) || null;
      return makeFindOneResult(found);
    },
    async findByIdAndUpdate(id, update) {
      const u = users.get(String(id));
      if (u && update?.$set) Object.assign(u, update.$set);
      return u || null;
    },
  };

  const MockCompany = {
    async create(doc) {
      companies.set(String(doc._id), { ...doc });
      return doc;
    },
    findById(id) {
      const found = companies.get(String(id)) || null;
      return makeFindOneResult(found);
    },
  };

  const MockClient = {
    generateClientId: McpOAuthClient.generateClientId,
    hashSecret: McpOAuthClient.hashSecret,
    async create(doc) {
      clients.set(doc.clientId, { ...doc });
      return doc;
    },
    findOne(query) {
      const c = clients.get(query.clientId);
      const match = c && (query.isActive === undefined || c.isActive === query.isActive) ? c : null;
      return makeFindOneResult(match);
    },
  };

  const MockCode = {
    generateCode: McpOAuthCode.generateCode,
    hashCode: McpOAuthCode.hashCode,
    async create(doc) {
      codes.set(doc.codeHash, { usedAt: null, ...doc });
      return doc;
    },
    findOneAndUpdate(filter, update) {
      const doc = codes.get(filter.codeHash);
      if (!doc || (filter.usedAt === null && doc.usedAt !== null)) {
        return makeFindOneResult(null);
      }
      if (update?.$set) Object.assign(doc, update.$set);
      return makeFindOneResult(doc);
    },
  };

  const MockToken = {
    generateTokenPair: McpOAuthToken.generateTokenPair.bind(McpOAuthToken),
    hashToken: McpOAuthToken.hashToken,
    async create(doc) {
      const record = {
        _id: `tok_${tokens.size + 1}`,
        ...doc,
        async save() {
          tokens.set(this._id, this);
          return this;
        },
      };
      tokens.set(record._id, record);
      return record;
    },
    findOne(query) {
      let found = null;
      for (const doc of tokens.values()) {
        if (query.accessTokenHash && doc.accessTokenHash !== query.accessTokenHash) continue;
        if (query.refreshTokenHash && doc.refreshTokenHash !== query.refreshTokenHash) continue;
        if (query.isActive !== undefined && doc.isActive !== query.isActive) continue;
        found = doc;
        break;
      }
      if (!found) {
        return makeFindOneResult(null);
      }
      const populated = {
        ...found,
        user: users.get(String(found.user)) || found.user,
        save: found.save,
      };
      return {
        populate() { return this; },
        lean: async () => ({ ...populated }),
        then(resolve, reject) {
          return Promise.resolve(found).then(resolve, reject);
        },
      };
    },
    updateOne() {
      return { exec: async () => ({}) };
    },
  };

  return { clients, codes, tokens, users, companies, MockUser, MockCompany, MockClient, MockCode, MockToken };
}

describe('ChatGPT MCP Multi-Employee OAuth 2.1 Flow', () => {
  it('1. Validates trusted ChatGPT/Claude/localhost redirect URIs and rejects untrusted origins', () => {
    assert.equal(isTrustedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect'), true);
    assert.equal(isTrustedRedirectUri('https://claude.ai/api/mcp/auth_callback'), true);
    assert.equal(isTrustedRedirectUri('http://localhost:6274/oauth/callback'), true);
    assert.equal(isTrustedRedirectUri('https://evil.example.com/steal'), false);
    assert.equal(isTrustedRedirectUri('http://chatgpt.com/insecure'), false);
  });

  it('2. Serves RFC 9728 / 8414 discovery metadata and emits WWW-Authenticate on 401', async () => {
    const stores = createMockStores();
    const { getProtectedResourceMetadata, getAuthorizationServerMetadata, router } = createOAuthHandlers({
      User: stores.MockUser,
      Company: stores.MockCompany,
      McpOAuthClient: stores.MockClient,
      McpOAuthCode: stores.MockCode,
      McpOAuthToken: stores.MockToken,
    });

    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.get('/.well-known/oauth-protected-resource', getProtectedResourceMetadata);
    app.get('/.well-known/oauth-authorization-server', getAuthorizationServerMetadata);
    app.use('/api/mcp/oauth', router);
    app.use('/api/mcp', sseRouter);

    const server = app.listen(0);
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const unauthRes = await fetch(`${baseUrl}/api/mcp`, { method: 'POST', body: '{}' });
      assert.equal(unauthRes.status, 401);
      const wwwAuth = unauthRes.headers.get('www-authenticate') || '';
      assert.match(wwwAuth, /resource_metadata="/i);

      const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
      assert.equal(prmRes.status, 200);
      const prm = await prmRes.json();
      assert.equal(prm.resource, `${baseUrl}/api/mcp`);
      assert.deepEqual(prm.authorization_servers, [baseUrl]);

      const asmRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      assert.equal(asmRes.status, 200);
      const asm = await asmRes.json();
      assert.equal(asm.authorization_endpoint, `${baseUrl}/api/mcp/oauth/authorize`);
      assert.equal(asm.token_endpoint, `${baseUrl}/api/mcp/oauth/token`);
      assert.equal(asm.registration_endpoint, `${baseUrl}/api/mcp/oauth/register`);
      assert.ok(asm.code_challenge_methods_supported.includes('S256'));
    } finally {
      server.close();
    }
  });

  it('3. Full PKCE S256 flow isolates Employee A vs Admin B on single permanent URL and supports revocation', async () => {
    const stores = createMockStores();
    await stores.MockCompany.create({ _id: 'comp-1', companyCode: 'TECH334753', isActive: true });

    const passHash = await bcrypt.hash('Pass@1234', 4);
    await stores.MockUser.create({
      _id: 'emp-a',
      name: 'Employee A',
      email: 'empa@techsoft.com',
      password: passHash,
      company: 'comp-1',
      companyCode: 'TECH334753',
      companyRole: 'employee',
      isActive: true,
    });
    await stores.MockUser.create({
      _id: 'admin-b',
      name: 'Admin B',
      email: 'adminb@techsoft.com',
      password: passHash,
      company: 'comp-1',
      companyCode: 'TECH334753',
      companyRole: 'admin',
      isActive: true,
    });
    await stores.MockUser.create({
      _id: 'emp-disabled',
      name: 'Disabled AI Emp',
      email: 'disabled@techsoft.com',
      password: passHash,
      company: 'comp-1',
      companyCode: 'TECH334753',
      companyRole: 'employee',
      isActive: true,
      aiConfig: { enabled: false },
    });

    const { router } = createOAuthHandlers({
      User: stores.MockUser,
      Company: stores.MockCompany,
      McpOAuthClient: stores.MockClient,
      McpOAuthCode: stores.MockCode,
      McpOAuthToken: stores.MockToken,
    });

    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/mcp/oauth', router);

    const server = app.listen(0);
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';

    try {
      // Dynamic Client Registration rejects bad redirect
      const badReg = await fetch(`${baseUrl}/api/mcp/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://attacker.example/cb'] }),
      });
      assert.equal(badReg.status, 400);

      // Register valid ChatGPT client
      const regRes = await fetch(`${baseUrl}/api/mcp/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [redirectUri] }),
      });
      assert.equal(regRes.status, 201);
      const { client_id } = await regRes.json();
      assert.ok(client_id.startsWith('ciis_mcp_'));

      // Helper to perform login + PKCE token exchange for a user
      async function loginAndGetTokens(email, password) {
        const verifier = crypto.randomBytes(32).toString('base64url');
        const challenge = computeS256Challenge(verifier);
        const state = 'st_123';

        const authPageRes = await fetch(
          `${baseUrl}/api/mcp/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=${state}&code_challenge=${challenge}&code_challenge_method=S256`
        );
        assert.equal(authPageRes.status, 200);
        const html = await authPageRes.text();
        const csrfMatch = html.match(/name="csrfToken" value="([^"]+)"/);
        assert.ok(csrfMatch, 'CSRF token embedded in consent form');

        const loginRes = await fetch(`${baseUrl}/api/mcp/oauth/authorize`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id,
            redirect_uri: redirectUri,
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            scope: 'mcp:tools',
            csrfToken: csrfMatch[1],
            email,
            password,
          }),
        });
        return { loginRes, verifier, challenge };
      }

      // Disabled AI employee is blocked
      const disabledAttempt = await loginAndGetTokens('disabled@techsoft.com', 'Pass@1234');
      assert.equal(disabledAttempt.loginRes.status, 403);

      // Wrong password rejected
      const wrongPassAttempt = await loginAndGetTokens('empa@techsoft.com', 'WrongPass');
      assert.equal(wrongPassAttempt.loginRes.status, 401);

      // Employee A succeeds & gets code redirect
      const empAttempt = await loginAndGetTokens('empa@techsoft.com', 'Pass@1234');
      assert.equal(empAttempt.loginRes.status, 302);
      const empRedirectLoc = new URL(empAttempt.loginRes.headers.get('location'));
      const empCode = empRedirectLoc.searchParams.get('code');
      assert.ok(empCode.startsWith('ciis_code_'));
      assert.equal(empRedirectLoc.searchParams.get('state'), 'st_123');

      // Wrong PKCE verifier fails
      const badVerifierRes = await fetch(`${baseUrl}/api/mcp/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: empCode,
          redirect_uri: redirectUri,
          client_id,
          code_verifier: 'wrong-verifier',
        }),
      });
      assert.equal(badVerifierRes.status, 400);

      // Auth code was single-use -> re-login cleanly to exchange valid verifier
      const empAttempt2 = await loginAndGetTokens('empa@techsoft.com', 'Pass@1234');
      const empCode2 = new URL(empAttempt2.loginRes.headers.get('location')).searchParams.get('code');

      const tokResA = await fetch(`${baseUrl}/api/mcp/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: empCode2,
          redirect_uri: redirectUri,
          client_id,
          code_verifier: empAttempt2.verifier,
        }),
      });
      assert.equal(tokResA.status, 200);
      const tokensA = await tokResA.json();
      assert.ok(tokensA.access_token.startsWith('ciis_oauth_'));
      assert.ok(tokensA.refresh_token.startsWith('ciis_rt_'));

      // Admin B logs in on exact same flow
      const adminAttempt = await loginAndGetTokens('adminb@techsoft.com', 'Pass@1234');
      const adminCode = new URL(adminAttempt.loginRes.headers.get('location')).searchParams.get('code');
      const tokResB = await fetch(`${baseUrl}/api/mcp/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: adminCode,
          redirect_uri: redirectUri,
          client_id,
          code_verifier: adminAttempt.verifier,
        }),
      });
      const tokensB = await tokResB.json();

      // Verify per-user RBAC isolation from OAuth Bearer tokens
      const ctxA = await authenticateMcpKey(`Bearer ${tokensA.access_token}`, {
        Company: stores.MockCompany,
        McpOAuthToken: stores.MockToken,
      });
      assert.equal(ctxA.userId, 'emp-a');
      assert.equal(ctxA.permissions.isAdmin, false);
      assert.equal(ctxA.permissions.canCreateClientPlans, false);

      const ctxB = await authenticateMcpKey(`Bearer ${tokensB.access_token}`, {
        Company: stores.MockCompany,
        McpOAuthToken: stores.MockToken,
      });
      assert.equal(ctxB.userId, 'admin-b');
      assert.equal(ctxB.permissions.isAdmin, true);
      assert.equal(ctxB.permissions.canCreateClientPlans, true);

      // Refresh token rotation invalidates old token & issues new pair
      const refreshRes = await fetch(`${baseUrl}/api/mcp/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokensA.refresh_token,
          client_id,
        }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshedA = await refreshRes.json();
      assert.notEqual(refreshedA.access_token, tokensA.access_token);

      await assert.rejects(
        () => authenticateMcpKey(`Bearer ${tokensA.access_token}`, {
          Company: stores.MockCompany,
          McpOAuthToken: stores.MockToken,
        }),
        /invalid, expired, or revoked/i
      );

      const ctxRefreshedA = await authenticateMcpKey(`Bearer ${refreshedA.access_token}`, {
        Company: stores.MockCompany,
        McpOAuthToken: stores.MockToken,
      });
      assert.equal(ctxRefreshedA.userId, 'emp-a');
    } finally {
      server.close();
    }
  });
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Types } = require('mongoose');
const AiChatSession = require('../models/AiChatSession');
const aiChatHistory = require('../controllers/aiChatHistoryController');

const id = () => new Types.ObjectId();

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

test('AI chat history routes are registered in routes/aiRoutes.js', () => {
  const routesSource = fs.readFileSync(path.join(__dirname, '../routes/aiRoutes.js'), 'utf8');
  assert.match(routesSource, /router\.get\(\s*['"]\/task-agent\/sessions['"]/);
  assert.match(routesSource, /router\.put\(\s*['"]\/task-agent\/sessions\/:sessionId['"]/);
  assert.match(routesSource, /router\.delete\(\s*['"]\/task-agent\/sessions\/:sessionId['"]/);
});

test('upsertSession, listSessions, and deleteSession persist and sync cross-platform AI chat history per user', async t => {
  const userId = id();
  const companyId = id();
  const user = { _id: userId, company: companyId };
  const store = new Map();

  t.mock.method(AiChatSession, 'findOneAndUpdate', (filter, update) => ({
    async lean() {
      const key = `${filter.user}:${filter.sessionId}`;
      const doc = {
        _id: id(),
        user: filter.user,
        sessionId: filter.sessionId,
        ...update.$set,
      };
      store.set(key, doc);
      return doc;
    },
  }));

  t.mock.method(AiChatSession, 'find', filter => ({
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    select() { return this; },
    async lean() {
      return [...store.values()]
        .filter(doc => String(doc.user) === String(filter.user))
        .sort((a, b) => b.timestamp - a.timestamp);
    },
  }));

  t.mock.method(AiChatSession, 'deleteMany', async () => ({ deletedCount: 0 }));
  t.mock.method(AiChatSession, 'deleteOne', async filter => {
    store.delete(`${filter.user}:${filter.sessionId}`);
    return { deletedCount: 1 };
  });

  // Upsert a Web session with nested non-JSON file/uri fields stripped
  const saveRes = mockRes();
  await aiChatHistory.upsertSession({
    user,
    params: { sessionId: 'session_web_1' },
    body: {
      title: 'Create task for tomorrow',
      timestamp: 1700000000000,
      messages: [
        { id: 'u1', role: 'user', text: 'Create task for tomorrow', uri: 'file:///tmp/secret.png' },
        { id: 'a1', role: 'assistant', text: 'Sure, tell me the assignee.' },
      ],
      result: { status: 'open', payload: { title: 'Test' } },
      draft: { title: 'Test' },
    },
  }, saveRes);

  assert.equal(saveRes.statusCode, 200);
  assert.equal(saveRes.body.success, true);
  assert.equal(saveRes.body.session.id, 'session_web_1');
  assert.equal(saveRes.body.session.messages[0].uri, undefined);
  assert.deepEqual(saveRes.body.session.payload, { title: 'Test' });

  // List returns the Web session for the same user (for App consumption)
  const listRes = mockRes();
  await aiChatHistory.listSessions({ user }, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.sessions.length, 1);
  assert.equal(listRes.body.sessions[0].id, 'session_web_1');
  assert.equal(listRes.body.sessions[0].status, 'open');

  // Empty / non-user sessions are rejected
  const invalidRes = mockRes();
  await aiChatHistory.upsertSession({
    user,
    params: { sessionId: 'session_empty' },
    body: { messages: [{ id: 'a0', role: 'assistant', text: 'Welcome' }] },
  }, invalidRes);
  assert.equal(invalidRes.statusCode, 400);

  // Delete removes the session
  const delRes = mockRes();
  await aiChatHistory.deleteSession({ user, params: { sessionId: 'session_web_1' } }, delRes);
  assert.equal(delRes.statusCode, 200);
  assert.equal(store.size, 0);
});

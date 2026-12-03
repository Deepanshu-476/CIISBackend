const test = require('node:test');
const assert = require('node:assert/strict');
const callStore = require('../HR-CDS/chat/socket/callStore');
const attachCallSocket = require('../HR-CDS/chat/socket/callSocket');

test('only the active socket of a joined participant can request another joined participant to mute', async t => {
  const room = { participants: {
    alice: { status: 'joined', socketId: 'alice-socket' },
    bob: { status: 'joined', socketId: 'bob-socket' },
    carol: { status: 'invited', socketId: 'carol-socket' },
  } };
  t.mock.method(callStore, 'get', async () => room);
  t.mock.method(callStore, 'withCallLock', async (_id, action) => action());
  const handlers = {};
  const sent = [];
  const socket = { id: 'alice-socket', userId: 'alice', user: { name: 'Alice' }, on: (event, handler) => { handlers[event] = handler; } };
  const io = { to: target => ({ emit: (event, payload) => sent.push({ target, event, payload }) }) };
  attachCallSocket(io, socket);
  const request = async userId => {
    let result;
    await handlers['call:mute-participant']({ callId: 'call-1', userId }, value => { result = value; });
    return result;
  };
  assert.equal((await request('bob')).success, true);
  assert.deepEqual(sent, [{ target: 'bob-socket', event: 'call:mute-requested', payload: { callId: 'call-1', byUserId: 'alice', byName: 'Alice' } }]);
  assert.equal((await request('alice')).success, false);
  assert.equal((await request('carol')).success, false);
  socket.id = 'alice-other-socket';
  assert.equal((await request('bob')).success, false);
  socket.id = 'alice-socket';
  room.participants.alice.status = 'left';
  assert.equal((await request('bob')).success, false);
  assert.equal(sent.length, 1);
});

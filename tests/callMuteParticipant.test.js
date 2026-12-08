const test = require('node:test');
const assert = require('node:assert/strict');
const callStore = require('../HR-CDS/chat/socket/callStore');
const attachCallSocket = require('../HR-CDS/chat/socket/callSocket');

test('only the active socket of a joined participant can request another joined participant to mute', async t => {
  const room = { callId: 'call-1', participants: {
    alice: { status: 'joined', socketId: 'alice-socket', user: { name: 'Alice' } },
    bob: { status: 'joined', socketId: 'bob-socket', user: { name: 'Bob' } },
    dave: { status: 'joined', socketId: 'dave-socket', user: { name: 'Dave' } },
    carol: { status: 'invited', socketId: 'carol-socket' },
  } };
  t.mock.method(callStore, 'get', async () => room);
  t.mock.method(callStore, 'save', async () => {});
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
  // Bob is asked to mute; everyone else (Alice and Dave, not Bob) is told who muted whom.
  assert.deepEqual(sent[0], { target: 'bob-socket', event: 'call:mute-requested', payload: { callId: 'call-1', byUserId: 'alice', byName: 'Alice' } });
  const notices = sent.filter(item => item.event === 'call:notice');
  assert.deepEqual(notices.map(item => item.target).sort(), ['alice-socket', 'dave-socket']);
  assert.equal(notices[0].payload.text, 'Alice muted Bob');
  assert.equal(room.participants.bob.mutedBy, 'alice');
  assert.equal(room.participants.bob.mutedByName, 'Alice');
  const sentAfterFirst = sent.length;

  // Already muted: nothing new is sent.
  room.participants.bob.muted = true;
  assert.equal((await request('bob')).alreadyMuted, true);
  room.participants.bob.muted = false;

  assert.equal((await request('alice')).success, false);
  assert.equal((await request('carol')).success, false);
  socket.id = 'alice-other-socket';
  assert.equal((await request('bob')).success, false);
  socket.id = 'alice-socket';
  room.participants.alice.status = 'left';
  assert.equal((await request('bob')).success, false);
  assert.equal(sent.length, sentAfterFirst);
});

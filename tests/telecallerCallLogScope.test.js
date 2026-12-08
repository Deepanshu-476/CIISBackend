const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const CallLog = require('../models/CallLog');
const controller = require('../controllers/telecallerController');

test('telecaller call logs always restrict the agent, including admin roles', async (t) => {
  const company = new mongoose.Types.ObjectId();
  const user = new mongoose.Types.ObjectId();
  let observed;
  const query = { populate() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] };
  t.mock.method(CallLog, 'find', (filter) => { observed = filter; return query; });
  for (const role of ['employee', 'admin', 'owner', 'superadmin']) {
    let response;
    let caught;
    await controller.callLogs({ telecallerCompany: company, user: { _id: user, role }, query: {} }, { json(value) { response = value; } }, error => { caught = error; });
    assert.ifError(caught);
    assert.deepEqual(response.items, []);
    assert.equal(String(observed.company), String(company));
    assert.equal(String(observed.agent), String(user), `${role} must be scoped to the signed-in user`);
  }
});

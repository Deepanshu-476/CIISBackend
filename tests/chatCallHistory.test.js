const assert = require("node:assert/strict");
const {test} = require("node:test");
const mongoose = require("mongoose");
const {MongoMemoryServer} = require("mongodb-memory-server");
const ChatCall = require("../HR-CDS/chat/models/ChatCall");
const User = require("../models/User");
const {getCallHistory, recordCallStarted, recordCallAnswered, recordCallFinished} = require("../HR-CDS/chat/utils/callHistory");

test("finalized chat calls have a shared, viewer-specific history even when the start write is late", async t => {
    const mongo = await MongoMemoryServer.create();
    t.after(async () => {
        await mongoose.disconnect();
        await mongo.stop();
    });
    await mongoose.connect(mongo.getUri());
    await ChatCall.init();
    const id = () => new mongoose.Types.ObjectId().toString();
    const companyId = id();
    const caller = id();
    const callee = id();
    const unrelatedUser = id();
    const now = Date.now();
    await User.collection.insertMany([
        {_id: new mongoose.Types.ObjectId(caller), name: "Caller"},
        {_id: new mongoose.Types.ObjectId(callee), name: "Receiver"},
    ]);
    const completed = {
        callId: "completed-call",
        hostUserId: caller,
        companyId,
        callType: "video",
        startedAt: now - 90000,
        answeredAt: now - 65000,
        answeredBy: [callee],
        finishedAt: now,
        participants: {[caller]: {status: "ended"}, [callee]: {status: "joined"}},
    };
    const notifications = [];
    const io = {to: target => ({emit: (event, payload) => notifications.push({target, event, payload})})};
    await recordCallFinished(completed, io);
    await recordCallStarted(completed);
    await recordCallAnswered(completed.callId, callee, new Date(now));
    assert.deepEqual(notifications, [caller, callee].map(userId => ({
        target: `user:${userId}`, event: "call:history-updated", payload: {callId: completed.callId},
    })));

    const rejected = {
        ...completed,
        callId: "declined-call",
        callType: "audio",
        startedAt: now + 1000,
        finishedAt: now + 2000,
        historyFinalized: false,
        answeredAt: null,
        answeredBy: [],
        participants: {[caller]: {status: "joined"}, [callee]: {status: "rejected"}},
    };
    await recordCallStarted(rejected);
    await recordCallFinished(rejected, io);
    await recordCallStarted({...rejected, callId: "still-ringing"});

    const outgoing = await getCallHistory({userId: caller, companyId});
    const incoming = await getCallHistory({userId: callee, companyId});
    assert.deepEqual(outgoing.map(call => call.callId), ["declined-call", "completed-call"]);
    assert.deepEqual(incoming.map(call => call.callId), outgoing.map(call => call.callId));
    assert.deepEqual(outgoing.map(({title, label, durationLabel}) => ({title, label, durationLabel})), [
        {title: "Receiver", label: "Declined voice call", durationLabel: ""},
        {title: "Receiver", label: "Outgoing video call", durationLabel: "01:05"},
    ]);
    assert.equal(incoming[1].title, "Caller");
    assert.equal(incoming[1].label, "Incoming video call");
    assert.equal(incoming[1].durationLabel, "01:05");
    assert.equal(incoming[1].status, "completed");
    assert.deepEqual(await getCallHistory({userId: unrelatedUser, companyId}), []);
    assert.deepEqual(await getCallHistory({userId: caller, companyId: id()}), []);
});

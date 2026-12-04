const mongoose = require("mongoose");
const ChatCall = require("../models/ChatCall");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");

const USER_FIELDS = "name email profileImage avatar image photo";

// Accepts an id string, an ObjectId, or a populated document (req.user.company is populated).
const toObjectId = value => {
    const raw = value && typeof value === "object" && value._id ? value._id : value;
    const id = raw ? String(raw) : "";
    return /^[a-f0-9]{24}$/i.test(id) ? new mongoose.Types.ObjectId(id) : null;
};

// History is best-effort: a database hiccup must never break the live call.
const safely = (label, task) => Promise.resolve().then(task).catch(error => {
    console.error(`Call history ${label} failed:`, error?.message || error);
});

const getParticipantKeys = participants => {
    if (!participants) return [];
    if (typeof participants.keys === "function") return Array.from(participants.keys());
    return Object.keys(participants);
};

const getParticipantEntries = participants => {
    if (!participants) return [];
    if (typeof participants.entries === "function") return Array.from(participants.entries());
    return Object.entries(participants);
};

const getCallFields = room => ({
    companyId: toObjectId(room.companyId),
    conversationId: toObjectId(room.conversationId),
    caller: room.hostUserId,
    callType: room.callType,
    isGroupCall: Boolean(room.isGroupCall),
    createTask: Boolean(room.createTask),
    title: room.title || "",
    startedAt: new Date(room.startedAt || Date.now()),
});

const recordCallStarted = room => safely("start", () => ChatCall.updateOne(
    {callId: room.callId},
    {$setOnInsert: {
        ...getCallFields(room),
        participants: getParticipantKeys(room.participants).filter(id => id !== room.hostUserId),
    }},
    {upsert: true}
));

const recordParticipantsAdded = (callId, userIds) => safely("add participants", () => ChatCall.updateOne(
    {callId, endedAt: null},
    {$addToSet: {participants: {$each: userIds}}, $set: {isGroupCall: true}}
));

const recordCallAnswered = (callId, userId, answeredAt) => safely("answer", () => ChatCall.updateOne(
    {callId, endedAt: null},
    {
        $addToSet: {answeredBy: userId},
        $set: {status: "ongoing"},
        $min: {answeredAt},
    }
));

const getFinalStatus = room => {
    if (room.answeredAt) return "completed";
    const invitees = getParticipantEntries(room.participants).filter(([id]) => id !== room.hostUserId);
    if (invitees.length && invitees.every(([, participant]) => participant.status === "rejected")) return "rejected";
    return "missed";
};

const postCallMessage = async (room, status, durationSeconds, io) => {
    const conversationId = toObjectId(room.conversationId);
    if (!conversationId) return;
    const conversation = await Conversation.findById(conversationId).select("companyId members isGroup groupId");
    if (!conversation) return;

    const message = await Message.create({
        companyId: conversation.companyId,
        conversationId,
        sender: room.hostUserId,
        messageType: "system",
        systemEvent: {type: "call", actor: room.hostUserId, mode: room.callType},
        call: {callId: room.callId, callType: room.callType, status, durationSeconds, caller: room.hostUserId},
        // A call entry is a log line, not a new message, so it must not raise unread badges.
        seenBy: conversation.members,
    });

    conversation.updatedAt = message.createdAt || new Date();
    await conversation.save();

    const populated = await Message.findById(message._id)
        .populate("sender", USER_FIELDS)
        .populate("systemEvent.actor", USER_FIELDS);

    if (!io) return;
    conversation.members.forEach(memberId => {
        const room = `user:${memberId}`;
        io.to(room).emit("chat:receive-message", populated);
        io.to(room).emit("chat:conversation-updated", {
            conversationId: conversation._id,
            lastMessage: populated,
            updatedAt: conversation.updatedAt,
            isGroup: conversation.isGroup,
            groupId: conversation.groupId,
        });
    });
};

const recordCallFinished = (room, io = global.io) => {
    if (!room || room.historyFinalized) return Promise.resolve();
    room.historyFinalized = true;
    const endedAt = new Date(room.finishedAt || Date.now());
    const status = getFinalStatus(room);
    const durationSeconds = room.answeredAt
        ? Math.max(0, Math.round((endedAt.getTime() - room.answeredAt) / 1000))
        : 0;

    return safely("finish", async () => {
        const participantIds = getParticipantKeys(room.participants);
        await ChatCall.updateOne(
            {callId: room.callId},
            {
                $set: {
                    ...getCallFields(room), status, endedAt, durationSeconds,
                    answeredAt: room.answeredAt ? new Date(room.answeredAt) : null,
                },
                $addToSet: {
                    participants: {$each: participantIds.filter(id => id !== room.hostUserId)},
                    answeredBy: {$each: room.answeredBy || []},
                },
            },
            {upsert: true}
        );
        for (const participantId of participantIds) {
            io?.to(`user:${participantId}`).emit("call:history-updated", {callId: room.callId});
        }
        await postCallMessage(room, status, durationSeconds, io);
    });
};

const formatDuration = seconds => {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const parts = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
    return (parts[0] ? parts : parts.slice(1)).map(value => String(value).padStart(2, "0")).join(":");
};

const presentCallHistory = (call, userId) => {
    const outgoing = String(call.caller?._id || call.caller) === String(userId);
    const peerUser = call.isGroupCall ? null : (outgoing ? call.participants?.[0] : call.caller);
    const answered = outgoing ? call.status === "completed" : (call.answeredBy || []).some(id => String(id) === String(userId));
    const viewerStatus = answered ? "completed" : call.status === "rejected" ? "declined" : "missed";
    const direction = outgoing ? "outgoing" : "incoming";
    const type = call.callType === "video" ? "video" : "voice";
    let label;
    if (viewerStatus === "completed") label = `${outgoing ? "Outgoing" : "Incoming"} ${type} call`;
    else if (viewerStatus === "declined") label = `Declined ${type} call`;
    else label = outgoing ? `${type === "video" ? "Video" : "Voice"} call not answered` : `Missed ${type} call`;

    return {
        ...call,
        title: call.isGroupCall ? (call.title || "Group call") : (peerUser?.name || peerUser?.email || "Unknown user"),
        peerUser: peerUser || null,
        peerUserId: peerUser?._id ? String(peerUser._id) : "",
        direction,
        viewerStatus,
        label,
        participantCount: 1 + (call.participants?.length || 0),
        durationLabel: answered ? formatDuration(call.durationSeconds) : "",
    };
};

const getCallHistory = async ({userId, companyId, limit = 50, before}) => {
    const userObjectId = toObjectId(userId);
    if (!userObjectId) return [];
    const query = {
        $or: [{caller: userObjectId}, {participants: userObjectId}],
        status: {$in: ["completed", "missed", "rejected"]},
    };
    const companyObjectId = toObjectId(companyId);
    if (companyObjectId) query.companyId = companyObjectId;
    if (before && !Number.isNaN(new Date(before).getTime())) query.startedAt = {$lt: new Date(before)};

    const calls = await ChatCall.find(query)
        .sort({startedAt: -1, _id: -1})
        .limit(Math.min(Math.max(Number(limit) || 50, 1), 100))
        .populate("caller", USER_FIELDS)
        .populate("participants", USER_FIELDS)
        .lean();
    return calls.map(call => presentCallHistory(call, userObjectId));
};

module.exports = {
    recordCallStarted,
    recordParticipantsAdded,
    recordCallAnswered,
    recordCallFinished,
    getCallHistory,
};

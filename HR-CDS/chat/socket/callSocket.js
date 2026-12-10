const User = require("../../../models/User");
const {sendPushToUsers} = require("../../utils/firebasePushService");
const callHistory = require("../utils/callHistory");
const callTaskService = require("../utils/callTaskService");
const callPushAvatar = require("../utils/callPushAvatar");
const { isUserOnline } = require("../../socket/presence");
const callStore = require("./callStore");
const meetingService = require("../../utils/meetingService");
const Conversation = require("../models/Conversation");
const ringTimers = new Map();
const socketDisconnectTimers = new Map();
const CALL_RING_TIMEOUT_MS = Number(process.env.CALL_RING_TIMEOUT_MS) || 45 * 1000;
const CALL_DISCONNECT_GRACE_MS = 15 * 1000;
const clearLocalRingTimer = (callId) => {
    const key = String(callId);
    const timer = ringTimers.get(key);
    if (timer) {
        clearTimeout(timer);
        ringTimers.delete(key);
    }
};
const getPublicUser = (user) => {
    if (!user) return null;
    const rawId = user._id || user.id;
    const name = user.name || user.fullName ||
        (user.firstName ? `${user.firstName} ${user.lastName || ''}`.trim() : "") ||
        user.email || "User";
    const avatar = user.avatar || user.profileImage || user.image || "";
    return {
        _id: rawId?.toString(),
        id: rawId?.toString(),
        name,
        email: user.email,
        avatar,
        profileImage: avatar,
    };
};
const normalizeCallerUser = async (socket, data = {}) => {
    const socketUser = getPublicUser(socket.user) || {};
    const clientUser = data.callerUser && typeof data.callerUser === "object"
        ? getPublicUser(data.callerUser) || {}
        : {};
    const finalId = socket.userId || clientUser._id || clientUser.id || "";
    const finalName = (clientUser.name && clientUser.name !== "User")
        ? clientUser.name
        : (socketUser.name && socketUser.name !== "User" ? socketUser.name : (clientUser.name || socketUser.name || "User"));
    const avatar = clientUser.avatar || clientUser.profileImage || socketUser.avatar || socketUser.profileImage || "";
    // Large legacy data URIs cannot be passed in Android activity intents.
    const finalAvatar = avatar.length > 200000 ? await callPushAvatar(avatar) : avatar;
    return {
        ...socketUser,
        ...clientUser,
        _id: finalId,
        id: finalId,
        name: finalName,
        avatar: finalAvatar,
        profileImage: finalAvatar,
    };
};
const emitToUser = (io, userId, eventName, payload) => {
    if (!userId) return;
    io.to(`user:${userId}`).emit(eventName, payload);
};
const emitToParticipant = (io, room, userId, event, payload) => {
    if (!userId) return;
    const p = room?.participants?.[userId];
    if (p?.socketId) {
        io.to(p.socketId).emit(event, payload); // works across servers with the adapter
    } else {
        io.to(`user:${userId}`).emit(event, payload); // before accept / old clients
    }
};
const getUserId = (value) => {
    if (!value) return "";
    if (typeof value !== "object") return value.toString();
    const rawId = value._id || value.id || value.userId || value.user?._id || value.user?.id;
    if (!rawId) return "";
    return typeof rawId === "object" ? getUserId(rawId) : rawId.toString();
};
// A signed-in device can be woken by push even when it has no live socket.
const isUserAvailableForCall = async (_io, userId, companyId) => {
    if (!getUserId(userId) || !companyId) return false;
    try {
        return Boolean(await User.findOne({
            _id: getUserId(userId), company: companyId, isActive: {$ne: false},
        }).select("_id").lean());
    } catch (_) { return false; }
};
const incomingPayload = (room, userId) => ({
    callId: room.callId,
    conversationId: room.conversationId,
    fromUserId: room.hostUserId,
    fromUser: room.participants?.[room.hostUserId]?.user,
    participantIds: Object.keys(room.participants || {}),
    title: room.title,
    isGroupCall: room.isGroupCall,
    callType: room.callType,
    expiresAt: room.participants?.[userId]?.expiresAt || room.expiresAt,
    answeredAt: room.answeredAt || null,
});
// FCM data payloads are limited to 4KB on Android. A base64 profile photo in fromUser made every
// call:incoming push fail with messaging/invalid-argument, so a backgrounded phone never rang.
const pushSafeUser = (user = {}) => {
    const avatar = typeof user.avatar === "string" && !user.avatar.startsWith("data:") && user.avatar.length <= 500
        ? user.avatar
        : "";
    return { _id: user._id, id: user.id || user._id, name: user.name, avatar, profileImage: avatar };
};
const sendIncomingCallPush = async (user, options) => {
    const fromUser = { _id: user._id, id: user.id || user._id, name: user.name, avatar: await callPushAvatar(user.avatar) };
    return sendPushToUsers({...options, data: {...options.data, fromUser}});
};
const clearCallPush = (userIds, callId) => {
    if (!userIds || !userIds.length) return;
    sendPushToUsers({userIds, data: {type: "call:cancelled", callId}}).catch(() => {});
};
const getParticipantIds = (data = {}) => {
    const ids = Array.isArray(data.participantIds) ? data.participantIds : [data.toUserId];
    return [...new Set(ids.map(getUserId).filter(Boolean))];
};
const emitCallUnavailable = (socket, payload = {}, reason = "User is not available for call") => {
    socket.emit("call:unavailable", {
        callId: payload.callId,
        toUserId: payload.toUserId,
        reason,
    });
};
const emitToJoinedParticipants = (io, room, eventName, payload, exceptUserId) => {
    if (!room || !room.participants) return;
    Object.entries(room.participants).forEach(([userId, participant]) => {
        if (userId === exceptUserId || participant.status !== "joined") return;
        emitToParticipant(io, room, userId, eventName, payload);
    });
};
const emitToCallParticipants = (io, room, eventName, payload, exceptUserId) => {
    if (!room || !room.participants) return;
    if (["call:ended", "call:missed"].includes(eventName)) {
        clearCallPush(Object.keys(room.participants).filter(id => id !== exceptUserId), room.callId);
    }
    Object.entries(room.participants).forEach(([userId, participant]) => {
        if (userId === exceptUserId || !["joined", "invited"].includes(participant.status)) return;
        emitToParticipant(io, room, userId, eventName, payload);
    });
};
const getIo = (ioInstance) => ioInstance || (typeof io !== "undefined" ? io : (global.io || null));
// People who left, missed or declined a group call that is still going on can join it again
// (WhatsApp-style "join" in the chat). Removed people cannot.
const REJOINABLE_STATUSES = new Set(["ended", "missed", "rejected", "declined", "left", "busy"]);
const joinedCountOf = room => Object.values(room?.participants || {}).filter(p => p.status === "joined").length;
const isJoinableGroupCall = room => room?.isGroupCall && !room.finishedAt && joinedCountOf(room) > 0;
const ongoingCallInfo = room => ({
    active: true,
    callId: room.callId,
    callType: room.callType,
    title: room.title,
    isGroupCall: Boolean(room.isGroupCall),
    startedAt: room.startedAt,
    answeredAt: room.answeredAt,
    participantsCount: joinedCountOf(room),
    conversationId: room.conversationId,
});
const rejoinInfo = room => ({
    ...ongoingCallInfo(room),
    participantNames: Object.values(room.participants || {})
        .filter(p => p.status === "joined")
        .map(p => p.user?.name)
        .filter(Boolean)
        .slice(0, 3),
});
const broadcastOngoingGroupCall = (io, room) => {
    if (!room.conversationId || !isJoinableGroupCall(room)) return;
    io.to(`conversation:${room.conversationId}`).emit("call:ongoing-status", ongoingCallInfo(room));
};

const closeCallRoom = async (callId, ioInstance = null) => {
    const room = await callStore.get(callId);
    if (!room) return;
    clearLocalRingTimer(callId);
    const socketIo = getIo(ioInstance);
    if (room.createTask) {
        await callTaskService.finalizeCallTasks({ io: socketIo, room, endedAt: new Date() });
    }
    if (!room.finishedAt) {
        room.finishedAt = Date.now();
        // Meetings keep their own attendance (MeetingSession) instead of a chat call log.
        if (room.meetingId) meetingService.hooks.closed({ io: socketIo, room, at: new Date() });
        else callHistory.recordCallFinished(room, socketIo);
    }
    await callStore.remove(callId, Object.keys(room.participants || {}));
    Object.keys(room.participants || {}).forEach(userId => {
        socketIo?.to(`user:${userId}`).emit("call:rejoin-closed", { callId: room.callId });
    });
    if (room.conversationId) {
        socketIo?.to(`conversation:${room.conversationId}`).emit("call:ongoing-status", {
            conversationId: room.conversationId,
            active: false,
            callId: room.callId,
        });
    }
};
const maybeCloseRoom = async (callId, ioInstance = null) => {
    const room = await callStore.get(callId);
    if (!room) return;
    const hasActiveParticipant = Object.values(room.participants || {}).some(
        participant => participant.status === "joined" || participant.status === "invited"
    );
    if (!hasActiveParticipant) {
        await closeCallRoom(callId, ioInstance);
    }
};
// ---- Group call roster -------------------------------------------------------------------
// Everyone in the call sees who was added (and by whom), who is ringing, who joined, who did not
// answer, who left, and who was removed (and by whom).
const invitedTimers = new Map();
const rosterOf = (room) => Object.entries(room?.participants || {}).map(([userId, participant]) => ({
    userId,
    status: participant.status,
    muted: participant.status === "joined" ? participant.muted : undefined,
    // Who muted this person (only while they stay muted; cleared once they unmute themselves).
    mutedBy: participant.status === "joined" && participant.muted ? (participant.mutedBy || null) : null,
    mutedByName: participant.status === "joined" && participant.muted ? (participant.mutedByName || "") : "",
    cameraOff: participant.status === "joined" ? participant.cameraOff : undefined,
    user: participant.user || participant.invitedUser || { _id: userId, name: "Participant" },
    addedBy: participant.addedBy || null,
    addedByName: participant.addedByName || "",
    removedBy: participant.removedBy || null,
    removedByName: participant.removedByName || "",
    expiresAt: participant.status === "invited" ? (participant.expiresAt || room.expiresAt) : null,
}));
const broadcastRoster = (io, room) => {
    if (!room?.callId) return;
    emitToJoinedParticipants(io, room, "call:roster", {
        callId: room.callId,
        hostUserId: room.hostUserId,
        participants: rosterOf(room),
        screenShareUserId: room.screenShareUserId ? String(room.screenShareUserId) : null,
        screenStreamId: room.screenStreamId || null,
    });
};
// Google-Meet-style screen share: one person's screen is the stage, the cameras shrink. The room
// remembers who that is so people who join (or reconnect) mid-share see the same stage.
const clearScreenShare = (room, userId) => {
    if (!room || !room.screenShareUserId) return false;
    if (String(room.screenShareUserId) !== String(userId)) return false;
    room.screenShareUserId = null;
    room.screenStreamId = null;
    return true;
};
const broadcastScreenShare = (io, room, userId, sharing) => {
    if (!room?.callId) return;
    emitToJoinedParticipants(io, room, "call:screen-share", {
        callId: room.callId,
        userId: String(userId),
        sharing: Boolean(sharing),
        screenShareUserId: room.screenShareUserId ? String(room.screenShareUserId) : null,
        // Meetings send the screen as its own stream next to the camera; this tells them apart.
        screenStreamId: room.screenStreamId || null,
    }, null);
};
const emitCallNotice = (io, room, notice) => {
    if (!room?.callId) return;
    emitToJoinedParticipants(io, room, "call:notice", { callId: room.callId, at: Date.now(), ...notice });
};
const nameOf = (room, userId) => {
    const participant = room?.participants?.[userId];
    return participant?.user?.name || participant?.invitedUser?.name || "Someone";
};
// Names for people who are only ringing, so the roster can show them before they join.
const lookupInvitedUsers = async (ids) => {
    if (!ids.length) return {};
    try {
        const users = await User.find({ _id: { $in: ids } }).select("name email avatar profileImage image").lean();
        return users.reduce((acc, user) => {
            acc[String(user._id)] = pushSafeUser(getPublicUser(user) || {});
            return acc;
        }, {});
    } catch (_) { return {}; }
};
// When one invitee's ringing runs out, mark only them as "missed" (the call itself goes on).
const scheduleInviteTimeout = (io, callId, userId, expiresAt) => {
    const key = `${callId}:${userId}`;
    clearTimeout(invitedTimers.get(key));
    const delay = Math.max(1000, Number(expiresAt || 0) - Date.now() + 500);
    invitedTimers.set(key, setTimeout(async () => {
        invitedTimers.delete(key);
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const participant = room?.participants?.[userId];
            if (!room || participant?.status !== "invited") return;
            await callStore.releaseAnswer(callId, userId);
            room.participants[userId] = { ...participant, status: "missed" };
            await callStore.save(room);
            clearCallPush([userId], callId);
            io.to(`user:${userId}`).emit("call:missed", { callId, fromUserId: room.hostUserId, reason: "No answer" });
            broadcastRoster(io, room);
            emitCallNotice(io, room, { type: "missed", targetUserId: userId, text: `${nameOf(room, userId)} didn't answer` });
            await maybeCloseRoom(callId, io);
        });
    }, delay));
};
// A participant can stay "invited" or "joined" after the person is gone: the ring timer and the
// disconnect grace timer live in one server's memory, so a restart (or another backend that
// shares the Redis call store) leaves the status behind. Such people must be addable again.
const isStaleParticipant = async (io, participant) => {
    if (participant?.status === "invited") {
        const expiresAt = Number(participant.expiresAt || 0);
        return expiresAt > 0 && expiresAt < Date.now();
    }
    if (participant?.status === "joined") {
        if (!participant.socketId) return false;
        try {
            const sockets = await io.in(participant.socketId).fetchSockets(); // all servers
            return sockets.length === 0;
        } catch (_) {
            return false;
        }
    }
    return false;
};
const callSocket = (io, socket) => {
    const reconnectTimer = socketDisconnectTimers.get(socket.id);
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        socketDisconnectTimers.delete(socket.id);
    }
    socket.on("call:check-availability", async (data = {}, callback) => {
        const participantIds = getParticipantIds(data).filter(userId => userId !== socket.userId);
        const availabilityChecks = await Promise.all(
            participantIds.map(async id => ({
                id,
                available: await isUserAvailableForCall(io, id, socket.companyId),
            }))
        );
        const availableIds = availabilityChecks.filter(item => item.available).map(item => item.id);
        const unavailableIds = participantIds.filter(id => !availableIds.includes(id));
        const available = availableIds.length > 0;
        if (typeof callback === "function") {
            callback({
                success: available,
                available,
                availableIds,
                unavailableIds,
                reason: available ? "" : "Call recipient is unavailable",
            });
        }
    });
    socket.on("call:invite", async (data = {}) => {
        const participantIds = getParticipantIds(data).filter(userId => userId !== socket.userId);
        const callType = data.callType === "video" ? "video" : "audio";
        if (participantIds.length === 0) {
            emitCallUnavailable(socket, data, "Invalid call receiver");
            return;
        }
        const availabilityChecks = await Promise.all(
            participantIds.map(async id => ({
                id,
                available: await isUserAvailableForCall(io, id, socket.companyId),
            }))
        );
        const targetParticipantIds = availabilityChecks.filter(item => item.available).map(item => item.id);
        if (targetParticipantIds.length === 0) {
            emitCallUnavailable(socket, data, "Call recipient is unavailable");
            return;
        }
        const callId = data.callId?.toString();
        if (!callId) {
            emitCallUnavailable(socket, data, "Invalid or duplicate call");
            return;
        }
        await callStore.withCallLock(callId, async () => {
            const existingRoom = await callStore.get(callId);
            if (existingRoom) {
                emitCallUnavailable(socket, data, "Invalid or duplicate call");
                return;
            }
            const callerUser = await normalizeCallerUser(socket, data);
            const isGroupCall = Boolean(data.isGroupCall || participantIds.length > 1);
            const callTitle = isGroupCall
                ? (data.groupTitle || data.title || "Channel call")
                : (callerUser.name || "User");
            const room = {
                callId,
                callType,
                companyId: socket.companyId,
                conversationId: data.conversationId,
                startedAt: Date.now(),
                answeredAt: null,
                expiresAt: Date.now() + CALL_RING_TIMEOUT_MS,
                hostUserId: socket.userId,
                title: callTitle,
                isGroupCall,
                createTask: Boolean(data.createTask),
                taskIdsByUser: {},
                taskJoinTimes: {},
                taskFinalizedUsers: {},
                taskPeerNames: {},
                participants: {},
            };
            // Host gets their current socketId
            room.participants[socket.userId] = {
                status: "joined",
                user: callerUser,
                socketId: socket.id,
            };
            // Invited participants have socketId = null until they accept
            const invitedUsers = await lookupInvitedUsers(targetParticipantIds);
            targetParticipantIds.forEach(userId => {
                room.participants[userId] = {
                    status: "invited",
                    expiresAt: room.expiresAt,
                    user: null,
                    invitedUser: invitedUsers[userId] || null,
                    addedBy: socket.userId,
                    addedByName: callerUser.name || "",
                    socketId: null,
                };
            });
            await callStore.save(room);
            broadcastOngoingGroupCall(io, room);
            if (isGroupCall) {
                targetParticipantIds.forEach(userId => scheduleInviteTimeout(io, callId, userId, room.expiresAt));
            }
            broadcastRoster(io, room);
            callHistory.recordCallStarted(room);
            // Ring timeout stored in server local ringTimers
            const ringTimer = setTimeout(async () => {
                ringTimers.delete(callId);
                const latestRoom = await callStore.get(callId);
                if (!latestRoom) return;
                const hasAcceptedParticipant = Object.entries(latestRoom.participants || {})
                    .some(([userId, participant]) => userId !== latestRoom.hostUserId && participant.status === "joined");
                if (hasAcceptedParticipant) return;
                emitToCallParticipants(io, latestRoom, "call:missed", {
                    callId,
                    fromUserId: latestRoom.hostUserId,
                    reason: "No answer",
                });
                await closeCallRoom(callId, io);
            }, CALL_RING_TIMEOUT_MS);
            ringTimers.set(callId, ringTimer);
            // Every device of the invited user gets call:incoming
            targetParticipantIds.forEach(userId => {
                io.to(`user:${userId}`).emit("call:incoming", {
                    callId,
                    fromUserId: socket.userId,
                    fromUser: callerUser,
                    callerUser,
                    participantIds: [socket.userId, ...targetParticipantIds],
                    title: callTitle,
                    isGroupCall,
                    callType,
                    conversationId: room.conversationId,
                    expiresAt: room.expiresAt,
                });
            });
            // Trigger push notifications to wake devices if in background/locked
            sendIncomingCallPush(callerUser, {
                userIds: targetParticipantIds,
                title: `Incoming ${callType === "video" ? "Video" : "Voice"} Call`,
                body: `${callerUser.name || "A team member"} is calling you...`,
                data: {
                    type: "call:incoming",
                    callId,
                    callType,
                    fromUserId: socket.userId,
                    title: callTitle,
                    conversationId: data.conversationId,
                    participantIds: [socket.userId, ...targetParticipantIds],
                    isGroupCall,
                    expiresAt: room.expiresAt,
                },
            }).catch(() => {});
            socket.emit("call:ringing", {
                callId,
                toUserIds: targetParticipantIds,
                unavailableIds: participantIds.filter(userId => !targetParticipantIds.includes(userId)),
                callType,
            });
        });
    });
    // Restore an invitation after the notification wakes a cold-started app.
    socket.on("call:sync-incoming", async (data = {}, callback) => {
        if (typeof callback !== "function") return;
        const allRooms = await callStore.listAll();
        const room = data.callId
            ? await callStore.get(data.callId)
            : allRooms.find(item => item.participants?.[socket.userId]?.status === "invited");
        const participant = room?.participants?.[socket.userId];
        callback(room && participant?.status === "invited" && (participant.expiresAt || room.expiresAt) > Date.now()
            ? {success: true, call: incomingPayload(room, socket.userId)}
            : {success: false, reason: "Call is no longer ringing"});
    });
    socket.on("call:accept", async (data = {}) => {
        const callId = data.callId?.toString();
        if (!callId) {
            emitCallUnavailable(socket, data, "Call is no longer active");
            return;
        }
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const me = room?.participants?.[socket.userId];
            if (!room || me?.status !== "invited" || (me.expiresAt || room.expiresAt) <= Date.now()) {
                emitCallUnavailable(socket, data, "Call is no longer active");
                return;
            }
            // Atomic claim check: first device wins
            if (!(await callStore.claimAnswer(callId, socket.userId, socket.id))) {
                socket.emit("call:answered-elsewhere", { callId });
                return;
            }
            clearLocalRingTimer(callId);
            clearCallPush([socket.userId], callId);
            // Tell this user's other devices (socket.to excludes current socket; reaches across servers)
            socket.to(`user:${socket.userId}`).emit("call:answered-elsewhere", { callId });
            const participantUser = getPublicUser(socket.user);
            const existingJoinedParticipants = Object.entries(room.participants)
                .filter(([userId, participant]) => userId !== socket.userId && participant.status === "joined")
                .map(([userId, participant]) => ({
                    userId,
                    user: participant.user,
                }));
            room.participants[socket.userId] = {
                status: "joined",
                user: participantUser,
                socketId: socket.id,
            };
            const nowMs = Date.now();
            const isFirstAnswer = !room.answeredAt;
            if (isFirstAnswer) room.answeredAt = nowMs;
            room.answeredBy = [...new Set([...(room.answeredBy || []), socket.userId])];
            await callStore.save(room);
            callHistory.recordCallAnswered(callId, socket.userId, new Date(nowMs));
            if (room.meetingId) meetingService.hooks.join({ io, room, userId: socket.userId, user: participantUser, at: new Date(nowMs) });
            if (room.createTask) {
                await callTaskService.onParticipantJoinedCall({
                    io,
                    room,
                    joinedUserId: socket.userId,
                    joinedAt: new Date(isFirstAnswer ? room.answeredAt : nowMs),
                });
            }
            if (room.conversationId) {
                const joinedCount = Object.values(room.participants || {}).filter(p => p.status === "joined").length;
                io.to(`conversation:${room.conversationId}`).emit("call:ongoing-status", {
                    conversationId: room.conversationId,
                    active: true,
                    callId: room.callId,
                    callType: room.callType,
                    title: room.title,
                    isGroupCall: room.isGroupCall,
                    startedAt: room.startedAt,
                    participantsCount: joinedCount,
                });
            }
            // Only the answering socket gets call:joined
            io.to(socket.id).emit("call:joined", {
                callId,
                callType: room.callType,
                participants: existingJoinedParticipants,
                title: room.title,
                isGroupCall: Boolean(room.isGroupCall),
                answeredAt: room.answeredAt,
                screenShareUserId: room.screenShareUserId ? String(room.screenShareUserId) : null,
            });
            // Notify already-joined participants
            emitToJoinedParticipants(io, room, "call:participant-joined", {
                callId,
                fromUserId: socket.userId,
                fromUser: participantUser,
                callType: room.callType,
                answeredAt: room.answeredAt,
            }, socket.userId);
            clearTimeout(invitedTimers.get(`${callId}:${socket.userId}`));
            broadcastRoster(io, room);
            if (room.isGroupCall) {
                emitCallNotice(io, room, { type: "joined", targetUserId: socket.userId, text: `${participantUser?.name || "Someone"} joined the call` });
            }
        });
    });
    socket.on("call:add-participants", async (data = {}) => {
        const callId = data.callId?.toString();
        if (!callId) return;
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            if (!room || !room.participants?.[socket.userId]) {
                emitCallUnavailable(socket, data, "Call is no longer active");
                return;
            }
            // People who missed, declined, left or were removed can be added again, and so can
            // people whose "invited"/"joined" status is stale (see isStaleParticipant).
            const alreadyInCallIds = [];
            const alreadyRingingIds = [];
            const requestedIds = [];
            for (const userId of getParticipantIds(data)) {
                if (userId === socket.userId) continue;
                const participant = room.participants[userId];
                if (["joined", "invited"].includes(participant?.status) && !(await isStaleParticipant(io, participant))) {
                    (participant.status === "joined" ? alreadyInCallIds : alreadyRingingIds).push(userId);
                    continue;
                }
                requestedIds.push(userId);
            }
            if (requestedIds.length === 0) {
                socket.emit("call:ringing", {
                    callId,
                    toUserIds: [],
                    unavailableIds: [],
                    alreadyInCallIds,
                    alreadyRingingIds,
                    callType: room.callType,
                });
                return;
            }
            const availabilityChecks = await Promise.all(
                requestedIds.map(async id => ({
                    id,
                    available: await isUserAvailableForCall(io, id, socket.companyId),
                }))
            );
            const targetParticipantIds = availabilityChecks.filter(item => item.available).map(item => item.id);
            const unavailableIds = requestedIds.filter(userId => !targetParticipantIds.includes(userId));
            if (targetParticipantIds.length === 0) {
                emitCallUnavailable(socket, data, "Selected call recipients are unavailable");
                return;
            }
            const inviterUser = await normalizeCallerUser(socket, data);
            const joinedIds = Object.entries(room.participants)
                .filter(([, participant]) => participant.status === "joined")
                .map(([userId]) => userId);
            const callTitle = data.title || room.title || "Channel call";
            room.isGroupCall = true;
            room.title = callTitle;
            callHistory.recordParticipantsAdded(callId, targetParticipantIds);
            const invitedUsers = await lookupInvitedUsers(targetParticipantIds);
            const inviteExpiresAt = Date.now() + CALL_RING_TIMEOUT_MS;
            targetParticipantIds.forEach(userId => {
                room.participants[userId] = {
                    status: "invited",
                    expiresAt: inviteExpiresAt,
                    user: null,
                    invitedUser: invitedUsers[userId] || room.participants[userId]?.user || null,
                    addedBy: socket.userId,
                    addedByName: inviterUser.name || "",
                    socketId: null,
                };
            });
            await callStore.save(room);
            broadcastOngoingGroupCall(io, room);
            targetParticipantIds.forEach(userId => scheduleInviteTimeout(io, callId, userId, inviteExpiresAt));
            broadcastRoster(io, room);
            emitCallNotice(io, room, {
                type: "added",
                byUserId: socket.userId,
                targetUserIds: targetParticipantIds,
                text: `${inviterUser.name || "Someone"} added ${targetParticipantIds.map(id => invitedUsers[id]?.name || "a participant").join(", ")}`,
            });
            targetParticipantIds.forEach(userId => {
                io.to(`user:${userId}`).emit("call:incoming", {
                    callId,
                    fromUserId: socket.userId,
                    fromUser: inviterUser,
                    callerUser: inviterUser,
                    participantIds: [...joinedIds, ...targetParticipantIds],
                    title: callTitle,
                    isGroupCall: true,
                    callType: room.callType,
                    conversationId: room.conversationId,
                    expiresAt: Date.now() + CALL_RING_TIMEOUT_MS,
                });
            });
            sendIncomingCallPush(inviterUser, {
                userIds: targetParticipantIds,
                title: `Incoming ${room.callType === "video" ? "Video" : "Voice"} Call`,
                body: `${inviterUser.name || "A team member"} added you to a call...`,
                data: {
                    type: "call:incoming",
                    callId,
                    callType: room.callType,
                    fromUserId: socket.userId,
                    title: callTitle,
                    conversationId: room.conversationId,
                    participantIds: [...joinedIds, ...targetParticipantIds],
                    isGroupCall: true,
                    expiresAt: Date.now() + CALL_RING_TIMEOUT_MS,
                },
            }).catch(() => {});
            socket.emit("call:ringing", {
                callId,
                toUserIds: targetParticipantIds,
                unavailableIds,
                alreadyInCallIds,
                alreadyRingingIds,
                callType: room.callType,
            });
        });
    });
    socket.on("call:reject", async (data = {}) => {
        const callId = data.callId?.toString();
        if (!callId) return;
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const myParticipant = room?.participants?.[socket.userId];
            if (myParticipant?.status !== "invited") return;
            clearCallPush([socket.userId], callId);
            const rejection = { callId, fromUserId: socket.userId };
            socket.to(`user:${socket.userId}`).emit("call:rejected", rejection);
            await callStore.releaseAnswer(callId, socket.userId);
            room.participants[socket.userId] = {
                ...myParticipant,
                status: "rejected",
                user: getPublicUser(socket.user),
            };
            await callStore.save(room);
            emitToJoinedParticipants(io, room, "call:rejected", rejection, socket.userId);
            if (!room.isGroupCall) {
                await closeCallRoom(callId, io);
                return;
            }
            const timerKey = `${callId}:${socket.userId}`;
            clearTimeout(invitedTimers.get(timerKey));
            invitedTimers.delete(timerKey);
            broadcastRoster(io, room);
            emitCallNotice(io, room, { type: "declined", targetUserId: socket.userId, text: `${getPublicUser(socket.user)?.name || "Someone"} declined the call` });
            await maybeCloseRoom(callId, io);
        });
    });
    // Someone started or stopped sharing their screen. Everyone else switches to the shared screen
    // as the stage and shrinks the camera tiles.
    socket.on("call:screen-share", async (data = {}) => {
        const callId = data.callId?.toString();
        if (!callId) return;
        const sharing = Boolean(data.sharing);
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const me = room?.participants?.[socket.userId];
            if (!room || me?.status !== "joined") return;
            if (sharing) {
                // Meeting host management: the host can turn screen sharing off for everyone else.
                const isMeetingHost = String(room.hostUserId || "") === String(socket.userId)
                    || (room.cohosts || []).map(String).includes(String(socket.userId));
                if (room.meetingId && room.permissions?.screen === false && !isMeetingHost) return;
                room.screenShareUserId = String(socket.userId);
                room.screenStreamId = String(data.streamId || "").slice(0, 120) || null;
            } else if (!clearScreenShare(room, socket.userId)) {
                return;   // nobody stops someone else's share
            }
            await callStore.save(room);
            broadcastScreenShare(io, room, socket.userId, sharing);
            emitCallNotice(io, room, {
                type: sharing ? "screen-share-started" : "screen-share-stopped",
                targetUserId: socket.userId,
                text: `${getPublicUser(socket.user)?.name || "Someone"} ${sharing ? "started" : "stopped"} sharing their screen`,
            });
        });
    });
    let participantUpdates = Promise.resolve();
    const updateParticipantSocket = (data, rebind = false) => {
        const callId = data?.callId?.toString();
        const muted = data?.muted;
        if (!callId || (!rebind && typeof muted !== "boolean")) return;
        // Preserve this socket's event order when rapid toggles contend for the room lock.
        participantUpdates = participantUpdates.then(() => callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const participant = room?.participants?.[socket.userId];
            if (participant?.status !== "joined") return;
            if (rebind) {
                participant.socketId = socket.id;
            } else if (participant.socketId !== socket.id || participant.muted === muted) {
                return;
            }
            if (typeof muted === "boolean") {
                participant.muted = muted;
                // Unmuting (only the person themselves can) ends "muted by X".
                if (!muted) {
                    participant.mutedBy = null;
                    participant.mutedByName = "";
                }
            }
            await callStore.save(room);
            broadcastRoster(io, room);
        })).catch(error => console.error("Unable to update call participant", error));
    };
    socket.on("call:mic-state", (data = {}) => updateParticipantSocket(data));
    socket.on("call:rebind", (data = {}) => updateParticipantSocket(data, true));
    socket.on("call:camera-state", (data = {}) => {
        const callId = data.callId?.toString();
        if (!callId || typeof data.cameraOff !== "boolean") return;
        participantUpdates = participantUpdates.then(() => callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const participant = room?.participants?.[socket.userId];
            if (participant?.status !== "joined" || participant.socketId !== socket.id) return;
            participant.cameraOff = data.cameraOff;
            await callStore.save(room);
            broadcastRoster(io, room);
        })).catch(error => console.error("Unable to update camera state", error));
    });
    socket.on("call:mute-participant", async (data = {}, callback) => {
        const reply = result => { if (typeof callback === "function") callback(result); };
        const callId = data.callId?.toString();
        const targetUserId = getUserId(data.userId);
        if (!callId || !targetUserId || targetUserId === String(socket.userId)) {
            return reply({ success: false, reason: "Invalid participant" });
        }
        try {
            await callStore.withCallLock(callId, async () => {
                const room = await callStore.get(callId);
                const requester = room?.participants?.[socket.userId];
                const target = room?.participants?.[targetUserId];
                if (requester?.status !== "joined" || requester.socketId !== socket.id ||
                    target?.status !== "joined" || !target.socketId) {
                    return reply({ success: false, reason: "Participant is no longer in this call" });
                }
                // Anyone in the call may mute anyone else, but nobody can unmute someone else.
                if (target.muted === true) {
                    return reply({ success: true, alreadyMuted: true });
                }
                const byName = getPublicUser(socket.user)?.name || nameOf(room, String(socket.userId));
                const targetName = nameOf(room, targetUserId);
                // Record it now so the roster shows "Muted by X" as soon as the target's mic goes off.
                target.mutedBy = String(socket.userId);
                target.mutedByName = byName;
                await callStore.save(room);
                emitToParticipant(io, room, targetUserId, "call:mute-requested", {
                    callId, byUserId: String(socket.userId), byName,
                });
                // Everyone else sees who muted whom (the target already gets "X muted your microphone").
                emitToJoinedParticipants(io, room, "call:notice", {
                    callId,
                    at: Date.now(),
                    type: "participant-muted",
                    targetUserId,
                    byUserId: String(socket.userId),
                    text: `${byName} muted ${targetName}`,
                }, targetUserId);
                reply({ success: true });
            });
        } catch (error) {
            console.error("Unable to mute call participant", error);
            reply({ success: false, reason: "Unable to mute participant" });
        }
    });
    socket.on("call:offer", async (data = {}) => {
        const room = await callStore.get(data.callId?.toString());
        emitToParticipant(io, room, data.toUserId?.toString(), "call:offer", {
            callId: data.callId,
            fromUserId: socket.userId,
            fromUser: getPublicUser(socket.user),
            offer: data.offer,
        });
    });
    socket.on("call:answer", async (data = {}) => {
        const room = await callStore.get(data.callId?.toString());
        emitToParticipant(io, room, data.toUserId?.toString(), "call:answer", {
            callId: data.callId,
            fromUserId: socket.userId,
            fromUser: getPublicUser(socket.user),
            answer: data.answer,
        });
    });
    socket.on("call:ice-candidate", async (data = {}) => {
        const room = await callStore.get(data.callId?.toString());
        emitToParticipant(io, room, data.toUserId?.toString(), "call:ice-candidate", {
            callId: data.callId,
            fromUserId: socket.userId,
            candidate: data.candidate,
        });
    });
    socket.on("call:end", async (data = {}) => {
        const callId = data.callId?.toString();
        if (!callId) return;
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            if (!room?.participants?.[socket.userId]) return;
            const myParticipant = room.participants[socket.userId];
            // If joined with another socket, ignore stale device end
            if (myParticipant.status === "joined" && myParticipant.socketId && myParticipant.socketId !== socket.id) {
                return;
            }
            clearCallPush([socket.userId], callId);
            // Leaving frees the answer claim, so "Call again" on this same call can ring and be
            // picked up again instead of looking like it was answered on another device.
            await callStore.releaseAnswer(callId, socket.userId);
            const stoppedScreenShare = clearScreenShare(room, socket.userId);
            room.participants[socket.userId] = {
                ...myParticipant,
                status: "ended",
                user: getPublicUser(socket.user),
            };
            await callStore.save(room);
            if (stoppedScreenShare) broadcastScreenShare(io, room, socket.userId, false);
            // In a 1-to-1 call, either user ending the call terminates it for both
            if (!room.isGroupCall) {
                emitToCallParticipants(io, room, "call:ended", {
                    callId,
                    fromUserId: socket.userId,
                }, socket.userId);
                await closeCallRoom(callId, io);
                return;
            }
            if (room.meetingId) meetingService.hooks.leave({ io, room, userIds: [socket.userId], at: new Date() });
            if (room.createTask) {
                await callTaskService.finalizeCallTasks({
                    io,
                    room,
                    userIds: [socket.userId],
                    endedAt: new Date(),
                });
            }
            // In a group call, broadcast participant-left and drop from other peers' screens immediately
            emitToJoinedParticipants(io, room, "call:participant-left", {
                callId,
                userId: socket.userId,
                fromUserId: socket.userId,
                user: getPublicUser(socket.user),
            }, socket.userId);
            emitToJoinedParticipants(io, room, "call:ended", {
                callId,
                fromUserId: socket.userId,
            }, socket.userId);
            broadcastRoster(io, room);
            emitCallNotice(io, room, {
                type: "left",
                targetUserId: socket.userId,
                text: `${getPublicUser(socket.user)?.name || "Someone"} left the call`
            });
            const remainingJoined = Object.values(room.participants || {}).filter(p => p.status === "joined");
            if (remainingJoined.length === 0) {
                emitToCallParticipants(io, room, "call:ended", {
                    callId,
                    fromUserId: socket.userId,
                }, socket.userId);
                await closeCallRoom(callId, io);
            } else {
                io.to(`user:${socket.userId}`).emit("call:rejoin-available", rejoinInfo(room));
            }
            broadcastOngoingGroupCall(io, room);
        });
    });
    // Anyone in a call can end another participant's call (or stop someone's ringing); everyone
    // left in the call is told who removed whom.
    socket.on("call:remove-participant", async (data = {}) => {
        const callId = data.callId?.toString();
        const targetUserId = getUserId(data.userId || data.targetUserId);
        if (!callId || !targetUserId || targetUserId === socket.userId) return;
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            const me = room?.participants?.[socket.userId];
            const target = room?.participants?.[targetUserId];
            if (!room || me?.status !== "joined" || !target || !["joined", "invited"].includes(target.status)) return;
            // In a CIIS meeting only the host and co-hosts can remove people, and nobody removes the host.
            if (room.meetingId) {
                const isMeetingHost = id => String(id) === String(room.hostUserId) || (room.cohosts || []).includes(String(id));
                if (!isMeetingHost(socket.userId) || String(targetUserId) === String(room.hostUserId)) return;
            }
            const remover = getPublicUser(socket.user) || {};
            const targetName = nameOf(room, targetUserId);
            clearTimeout(invitedTimers.get(`${callId}:${targetUserId}`));
            await callStore.releaseAnswer(callId, targetUserId);
            const removedWasSharing = clearScreenShare(room, targetUserId);
            room.participants[targetUserId] = {
                ...target,
                status: "removed",
                removedBy: socket.userId,
                removedByName: remover.name || "",
            };
            await callStore.save(room);
            if (room.meetingId && target.status === "joined") {
                meetingService.hooks.leave({ io, room, userIds: [targetUserId], at: new Date() });
            }
            if (room.createTask) {
                await callTaskService.finalizeCallTasks({
                    io,
                    room,
                    userIds: [targetUserId],
                    endedAt: new Date(),
                });
            }
            if (removedWasSharing) broadcastScreenShare(io, room, targetUserId, false);
            clearCallPush([targetUserId], callId);
            // The removed person's devices end the call (ringing ones stop ringing).
            io.to(`user:${targetUserId}`).emit("call:removed", {
                callId, byUserId: socket.userId, byUser: pushSafeUser(remover), reason: `${remover.name || "Someone"} removed you from the call`,
            });
            if (target.status === "invited") {
                io.to(`user:${targetUserId}`).emit("call:missed", { callId, fromUserId: socket.userId, reason: "Removed" });
            }
            // Everyone else drops the removed person's connection.
            emitToJoinedParticipants(io, room, "call:ended", {
                callId, fromUserId: targetUserId, status: "removed",
            }, targetUserId);
            broadcastRoster(io, room);
            emitCallNotice(io, room, {
                type: "removed",
                byUserId: socket.userId,
                targetUserId,
                text: `${remover.name || "Someone"} ended ${targetName}'s call`,
            });
            await maybeCloseRoom(callId, io);
        });
    });
    socket.on("call:get-roster", async (data = {}, callback) => {
        const room = await callStore.get(data.callId?.toString());
        const payload = room?.participants?.[socket.userId]
            ? {
                callId: room.callId,
                hostUserId: room.hostUserId,
                participants: rosterOf(room),
                screenShareUserId: room.screenShareUserId ? String(room.screenShareUserId) : null,
            }
            : null;
        if (typeof callback === "function") callback(payload);
        else if (payload) socket.emit("call:roster", payload);
    });
    socket.on("call:get-ongoing", async (data = {}, callback) => {
        if (typeof callback !== "function") return;
        const conversationId = data.conversationId?.toString();
        if (!conversationId) {
            // My calls that are still going on and that I left, missed or declined.
            const rooms = (await callStore.listAll()).filter(r =>
                isJoinableGroupCall(r) &&
                (!socket.companyId || !r.companyId || String(r.companyId) === String(socket.companyId)) &&
                REJOINABLE_STATUSES.has(r.participants?.[socket.userId]?.status)
            );
            return callback({ active: rooms.length > 0, calls: rooms.map(rejoinInfo) });
        }
        const allRooms = await callStore.listAll();
        const activeRoom = allRooms.find(r =>
            String(r.conversationId) === conversationId &&
            isJoinableGroupCall(r)
        );
        return callback(activeRoom ? ongoingCallInfo(activeRoom) : { active: false });
    });
    socket.on("call:rejoin", async (data = {}, callback) => {
        const callId = data.callId?.toString();
        if (!callId) {
            if (typeof callback === "function") callback({ success: false, message: "Invalid call ID" });
            return;
        }
        await callStore.withCallLock(callId, async () => {
            const room = await callStore.get(callId);
            if (!isJoinableGroupCall(room) || !Object.entries(room.participants || {}).some(
                ([userId, participant]) => userId !== socket.userId && participant.status === "joined"
            )) {
                if (typeof callback === "function") callback({ success: false, message: "Call has ended" });
                return;
            }
            if (socket.companyId && room.companyId && String(socket.companyId) !== String(room.companyId)) {
                if (typeof callback === "function") callback({ success: false, message: "Unauthorized" });
                return;
            }
            const existingP = room.participants?.[socket.userId];
            if (existingP?.status === "removed") {
                if (typeof callback === "function") callback({ success: false, message: "You were removed from this call" });
                return;
            }
            // Only people who were in this call, or members of the chat it belongs to, may join it.
            let allowed = Boolean(existingP);
            if (!allowed && room.isGroupCall && room.conversationId) {
                allowed = Boolean(await Conversation.exists({ _id: room.conversationId, members: socket.userId }));
            }
            if (!allowed) {
                if (typeof callback === "function") callback({ success: false, message: "Unauthorized" });
                return;
            }
            const participantUser = getPublicUser(socket.user);
            const existingJoinedParticipants = Object.entries(room.participants || {})
                .filter(([userId, participant]) => userId !== socket.userId && participant.status === "joined")
                .map(([userId, participant]) => ({
                    userId,
                    user: participant.user,
                }));
            room.participants[socket.userId] = {
                status: "joined",
                user: participantUser,
                socketId: socket.id,
            };
            const rejoinNow = Date.now();
            if (!room.answeredAt) room.answeredAt = rejoinNow;
            if (socket.userId !== room.hostUserId) {
                room.answeredBy = [...new Set([...(room.answeredBy || []), socket.userId])];
            }
            await callStore.save(room);
            if (room.meetingId) meetingService.hooks.join({ io, room, userId: socket.userId, user: participantUser, at: new Date(rejoinNow) });
            if (room.createTask) {
                await callTaskService.onParticipantJoinedCall({
                    io,
                    room,
                    joinedUserId: socket.userId,
                    joinedAt: new Date(rejoinNow),
                });
            }
            const payload = {
                callId,
                callType: room.callType,
                participants: existingJoinedParticipants,
                title: room.title,
                isGroupCall: Boolean(room.isGroupCall),
                answeredAt: room.answeredAt,
                conversationId: room.conversationId,
                screenShareUserId: room.screenShareUserId ? String(room.screenShareUserId) : null,
            };
            if (typeof callback === "function") {
                callback({ success: true, ...payload });
            }
            io.to(socket.id).emit("call:joined", payload);
            emitToJoinedParticipants(io, room, "call:participant-joined", {
                callId,
                fromUserId: socket.userId,
                fromUser: participantUser,
                callType: room.callType,
                answeredAt: room.answeredAt,
            }, socket.userId);
            broadcastRoster(io, room);
            if (room.isGroupCall) {
                emitCallNotice(io, room, {
                    type: "joined",
                    targetUserId: socket.userId,
                    text: `${participantUser.name || "Someone"} rejoined the call`,
                });
            }
            broadcastOngoingGroupCall(io, room);
        });
    });
    socket.on("disconnect", () => {
        if (!socket.userId) return;
        const timer = setTimeout(async () => {
            socketDisconnectTimers.delete(socket.id);
            const allRooms = await callStore.listAll();
            for (const room of allRooms) {
                const p = room.participants?.[socket.userId];
                if (p?.status === "joined" && p.socketId === socket.id) {
                    await callStore.withCallLock(room.callId, async () => {
                        const latestRoom = await callStore.get(room.callId);
                        const latestP = latestRoom?.participants?.[socket.userId];
                        if (latestP?.status === "joined" && latestP.socketId === socket.id) {
                            if (!latestRoom.isGroupCall) {
                                emitToCallParticipants(io, latestRoom, "call:ended", {
                                    callId: latestRoom.callId,
                                    fromUserId: socket.userId,
                                    reason: "Disconnected",
                                }, socket.userId);
                                await closeCallRoom(latestRoom.callId, io);
                            } else {
                                await callStore.releaseAnswer(latestRoom.callId, socket.userId);
                                const wasSharing = clearScreenShare(latestRoom, socket.userId);
                                latestRoom.participants[socket.userId] = {
                                    ...latestP,
                                    status: "ended",
                                    user: getPublicUser(socket.user),
                                };
                                await callStore.save(latestRoom);
                                if (latestRoom.meetingId) {
                                    meetingService.hooks.leave({ io, room: latestRoom, userIds: [socket.userId], at: new Date() });
                                }
                                if (latestRoom.createTask) {
                                    await callTaskService.finalizeCallTasks({
                                        io,
                                        room: latestRoom,
                                        userIds: [socket.userId],
                                        endedAt: new Date(),
                                    });
                                }
                                if (wasSharing) broadcastScreenShare(io, latestRoom, socket.userId, false);
                                emitToJoinedParticipants(io, latestRoom, "call:ended", {
                                    callId: latestRoom.callId,
                                    fromUserId: socket.userId,
                                    status: "ended",
                                    reason: "Disconnected",
                                }, socket.userId);
                                emitToJoinedParticipants(io, latestRoom, "call:participant-left", {
                                    callId: latestRoom.callId,
                                    fromUserId: socket.userId,
                                }, socket.userId);
                                broadcastRoster(io, latestRoom);
                                if (latestRoom.isGroupCall) {
                                    emitCallNotice(io, latestRoom, { type: "left", targetUserId: socket.userId, text: `${getPublicUser(socket.user)?.name || "Someone"} disconnected` });
                                }
                                await maybeCloseRoom(latestRoom.callId, io);
                            }
                        }
                    });
                }
            }
        }, CALL_DISCONNECT_GRACE_MS);
        socketDisconnectTimers.set(socket.id, timer);
    });
};
// Shared with the meeting socket (CIIS Meet runs on the same call rooms).
callSocket.helpers = {
    getPublicUser,
    emitToParticipant,
    emitToJoinedParticipants,
    emitToCallParticipants,
    broadcastRoster,
    broadcastScreenShare,
    clearScreenShare,
    emitCallNotice,
    closeCallRoom,
    maybeCloseRoom,
    rosterOf,
    clearCallPush,
};
module.exports = callSocket;

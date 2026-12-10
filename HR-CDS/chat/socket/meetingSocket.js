// CIIS Meet socket events. A meeting is a group call room (same WebRTC engine as chat calls) that
// people enter through the meeting link instead of being rung:
//   meeting:join         enter (or wait for the host when not invited and the waiting room is on)
//   meeting:admit        host lets someone in / turns them away
//   meeting:cancel-wait  someone in the lobby stops waiting
//   meeting:lock / meeting:mute-all / meeting:end-all / meeting:cohost   host controls
//   meeting:hand / meeting:reaction / meeting:chat / meeting:get-state  everyone in the meeting
const Meeting = require("../../models/Meeting");
const MeetingSession = require("../../models/MeetingSession");
const meetingService = require("../../utils/meetingService");
const callStore = require("./callStore");
const callSocket = require("./callSocket");

const WAITING_TTL_MS = 15 * 60 * 1000;
const SKIN_TONES = ["\u{1F3FB}", "\u{1F3FC}", "\u{1F3FD}", "\u{1F3FE}", "\u{1F3FF}"];
const ALLOWED_REACTIONS = new Set([
  "💖", "👍", "🎉", "👏", "😂", "😮", "😢", "🤔", "👎", "❤️", "🙏", "👋",
  // The hand emoji can carry a skin tone.
  ...["👍", "👏", "👎"].flatMap(emoji => SKIN_TONES.map(tone => `${emoji}${tone}`)),
]);

const helpers = () => callSocket.helpers || {};
const upper = value => String(value || "").trim().toUpperCase();
const idOf = value => String(value?._id || value?.id || value || "");

const companyCodeOfSocket = socket => upper(socket.user?.company?.companyCode || socket.user?.companyCode || "");

const isAdmitter = (room, userId) => {
  const id = String(userId);
  return id === String(room?.hostUserId) || (room?.cohosts || []).includes(id);
};

const activeWaiting = room => Object.entries(room?.waiting || {})
  .filter(([, entry]) => Date.now() - Number(entry?.at || 0) < WAITING_TTL_MS)
  .map(([userId, entry]) => ({ userId, user: entry.user, at: entry.at }));

const MAX_BREAKOUT_ROOMS = 20;
const MAX_POLLS = 30;
const MAX_BOARD_POINTS = 40000;
const BOARD_COLORS = new Set(["#111827", "#dc2626", "#2563eb", "#16a34a", "#f59e0b", "#7c3aed", "#ffffff"]);
const nameOf = socket => helpers().getPublicUser?.(socket.user)?.name || "Someone";
const joinedIdsOf = room => Object.entries(room?.participants || {})
  .filter(([, participant]) => participant?.status === "joined")
  .map(([userId]) => userId);

// Breakout room of a person ("" = main room).
const groupOf = (room, userId) => {
  if (!room?.breakout?.active) return "";
  const id = String(userId);
  const found = (room.breakout.rooms || []).find(item => (item.members || []).includes(id));
  return found ? found.id : "";
};

const emitToGroup = (io, room, group, event, payload, { only } = {}) => {
  joinedIdsOf(room).forEach(userId => {
    if (groupOf(room, userId) !== group) return;
    if (only && !only.has(userId)) return;
    helpers().emitToParticipant?.(io, room, userId, event, payload);
  });
};

const breakoutStateOf = room => ({
  active: Boolean(room.breakout?.active),
  rooms: (room.breakout?.rooms || []).map(item => ({ id: item.id, name: item.name, members: item.members || [] })),
});

const boardPointCount = board => (board?.strokes || []).reduce((sum, stroke) => sum + (stroke.points?.length || 0), 0);

// Poll as one person sees it: counts for everyone, names only for hosts, plus their own vote.
const pollViewFor = (room, poll, userId) => {
  const admitter = isAdmitter(room, userId);
  const votes = poll.votes || {};
  const options = poll.options.map((text, index) => {
    const voterIds = Object.keys(votes).filter(voter => votes[voter] === index);
    return {
      text,
      count: voterIds.length,
      ...(admitter ? { voters: voterIds.map(voter => room.participants?.[voter]?.user?.name || poll.names?.[voter] || "Someone") } : {}),
    };
  });
  return {
    id: poll.id,
    question: poll.question,
    options,
    total: Object.keys(votes).length,
    open: poll.open !== false,
    myVote: votes[String(userId)] ?? null,
    createdByName: poll.createdByName || "Host",
    at: poll.at,
  };
};

const sendPolls = (io, room) => {
  joinedIdsOf(room).forEach(userId => {
    helpers().emitToParticipant?.(io, room, userId, "meeting:polls", {
      callId: room.callId,
      polls: (room.polls || []).map(poll => pollViewFor(room, poll, userId)),
    });
  });
};

const savePoll = async (room, poll) => {
  try {
    const record = {
      pollId: poll.id,
      question: poll.question,
      options: poll.options.map((text, index) => ({
        text,
        voters: Object.entries(poll.votes || {})
          .filter(([, choice]) => choice === index)
          .map(([user]) => ({ user, name: room.participants?.[user]?.user?.name || poll.names?.[user] || "" })),
      })),
      createdBy: poll.createdBy,
      createdAt: new Date(poll.at),
      closedAt: new Date(),
    };
    await MeetingSession.updateOne({ _id: room.sessionId }, { $pull: { polls: { pollId: poll.id } } });
    await MeetingSession.updateOne({ _id: room.sessionId }, { $push: { polls: record } });
  } catch (error) {
    console.error("Meeting poll save failed", error?.message || error);
  }
};

const DEFAULT_PERMISSIONS = { screen: true, chat: true, reactions: true, mic: true, video: true };
const permissionsOf = room => ({ ...DEFAULT_PERMISSIONS, ...(room?.permissions || {}) });
// Host management: what people who are not hosts may do.
const allowed = (room, userId, key) => isAdmitter(room, userId) || permissionsOf(room)[key] !== false;

const qaViewFor = (room, item, userId) => ({
  id: item.id,
  text: item.text,
  name: item.name,
  user: item.user,
  at: item.at,
  votes: Object.keys(item.votes || {}).length,
  myVote: Boolean(item.votes?.[String(userId)]),
  answered: Boolean(item.answered),
  hidden: Boolean(item.hidden),
});

const sendQa = (io, room) => {
  joinedIdsOf(room).forEach(userId => {
    const admitter = isAdmitter(room, userId);
    helpers().emitToParticipant?.(io, room, userId, "meeting:qa", {
      callId: room.callId,
      questions: (room.qa || [])
        .filter(item => !item.hidden || admitter || item.user === userId)
        .map(item => qaViewFor(room, item, userId)),
    });
  });
};

const saveQa = async room => {
  try {
    await MeetingSession.updateOne({ _id: room.sessionId }, {
      $set: {
        qa: (room.qa || []).map(item => ({
          id: item.id,
          text: item.text,
          user: item.user,
          name: item.name,
          at: new Date(item.at),
          votes: Object.keys(item.votes || {}).length,
          answered: Boolean(item.answered),
          hidden: Boolean(item.hidden),
        })),
      },
    });
  } catch (error) {
    console.error("Meeting Q&A save failed", error?.message || error);
  }
};

// Any single emoji can be sent as a reaction (the full emoji set), but nothing else.
const EMOJI_ONLY = /^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F\u20E3#*0-9])+$/u;
const isEmojiReaction = value => {
  const text = String(value || "");
  if (!text || text.length > 32 || !EMOJI_ONLY.test(text)) return false;
  if (ALLOWED_REACTIONS.has(text)) return true;
  if (/^[#*0-9]\uFE0F?\u20E3$/u.test(text)) return true;
  return /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(text);
};

const meetingStateOf = room => ({
  callId: room.callId,
  meetingId: room.meetingId,
  meetingCode: room.meetingCode,
  sessionId: room.sessionId,
  hostUserId: String(room.hostUserId || ""),
  cohosts: room.cohosts || [],
  locked: Boolean(room.locked),
  hands: Object.entries(room.hands || {})
    .filter(([userId, at]) => at && room.participants?.[userId]?.status === "joined")
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map(([userId]) => userId),
  waitingCount: activeWaiting(room).length,
  title: room.title,
  breakout: breakoutStateOf(room),
  boardOpen: Boolean(room.board?.open),
  captionsActive: Object.keys(room.captionViewers || {}).some(userId => room.participants?.[userId]?.status === "joined"),
  permissions: permissionsOf(room),
  waitingRoom: room.waitingRoom !== false,
});

const broadcastState = (io, room) => {
  helpers().emitToJoinedParticipants?.(io, room, "meeting:state", meetingStateOf(room));
};

const sendWaitingList = (io, room) => {
  const waiting = activeWaiting(room);
  Object.entries(room.participants || {}).forEach(([userId, participant]) => {
    if (participant.status !== "joined" || !isAdmitter(room, userId)) return;
    helpers().emitToParticipant?.(io, room, userId, "meeting:waiting", { callId: room.callId, waiting });
  });
};

const newMeetingRoom = ({ meeting, session, occurrenceStart, socket }) => ({
  callId: meetingService.callIdFor(meeting, occurrenceStart),
  callType: "video",
  companyId: socket.companyId,
  conversationId: null,
  startedAt: Date.now(),
  answeredAt: null,
  expiresAt: Date.now(),
  hostUserId: idOf(meeting.createdBy),
  title: meeting.title || "Meeting",
  isGroupCall: true,
  createTask: false,
  taskIdsByUser: {},
  taskJoinTimes: {},
  taskFinalizedUsers: {},
  taskPeerNames: {},
  participants: {},
  meetingId: idOf(meeting._id),
  meetingCode: meeting.meetingCode,
  sessionId: idOf(session._id),
  occurrenceKey: meetingService.dayKey(occurrenceStart),
  invitedIds: [...new Set([idOf(meeting.createdBy), ...(meeting.attendees || []).map(idOf)])].filter(Boolean),
  cohosts: [],
  waiting: {},
  admitted: {},
  locked: false,
  hands: {},
});

const meetingSocket = (io, socket) => {
  const reply = (callback, payload) => { if (typeof callback === "function") callback(payload); };

  // Loads the room the caller is in and checks they are joined (and, when asked, a host).
  const withMyRoom = async (callId, { host = false } = {}, fn) => {
    if (!callId) return null;
    return callStore.withCallLock(callId, async () => {
      const room = await callStore.get(callId);
      const me = room?.participants?.[socket.userId];
      if (!room?.meetingId || me?.status !== "joined") return null;
      if (host && !isAdmitter(room, socket.userId)) return null;
      return fn(room);
    });
  };

  socket.on("meeting:join", async (data = {}, callback) => {
    try {
      const code = meetingService.normalizeMeetingCode(data.code);
      const meeting = code ? await Meeting.findOne({ meetingCode: code, mode: "ciis" }).lean() : null;
      if (!meeting) return reply(callback, { success: false, reason: "not_found", message: "This meeting link is not valid." });
      // Only people of the meeting's company can come in, whatever the link.
      if (!companyCodeOfSocket(socket) || companyCodeOfSocket(socket) !== upper(meeting.companyCode)) {
        return reply(callback, { success: false, reason: "other_company", message: "This meeting belongs to another company." });
      }
      if (meeting.status === "cancelled") {
        return reply(callback, { success: false, reason: "cancelled", message: "This meeting was cancelled." });
      }
      const occurrenceStart = meetingService.getJoinOccurrence(meeting, new Date());
      if (!occurrenceStart) return reply(callback, { success: false, reason: "not_found", message: "This meeting has no date." });
      const session = await meetingService.ensureSession(meeting, occurrenceStart);
      const callId = meetingService.callIdFor(meeting, occurrenceStart);
      const userId = String(socket.userId);
      const participantUser = helpers().getPublicUser?.(socket.user) || { _id: userId, name: "User" };

      let joinedPayload = null;
      let roomForHooks = null;
      await callStore.withCallLock(callId, async () => {
        let room = await callStore.get(callId);
        if (!room || room.finishedAt) room = newMeetingRoom({ meeting, session, occurrenceStart, socket });
        // Attendee list may have changed since the room opened.
        room.invitedIds = [...new Set([...(room.invitedIds || []), idOf(meeting.createdBy), ...(meeting.attendees || []).map(idOf)])];
        const existing = room.participants?.[userId];
        const isHost = userId === String(room.hostUserId);
        const invited = room.invitedIds.includes(userId);
        if (room.waitingRoom === undefined) room.waitingRoom = meeting.settings?.waitingRoom !== false;
        const waitingRoomOn = room.waitingRoom !== false;
        // Someone the host removed is not shut out for the rest of the day: coming back through the
        // link puts them in the waiting room (even if invited or the waiting room is off), so the
        // host decides whether to let them in again.
        const wasRemoved = existing?.status === "removed" && !isHost && !room.admitted?.[userId];
        const canEnter = !wasRemoved && (isHost || invited || room.admitted?.[userId] || !waitingRoomOn);

        if (room.locked && !isHost && !invited && !room.admitted?.[userId]) {
          reply(callback, { success: false, reason: "locked", message: "The host has locked this meeting." });
          return;
        }
        if (!canEnter) {
          room.waiting = room.waiting || {};
          room.waiting[userId] = { user: participantUser, at: Date.now() };
          await callStore.save(room);
          sendWaitingList(io, room);
          const hostHere = Object.entries(room.participants || {})
            .some(([id, participant]) => participant.status === "joined" && isAdmitter(room, id));
          reply(callback, { success: false, reason: "waiting", callId, hostHere, removed: wasRemoved, message: "Asking to join..." });
          return;
        }

        const existingJoinedParticipants = Object.entries(room.participants || {})
          .filter(([id, participant]) => id !== userId && participant.status === "joined")
          .map(([id, participant]) => ({ userId: id, user: participant.user }));
        room.participants[userId] = {
          status: "joined",
          user: participantUser,
          socketId: socket.id,
          muted: Boolean(data.muted),
          cameraOff: Boolean(data.cameraOff),
        };
        if (room.waiting) delete room.waiting[userId];
        if (room.admitted) delete room.admitted[userId];
        if (!room.answeredAt) room.answeredAt = Date.now();
        await callStore.save(room);
        roomForHooks = room;

        joinedPayload = {
          callId,
          callType: "video",
          participants: existingJoinedParticipants,
          title: room.title,
          isGroupCall: true,
          answeredAt: room.answeredAt,
          conversationId: null,
          screenShareUserId: room.screenShareUserId ? String(room.screenShareUserId) : null,
          screenStreamId: room.screenStreamId || null,
          meeting: meetingStateOf(room),
        };
        reply(callback, { success: true, ...joinedPayload });
        io.to(socket.id).emit("call:joined", joinedPayload);
        helpers().emitToJoinedParticipants?.(io, room, "call:participant-joined", {
          callId,
          fromUserId: userId,
          fromUser: participantUser,
          callType: "video",
          answeredAt: room.answeredAt,
        }, userId);
        helpers().broadcastRoster?.(io, room);
        helpers().emitCallNotice?.(io, room, {
          type: "joined",
          targetUserId: userId,
          text: `${participantUser.name || "Someone"} joined the meeting`,
        });
        broadcastState(io, room);
        if (isAdmitter(room, userId)) sendWaitingList(io, room);
      });
      if (roomForHooks) {
        meetingService.hooks.join({ io, room: roomForHooks, userId, user: participantUser, at: new Date() });
      }
    } catch (error) {
      console.error("meeting:join failed", error);
      reply(callback, { success: false, reason: "error", message: "Could not join the meeting. Please try again." });
    }
  });

  socket.on("meeting:cancel-wait", async (data = {}) => {
    const callId = String(data.callId || "");
    if (!callId) return;
    await callStore.withCallLock(callId, async () => {
      const room = await callStore.get(callId);
      if (!room?.waiting?.[socket.userId]) return;
      delete room.waiting[socket.userId];
      await callStore.save(room);
      sendWaitingList(io, room);
      broadcastState(io, room);
    });
  });

  socket.on("meeting:admit", async (data = {}, callback) => {
    const targetId = idOf(data.userId);
    const allow = data.allow !== false;
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      if (!room.waiting?.[targetId]) return { success: false, message: "They are no longer waiting" };
      delete room.waiting[targetId];
      if (allow) {
        room.admitted = room.admitted || {};
        room.admitted[targetId] = true;
      }
      await callStore.save(room);
      io.to(`user:${targetId}`).emit("meeting:admission", {
        callId: room.callId,
        allow,
        byName: helpers().getPublicUser?.(socket.user)?.name || "Host",
      });
      sendWaitingList(io, room);
      broadcastState(io, room);
      return { success: true };
    });
    reply(callback, result || { success: false, message: "Only the host can do this" });
  });

  socket.on("meeting:lock", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      room.locked = Boolean(data.locked);
      await callStore.save(room);
      broadcastState(io, room);
      helpers().emitCallNotice?.(io, room, {
        type: "meeting-lock",
        text: room.locked ? "The host locked the meeting" : "The host unlocked the meeting",
      });
      return { success: true, locked: room.locked };
    });
    reply(callback, result || { success: false, message: "Only the host can do this" });
  });

  socket.on("meeting:cohost", async (data = {}, callback) => {
    const targetId = idOf(data.userId);
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      if (String(socket.userId) !== String(room.hostUserId)) return { success: false, message: "Only the host can add co-hosts" };
      if (room.participants?.[targetId]?.status !== "joined") return { success: false, message: "They are not in the meeting" };
      const set = new Set(room.cohosts || []);
      if (data.value === false) set.delete(targetId); else set.add(targetId);
      room.cohosts = [...set];
      await callStore.save(room);
      broadcastState(io, room);
      sendWaitingList(io, room);
      return { success: true, cohosts: room.cohosts };
    });
    reply(callback, result || { success: false, message: "Only the host can do this" });
  });

  socket.on("meeting:mute-all", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      const byName = helpers().getPublicUser?.(socket.user)?.name || "Host";
      Object.entries(room.participants || {}).forEach(([userId, participant]) => {
        if (userId === String(socket.userId) || participant.status !== "joined") return;
        helpers().emitToParticipant?.(io, room, userId, "call:mute-requested", {
          callId: room.callId, byUserId: String(socket.userId), byName,
        });
      });
      helpers().emitCallNotice?.(io, room, { type: "mute-all", text: `${byName} muted everyone` });
      return { success: true };
    });
    reply(callback, result || { success: false, message: "Only the host can do this" });
  });

  socket.on("meeting:end-all", async (data = {}, callback) => {
    const callId = String(data.callId || "");
    let endedRoom = null;
    const result = await withMyRoom(callId, { host: true }, async room => {
      const byName = helpers().getPublicUser?.(socket.user)?.name || "Host";
      const joinedIds = Object.entries(room.participants || {})
        .filter(([, participant]) => participant.status === "joined")
        .map(([userId]) => userId);
      joinedIds.forEach(userId => {
        helpers().emitToParticipant?.(io, room, userId, "meeting:ended", {
          callId, byUserId: String(socket.userId), byName,
        });
      });
      Object.keys(room.waiting || {}).forEach(userId => {
        io.to(`user:${userId}`).emit("meeting:admission", { callId, allow: false, ended: true, byName });
      });
      endedRoom = { ...room, participants: { ...room.participants } };
      joinedIds.forEach(userId => {
        room.participants[userId] = { ...room.participants[userId], status: "ended" };
      });
      room.waiting = {};
      await callStore.save(room);
      return { success: true };
    });
    if (endedRoom) {
      // Attendance closes with everyone's time up to now, then the room goes away.
      meetingService.hooks.closed({ io, room: endedRoom, at: new Date(), endedBy: socket.userId });
      await helpers().closeCallRoom?.(callId, io);
    }
    reply(callback, result || { success: false, message: "Only the host can end the meeting for everyone" });
  });

  socket.on("meeting:hand", async (data = {}) => {
    await withMyRoom(String(data.callId || ""), {}, async room => {
      room.hands = room.hands || {};
      if (data.raised) room.hands[socket.userId] = Date.now();
      else delete room.hands[socket.userId];
      await callStore.save(room);
      broadcastState(io, room);
      if (data.raised) {
        helpers().emitCallNotice?.(io, room, {
          type: "hand",
          targetUserId: socket.userId,
          text: `${helpers().getPublicUser?.(socket.user)?.name || "Someone"} raised their hand ✋`,
        });
      }
    });
  });

  // Host lowers someone's hand.
  socket.on("meeting:lower-hand", async (data = {}) => {
    await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      if (room.hands) delete room.hands[idOf(data.userId)];
      await callStore.save(room);
      broadcastState(io, room);
    });
  });

  socket.on("meeting:reaction", async (data = {}) => {
    const emoji = String(data.emoji || "");
    if (!isEmojiReaction(emoji)) return;
    const room = await callStore.get(String(data.callId || ""));
    if (!room?.meetingId || room.participants?.[socket.userId]?.status !== "joined") return;
    if (!allowed(room, socket.userId, "reactions")) return;
    helpers().emitToJoinedParticipants?.(io, room, "meeting:reaction", {
      callId: room.callId,
      userId: String(socket.userId),
      name: helpers().getPublicUser?.(socket.user)?.name || "Someone",
      emoji,
      at: Date.now(),
    });
  });

  socket.on("meeting:chat", async (data = {}, callback) => {
    const text = String(data.text || "").trim().slice(0, 2000);
    const room = await callStore.get(String(data.callId || ""));
    if (!text || !room?.meetingId || room.participants?.[socket.userId]?.status !== "joined") {
      return reply(callback, { success: false });
    }
    if (!allowed(room, socket.userId, "chat")) {
      return reply(callback, { success: false, message: "The host has turned off chat" });
    }
    const group = groupOf(room, socket.userId);
    const message = {
      _id: undefined,
      user: String(socket.userId),
      name: helpers().getPublicUser?.(socket.user)?.name || "Someone",
      text,
      at: new Date(),
      group,
    };
    try {
      const updated = await MeetingSession.findByIdAndUpdate(
        room.sessionId,
        { $push: { chat: { $each: [{ user: message.user, name: message.name, text, at: message.at, group }], $slice: -1000 } } },
        { new: true, projection: { chat: { $slice: -1 } } }
      ).lean();
      message._id = String(updated?.chat?.[0]?._id || `${Date.now()}`);
    } catch (error) {
      console.error("Meeting chat save failed", error?.message || error);
      message._id = `${Date.now()}`;
    }
    // In breakout rooms a message only reaches the people in the same room.
    emitToGroup(io, room, group, "meeting:chat", { callId: room.callId, message });
    reply(callback, { success: true, message });
  });

  socket.on("meeting:get-state", async (data = {}, callback) => {
    const room = await callStore.get(String(data.callId || ""));
    if (!room?.meetingId || room.participants?.[socket.userId]?.status !== "joined") return reply(callback, null);
    let chat = [];
    try {
      const session = await MeetingSession.findById(room.sessionId, { chat: { $slice: -200 } }).lean();
      const myGroup = groupOf(room, socket.userId);
      chat = (session?.chat || [])
        .filter(item => (item.group || "") === myGroup)
        .map(item => ({ ...item, _id: String(item._id), user: String(item.user) }));
    } catch (_) {}
    reply(callback, {
      ...meetingStateOf(room),
      chat,
      waiting: isAdmitter(room, socket.userId) ? activeWaiting(room) : [],
      polls: (room.polls || []).map(poll => pollViewFor(room, poll, socket.userId)),
      questions: (room.qa || [])
        .filter(item => !item.hidden || isAdmitter(room, socket.userId) || item.user === String(socket.userId))
        .map(item => qaViewFor(room, item, socket.userId)),
      board: room.board?.open ? { open: true, strokes: room.board.strokes || [] } : { open: false, strokes: [] },
    });
  });

  // ---------- Host management ----------
  socket.on("meeting:permissions", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      const next = permissionsOf(room);
      Object.keys(DEFAULT_PERMISSIONS).forEach(key => {
        if (typeof data.permissions?.[key] === "boolean") next[key] = data.permissions[key];
      });
      room.permissions = next;
      if (typeof data.waitingRoom === "boolean") room.waitingRoom = data.waitingRoom;
      await callStore.save(room);
      broadcastState(io, room);
      // Turning mics off mutes everyone who is not a host right away.
      if (data.permissions?.mic === false) {
        joinedIdsOf(room).filter(userId => !isAdmitter(room, userId)).forEach(userId => {
          helpers().emitToParticipant?.(io, room, userId, "call:mute-requested", {
            callId: room.callId,
            byUserId: String(socket.userId),
            byName: nameOf(socket),
          });
        });
      }
      return { success: true, permissions: next, waitingRoom: room.waitingRoom !== false };
    });
    reply(callback, result || { success: false, message: "Only the host can change this" });
  });

  // ---------- Q&A ----------
  socket.on("meeting:qa-ask", async (data = {}, callback) => {
    const text = String(data.text || "").trim().slice(0, 500);
    if (!text) return reply(callback, { success: false, message: "Write a question" });
    const result = await withMyRoom(String(data.callId || ""), {}, async room => {
      room.qa = (room.qa || []).slice(-199);
      room.qa.push({
        id: `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        text,
        user: String(socket.userId),
        name: nameOf(socket),
        at: Date.now(),
        votes: {},
        answered: false,
        hidden: false,
      });
      await callStore.save(room);
      sendQa(io, room);
      await saveQa(room);
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  socket.on("meeting:qa-vote", async (data = {}) => {
    await withMyRoom(String(data.callId || ""), {}, async room => {
      const item = (room.qa || []).find(question => question.id === String(data.id || ""));
      if (!item) return;
      item.votes = item.votes || {};
      if (item.votes[socket.userId]) delete item.votes[socket.userId];
      else item.votes[socket.userId] = true;
      await callStore.save(room);
      sendQa(io, room);
    });
  });

  socket.on("meeting:qa-update", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), {}, async room => {
      const item = (room.qa || []).find(question => question.id === String(data.id || ""));
      if (!item) return { success: false };
      const host = isAdmitter(room, socket.userId);
      const mine = item.user === String(socket.userId);
      if (data.remove && (host || mine)) {
        room.qa = room.qa.filter(question => question !== item);
      } else if (host && typeof data.answered === "boolean") {
        item.answered = data.answered;
      } else if (host && typeof data.hidden === "boolean") {
        item.hidden = data.hidden;
      } else {
        return { success: false };
      }
      await callStore.save(room);
      sendQa(io, room);
      await saveQa(room);
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  // ---------- Polls ----------
  socket.on("meeting:poll-create", async (data = {}, callback) => {
    const question = String(data.question || "").trim().slice(0, 300);
    const options = (Array.isArray(data.options) ? data.options : [])
      .map(option => String(option || "").trim().slice(0, 150))
      .filter(Boolean)
      .slice(0, 8);
    if (!question || options.length < 2) return reply(callback, { success: false, message: "Add a question and at least 2 options" });
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      room.polls = (room.polls || []).slice(-(MAX_POLLS - 1));
      room.polls.push({
        id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        question,
        options,
        votes: {},
        names: {},
        open: true,
        createdBy: String(socket.userId),
        createdByName: nameOf(socket),
        at: Date.now(),
      });
      await callStore.save(room);
      sendPolls(io, room);
      helpers().emitCallNotice?.(io, room, { type: "poll", text: `${nameOf(socket)} started a poll: ${question}` });
      return { success: true };
    });
    reply(callback, result || { success: false, message: "Only the host can start a poll" });
  });

  socket.on("meeting:poll-vote", async (data = {}, callback) => {
    const choice = Number(data.option);
    const result = await withMyRoom(String(data.callId || ""), {}, async room => {
      const poll = (room.polls || []).find(item => item.id === String(data.pollId || ""));
      if (!poll || poll.open === false || !Number.isInteger(choice) || choice < 0 || choice >= poll.options.length) {
        return { success: false, message: "This poll is closed" };
      }
      poll.votes = poll.votes || {};
      poll.names = poll.names || {};
      poll.votes[String(socket.userId)] = choice;
      poll.names[String(socket.userId)] = nameOf(socket);
      await callStore.save(room);
      sendPolls(io, room);
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  socket.on("meeting:poll-close", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      const poll = (room.polls || []).find(item => item.id === String(data.pollId || ""));
      if (!poll) return { success: false };
      poll.open = false;
      await callStore.save(room);
      sendPolls(io, room);
      await savePoll(room, poll);
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  // ---------- Live captions ----------
  socket.on("meeting:captions", async (data = {}) => {
    await withMyRoom(String(data.callId || ""), {}, async room => {
      room.captionViewers = room.captionViewers || {};
      if (data.on) room.captionViewers[socket.userId] = Date.now();
      else delete room.captionViewers[socket.userId];
      await callStore.save(room);
      broadcastState(io, room);
    });
  });

  socket.on("meeting:caption", async (data = {}) => {
    const text = String(data.text || "").trim().slice(0, 500);
    if (!text) return;
    const room = await callStore.get(String(data.callId || ""));
    if (!room?.meetingId || room.participants?.[socket.userId]?.status !== "joined") return;
    const viewers = new Set(Object.keys(room.captionViewers || {}));
    if (!viewers.size) return;
    emitToGroup(io, room, groupOf(room, socket.userId), "meeting:caption", {
      callId: room.callId,
      userId: String(socket.userId),
      name: nameOf(socket),
      text,
      final: Boolean(data.final),
      at: Date.now(),
    }, { only: viewers });
  });

  // ---------- Breakout rooms ----------
  socket.on("meeting:breakout-start", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      const allowed = new Set([...joinedIdsOf(room), ...(room.invitedIds || [])]);
      const taken = new Set();
      const rooms = (Array.isArray(data.rooms) ? data.rooms : [])
        .slice(0, MAX_BREAKOUT_ROOMS)
        .map((item, index) => {
          const members = (Array.isArray(item?.members) ? item.members : [])
            .map(idOf)
            .filter(userId => allowed.has(userId) && !taken.has(userId));
          members.forEach(userId => taken.add(userId));
          return {
            id: `r${index + 1}`,
            name: String(item?.name || "").trim().slice(0, 60) || `Room ${index + 1}`,
            members,
          };
        });
      if (!rooms.length) return { success: false, message: "Add at least one room" };
      room.breakout = { active: true, rooms, startedAt: Date.now() };
      await callStore.save(room);
      broadcastState(io, room);
      helpers().emitCallNotice?.(io, room, { type: "breakout", text: "Breakout rooms have started" });
      return { success: true, breakout: breakoutStateOf(room) };
    });
    reply(callback, result || { success: false, message: "Only the host can start breakout rooms" });
  });

  // Host moves someone (or themselves) to a room; roomId "" sends them back to the main room.
  socket.on("meeting:breakout-move", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      if (!room.breakout?.active) return { success: false };
      const targetId = idOf(data.userId) || String(socket.userId);
      const roomId = String(data.roomId || "");
      room.breakout.rooms.forEach(item => {
        item.members = (item.members || []).filter(userId => userId !== targetId);
        if (item.id === roomId) item.members.push(targetId);
      });
      await callStore.save(room);
      broadcastState(io, room);
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  socket.on("meeting:breakout-end", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      room.breakout = { active: false, rooms: room.breakout?.rooms || [] };
      await callStore.save(room);
      broadcastState(io, room);
      helpers().emitCallNotice?.(io, room, { type: "breakout", text: "Everyone is back in the main room" });
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  // ---------- Whiteboard ----------
  socket.on("meeting:board-open", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), {}, async room => {
      // Anyone can open the board; only a host can close it for everyone.
      if (!data.open && !isAdmitter(room, socket.userId)) return { success: false, message: "Only the host can close the whiteboard" };
      room.board = room.board || { strokes: [] };
      room.board.open = Boolean(data.open);
      await callStore.save(room);
      broadcastState(io, room);
      if (room.board.open) {
        helpers().emitToJoinedParticipants?.(io, room, "meeting:board", { callId: room.callId, type: "sync", strokes: room.board.strokes || [] });
      }
      return { success: true };
    });
    reply(callback, result || { success: false });
  });

  socket.on("meeting:board-stroke", async (data = {}) => {
    const stroke = data.stroke || {};
    const points = (Array.isArray(stroke.points) ? stroke.points : [])
      .slice(0, 2000)
      .map(point => [Number(point?.[0]), Number(point?.[1])])
      .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1)
      .map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]);
    if (!points.length) return;
    const clean = {
      id: String(stroke.id || "").slice(0, 40) || `${Date.now()}`,
      user: String(socket.userId),
      color: BOARD_COLORS.has(stroke.color) ? stroke.color : "#111827",
      size: Math.max(1, Math.min(40, Number(stroke.size) || 3)),
      points,
    };
    await withMyRoom(String(data.callId || ""), {}, async room => {
      if (!room.board?.open) return;
      if (boardPointCount(room.board) + points.length > MAX_BOARD_POINTS) return;
      const existing = room.board.strokes.find(item => item.id === clean.id && item.user === clean.user);
      if (existing) existing.points.push(...points);
      else room.board.strokes.push(clean);
      await callStore.save(room);
      helpers().emitToJoinedParticipants?.(io, room, "meeting:board", { callId: room.callId, type: "stroke", stroke: clean, append: Boolean(existing) });
    });
  });

  socket.on("meeting:board-undo", async (data = {}) => {
    await withMyRoom(String(data.callId || ""), {}, async room => {
      if (!room.board?.open) return;
      const strokes = room.board.strokes || [];
      for (let index = strokes.length - 1; index >= 0; index -= 1) {
        if (strokes[index].user === String(socket.userId)) {
          const [removed] = strokes.splice(index, 1);
          await callStore.save(room);
          helpers().emitToJoinedParticipants?.(io, room, "meeting:board", { callId: room.callId, type: "remove", id: removed.id, user: removed.user });
          break;
        }
      }
    });
  });

  socket.on("meeting:board-clear", async (data = {}, callback) => {
    const result = await withMyRoom(String(data.callId || ""), { host: true }, async room => {
      room.board = { ...(room.board || {}), strokes: [] };
      await callStore.save(room);
      helpers().emitToJoinedParticipants?.(io, room, "meeting:board", { callId: room.callId, type: "clear" });
      return { success: true };
    });
    reply(callback, result || { success: false, message: "Only the host can clear the whiteboard" });
  });
};

module.exports = meetingSocket;

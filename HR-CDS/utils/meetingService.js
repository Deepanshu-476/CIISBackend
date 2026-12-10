// CIIS Meet: meetings that run inside the portal on the chat call engine.
// - Each occurrence of a meeting (one per day for a recurring meeting) is a MeetingSession with
//   its own task. Every attendee is on that task with their own status.
// - Joining the meeting moves your task to in-progress; leaving after staying long enough
//   (meeting.settings.minAttendMinutes) completes it. People who never join are left pending and
//   the regular overdue job marks them overdue once the meeting is over (task due = end + 15 min).
const crypto = require("crypto");
const Meeting = require("../models/Meeting");
const MeetingSession = require("../models/MeetingSession");
const Task = require("../models/Task");
const ActivityLog = require("../models/ActivityLog");
const { notifyDirectUsers } = require("./systemNotificationService");

const TASK_GRACE_MINUTES = 15;
const DEFAULT_DURATION = 30;
const DEFAULT_MIN_ATTEND_MINUTES = 5;

// ---------------------------------------------------------------------------------------------
// Codes and links
// ---------------------------------------------------------------------------------------------
const CODE_LETTERS = "abcdefghijkmnopqrstuvwxyz"; // no "l": it reads like "1"/"I"
const randomLetters = count =>
  Array.from(crypto.randomBytes(count), byte => CODE_LETTERS[byte % CODE_LETTERS.length]).join("");

const generateMeetingCode = async () => {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = `${randomLetters(3)}-${randomLetters(4)}-${randomLetters(3)}`;
    if (!(await Meeting.exists({ meetingCode: code }))) return code;
  }
  throw new Error("Could not create a meeting code");
};

const normalizeMeetingCode = value => String(value || "").trim().toLowerCase().replace(/[^a-z-]/g, "");

const meetingPath = code => `/ciisUser/meet/${code}`;
const buildMeetingLink = code => {
  const base = String(process.env.FRONTEND_URL || "").trim().replace(/\/+$/, "");
  return `${base}${meetingPath(code)}`;
};

// ---------------------------------------------------------------------------------------------
// Time: same local-time rule as the reminder scheduler (date's day + "HH:MM").
// ---------------------------------------------------------------------------------------------
const pad = value => String(value).padStart(2, "0");
const dayKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

const parseTime = time => {
  const [hours = 0, minutes = 0] = String(time || "00:00").split(":").map(value => Number(value) || 0);
  return { hours, minutes };
};

const getMeetingStart = meeting => {
  const start = new Date(meeting.date);
  if (Number.isNaN(start.getTime())) return null;
  const { hours, minutes } = parseTime(meeting.time);
  start.setHours(hours, minutes, 0, 0);
  return start;
};

const durationMs = meeting => Math.max(5, Number(meeting?.duration) || DEFAULT_DURATION) * 60 * 1000;
const minAttendSeconds = meeting => {
  const value = Number(meeting?.settings?.minAttendMinutes);
  return Math.max(0, Number.isFinite(value) ? value : DEFAULT_MIN_ATTEND_MINUTES) * 60;
};

const atDayOf = (day, meeting) => {
  const result = new Date(day);
  const { hours, minutes } = parseTime(meeting.time);
  result.setHours(hours, minutes, 0, 0);
  return result;
};

// The occurrence of `meeting` that happens on the calendar day of `day`, or null.
const occurrenceOnDay = (meeting, day) => {
  const base = getMeetingStart(meeting);
  if (!base) return null;
  const candidate = atDayOf(day, meeting);
  if (dayKey(candidate) < dayKey(base)) return null;
  const recurring = String(meeting.recurring || "No");
  if (recurring === "No") return dayKey(candidate) === dayKey(base) ? base : null;
  if (recurring === "Weekly" && candidate.getDay() !== base.getDay()) return null;
  return candidate;
};

// The occurrence someone opening the link at `now` should land in: the one going on (or that
// ended less than two hours ago), otherwise the next one. One-off meetings always use their date.
const getJoinOccurrence = (meeting, now = new Date()) => {
  const base = getMeetingStart(meeting);
  if (!base) return null;
  if (String(meeting.recurring || "No") === "No") return base;
  const length = durationMs(meeting);
  const days = [-1, 0, 1, 2, 3, 4, 5, 6, 7].map(offset => {
    const day = new Date(now);
    day.setDate(day.getDate() + offset);
    return occurrenceOnDay(meeting, day);
  }).filter(Boolean);
  const current = days.find(start => now.getTime() <= start.getTime() + length + 2 * 60 * 60 * 1000);
  return current || days[days.length - 1] || base;
};

const callIdFor = (meeting, occurrenceStart) => `meet-${String(meeting._id)}-${dayKey(occurrenceStart)}`;

const formatClock = date => date.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });
const formatMinutes = seconds => {
  const total = Math.round(Math.max(0, seconds) / 60);
  if (total < 60) return `${total} min`;
  return `${Math.floor(total / 60)} hr ${total % 60} min`;
};

// ---------------------------------------------------------------------------------------------
// Sessions and their tasks
// ---------------------------------------------------------------------------------------------
const ensureSession = async (meeting, occurrenceStart) => {
  const scheduledEnd = new Date(occurrenceStart.getTime() + durationMs(meeting));
  return MeetingSession.findOneAndUpdate(
    { meeting: meeting._id, occurrenceKey: dayKey(occurrenceStart) },
    {
      $setOnInsert: {
        meeting: meeting._id,
        companyCode: meeting.companyCode,
        occurrenceKey: dayKey(occurrenceStart),
        scheduledStart: occurrenceStart,
        scheduledEnd,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
};

const uniqueIds = list => [...new Set((list || []).map(value => String(value?._id || value || "")).filter(Boolean))];

const taskTimesFor = (meeting, occurrenceStart) => ({
  startDateTime: occurrenceStart,
  dueDateTime: new Date(occurrenceStart.getTime() + durationMs(meeting) + TASK_GRACE_MINUTES * 60 * 1000),
});

const taskDescriptionFor = (meeting, hostName) => [
  `${hostName || "Admin"} has called this meeting.`,
  `Agenda: ${meeting.description || "No agenda details provided."}`,
  `Join here: ${meeting.link || buildMeetingLink(meeting.meetingCode)}`,
  "This task moves to In Progress when you join the meeting and is completed when you leave it.",
].join("\n");

// Creates the task for one occurrence (once) and tells the attendees about it.
const createSessionTask = async ({ meeting, session, occurrenceStart, actor, notify = true }) => {
  if (session.task) return Task.findById(session.task);
  const attendees = uniqueIds(meeting.attendees);
  if (!attendees.length) return null;
  const actorId = actor?._id || meeting.createdBy;
  const hostName = actor?.name || "";
  const times = taskTimesFor(meeting, occurrenceStart);
  const task = await Task.create({
    title: `Meeting: ${meeting.title}`,
    description: taskDescriptionFor(meeting, hostName),
    ...times,
    priority: "medium",
    companyCode: meeting.companyCode,
    assignedUsers: attendees,
    statusByUser: attendees.map(user => ({ user, status: "pending" })),
    createdBy: actorId,
    taskFor: "others",
    statusHistory: [{
      status: "pending",
      changedBy: actorId,
      remarks: "Task automatically generated for the meeting",
    }],
  });

  // Another server may have made the task at the same moment: keep only the first one.
  const claimed = await MeetingSession.findOneAndUpdate(
    { _id: session._id, task: null },
    { $set: { task: task._id } },
    { new: true }
  );
  if (!claimed) {
    await Task.deleteOne({ _id: task._id }).catch(() => {});
    const latest = await MeetingSession.findById(session._id).lean();
    return latest?.task ? Task.findById(latest.task) : null;
  }
  session.task = task._id;

  if (notify) {
    const others = attendees.filter(id => id !== String(actorId));
    if (others.length) {
      await notifyDirectUsers({
        userIds: others,
        targetPath: "/ciisUser/task-management",
        type: "task_assigned",
        title: "New Meeting Task Assigned",
        message: `Meeting "${meeting.title}" at ${formatClock(occurrenceStart)} has been added to your task board`,
        actor: actorId,
        data: {
          taskId: task._id,
          meetingId: meeting._id,
          title: task.title,
          dueDateTime: times.dueDateTime,
          targetPath: "/ciisUser/task-management",
        },
        priority: "high",
      }).catch(error => console.error("Meeting task notification failed:", error?.message || error));
    }
  }
  return task;
};

// First occurrence of a newly created CIIS meeting: its session and task.
const setupNewMeeting = async (meeting, actor) => {
  const occurrenceStart = getMeetingStart(meeting);
  if (!occurrenceStart) return null;
  const session = await ensureSession(meeting, occurrenceStart);
  await createSessionTask({ meeting, session, occurrenceStart, actor });
  return session;
};

const recomputeOverallStatus = (task, at = new Date()) => {
  const assigned = uniqueIds(task.assignedUsers);
  const statuses = assigned.map(id => {
    const entry = (task.statusByUser || []).find(item => String(item?.user?._id || item?.user || "") === id);
    return entry?.status || "pending";
  });
  if (statuses.length && statuses.every(status => status === "completed")) {
    task.overallStatus = "completed";
    task.completionDate = at;
    task.creatorStatus = { status: "completed", updatedAt: at };
  } else if (statuses.some(status => ["in-progress", "completed"].includes(status))
    && ["pending", "overdue", "reopen"].includes(task.overallStatus)) {
    task.overallStatus = "in-progress";
  }
};

const setUserTaskStatus = (task, userId, status, remarks, at) => {
  const index = (task.statusByUser || []).findIndex(entry => String(entry?.user?._id || entry?.user || "") === userId);
  if (index === -1) {
    task.statusByUser.push({ user: userId, status, updatedAt: at, statusChangedAt: at, remarks });
  } else {
    task.statusByUser[index].status = status;
    task.statusByUser[index].updatedAt = at;
    task.statusByUser[index].remarks = remarks;
  }
  task.statusHistory.push({ status, changedBy: userId, changedByType: "user", changedAt: at, remarks });
  task.lastActivityAt = at;
};

const userTaskStatus = (task, userId) => {
  const entry = (task?.statusByUser || []).find(item => String(item?.user?._id || item?.user || "") === userId);
  return entry?.status || "";
};

const isAssigned = (task, userId) => uniqueIds(task?.assignedUsers).includes(userId);

const emitTaskChanged = (io, userIds, task) => {
  if (!io || !task) return;
  uniqueIds(userIds).forEach(userId => {
    try { io.to(`user:${userId}`).emit("task:updated", { taskId: String(task._id), task }); } catch (_) {}
  });
};

// ---------------------------------------------------------------------------------------------
// Joining and leaving (called from the call socket)
// ---------------------------------------------------------------------------------------------
const onJoin = async ({ io, room, userId, user, at = new Date() }) => {
  if (!room?.sessionId) return;
  userId = String(userId);
  try {
    const session = await MeetingSession.findById(room.sessionId);
    if (!session) return;
    let entry = session.attendance.find(item => String(item.user) === userId);
    if (!entry) {
      session.attendance.push({
        user: userId,
        name: user?.name || "",
        invited: (room.invitedIds || []).includes(userId),
        joins: [],
      });
      entry = session.attendance[session.attendance.length - 1];
    }
    if (user?.name) entry.name = user.name;
    const open = entry.joins.find(join => !join.leftAt);
    if (!open) entry.joins.push({ joinedAt: at });
    if (!entry.firstJoinedAt) entry.firstJoinedAt = at;
    if (!session.startedAt) session.startedAt = at;
    session.endedAt = null;
    await session.save();

    if (!session.task) return;
    const task = await Task.findById(session.task);
    if (!task || !isAssigned(task, userId)) return;
    const current = userTaskStatus(task, userId);
    if (["completed", "cancelled", "approved"].includes(current)) return;
    if (current !== "in-progress") {
      setUserTaskStatus(task, userId, "in-progress", `Joined the meeting at ${formatClock(at)}`, at);
      recomputeOverallStatus(task, at);
      await task.save();
      await ActivityLog.create({
        user: userId,
        action: "status_updated",
        task: task._id,
        description: "Joined the meeting (task in progress)",
        oldValues: { status: current || "pending" },
        newValues: { status: "in-progress" },
        createdAt: at,
      }).catch(() => {});
      emitTaskChanged(io, [userId, task.createdBy], task);
    }
  } catch (error) {
    console.error("Meeting join bookkeeping failed:", error?.message || error);
  }
};

// Closes the open join of each user, adds up their time and completes the task of everyone who
// stayed long enough.
const onLeave = async ({ io, room, userIds = [], at = new Date() }) => {
  if (!room?.sessionId) return;
  const ids = uniqueIds(userIds);
  if (!ids.length) return;
  try {
    const session = await MeetingSession.findById(room.sessionId);
    if (!session) return;
    const meeting = await Meeting.findById(session.meeting).select("settings duration").lean();
    const needed = minAttendSeconds(meeting);
    const finished = [];
    ids.forEach(userId => {
      const entry = session.attendance.find(item => String(item.user) === userId);
      if (!entry) return;
      const open = entry.joins.find(join => !join.leftAt);
      if (!open) return;
      open.leftAt = at;
      entry.lastLeftAt = at;
      entry.totalSeconds = entry.joins.reduce((sum, join) => (
        sum + Math.max(0, ((join.leftAt || at).getTime() - new Date(join.joinedAt).getTime()) / 1000)
      ), 0);
      if (entry.totalSeconds >= needed) finished.push(entry);
    });
    await session.save();

    if (!session.task || !finished.length) return;
    const task = await Task.findById(session.task);
    if (!task) return;
    let changed = false;
    finished.forEach(entry => {
      const userId = String(entry.user);
      if (!isAssigned(task, userId)) return;
      const current = userTaskStatus(task, userId);
      if (["completed", "cancelled", "approved"].includes(current)) return;
      const first = entry.firstJoinedAt ? formatClock(new Date(entry.firstJoinedAt)) : "";
      const remarks = `Attended the meeting: ${first} to ${formatClock(at)} (${formatMinutes(entry.totalSeconds)})`;
      setUserTaskStatus(task, userId, "completed", remarks, at);
      entry.taskCompletedAt = at;
      changed = true;
    });
    if (!changed) return;
    recomputeOverallStatus(task, at);
    await task.save();
    await session.save();
    finished.forEach(entry => {
      ActivityLog.create({
        user: entry.user,
        action: "status_updated",
        task: task._id,
        description: `Completed the meeting (${formatMinutes(entry.totalSeconds)})`,
        oldValues: { status: "in-progress" },
        newValues: { status: "completed" },
        createdAt: at,
      }).catch(() => {});
    });
    emitTaskChanged(io, [...finished.map(entry => entry.user), task.createdBy], task);
  } catch (error) {
    console.error("Meeting leave bookkeeping failed:", error?.message || error);
  }
};

// The call room closed (everyone left, or the host ended it for all).
const onRoomClosed = async ({ io, room, at = new Date(), endedBy = null }) => {
  if (!room?.sessionId) return;
  const stillJoined = Object.entries(room.participants || {})
    .filter(([, participant]) => participant?.status === "joined")
    .map(([userId]) => userId);
  try {
    const session = await MeetingSession.findById(room.sessionId).select("attendance").lean();
    const open = (session?.attendance || [])
      .filter(entry => (entry.joins || []).some(join => !join.leftAt))
      .map(entry => String(entry.user));
    await onLeave({ io, room, userIds: [...stillJoined, ...open], at });
    await MeetingSession.updateOne(
      { _id: room.sessionId },
      { $set: { endedAt: at, ...(endedBy ? { endedBy } : {}) } }
    );
  } catch (error) {
    console.error("Meeting close bookkeeping failed:", error?.message || error);
  }
};

// Fire-and-forget wrappers for the call socket. Updates for one session run one after another,
// so a last person leaving and the room closing at the same moment cannot count time twice.
const sessionQueues = new Map();
const enqueue = (sessionId, job) => {
  const key = String(sessionId || "");
  if (!key) return;
  const previous = sessionQueues.get(key) || Promise.resolve();
  const next = previous.then(job, job).catch(() => {});
  sessionQueues.set(key, next);
  next.then(() => { if (sessionQueues.get(key) === next) sessionQueues.delete(key); });
};
const hooks = {
  join: (args) => enqueue(args?.room?.sessionId, () => onJoin(args)),
  leave: (args) => enqueue(args?.room?.sessionId, () => onLeave(args)),
  closed: (args) => enqueue(args?.room?.sessionId, () => onRoomClosed(args)),
  run: (sessionId, job) => enqueue(sessionId, job),
};

// ---------------------------------------------------------------------------------------------
// Editing / cancelling
// ---------------------------------------------------------------------------------------------
// After a meeting is edited: sessions that have not started follow the new date, time, title and
// attendees; their tasks do too.
const syncUpcomingSessions = async (meeting) => {
  if (meeting.mode !== "ciis") return;
  const sessions = await MeetingSession.find({ meeting: meeting._id, startedAt: null, endedAt: null });
  const attendees = uniqueIds(meeting.attendees);
  for (const session of sessions) {
    let occurrenceStart = String(meeting.recurring || "No") === "No"
      ? getMeetingStart(meeting)
      : occurrenceOnDay(meeting, new Date(session.scheduledStart));
    if (!occurrenceStart && session.task) {
      await cancelSessionTask(session, meeting.createdBy, "The meeting no longer happens on this day");
      await MeetingSession.deleteOne({ _id: session._id });
      continue;
    }
    if (!occurrenceStart) continue;
    const newKey = dayKey(occurrenceStart);
    if (newKey !== session.occurrenceKey) {
      const clash = await MeetingSession.exists({ meeting: meeting._id, occurrenceKey: newKey, _id: { $ne: session._id } });
      if (clash) {
        await cancelSessionTask(session, meeting.createdBy, "The meeting was moved");
        await MeetingSession.deleteOne({ _id: session._id });
        continue;
      }
      session.occurrenceKey = newKey;
    }
    session.scheduledStart = occurrenceStart;
    session.scheduledEnd = new Date(occurrenceStart.getTime() + durationMs(meeting));
    await session.save();

    if (!session.task) continue;
    const task = await Task.findById(session.task);
    if (!task) continue;
    const times = taskTimesFor(meeting, occurrenceStart);
    task.title = `Meeting: ${meeting.title}`;
    task.startDateTime = times.startDateTime;
    task.dueDateTime = times.dueDateTime;
    const before = uniqueIds(task.assignedUsers);
    const removed = before.filter(id => !attendees.includes(id));
    const added = attendees.filter(id => !before.includes(id));
    task.assignedUsers = attendees;
    task.statusByUser = (task.statusByUser || []).filter(entry => !removed.includes(String(entry?.user?._id || entry?.user || "")));
    added.forEach(user => task.statusByUser.push({ user, status: "pending" }));
    if (["overdue"].includes(task.overallStatus)) task.overallStatus = "pending";
    await task.save();
  }
};

const cancelSessionTask = async (session, actorId, reason) => {
  if (!session?.task) return;
  const task = await Task.findById(session.task);
  if (!task || ["completed", "approved"].includes(task.overallStatus)) return;
  const at = new Date();
  uniqueIds(task.assignedUsers).forEach(userId => {
    const current = userTaskStatus(task, userId);
    if (!["completed", "approved"].includes(current)) {
      const index = task.statusByUser.findIndex(entry => String(entry?.user?._id || entry?.user || "") === userId);
      if (index === -1) task.statusByUser.push({ user: userId, status: "cancelled", updatedAt: at, remarks: reason });
      else Object.assign(task.statusByUser[index], { status: "cancelled", updatedAt: at, remarks: reason });
    }
  });
  task.overallStatus = "cancelled";
  task.statusHistory.push({ status: "cancelled", changedBy: actorId, changedByType: "system", changedAt: at, remarks: reason });
  await task.save();
};

// Meeting deleted or cancelled: tasks of occurrences that never started are cancelled.
const cancelUpcomingSessions = async (meetingId, actorId, reason = "The meeting was cancelled") => {
  const sessions = await MeetingSession.find({ meeting: meetingId, startedAt: null });
  for (const session of sessions) {
    await cancelSessionTask(session, actorId, reason);
  }
};

// ---------------------------------------------------------------------------------------------
// Recurring meetings: today's session and task (run by a scheduled job)
// ---------------------------------------------------------------------------------------------
const ensureTodaysRecurringSessions = async (now = new Date()) => {
  const meetings = await Meeting.find({
    mode: "ciis",
    status: { $ne: "cancelled" },
    recurring: { $in: ["Daily", "Weekly"] },
    date: { $lte: now },
  }).lean();
  let created = 0;
  for (const meeting of meetings) {
    try {
      const occurrenceStart = occurrenceOnDay(meeting, now);
      if (!occurrenceStart) continue;
      const session = await ensureSession(meeting, occurrenceStart);
      if (session.task) continue;
      const task = await createSessionTask({ meeting, session, occurrenceStart, actor: { _id: meeting.createdBy } });
      if (task) created += 1;
    } catch (error) {
      console.error(`Recurring meeting task failed for ${meeting._id}:`, error?.message || error);
    }
  }
  return created;
};

module.exports = {
  TASK_GRACE_MINUTES,
  generateMeetingCode,
  normalizeMeetingCode,
  meetingPath,
  buildMeetingLink,
  dayKey,
  getMeetingStart,
  getJoinOccurrence,
  occurrenceOnDay,
  callIdFor,
  durationMs,
  ensureSession,
  createSessionTask,
  setupNewMeeting,
  onJoin,
  onLeave,
  onRoomClosed,
  hooks,
  syncUpcomingSessions,
  cancelUpcomingSessions,
  ensureTodaysRecurringSessions,
};

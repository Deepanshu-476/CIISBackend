const Meeting = require("../models/Meeting");
const MeetingView = require("../models/MeetingView");
const User = require("../../models/User");
const { sendEmail } = require("../../utils/sendEmail");
const { notifyDirectUsers } = require("../utils/systemNotificationService");
const { scheduleMeetingReminder, cancelMeetingReminder } = require("../../services/meetingSchedulerService");
const { getPaginationOptions, buildPaginationMeta } = require("../../utils/pagination");
const { scopedUserIds } = require('../../utils/branchScope');
const MeetingSession = require("../models/MeetingSession");
const meetingService = require("../utils/meetingService");
const callStore = require("../chat/socket/callStore");

const callerCompanyCode = req => req.user?.companyCode || req.user?.company?.companyCode || "";
const findCompanyMeeting = (req, meetingId) => Meeting.findOne({ _id: meetingId, companyCode: callerCompanyCode(req) });
// Meeting managers: owner/admin/HR/manager, or anyone given the Admin Meeting page.
const MEETING_MANAGER_ROLES = ['owner', 'company_owner', 'admin', 'company_admin', 'hr', 'hr_manager', 'manager', 'super_admin', 'superadmin'];
const MEETING_PAGES = ['/ciisUser/admin-meeting', 'admin-meeting'];
const meetingRoleOf = value => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
const canManageMeetings = async (req, action) => {
  const user = req.user || {};
  if ([user.companyRole, user.role, user.jobRoleName, user.jobRole].map(meetingRoleOf).some(r => MEETING_MANAGER_ROLES.includes(r))) return true;
  return require("../../middleware/pageAccess").hasPageAccess(user, { paths: MEETING_PAGES, action });
};
const isMeetingCreator = (req, meeting) => String(meeting?.createdBy || '') === String(req.user?._id || req.user?.id || '');

// Duration and settings sent by the meeting form (only the ones that were sent).
const readMeetingOptions = (body = {}) => {
  const options = {};
  const duration = Number(body.duration);
  if (Number.isFinite(duration) && duration >= 5) options.duration = Math.min(480, Math.round(duration));
  const settings = body.settings && typeof body.settings === "object" ? body.settings : null;
  if (settings) {
    if (typeof settings.waitingRoom === "boolean") options["settings.waitingRoom"] = settings.waitingRoom;
    const minutes = Number(settings.minAttendMinutes);
    if (Number.isFinite(minutes) && minutes >= 0) options["settings.minAttendMinutes"] = Math.min(240, Math.round(minutes));
  }
  return options;
};

// Live state of CIIS meetings (people in the call right now), keyed by meeting id.
const liveMeetingInfo = async () => {
  try {
    const rooms = await callStore.listAll();
    return rooms.reduce((acc, room) => {
      if (!room?.meetingId || room.finishedAt) return acc;
      const count = Object.values(room.participants || {}).filter(p => p.status === "joined").length;
      if (count > 0) acc[String(room.meetingId)] = { participantsCount: count, callId: room.callId };
      return acc;
    }, {});
  } catch (_) {
    return {};
  }
};

const withLiveInfo = (meetings, live) => meetings.map(meeting => (
  live[String(meeting._id)] ? { ...meeting, live: live[String(meeting._id)] } : meeting
));

const attendeeEmails = async ids => {
  const users = await User.find({ _id: { $in: ids } }).select("name email").lean();
  const byId = new Map(users.map(user => [String(user._id), user]));
  return ids.map(id => byId.get(String(id))).filter(Boolean);
};

 
const createMeeting = async (req, res) => {
  try {
    const { title, description, date, dates, time, recurring, attendees, link } = req.body;
    const companyCode = callerCompanyCode(req);
    const createdBy = req.user._id;
    const isCiisMeet = req.body.mode === "ciis";
    const meetingOptions = readMeetingOptions(req.body);

    if (!title || (!date && (!Array.isArray(dates) || dates.length === 0)) || !time || !Array.isArray(attendees))
      return res.status(400).json({ error: "Missing required fields" });

    
    let datesToCreate = [];
    if (Array.isArray(dates) && dates.length > 0) {
      datesToCreate = dates;
    } else if (date) {
      datesToCreate = [date];
    }

    const createdMeetings = [];

    for (const d of datesToCreate) {
      const meetingCode = isCiisMeet ? await meetingService.generateMeetingCode() : undefined;
      const meeting = await Meeting.create({
        title,
        description,
        date: new Date(d),
        time,
        recurring,
        createdBy,
        attendees,
        companyCode,
        link: isCiisMeet ? meetingService.buildMeetingLink(meetingCode) : (link || ""),
        mode: isCiisMeet ? "ciis" : "external",
        ...(isCiisMeet ? { meetingCode } : {}),
        ...meetingOptions,
      });

      createdMeetings.push(meeting);

      
      scheduleMeetingReminder(meeting);

      
      await MeetingView.insertMany([...new Set(attendees.map(String))].map(empId => ({ meetingId: meeting._id, userId: empId })));

      
      await notifyDirectUsers({
        userIds: attendees,
        targetPath: '/ciisUser/employee-meeting',
        type: 'meeting_created',
        title: 'New Meeting Scheduled',
        message: `${req.user?.name || 'Admin'} scheduled "${title}" on ${new Date(d).toDateString()} at ${time}`,
        actor: req.user?._id || createdBy,
        data: {
          meetingId: meeting._id,
          title,
          date: d,
          time,
        },
        priority: 'high',
      });

      
      for (const emp of await attendeeEmails(attendees)) {
        if (emp && emp.email) {
          const joinLink = meeting.link || "";
          const joinText = joinLink ? `<p><b>Join Meeting Link:</b> <a href="${joinLink}" target="_blank" rel="noopener noreferrer">${joinLink}</a></p>` : "";
          const html = `
            <h3>📅 New Meeting Scheduled</h3>
            <p>Hi ${emp.name || 'Team Member'},</p>
            <p>You have been invited to a new meeting scheduled by the Admin team.</p>
            <p><b>Title:</b> ${title}</p>
            <p><b>Description:</b> ${description || "-"}</p>
            <p><b>Date:</b> ${new Date(d).toDateString()}</p>
            <p><b>Time:</b> ${time}</p>
            ${joinText}
            <p>See you there!</p>
          `;
          await sendEmail(emp.email, `📅 Meeting Scheduled: ${title}`, html, {
            skipNotification: true,
          });
        }
      }

      // CIIS Meet: one task per occurrence, completed automatically when people join and leave.
      if (isCiisMeet) {
        try {
          await meetingService.setupNewMeeting(meeting, req.user);
        } catch (taskError) {
          console.error("Failed to set up CIIS meeting task:", taskError);
        }
        continue;
      }

      try {
        const Task = require("../models/Task");
        const statusByUser = attendees.map((uid) => ({
          user: uid,
          status: "pending",
        }));
        
        
        const taskDueDateTime = new Date(d);
        const [hours, minutes] = time.split(':').map(Number);
        taskDueDateTime.setHours(hours, minutes, 0, 0);

        const joinText = link ? `\n\nClickable Joining Link: ${link}` : "";

        const task = await Task.create({
          title: `Meeting: ${title}`,
          description: `Auto-generated task for scheduled meeting "${title}".\nAgenda/Description: ${description || "No agenda details provided."}${joinText}`,
          dueDateTime: taskDueDateTime,
          priority: "medium",
          companyCode: companyCode || req.user?.companyCode || "",
          assignedUsers: attendees,
          statusByUser,
          createdBy: createdBy || req.user?._id,
          taskFor: 'others',
          statusHistory: [{
            status: 'pending',
            changedBy: createdBy || req.user?._id,
            remarks: `Task automatically generated on meeting creation`
          }]
        });

        const actorId = createdBy || req.user?._id;
        const taskNotificationUsers = attendees
          .map(uid => uid?.toString?.() || String(uid))
          .filter(uid => uid && uid !== actorId?.toString?.());

        if (taskNotificationUsers.length) {
          await notifyDirectUsers({
            userIds: taskNotificationUsers,
            targetPath: '/ciisUser/task-management',
            type: 'task_assigned',
            title: 'New Meeting Task Assigned',
            message: `Meeting task "${title}" has been added to your task board`,
            actor: actorId,
            data: {
              taskId: task._id,
              meetingId: meeting._id,
              title: `Meeting: ${title}`,
              dueDateTime: taskDueDateTime,
              targetPath: '/ciisUser/task-management',
            },
            priority: 'high',
          });
        }
        void 0;
      } catch (taskError) {
        console.error("Failed to create auto-task for meeting:", taskError);
      }
    }

    res.json({ success: true, meetings: createdMeetings, meeting: createdMeetings[0] });
  } catch (err) {
    console.error("Create Meeting Error:", err);
    res.status(500).json({ error: err.message });
  }
};

 
const updateMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { title, description, date, time, recurring, attendees, link } = req.body;

    const meeting = await findCompanyMeeting(req, meetingId);
    if (!meeting) {
      return res.status(404).json({ error: "Meeting not found" });
    }
    if (!isMeetingCreator(req, meeting) && !(await canManageMeetings(req, 'edit'))) {
      return res.status(403).json({ error: "Only the person who created this meeting can change it" });
    }

    
    cancelMeetingReminder(meetingId);

    
    meeting.title = title || meeting.title;
    meeting.description = description !== undefined ? description : meeting.description;
    meeting.date = date ? new Date(date) : meeting.date;
    meeting.time = time || meeting.time;
    meeting.recurring = recurring || meeting.recurring;
    meeting.attendees = attendees || meeting.attendees;
    const wasCiisMeet = meeting.mode === "ciis";
    const wantsCiisMeet = req.body.mode ? req.body.mode === "ciis" : wasCiisMeet;
    if (wantsCiisMeet) {
      if (!meeting.meetingCode) meeting.meetingCode = await meetingService.generateMeetingCode();
      meeting.mode = "ciis";
      meeting.link = meetingService.buildMeetingLink(meeting.meetingCode);
    } else {
      meeting.mode = "external";
      meeting.link = link !== undefined ? link : meeting.link;
    }
    meeting.set(readMeetingOptions(req.body));

    await meeting.save();

    // CIIS Meet: upcoming occurrences (and their tasks) follow the new details.
    try {
      if (wantsCiisMeet) {
        await meetingService.syncUpcomingSessions(meeting);
        if (!wasCiisMeet) await meetingService.setupNewMeeting(meeting, req.user);
      } else if (wasCiisMeet) {
        await meetingService.cancelUpcomingSessions(meeting._id, req.user?._id, "The meeting moved to an external link");
      }
    } catch (syncError) {
      console.error("Failed to update CIIS meeting sessions:", syncError);
    }

    
    scheduleMeetingReminder(meeting);

    
    const existingViews = await MeetingView.find({ meetingId });
    const existingUserIds = existingViews.map(v => v.userId.toString());

    const newViews = meeting.attendees
      .filter(attendeeId => !existingUserIds.includes(attendeeId.toString()))
      .map(attendeeId => ({ meetingId, userId: attendeeId }));
    if (newViews.length) await MeetingView.insertMany(newViews);

    
    await notifyDirectUsers({
      userIds: meeting.attendees,
      targetPath: '/ciisUser/employee-meeting',
      type: 'meeting_updated',
      title: 'Meeting Details Updated',
      message: `${req.user?.name || 'Admin'} updated meeting "${meeting.title}" to ${new Date(meeting.date).toDateString()} at ${meeting.time}`,
      actor: req.user?._id || meeting.createdBy,
      data: {
        meetingId: meeting._id,
        title: meeting.title,
        date: meeting.date,
        time: meeting.time,
      },
      priority: 'high',
    });

    
    for (const emp of await attendeeEmails(meeting.attendees)) {
      if (emp && emp.email) {
        const joinText = meeting.link ? `<p><b>Join Meeting Link:</b> <a href="${meeting.link}" target="_blank" rel="noopener noreferrer">${meeting.link}</a></p>` : "";
        const html = `
          <h3>📅 Meeting Details Updated</h3>
          <p>Hi ${emp.name || 'Team Member'},</p>
          <p>Please note that the details of your scheduled meeting <b>"${meeting.title}"</b> have been updated.</p>
          <p><b>New Details:</b></p>
          <p><b>Title:</b> ${meeting.title}</p>
          <p><b>Description:</b> ${meeting.description || "-"}</p>
          <p><b>Date:</b> ${new Date(meeting.date).toDateString()}</p>
          <p><b>Time:</b> ${meeting.time}</p>
          ${joinText}
          <p>See you there!</p>
        `;
        await sendEmail(emp.email, `📅 Meeting Details Updated: ${meeting.title}`, html, {
          skipNotification: true,
        });
      }
    }

    res.json({ success: true, meeting });
  } catch (err) {
    console.error("Update Meeting Error:", err);
    res.status(500).json({ error: err.message });
  }
};

 
const getUserMeetings = async (req, res) => {
  try {
    const isSelf = String(req.params.userId) === String(req.user?._id || req.user?.id || '');
    if (!isSelf && !(await canManageMeetings(req, 'view'))) {
      return res.status(403).json({ error: "You can only see your own meetings" });
    }
    if (!isSelf) {
      const branchUserIds = await scopedUserIds(req.user);
      if (branchUserIds && !branchUserIds.some(id => String(id) === String(req.params.userId))) {
        return res.status(403).json({ error: "This employee is not in your branches" });
      }
    }
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 25, maxLimit: 100 });
    const filter = {
      attendees: req.params.userId,
      companyCode: callerCompanyCode(req)
    };

    const [userMeetings, total] = await Promise.all([
      Meeting.find(filter)
        .sort({ date: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Meeting.countDocuments(filter)
    ]);

    const meetingIds = userMeetings.map(meeting => meeting._id);
    const views = await MeetingView.find({
      userId: req.params.userId,
      meetingId: { $in: meetingIds }
    }).lean();

    const live = await liveMeetingInfo();
    const data = withLiveInfo(userMeetings, live).map((m) => {
      const v = views.find((vv) => vv.meetingId.toString() === m._id.toString());
      return {
        ...m,
        viewed: v ? v.viewed : false,
        viewedAt: v ? v.viewedAt : null,
      };
    });

    res.json({
      success: true,
      data,
      meetings: data,
      count: data.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total })
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

 
const markAsViewed = async (req, res) => {
  try {
    const { meetingId } = req.body;
    // Only the logged-in user can mark their own view.
    const userId = req.user._id;
    if (!meetingId)
      return res.status(400).json({ error: "Missing meetingId/userId" });

    await MeetingView.updateOne(
      { meetingId, userId },
      { viewed: true, viewedAt: new Date() },
      { upsert: false }
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

 
const getViewStatus = async (req, res) => {
  try {
    const meeting = await findCompanyMeeting(req, req.params.meetingId).select("_id").lean();
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });
    const data = await MeetingView.find({ meetingId: req.params.meetingId }).populate(
      "userId",
      "name email"
    );
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

const getAllMeetings = async (req, res) => {
  try {
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 25, maxLimit: 100 });
    // Previously no companyCode meant every company's meetings; the client-supplied code is ignored now.
    const filter = { companyCode: callerCompanyCode(req) };
    // Branch-limited viewers (not owner/admin): meetings with someone from their branches.
    const branchUserIds = await scopedUserIds(req.user);
    if (branchUserIds) filter.$or = [{ attendees: { $in: branchUserIds } }, { createdBy: { $in: branchUserIds } }];
    const [meetings, total] = await Promise.all([
      Meeting.find(filter)
        .sort({ date: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Meeting.countDocuments(filter)
    ]);
    const live = await liveMeetingInfo();
    const meetingsWithLive = withLiveInfo(meetings, live);
    res.json({
      success: true,
      data: meetingsWithLive,
      meetings: meetingsWithLive,
      count: meetingsWithLive.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total })
    });
  } catch (error) {
    console.error("Get All Meetings Error:", error);
    res.status(500).json({ error: error.message });
  }
};

 
const deleteMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;

    if (!meetingId) {
      return res.status(400).json({ error: "Meeting ID required" });
    }

    
    const meeting = await findCompanyMeeting(req, meetingId).select("_id createdBy").lean();
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });
    if (!isMeetingCreator(req, meeting) && !(await canManageMeetings(req, 'delete'))) {
      return res.status(403).json({ error: "Only the person who created this meeting can delete it" });
    }

    cancelMeetingReminder(meetingId);

    try {
      await meetingService.cancelUpcomingSessions(meetingId, req.user?._id, "The meeting was deleted");
    } catch (cancelError) {
      console.error("Failed to cancel meeting tasks:", cancelError);
    }

    await Meeting.findByIdAndDelete(meetingId);

    
    await MeetingView.deleteMany({ meetingId });

    res.json({ success: true, message: "Meeting deleted successfully" });

  } catch (error) {
    console.error("Delete Meeting Error:", error);
    res.status(500).json({ error: error.message });
  }
};

// ---- CIIS Meet ---------------------------------------------------------------------------------
const publicMeetingCard = (meeting, extra = {}) => ({
  _id: meeting._id,
  title: meeting.title,
  description: meeting.description || "",
  date: meeting.date,
  time: meeting.time,
  duration: meeting.duration || 30,
  recurring: meeting.recurring || "No",
  meetingCode: meeting.meetingCode,
  link: meeting.link,
  status: meeting.status || "scheduled",
  settings: meeting.settings || {},
  ...extra,
});

// What the meeting link page needs before joining. Only people from the same company get details.
const getMeetingByCode = async (req, res) => {
  try {
    const code = meetingService.normalizeMeetingCode(req.params.code);
    const meeting = await Meeting.findOne({ meetingCode: code, mode: "ciis" })
      .populate("createdBy", "name avatar profileImage")
      .lean();
    if (!meeting) return res.status(404).json({ success: false, reason: "not_found", message: "This meeting link is not valid." });
    const companyCode = String(callerCompanyCode(req) || "").toUpperCase();
    if (!companyCode || companyCode !== String(meeting.companyCode || "").toUpperCase()) {
      return res.status(403).json({ success: false, reason: "other_company", message: "This meeting belongs to another company." });
    }
    if (meeting.status === "cancelled") {
      return res.status(410).json({ success: false, reason: "cancelled", message: "This meeting was cancelled." });
    }
    const userId = String(req.user?._id || req.user?.id || "");
    const hostId = String(meeting.createdBy?._id || meeting.createdBy || "");
    const occurrence = meetingService.getJoinOccurrence(meeting, new Date());
    const live = occurrence ? await callStore.get(meetingService.callIdFor(meeting, occurrence)) : null;
    const joined = Object.values(live?.participants || {}).filter(p => p.status === "joined");
    res.json({
      success: true,
      meeting: publicMeetingCard(meeting, {
        host: { _id: hostId, name: meeting.createdBy?.name || "Host" },
        isHost: hostId === userId,
        isInvited: hostId === userId || (meeting.attendees || []).some(id => String(id) === userId),
        occurrenceStart: occurrence,
        occurrenceEnd: occurrence ? new Date(occurrence.getTime() + meetingService.durationMs(meeting)) : null,
        // The mobile app opens its call screen with this id before it sends meeting:join.
        callId: occurrence ? meetingService.callIdFor(meeting, occurrence) : null,
        live: {
          participantsCount: joined.length,
          names: joined.map(p => p.user?.name).filter(Boolean).slice(0, 5),
        },
      }),
    });
  } catch (error) {
    console.error("Get meeting by code error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// "Start instant meeting": a CIIS meeting that starts now; attendees get the task right away.
const createInstantMeeting = async (req, res) => {
  try {
    if (!(await canManageMeetings(req, 'create')) && !(await canManageMeetings(req, 'edit'))) {
      return res.status(403).json({ error: "You cannot start meetings" });
    }
    const now = new Date();
    const companyCode = callerCompanyCode(req);
    const attendees = [...new Set((Array.isArray(req.body.attendees) ? req.body.attendees : []).map(String))];
    const meetingCode = await meetingService.generateMeetingCode();
    const meeting = await Meeting.create({
      title: String(req.body.title || "").trim() || `${req.user?.name || "Team"}'s meeting`,
      description: req.body.description || "",
      date: now,
      time: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
      recurring: "No",
      createdBy: req.user._id,
      attendees,
      companyCode,
      mode: "ciis",
      meetingCode,
      link: meetingService.buildMeetingLink(meetingCode),
      isInstant: true,
      ...readMeetingOptions(req.body),
    });
    if (attendees.length) {
      await MeetingView.insertMany(attendees.map(userId => ({ meetingId: meeting._id, userId }))).catch(() => {});
      await notifyDirectUsers({
        userIds: attendees,
        targetPath: meetingService.meetingPath(meetingCode),
        type: 'meeting_created',
        title: 'Meeting started',
        message: `${req.user?.name || 'Admin'} started "${meeting.title}". Join now.`,
        actor: req.user?._id,
        data: { meetingId: meeting._id, title: meeting.title, link: meeting.link },
        priority: 'high',
      }).catch(() => {});
      await meetingService.setupNewMeeting(meeting, req.user);
    }
    res.json({ success: true, meeting });
  } catch (error) {
    console.error("Instant meeting error:", error);
    res.status(500).json({ error: error.message });
  }
};

// Attendance per occurrence: who joined, when, for how long; who was invited but never came.
const getMeetingSessions = async (req, res) => {
  try {
    const meeting = await findCompanyMeeting(req, req.params.meetingId).populate("attendees", "name email avatar profileImage").lean();
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });
    const userId = String(req.user?._id || req.user?.id || "");
    const isAttendee = (meeting.attendees || []).some(user => String(user._id) === userId);
    if (!isMeetingCreator(req, meeting) && !isAttendee && !(await canManageMeetings(req, 'view'))) {
      return res.status(403).json({ error: "You cannot see this meeting" });
    }
    const sessions = await MeetingSession.find({ meeting: meeting._id })
      .sort({ scheduledStart: -1 })
      .limit(Math.min(50, Number(req.query.limit) || 10))
      .lean();
    const invited = (meeting.attendees || []).map(user => ({ _id: String(user._id), name: user.name, email: user.email }));
    const data = sessions.map(session => {
      const byUser = new Map((session.attendance || []).map(entry => [String(entry.user), entry]));
      return {
        _id: session._id,
        occurrenceKey: session.occurrenceKey,
        scheduledStart: session.scheduledStart,
        scheduledEnd: session.scheduledEnd,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        task: session.task,
        notes: session.notes || "",
        chatCount: (session.chat || []).length,
        attended: (session.attendance || []).map(entry => ({
          user: String(entry.user),
          name: entry.name,
          invited: entry.invited,
          firstJoinedAt: entry.firstJoinedAt,
          lastLeftAt: entry.lastLeftAt,
          totalSeconds: Math.round(entry.totalSeconds || 0),
          joins: entry.joins,
          taskCompletedAt: entry.taskCompletedAt,
        })),
        absent: invited.filter(user => !byUser.has(user._id)),
      };
    });
    res.json({ success: true, meeting: publicMeetingCard(meeting), sessions: data });
  } catch (error) {
    console.error("Meeting sessions error:", error);
    res.status(500).json({ error: error.message });
  }
};

const getSessionChat = async (req, res) => {
  try {
    const session = await MeetingSession.findOne({ _id: req.params.sessionId, companyCode: callerCompanyCode(req) }).lean();
    if (!session) return res.status(404).json({ error: "Not found" });
    const meeting = await Meeting.findById(session.meeting).select("createdBy attendees").lean();
    const userId = String(req.user?._id || req.user?.id || "");
    const allowed = isMeetingCreator(req, meeting)
      || (meeting?.attendees || []).some(id => String(id) === userId)
      || (session.attendance || []).some(entry => String(entry.user) === userId)
      || (await canManageMeetings(req, 'view'));
    if (!allowed) return res.status(403).json({ error: "You cannot see this chat" });
    res.json({ success: true, chat: session.chat || [], notes: session.notes || "" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Minutes of the meeting: host or meeting managers.
const updateSessionNotes = async (req, res) => {
  try {
    const session = await MeetingSession.findOne({ _id: req.params.sessionId, companyCode: callerCompanyCode(req) });
    if (!session) return res.status(404).json({ error: "Not found" });
    const meeting = await Meeting.findById(session.meeting).select("createdBy").lean();
    if (!isMeetingCreator(req, meeting) && !(await canManageMeetings(req, 'edit'))) {
      return res.status(403).json({ error: "Only the host can write the minutes" });
    }
    session.notes = String(req.body.notes || "").slice(0, 20000);
    await session.save();
    res.json({ success: true, notes: session.notes });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  getMeetingByCode,
  createInstantMeeting,
  getMeetingSessions,
  getSessionChat,
  updateSessionNotes,
  createMeeting,
  updateMeeting,
  getUserMeetings,
  markAsViewed,
  getViewStatus,
  getAllMeetings, 
  deleteMeeting,
};
void 0;

const express = require("express");
const dotenv = require("dotenv");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const connectDB = require("./config/db");
const path = require("path");
const schedule = require('node-schedule');
const http = require('http');
const socketIo = require('socket.io');
const mongoose = require('mongoose');
const { protect, restrictTo, invalidateAuthUser } = require("./middleware/authMiddleware");

dotenv.config({ path: path.join(__dirname, ".env") });
dotenv.config();

const requiredEnvVars = ["JWT_SECRET"];
const missingEnvVars = requiredEnvVars.filter((name) => !process.env[name]);
if (missingEnvVars.length > 0) {
  throw new Error(`Missing required environment variables: ${missingEnvVars.join(", ")}`);
}

require('./services/subscriptionReminderService');
// Registers the hourly work-anniversary email job.
require('./services/workAnniversaryService');
const { runAutoClockOutSweep } = require('./HR-CDS/cron/forceClockOut');
const { cleanRecurringTasksForAbsentUser } = require('./HR-CDS/cron/recurringTasks');

const app = express();


const server = http.createServer(app);


app.set("trust proxy", 1);
app.disable("x-powered-by");

// Keep request profiling development-only so production logs and latency stay
// unchanged. The path intentionally excludes query strings and request data.
if (process.env.NODE_ENV === "development" || process.env.ENABLE_API_TIMING === "true") {
  app.use((req, res, next) => {
    const startedAt = process.hrtime.bigint();

    res.once("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const responseSize = res.getHeader("content-length");
      const sizeSuffix = responseSize ? ` size=${responseSize}b` : "";
      const endpoint = String(req.originalUrl || req.path).split("?", 1)[0];
      console.log(
        `[api-timing] ${req.method} ${endpoint} -> ${res.statusCode} ${durationMs.toFixed(1)}ms${sizeSuffix}`
      );
    });

    next();
  });
}

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");

  const requestUrl = String(req.originalUrl || req.path || "").toLowerCase();
  const isEmbeddableResource =
    requestUrl.startsWith("/api/uploads") ||
    requestUrl.startsWith("/uploads") ||
    requestUrl.includes("/documents/") ||
    /\.(pdf|png|jpe?g|gif|webp|svg|docx?|xlsx?)$/i.test(requestUrl);

  if (isEmbeddableResource) {
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader(
      "Content-Security-Policy",
      "frame-ancestors 'self' https://ciisnetwork.com https://backendciisnetwork.com http://localhost:* http://127.0.0.1:* https://*.ciisnetwork.in https://ciisnetwork.com https://*.ciisnetwork.com"
    );
  } else {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; connect-src 'self' https://backendcds.ciisnetwork.in wss://backendcds.ciisnetwork.in https://*.ciisnetwork.com https://*.ciisnetwork.in; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; frame-ancestors 'none'"
    );
  }

  next();
});


const dbConnectionPromise = connectDB();
if (dbConnectionPromise && typeof dbConnectionPromise.then === 'function') {
  dbConnectionPromise.then(() => {
    try {
      require('./services/ai/groqKeyManager').refreshKeyCache().catch(() => {});
    } catch {}
  }).catch(() => {});
}

const envOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map(o => o.trim())
  .filter(Boolean);

const allowedOrigins = [
  "https://ciisnetwork.com",
  "https://backendciisnetwork.com",
  "https://ciisnetwork.in",
  "https://ciisnetwork.com",
  "https://www.ciisnetwork.com",
  "app://ciis",
  "capacitor://localhost",
  "ionic://localhost",
  ...envOrigins
];

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  if (process.env.NODE_ENV !== "production" && origin === "null") return true;

  try {
    const { hostname } = new URL(origin);
    return hostname === "localhost" || hostname === "127.0.0.1";
  } catch {
    return false;
  }
};

const sensitiveActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});


const Task = require("./HR-CDS/models/Task");
const ClientTask = require("./HR-CDS/models/ClientTask");
const { Project } = require("./HR-CDS/models/Project");
const Attendance = require("./HR-CDS/models/Attendance");
const Holiday = require("./HR-CDS/models/Holiday");
const User = require("./models/User");
const Leave = require("./HR-CDS/models/Leave");
require("./models/Company");
const { notifyDirectUsers, sendSystemNotification } = require("./HR-CDS/utils/systemNotificationService");
const { sendEmail } = require("./utils/sendEmail");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const INITIAL_DB_JOB_DELAY_MS = Number(process.env.INITIAL_DB_JOB_DELAY_MS || 60000);
const MAX_CRON_TASK_BATCH_SIZE = Number(process.env.MAX_CRON_TASK_BATCH_SIZE || 500);
const runningDbJobs = new Set();
const REMINDER_INTERVAL_MS = {
  hourly: 60 * 60 * 1000,
  halfHourly: 30 * 60 * 1000,
  oneHourBefore: 60 * 60 * 1000,
};
const REMINDER_LABELS = {
  hourly: "Every 1 hour",
  halfHourly: "Every 30 minutes",
  oneHourBefore: "1 hour before due time",
  custom: "Scheduled reminder",
};

process.on('unhandledRejection', error => {
  console.error('Unhandled promise rejection:', error);
});

process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error);
  if (error?.code === 'ECONNRESET' || error?.code === 'EPIPE' || error?.code === 'ETIMEDOUT' || isTransientMongoError(error)) {
    console.warn('Recovered from transient connection error:', error.message);
    return;
  }
});

const isDbReady = () => mongoose.connection.readyState === 1;

const isTransientMongoError = error => {
  const message = String(error?.message || '').toLowerCase();
  const transientNames = new Set([
    'MongoNetworkError',
    'MongoNetworkTimeoutError',
    'MongoServerSelectionError',
  ]);
  const transientCodes = new Set(['EPIPE', 'ECONNRESET', 'ETIMEDOUT']);
  const hasRetryableLabel =
    error?.hasErrorLabel?.('RetryableReadError') ||
    error?.hasErrorLabel?.('RetryableWriteError') ||
    error?.errorLabelSet?.has?.('RetryableReadError') ||
    error?.errorLabelSet?.has?.('RetryableWriteError');

  return transientNames.has(error?.name) ||
    transientCodes.has(error?.code) ||
    hasRetryableLabel ||
    message.includes('socket has been ended') ||
    message.includes('connection timed out') ||
    message.includes('server selection timed out') ||
    /\bconnection\b.*\btimed out\b/.test(message);
};

const runDbJobWithRetry = async (label, job, { retries = 2, delayMs = 1000 } = {}) => {
  if (!isDbReady()) {
    console.warn(`⚠️ ${label} skipped: MongoDB not connected`, {
      readyState: mongoose.connection.readyState,
    });
    return null;
  }

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      return await job();
    } catch (error) {
      if (!isTransientMongoError(error) || attempt > retries) {
        console.error(`❌ ${label} failed:`, error);
        return null;
      }

      console.warn(`⚠️ ${label} transient MongoDB error, retrying`, {
        attempt,
        retries,
        retryInMs: delayMs * attempt,
        message: error.message,
        code: error.code,
        readyState: mongoose.connection.readyState,
      });
      await sleep(delayMs * attempt);
    }
  }

  return null;
};

const runDbJobOnce = async (label, job, options) => {
  if (runningDbJobs.has(label)) {
    console.warn(`${label} skipped: previous run is still active`);
    return null;
  }

  runningDbJobs.add(label);
  try {
    return await runDbJobWithRetry(label, job, options);
  } catch (error) {
    console.error(`${label} crashed unexpectedly:`, error);
    return null;
  } finally {
    runningDbJobs.delete(label);
  }
};

const { scheduledJobsEnabled } = require('./utils/scheduledJobs');

const scheduleDbJob = (cronExpression, label, job, options) => {
  if (!scheduledJobsEnabled()) return null;
  return schedule.scheduleJob(cronExpression, () => {
    runDbJobOnce(label, job, options);
  });
};

const getTaskCompanyCode = (task) => {
  const companyCode =
    task.companyCode ||
    task.createdBy?.companyCode ||
    task.createdBy?.company?.companyCode ||
    task.assignedUsers?.find((user) => user?.companyCode)?.companyCode ||
    task.assignedUsers?.find((user) => user?.company?.companyCode)?.company?.companyCode;

  return typeof companyCode === 'string' ? companyCode.trim().toUpperCase() : companyCode;
};

const escapeHtml = value => String(value || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const formatTaskDueDate = dueDateTime => {
  const dueDate = new Date(dueDateTime);
  if (Number.isNaN(dueDate.getTime())) return 'the scheduled due time';

  return dueDate.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: process.env.TZ || 'Asia/Kolkata',
    hour12: true,
  });
};

const buildPendingTaskReminderEmail = ({ userName, taskTitle, dueDateText }) => `
  <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #1f2937; padding: 20px;">
    <h2 style="margin: 0 0 12px; color: #111827;">Pending Task Reminder</h2>
    <p>Hello <strong>${escapeHtml(userName || 'User')}</strong>,</p>
    <p>Your task <strong>${escapeHtml(taskTitle)}</strong> is still pending.</p>
    <p>This is a reminder that the task is due at <strong>${escapeHtml(dueDateText)}</strong>. Please complete it before the due time.</p>
    <p style="margin-top: 20px;">Regards,<br/>CIIS Network</p>
    <p style="font-size: 12px; color: #6b7280;">This is an automated reminder. Please do not reply to this email.</p>
  </div>
`;

const getTaskReminderDueOptions = (task, now = new Date()) => {
  const settings = task?.reminderSettings || {};
  if (!settings.enabled) return [];
  const due = new Date(task.dueDateTime || task.dueDate);
  if (Number.isNaN(due.getTime()) || due <= now) return [];

  const diffMs = due.getTime() - now.getTime();
  const sentKeys = new Set((settings.sentKeys || []).map(String));
  const toleranceMs = 90 * 1000;
  const dueIso = due.toISOString();
  const results = [];

  // 1. Preset interval options
  (settings.options || []).forEach(option => {
    if (['custom', 'interval', 'beforeDue'].includes(option)) return;
    const interval = REMINDER_INTERVAL_MS[option];
    if (!interval) return;
    const remainder = diffMs % interval;
    const nearInterval = remainder <= toleranceMs || interval - remainder <= toleranceMs;
    if (!nearInterval) return;
    if (option === 'oneHourBefore' && Math.abs(diffMs - interval) > toleranceMs) return;
    const slot = Math.round(diffMs / interval);
    const key = `${option}:${dueIso}:${slot}`;
    if (!sentKeys.has(key)) {
      results.push({
        option,
        key,
        label: REMINDER_LABELS[option] || 'task',
        due,
      });
    }
  });

  // 2. Custom repeat interval in minutes
  const repeatIntervalMinutes = Number(settings.repeatIntervalMinutes);
  if (Number.isFinite(repeatIntervalMinutes) && repeatIntervalMinutes > 0) {
    const intervalMs = repeatIntervalMinutes * 60 * 1000;
    const remainder = diffMs % intervalMs;
    const nearInterval = remainder <= toleranceMs || intervalMs - remainder <= toleranceMs;
    if (nearInterval) {
      const slot = Math.round(diffMs / intervalMs);
      const key = `interval:${repeatIntervalMinutes}:${dueIso}:${slot}`;
      if (!sentKeys.has(key)) {
        results.push({
          option: 'interval',
          key,
          label: `Every ${repeatIntervalMinutes} minutes`,
          due,
        });
      }
    }
  }

  // 3. Custom minutes before due time
  const minutesBeforeDue = Number(settings.minutesBeforeDue);
  if (Number.isFinite(minutesBeforeDue) && minutesBeforeDue > 0) {
    const beforeDueMs = minutesBeforeDue * 60 * 1000;
    const targetReminderTime = new Date(due.getTime() - beforeDueMs);
    const diffTargetMs = targetReminderTime.getTime() - now.getTime();
    if (diffTargetMs <= toleranceMs && diffTargetMs >= -120 * 1000) {
      const key = `beforeDue:${minutesBeforeDue}:${dueIso}`;
      if (!sentKeys.has(key)) {
        results.push({
          option: 'beforeDue',
          key,
          label: `${minutesBeforeDue} minutes before due time (${formatTaskDueDate(targetReminderTime)})`,
          due,
        });
      }
    }
  }

  // 4. One-time specific date/time reminder
  if (settings.reminderTime) {
    const customReminder = new Date(settings.reminderTime);
    if (!Number.isNaN(customReminder.getTime())) {
      const diffCustomMs = customReminder.getTime() - now.getTime();
      if (diffCustomMs <= toleranceMs && diffCustomMs >= -120 * 1000) {
        const key = `custom:${customReminder.toISOString()}`;
        if (!sentKeys.has(key)) {
          results.push({
            option: 'custom',
            key,
            label: `Scheduled reminder at ${formatTaskDueDate(customReminder)}`,
            due,
          });
        }
      }
    }
  }

  return results;
};

// app1 and app2 both run this cron against the same database. Recording the slot key first, atomically,
// lets exactly one instance send each reminder. Raw collection writes avoid bumping __v, so a user saving
// the same task at that moment does not hit a version conflict.
const claimReminderSlot = async (Model, unsentFilter, keysPath, key) => {
  const result = await Model.collection.updateOne(unsentFilter, { $addToSet: { [keysPath]: key } });
  return result.modifiedCount === 1;
};

const sendReminderForTask = async ({ task, recipients, title, taskTitle, taskType, dueDate, reminder }) => {
  const userIds = [...new Set((recipients || []).map(user => String(user?._id || user?.id || user || '')).filter(Boolean))];
  if (!userIds.length) return 0;
  const dueDateText = formatTaskDueDate(dueDate);

  await notifyDirectUsers({
    userIds,
    targetPath: '/ciisUser/task-management',
    type: 'task_due_reminder',
    title,
    message: `${taskType} "${taskTitle}" is due at ${dueDateText}. Reminder: ${reminder.label}.`,
    data: {
      taskId: task._id,
      taskTitle,
      taskType,
      dueDateTime: dueDate,
      reminderOption: reminder.option,
    },
    priority: 'high',
    dedupe: false,
  });

  return userIds.length;
};


const io = socketIo(server, {
  cors: {
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
      } else {
        void 0;
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Permanent-Delete", "x-company-code", "companyCode", "X-Company-Code", "X-Page-Path", "X-Client-App"]
  },
  transports: ['websocket', 'polling'],
  allowEIO3: true,
  pingTimeout: 60000,
  pingInterval: 25000
});


global.io = io;

const { attachRedisAdapter, getRedis } = require('./HR-CDS/socket/redis');

const initializeSocket = require('./HR-CDS/socket/index.js');


initializeSocket(io);


const checkAndMarkOverdueTasks = async () => {
  try {
    void 0;

    const now = new Date();


    const overdueTasks = await Task.find({
      dueDateTime: { $lt: now },
      isActive: true,
      $or: [
        { overallStatus: { $in: ['pending', 'in-progress', 'reopen'] } },
        {
          'statusByUser.status': { $in: ['pending', 'in-progress', 'reopen'] }
        }
      ]
    })
      .populate('assignedUsers', 'name email companyCode company')
      .populate('createdBy', 'name email companyCode company')
      .sort({ dueDateTime: 1 })
      .limit(MAX_CRON_TASK_BATCH_SIZE);

    void 0;

    let markedCount = 0;
    let notificationCount = 0;

    for (const task of overdueTasks) {
      try {
        const wasUpdated = task.checkAndMarkOverdue();

        if (wasUpdated) {
          if (!task.companyCode) {
            const companyCode = getTaskCompanyCode(task);
            if (!companyCode) {
              console.error(`❌ Cannot mark task ${task._id} overdue: companyCode is missing`);
              continue;
            }
            task.companyCode = companyCode;
          }

          await task.save();
          markedCount++;


          for (const assignedUser of task.assignedUsers) {
            try {

              const userId = assignedUser._id || assignedUser.id || assignedUser;

              if (!userId) {
                console.error('❌ Invalid user object:', assignedUser);
                continue;
              }

              void 0;

              await notifyDirectUsers({
                userIds: [userId],
                targetPath: '/ciisUser/task-management',
                title: 'Task Marked as Overdue',
                message: `Task "${task.title}" has been automatically marked as overdue.`,
                type: 'task_overdue',
                data: {
                  taskId: task._id,
                  taskTitle: task.title,
                  dueDate: task.dueDateTime,
                  markedAt: new Date()
                },
                priority: 'high',
              });

              notificationCount++;
              void 0;
            } catch (notifyError) {
              console.error(`❌ Error creating notification for user:`, notifyError.message);
            }
          }
        }
      } catch (taskError) {
        console.error(`Error processing task ${task._id}:`, taskError);
      }
    }

    void 0;

  } catch (error) {
    if (isTransientMongoError(error)) throw error;
    console.error('❌ Error in overdue tasks check:', error);
  }
};

const sendPendingTaskReminders = async () => {
  try {
    const now = new Date();
    const oneHourFromNow = new Date(now.getTime() + 60 * 60 * 1000);
    const tasks = await Task.find({
      isActive: true,
      dueDateTime: { $gt: now, $lte: oneHourFromNow },
      'statusByUser.status': 'pending',
    })
      .populate('assignedUsers', 'name email')
      .select('title assignedUsers statusByUser dueDateTime')
      .sort({ dueDateTime: 1 })
      .limit(MAX_CRON_TASK_BATCH_SIZE);

    for (const task of tasks) {
      const dueDateText = formatTaskDueDate(task.dueDateTime);
      const dueTimestamp = new Date(task.dueDateTime).getTime();
      const usersById = new Map(
        (task.assignedUsers || []).map(user => [String(user._id || user.id || user), user])
      );
      const pendingStatuses = (task.statusByUser || []).filter(item => {
        if (item.status !== 'pending' || !item.user) return false;
        const reminderDueTimestamp = item.pendingDueReminderDueAt
          ? new Date(item.pendingDueReminderDueAt).getTime()
          : null;
        return reminderDueTimestamp !== dueTimestamp;
      });

      if (!pendingStatuses.length) continue;

      for (const statusItem of pendingStatuses) {
        const userId = statusItem.user.toString();
        const assignedUser = usersById.get(userId);

        try {
          await notifyDirectUsers({
            userIds: [userId],
            targetPath: '/ciisUser/task-management',
            type: 'task_pending_reminder',
            title: 'Pending Task Reminder',
            message: `Your task "${task.title}" is still pending. Please complete it before the due time.`,
            data: { taskId: task._id, taskTitle: task.title, dueDateTime: task.dueDateTime },
            priority: 'high',
          });

          if (assignedUser?.email) {
            await sendEmail(
              assignedUser.email,
              `Pending Task Reminder: ${task.title}`,
              buildPendingTaskReminderEmail({
                userName: assignedUser.name,
                taskTitle: task.title,
                dueDateText,
              }),
              {
                skipNotification: true,
                priority: 'high',
                text: `Hello ${assignedUser.name || 'User'}, your task "${task.title}" is still pending and is due at ${dueDateText}. Please complete it before the due time.`,
              }
            );
          }

          statusItem.pendingDueReminderSentAt = new Date();
          statusItem.pendingDueReminderDueAt = task.dueDateTime;
        } catch (reminderError) {
          console.error(`❌ Pending task reminder failed for task ${task._id} and user ${userId}:`, reminderError.message);
        }
      }

      await task.save();
    }
  } catch (error) {
    if (isTransientMongoError(error)) throw error;
    console.error('❌ Pending task reminder failed:', error.message);
  }
};

// "Call <lead> now": one push to the agent about 5 minutes before each pending CRM follow-up.
const CRM_FOLLOW_UP_REMINDER_LEAD_MS = 5 * 60 * 1000;
const sendCrmFollowUpReminders = async () => {
  const FollowUp = require('./models/Followup');
  const now = new Date();
  const due = await FollowUp.find({
    status: 'pending',
    reminderSentAt: null,
    // Follow-ups that passed more than a minute ago are not reminded (e.g. after downtime or a deploy).
    date: { $gt: new Date(now.getTime() - 60 * 1000), $lte: new Date(now.getTime() + CRM_FOLLOW_UP_REMINDER_LEAD_MS) }
  }).select('_id').limit(MAX_CRON_TASK_BATCH_SIZE).lean();

  for (const { _id } of due) {
    // Claim first so a second server instance does not send the same reminder.
    const followUp = await FollowUp.findOneAndUpdate(
      { _id, reminderSentAt: null },
      { $set: { reminderSentAt: now } },
      { new: true }
    ).lean();
    if (!followUp?.agent) continue;
    const leadName = followUp.leadName || 'your lead';
    try {
      await notifyDirectUsers({
        userIds: [followUp.agent],
        company: followUp.company,
        type: 'crm_followup_reminder',
        title: `Call ${leadName} now`,
        message: `Follow-up at ${formatTaskDueDate(followUp.date)}${followUp.note ? ` - ${followUp.note}` : ''}. Tap to open the lead.`,
        targetPath: `/ciisUser/telecaller/call-workspace/${followUp.lead}`,
        targetScreen: 'Telecaller Call Workspace',
        data: {
          leadId: String(followUp.lead),
          followUpId: String(followUp._id),
          leadPhone: followUp.leadPhone || '',
        },
        priority: 'high',
      });
    } catch (error) {
      console.error('CRM follow-up reminder failed:', error.message);
    }
  }
};

const sendConfiguredTaskReminders = async () => {
  try {
    const now = new Date();
    const tasks = await Task.find({
      isActive: true,
      dueDateTime: { $gt: now },
      'reminderSettings.enabled': true,
      overallStatus: { $nin: ['completed', 'approved', 'rejected', 'cancelled', 'overdue', 'onhold'] },
    })
      .populate('assignedUsers', 'name email')
      .populate('createdBy', 'name email')
      .select('title assignedUsers statusByUser dueDateTime reminderSettings overallStatus createdBy taskFor')
      .sort({ dueDateTime: 1 })
      .limit(MAX_CRON_TASK_BATCH_SIZE);

    for (const task of tasks) {
      const dueReminders = getTaskReminderDueOptions(task, now);
      if (!dueReminders.length) continue;
      const usersById = new Map((task.assignedUsers || []).map(user => [String(user._id || user.id || user), user]));
      const pendingUserIds = (task.statusByUser || [])
        .filter(item => ['pending', 'in-progress', 'reopen'].includes(String(item.status || '').toLowerCase()) && item.user)
        .map(item => String(item.user));
      let recipients = pendingUserIds.length
        ? pendingUserIds.map(userId => usersById.get(userId) || userId)
        : (task.assignedUsers && task.assignedUsers.length ? task.assignedUsers : []);
      if (!recipients.length && task.createdBy) {
        recipients = [task.createdBy];
      }
      const isPersonal = task.taskFor === 'self';
      const taskType = isPersonal ? 'Personal Task' : 'Assigned Task';
      const reminderTitle = isPersonal ? 'Personal Task Reminder' : 'Task Reminder';

      for (const reminder of dueReminders) {
        if (!await claimReminderSlot(Task, { _id: task._id, 'reminderSettings.sentKeys': { $ne: reminder.key } }, 'reminderSettings.sentKeys', reminder.key)) continue;
        await sendReminderForTask({
          task,
          recipients,
          title: reminderTitle,
          taskTitle: task.title,
          taskType,
          dueDate: task.dueDateTime,
          reminder,
        });
      }
    }

    const clientTasks = await ClientTask.find({
      dueDate: { $gt: now },
      completed: { $ne: true },
      status: { $nin: ['completed', 'overdue', 'onhold'] },
      'reminderSettings.enabled': true,
    })
      .populate('assigneeId', 'name email')
      .select('name dueDate assigneeId reminderSettings status completed clientId __v')
      .sort({ dueDate: 1 })
      .limit(MAX_CRON_TASK_BATCH_SIZE);

    for (const task of clientTasks) {
      const dueReminders = getTaskReminderDueOptions(task, now);
      if (!dueReminders.length) continue;
      // ClientTask has no createdBy; an unassigned client task has nobody to remind.
      const recipients = task.assigneeId ? [task.assigneeId] : [];
      if (!recipients.length) continue;
      for (const reminder of dueReminders) {
        if (!await claimReminderSlot(ClientTask, { _id: task._id, 'reminderSettings.sentKeys': { $ne: reminder.key } }, 'reminderSettings.sentKeys', reminder.key)) continue;
        await sendReminderForTask({
          task,
          recipients,
          title: 'Client Task Reminder',
          taskTitle: task.name,
          taskType: 'Client Task',
          dueDate: task.dueDate,
          reminder,
        });
      }
    }

    const projects = await Project.find({
      'tasks.reminderSettings.enabled': true,
      'tasks.dueDate': { $gt: now },
    })
      .populate('tasks.assignedUsers', 'name email')
      .populate('tasks.assignedTo', 'name email')
      .select('projectName tasks __v')
      .limit(MAX_CRON_TASK_BATCH_SIZE);

    for (const project of projects) {
      for (const task of project.tasks || []) {
        if (!task?.reminderSettings?.enabled || ['completed', 'cancelled', 'overdue', 'on hold'].includes(String(task.status || '').toLowerCase())) continue;
        const dueReminders = getTaskReminderDueOptions(task, now);
        if (!dueReminders.length) continue;
        const recipients = Array.isArray(task.assignedUsers) && task.assignedUsers.length
          ? task.assignedUsers
          : (task.assignedTo ? [task.assignedTo] : []);
        if (!recipients.length) continue;
        for (const reminder of dueReminders) {
          const claimed = await claimReminderSlot(Project, {
            _id: project._id,
            tasks: { $elemMatch: { _id: task._id, 'reminderSettings.sentKeys': { $ne: reminder.key } } },
          }, 'tasks.$.reminderSettings.sentKeys', reminder.key);
          if (!claimed) continue;
          await sendReminderForTask({
            task,
            recipients,
            title: 'Project Task Reminder',
            taskTitle: task.title,
            taskType: `Project task (${project.projectName || 'Project'})`,
            dueDate: task.dueDate,
            reminder,
          });
        }
      }
    }
  } catch (error) {
    if (isTransientMongoError(error)) throw error;
    console.error('❌ Configured task reminder failed:', error.message);
  }
};

const sendTomorrowHolidayReminders = async () => {
  try {
    const start = new Date();
    start.setDate(start.getDate() + 1);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setHours(23, 59, 59, 999);

    const holidays = await Holiday.find({
      isActive: true,
      date: { $gte: start, $lte: end },
    });

    for (const holiday of holidays) {
      const users = await User.find({
        company: holiday.company,
        isActive: true,
      }).select('_id');

      await sendSystemNotification({
        recipients: users.map(user => user._id),
        targetPath: '/ciisUser/user-dashboard',
        type: 'holiday_reminder',
        title: 'Holiday Tomorrow',
        message: `${holiday.title} is tomorrow`,
        company: holiday.company,
        data: {
          holidayId: holiday._id,
          title: holiday.title,
          date: holiday.date,
        },
        priority: 'medium',
      });
    }
  } catch (error) {
    if (isTransientMongoError(error)) throw error;
    console.error('❌ Holiday reminder failed:', error.message);
  }
};

const attendanceController = require("./HR-CDS/controllers/AttendanceController");


const dailyOverdueSummary = async () => {
  try {
    void 0;

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const overdueTasks = await Task.find({
      markedOverdueAt: { $gte: yesterday, $lt: today },
      isActive: true
    })
      .populate('assignedUsers', 'name email')
      .limit(MAX_CRON_TASK_BATCH_SIZE)
      .lean();

    if (overdueTasks.length > 0) {
      void 0;
    } else {
      void 0;
    }

  } catch (error) {
    if (isTransientMongoError(error)) throw error;
    console.error('❌ Error in daily summary cron job:', error);
  }
};


const markPastAbsentRecords = async () => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const startDate = new Date(today);
    startDate.setDate(startDate.getDate() - 30);

    const users = await User.find({
      isActive: true,
      role: { $ne: 'client' },
      companyRole: { $not: /^client$/i },
    }).select('_id companyCode company department createdAt').lean();

    if (!users.length) return;

    // Pre-fetch all active holidays for the 30-day window across all companies in one query
    const companyCodes = [...new Set(users.map(u => String(u.companyCode || '').toUpperCase()).filter(Boolean))];
    const holidays = await Holiday.find({
      companyCode: { $in: companyCodes },
      isActive: true,
      date: { $gte: startDate, $lt: today },
    }).lean();

    const holidaySet = new Set();
    holidays.forEach(h => {
      const d = new Date(h.date);
      d.setHours(0, 0, 0, 0);
      holidaySet.add(`${String(h.companyCode).toUpperCase()}_${d.toISOString()}`);
    });

    // Pre-fetch all approved leaves in the 30-day window in one query
    const userIds = users.map(u => u._id);
    const leaves = await Leave.find({
      user: { $in: userIds },
      status: 'Approved',
      startDate: { $lte: today },
      endDate: { $gte: startDate },
    }).lean();

    const isLeaveActive = (userId, dateObj) => {
      const time = dateObj.getTime();
      return leaves.some(l => {
        if (String(l.user) !== String(userId)) return false;
        const s = new Date(l.startDate);
        s.setHours(0, 0, 0, 0);
        const e = new Date(l.endDate);
        e.setHours(23, 59, 59, 999);
        return time >= s.getTime() && time <= e.getTime();
      });
    };

    // Pre-fetch existing attendance records for all active users in one query
    const existingAttendances = await Attendance.find({
      user: { $in: userIds },
      date: { $gte: startDate, $lt: today },
    }).select('user date').lean();

    const existingAttendanceMap = new Map();
    existingAttendances.forEach(rec => {
      const uKey = String(rec.user);
      const d = new Date(rec.date);
      d.setHours(0, 0, 0, 0);
      if (!existingAttendanceMap.has(uKey)) {
        existingAttendanceMap.set(uKey, new Set());
      }
      existingAttendanceMap.get(uKey).add(d.toISOString());
    });

    const newAbsentRecords = [];
    const absentUsersToNotify = [];

    for (const user of users) {
      const uKey = String(user._id);
      const userExistingDates = existingAttendanceMap.get(uKey) || new Set();
      const userCompanyCode = String(user.companyCode || '').toUpperCase();
      const userCreatedDate = user.createdAt ? new Date(user.createdAt) : startDate;
      userCreatedDate.setHours(0, 0, 0, 0);

      const effectiveStartDate = userCreatedDate > startDate ? userCreatedDate : startDate;
      const currentDate = new Date(effectiveStartDate);

      while (currentDate < today) {
        const dateStr = currentDate.toISOString();
        const dayOfWeek = currentDate.getDay();
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
        const isHoliday = holidaySet.has(`${userCompanyCode}_${dateStr}`);
        const hasLeave = isLeaveActive(user._id, currentDate);

        if (!userExistingDates.has(dateStr) && !isWeekend && !isHoliday && !hasLeave) {
          newAbsentRecords.push({
            user: user._id,
            date: new Date(currentDate),
            status: 'ABSENT',
            isClockedIn: false,
            notes: 'Auto-marked absent (no attendance recorded)',
          });
          absentUsersToNotify.push({ userId: user._id, date: new Date(currentDate) });
        }

        currentDate.setDate(currentDate.getDate() + 1);
      }
    }

    if (newAbsentRecords.length > 0) {
      await Attendance.insertMany(newAbsentRecords, { ordered: false });
      for (const item of absentUsersToNotify) {
        await cleanRecurringTasksForAbsentUser(item.userId, item.date);
        if (global.io) {
          global.io.to(`user:${item.userId}`).emit('attendance:marked', {
            type: 'attendance_absent',
            message: 'You were marked absent for ' + item.date.toLocaleDateString(),
            data: {
              date: item.date,
              status: 'ABSENT',
            },
          });
        }
      }
    }
  } catch (error) {
    if (isTransientMongoError(error)) throw error;
    console.error('❌ Error in past absent marking:', error);
  }
};


const { markDailyAbsent } = require('./HR-CDS/controllers/AttendanceController');


const { syncOnHoldTaskOverdue } = require('./HR-CDS/utils/onHoldOverdueService');
const { autoRejectExpiredLeaves } = require('./HR-CDS/controllers/LeaveController');
scheduleDbJob('* * * * *', 'On hold attendance overdue check', syncOnHoldTaskOverdue);

scheduleDbJob('*/30 * * * *', 'Scheduled overdue tasks check', checkAndMarkOverdueTasks);

scheduleDbJob('0 * * * *', 'Auto reject expired leaves', autoRejectExpiredLeaves);


scheduleDbJob('0 9 * * *', 'Daily overdue summary', dailyOverdueSummary);


scheduleDbJob('30 10 * * *', 'Daily absent marking', markDailyAbsent);

scheduleDbJob('* * * * *', 'Pending task reminders', sendConfiguredTaskReminders);
// A break that runs past the company's cap: the admin and the employee are told once.
scheduleDbJob('* * * * *', 'Break overstay alerts', () => require('./HR-CDS/controllers/breakController').sendOverstayAlerts());

scheduleDbJob('* * * * *', 'CRM follow-up reminders', sendCrmFollowUpReminders);

// CIIS Meet: today's session and task for every recurring portal meeting.
scheduleDbJob('*/10 * * * *', 'Recurring meeting tasks', () => require('./HR-CDS/utils/meetingService').ensureTodaysRecurringSessions());

scheduleDbJob('0 18 * * *', 'Holiday reminders', sendTomorrowHolidayReminders);


if (scheduledJobsEnabled()) setTimeout(async () => {
  try {
    await dbConnectionPromise;
    void 0;
    await runDbJobOnce('Initial overdue tasks check', checkAndMarkOverdueTasks, {
      retries: 4,
      delayMs: 5000,
    });
    await runDbJobOnce('Initial on hold attendance overdue check', syncOnHoldTaskOverdue);
    await runDbJobOnce('Initial past absent records check', markPastAbsentRecords);
    await runDbJobOnce('Initial auto clock-out sweep', runAutoClockOutSweep);
    await runDbJobOnce('Initial auto reject expired leaves', autoRejectExpiredLeaves);


    try {
      const backfillBranchSupport = require("./scripts/backfillBranchSupport");
      await runDbJobOnce('Multi-branch database backfill migration', backfillBranchSupport);
    } catch (migError) {
      console.error("❌ Failed to trigger multi-branch data migration:", migError.message);
    }
  } catch (error) {
    console.error("Initial background jobs failed:", error);
  }
}, INITIAL_DB_JOB_DELAY_MS);


const corsOptions = {
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      void 0;
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "Cache-Control", "X-Permanent-Delete", "x-company-code", "companyCode", "X-Company-Code", "X-Page-Path", "X-Client-App", "X-CIIS-Auth-Mode", "x-ciis-api-key", "Mcp-Session-Id", "MCP-Protocol-Version"],
  exposedHeaders: ["Content-Disposition", "WWW-Authenticate", "Mcp-Session-Id"]
};

const mcpOAuthPublicCors = cors({
  origin: '*',
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-ciis-api-key', 'Mcp-Session-Id', 'MCP-Protocol-Version'],
  exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
});

const strictCorsMiddleware = cors(corsOptions);
app.use((req, res, next) => {
  const url = String(req.originalUrl || '');
  const isPortalManagedMcpRoute =
    url.startsWith('/api/mcp/keys') ||
    url.startsWith('/api/mcp/oauth/sessions');
  if (!isPortalManagedMcpRoute && (url.startsWith('/.well-known/') || url.startsWith('/api/mcp'))) {
    return mcpOAuthPublicCors(req, res, next);
  }
  return strictCorsMiddleware(req, res, next);
});

const compression = require("compression");
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers["x-no-compression"]) return false;
    if (req.originalUrl && req.originalUrl.startsWith('/api/mcp')) return false;
    return compression.filter(req, res);
  },
}));

const cookieParser = require("cookie-parser");
app.use(cookieParser());
app.use(require('./utils/tabAuth').scopeTabAuth);


app.use('/api/integrations', require('./routes/adWebhookRoutes'));

const requestBodyLimit = process.env.REQUEST_BODY_LIMIT || "15mb";
app.use(express.json({ limit: requestBodyLimit }));
app.use(express.urlencoded({ extended: true, limit: requestBodyLimit }));
app.use(require("./utils/profileImageFile").profileImageBodyToFile);
const uploadStaticDirs = [
  path.join(__dirname, "..", "uploads"),
  path.join(__dirname, "uploads"),
  path.join(__dirname, "HR-CDS", "uploads"),
  // The web and app backends run from separate folders, so a file uploaded through one was a 404
  // on the others. SHARED_UPLOAD_DIRS (comma-separated) lists the other backends' uploads folders
  // to serve as read-only fallbacks.
  ...String(process.env.SHARED_UPLOAD_DIRS || "")
    .split(",")
    .map(dir => dir.trim())
    .filter(Boolean),
];

const embeddableStaticHeaders = (req, res, next) => {
  res.removeHeader("X-Frame-Options");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  // Always vary on Origin so a non-CORS <video> cache entry never blocks a later CORS fetch download.
  res.vary("Origin");
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  const forceDownload = req.query?.download === "1" || req.query?.download === "true";
  if (forceDownload) {
    const rawName = String(req.query?.filename || path.basename(req.path || "") || "attachment")
      .replace(/[\r\n\\/:*?"<>|]+/g, "_")
      .trim()
      .slice(-150) || "attachment";
    const asciiName = rawName.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "") || "attachment";
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(rawName)}`
    );
  }
  res.setHeader(
    "Content-Security-Policy",
    "frame-ancestors 'self' https://ciisnetwork.com https://backendciisnetwork.com http://localhost:* http://127.0.0.1:* https://*.ciisnetwork.in https://ciisnetwork.com https://*.ciisnetwork.com"
  );
  next();
};

app.use("/api/uploads", embeddableStaticHeaders);
app.use("/uploads", embeddableStaticHeaders);

const SENSITIVE_UPLOAD_FOLDERS = [
  "employee-documents",
  "client-documents",
  "receipts"
];

const blockSensitiveStaticAccess = (req, res, next) => {
  try {
    const normalizedPath = decodeURIComponent(req.path || "").toLowerCase().replace(/\\/g, "/");
    const isSensitive = SENSITIVE_UPLOAD_FOLDERS.some(folder =>
      normalizedPath.startsWith(`/${folder}`) ||
      normalizedPath.includes(`/${folder}/`) ||
      normalizedPath === `/${folder}`
    );

    if (isSensitive) {
      return res.status(403).json({
        success: false,
        message: "Direct static access to sensitive documents is forbidden. Please use authorized API endpoints."
      });
    }
  } catch (_err) {
    return res.status(400).json({ success: false, message: "Invalid request path" });
  }
  next();
};

app.use("/api/uploads", blockSensitiveStaticAccess);
app.use("/uploads", blockSensitiveStaticAccess);

// Uploaded files must never run as a web page on the API domain (stored XSS through an uploaded
// .html / .svg / .js). Such files are sent as downloads inside a sandbox; images, videos and PDFs
// still open normally.
const ACTIVE_UPLOAD_EXT = /\.(html?|xhtml|svgz?|xml|js|mjs|htm|shtml|php|swf)$/i;
const neutraliseActiveUploads = (req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  let filePath = "";
  try { filePath = decodeURIComponent(req.path || ""); } catch (_err) { filePath = req.path || ""; }
  if (ACTIVE_UPLOAD_EXT.test(filePath)) {
    res.setHeader("Content-Disposition", "attachment");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
  }
  next();
};
app.use("/api/uploads", neutraliseActiveUploads);
app.use("/uploads", neutraliseActiveUploads);

const staticCacheOptions = {
  maxAge: '7d',
  etag: true,
  lastModified: true
};

uploadStaticDirs.forEach(uploadDir => {
  app.use("/api/uploads", express.static(uploadDir, staticCacheOptions));
  app.use("/uploads", express.static(uploadDir, staticCacheOptions));
});
// Older chat uploads were written one directory above the backend. Keep those
// already-sent attachments reachable while new uploads use backend/uploads.
app.use("/api/uploads/chat", express.static(path.join(__dirname, "..", "uploads", "chat"), staticCacheOptions));
app.use("/uploads/chat", express.static(path.join(__dirname, "..", "uploads", "chat"), staticCacheOptions));
app.use(
  "/uploads",
  express.static(
    path.join(
      __dirname,
      "uploads"
    ),
    staticCacheOptions
  )
);


app.use((req, res, next) => {
  const quietPaths = new Set([
    "/api/chat/users",
  ]);

  if (!quietPaths.has(req.originalUrl)) {
    void 0;
  }

  next();
});


// protect() caches the auth user for a few seconds; drop that cache after any successful write that can
// change a user's role, status, password, branch, department or company.
// CRM list KPI/option summaries are cached for 30s; any CRM write makes them stale.
const { invalidateCrmListSummaries } = require('./services/crmListQuery');
const CRM_WRITE = /^\/(api\/)?(crm|calls|followups)(\/|$)/;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && CRM_WRITE.test(req.path)) {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateCrmListSummaries();
    });
  }
  next();
});

const AUTH_AFFECTING_WRITE = /^\/(api\/)?(users|auth|company|superAdmin|job-roles?|branches|departments?)(\/|$)/;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && AUTH_AFFECTING_WRITE.test(req.path)) {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        invalidateAuthUser();
        require('./HR-CDS/middlewares/auth').invalidateChatAuthUser();
      }
    });
  }
  next();
});

// User Activity: every successful write by a logged-in company user is logged against the page
// the client says it was on (X-Page-Path). Written in batches; see utils/activityTracker.js.
app.use(require('./utils/activityTracker').trackWrites);

const dashboardRoutes = require('./HR-CDS/routes/dashboardRoutes.js');


app.use("/api/auth", require("./routes/authRoutes.js"));
app.use('/api/crm/lead-types', require('./routes/leadTypeRoutes.js'));
app.use('/api/crm/lead-sources', require('./routes/leadSourceRoutes.js'));
app.use('/api/crm/marketing-ads', require('./routes/marketingAdsRoutes'));
app.use('/api/crm/leads', require('./routes/crmLeadRoutes.js'));
app.use('/api/crm/assignments', require('./routes/crmAssignmentRoutes.js'));
app.use('/api/crm/reports', require('./routes/crmReportRoutes.js'));
app.use('/api/crm/telecaller', require('./routes/telecallerRoutes.js'));
app.use('/api/crm/admin', require('./routes/adminCallRoutes.js'));
app.use('/api/calls', require('./routes/callRoutes.js'));
app.use('/api/followups', require('./routes/followUpRoutes.js'));
app.use("/api/app-version", require("./routes/appVersionRoutes.js"));
app.use("/api/attendance", require("./HR-CDS/routes/attendanceRoutes.js"));
app.use("/api/overtime", require("./HR-CDS/routes/overtimeRoutes.js"));
app.use("/overtime", require("./HR-CDS/routes/overtimeRoutes.js"));
app.use("/api/week-off", require("./HR-CDS/routes/weekOffRoutes.js"));
app.use("/week-off", require("./HR-CDS/routes/weekOffRoutes.js"));
app.use("/api/breaks", require("./HR-CDS/routes/breakRoutes.js"));
app.use("/breaks", require("./HR-CDS/routes/breakRoutes.js"));
app.use("/api/leaves", require("./HR-CDS/routes/LeaveRoutes.js"));
app.use("/api/asset-requests", require("./HR-CDS/routes/assetRequestRoutes.js"));
// Any write that can change a task (task, project, client and client-task routes) clears the
// cached merged task lists behind /api/tasks/all, so the writer sees the change at once.
{
  const { invalidateTaskListCache } = require("./HR-CDS/controllers/allTaskController");
  const clearTaskListsAfterWrite = (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
      res.on("finish", () => {
        if (res.statusCode < 400) invalidateTaskListCache();
      });
    }
    next();
  };
  app.use(["/api/task", "/task", "/api/tasks", "/api/projects", "/api/clientsservice", "/api/client-tasks"], clearTaskListsAfterWrite);
}
app.use("/api/task", require("./HR-CDS/routes/taskRoute.js"));
app.use("/task", require("./HR-CDS/routes/taskRoute.js"));
app.use("/api/users/profile", require("./HR-CDS/routes/profileRoute.js"));
app.use("/api/users", require("./HR-CDS/routes/userRoutes.js"));
app.use("/api/departments", require("./routes/Department.routes.js"));
app.use("/api/department", require("./routes/Department.routes.js"));
app.use("/departments", require("./routes/Department.routes.js"));
app.use("/department", require("./routes/Department.routes.js"));
app.use("/api/alerts", require("./HR-CDS/routes/alertRoutes.js"));
app.use("/api/promos", require("./HR-CDS/routes/promoRoutes.js"));
app.use("/api/badges", require("./routes/badgeRoutes.js"));
app.use("/api/activity", require("./routes/activityRoutes.js"));
app.use("/api/notifications", require("./HR-CDS/routes/notificationRoutes.js"));
app.use("/api/feedback", require("./HR-CDS/routes/feedbackRoutes.js"));
app.use("/api/groups", require("./HR-CDS/routes/groupRoutes.js"));
app.use("/api/projects", require("./HR-CDS/routes/projectRoutes.js"));
app.use("/api/clientsservice", require("./HR-CDS/routes/clientRoutes.js"));
app.use("/api/client-plans", require("./HR-CDS/routes/clientPlanRoutes.js"));
app.use("/client-plans", require("./HR-CDS/routes/clientPlanRoutes.js"));
app.use("/api/api/client-plans", require("./HR-CDS/routes/clientPlanRoutes.js"));
app.use("/api/chat", require("./HR-CDS/chat/routes/chatRoutes"));

app.use("/api/tasks/self", require("./HR-CDS/routes/selfTaskRoute.js"));
app.use("/api/tasks/assigned", require("./HR-CDS/routes/assignedTaskRoute.js"));
app.use("/api/tasks/client-tasks", require("./HR-CDS/routes/clientTaskRoute.js"));
app.use("/tasks/client-tasks", require("./HR-CDS/routes/clientTaskRoute.js"));
app.use("/api/api/tasks/client-tasks", require("./HR-CDS/routes/clientTaskRoute.js"));
app.use("/api/tasks/project", require("./HR-CDS/routes/projectTaskRoute.js"));
app.use("/api/tasks/all", require("./HR-CDS/routes/allTaskRoute.js"));

// Client task routes mounted at /api/tasks
app.use("/api/tasks", require("./HR-CDS/routes/clientTask.js"));
// General task routes fallback at /api/tasks for consistent API surface
// Canonical task routes mounted at /api/tasks (and /api/task)
app.use("/api/tasks", require("./HR-CDS/routes/taskRoute.js"));
// Client task routes dedicated namespace
app.use("/api/client-tasks", require("./HR-CDS/routes/clientTask.js"));


app.use('/api/dashboard', dashboardRoutes);
app.use('/api/export-reports', require('./HR-CDS/routes/exportReportRoute.js'));
// Model Context Protocol (MCP) Server & OAuth 2.1 Discovery for ChatGPT / Claude / External AI
const {
  oauthRouter: mcpOAuthRouter,
  getProtectedResourceMetadata: mcpProtectedResourceMetadata,
  getAuthorizationServerMetadata: mcpAuthServerMetadata,
} = require('./mcp/oauthRouter.js');
const mcpOAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 80,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'GET' || req.method === 'OPTIONS',
  message: { error: 'too_many_requests', error_description: 'Too many OAuth attempts. Please wait and try again.' },
});

app.get('/.well-known/oauth-protected-resource', mcpOAuthPublicCors, mcpProtectedResourceMetadata);
app.get('/.well-known/oauth-protected-resource/api/mcp', mcpOAuthPublicCors, mcpProtectedResourceMetadata);
app.get('/.well-known/oauth-authorization-server', mcpOAuthPublicCors, mcpAuthServerMetadata);
app.get('/.well-known/oauth-authorization-server/api/mcp', mcpOAuthPublicCors, mcpAuthServerMetadata);
app.get('/.well-known/openid-configuration', mcpOAuthPublicCors, mcpAuthServerMetadata);
app.get('/api/mcp/.well-known/oauth-protected-resource', mcpOAuthPublicCors, mcpProtectedResourceMetadata);
app.get('/api/mcp/.well-known/oauth-authorization-server', mcpOAuthPublicCors, mcpAuthServerMetadata);
app.use('/api/mcp/oauth', mcpOAuthLimiter, mcpOAuthRouter);

app.use('/api/mcp', require('./mcp/sseHandler.js'));
app.use('/api/mcp', require('./routes/apiKeyRoutes.js'));
app.use('/api/mcp', require('./mcp/chatgptActionRouter.js'));
app.use('/api/ai', require('./routes/aiRoutes.js'));
app.use('/api/ai-settings', require('./routes/aiSettingsRoutes.js'));
app.use('/api/dashboard-overview', require("./routes/dashboardOverviewRoutes.js"));
app.use('/api/company/dashboard-overview', require("./routes/dashboardOverviewRoutes.js"));

app.use('/api/menu-access', require("./routes/menuAccess.js"));
app.use('/api/menu-items', require("./routes/menuItems.js"));
app.use('/api/page-permissions', require("./routes/pagePermissions.js"));
app.use('/api/company', require("./routes/companyRoutes.js"));
app.use('/api/company/ai-settings', require('./routes/companyAiSettingsRoutes.js'));
app.use('/api/company/:companyId/ai-settings', require('./routes/companyAiSettingsRoutes.js'));
app.use('/api/company-registration-requests', require("./routes/companyRegistrationRequestRoutes.js"));
app.use('/api/plans', require("./routes/planRoutes.js"));
app.use('/api/job-roles', require("./routes/jobRoleRoutes.js"));
app.use('/api/job-role', require("./routes/jobRoleRoutes.js"));
app.use('/job-roles', require("./routes/jobRoleRoutes.js"));
app.use('/job-role', require("./routes/jobRoleRoutes.js"));
// Read-only per-company data for the platform owner (All Company -> View Data).
app.use('/api/superAdmin/company/:id/view', require('./routes/superAdminCompanyView.js'));
app.use('/api/superAdmin', require("./routes/superAdmin.js"));
app.use("/api/meetings", require("./HR-CDS/routes/meetingRoutes.js"));
app.use('/api/cmeeting', require("./HR-CDS/routes/clientMeetingRoutes.js"));
app.use('/api/sidebar', require("./routes/sidebarConfigs.js"));
app.use('/api/company-assets', require('./routes/companyAssetRoutes'));
app.use("/api/holidays", require("./HR-CDS/routes/Holiday.js"));
app.use("/api/client-documents", require("./HR-CDS/routes/clientDocumentRoutes.js"));
app.use("/api/bulk-email", require("./HR-CDS/routes/bulkEmailRoutes.js"));
app.use('/api/branches', require('./routes/branchRoutes.js'));
app.use('/api/support', require('./routes/supportRoutes.js'));
app.use('/api/email-settings', require('./routes/emailSettingsRoutes.js'));
app.use('/api/marketing-ads-settings', require('./routes/marketingAdsSettingsRoutes.js'));
app.use('/api/demo-requests', require('./routes/demoRequestRoutes.js'));
app.use('/api/leave-types', require('./routes/leaveTypeRoutes.js'));
app.use('/api/leave-policies', require('./routes/leavePolicyRoutes.js'));
app.use('/api/salary-components', require('./routes/salaryComponentRoutes.js'));
app.use('/api/salary-structures', require('./routes/salaryStructureRoutes.js'));
app.use('/api/employee-salaries', require('./routes/employeeSalaryRoutes.js'));


app.get("/", (req, res) => {
  res.json({
    message: "Welcome to CDS Management System API",
    version: "1.0.0",
    status: "active",
    basePath: "/api",
    socket: global.io ? "connected" : "disconnected",
    redis: getRedis() ? "connected" : "off",
    timestamp: new Date().toISOString()
  });
});


app.get("/api", (req, res) => {
  res.json({
    message: "✅ API is live",
    status: "running",
    socket: global.io ? "connected" : "disconnected",
    timestamp: new Date().toISOString(),
    services: {
      task_overdue_cron: "active",
      attendance_cron: "active",
      socket_io: global.io ? "active" : "inactive",
      redis: getRedis() ? "connected" : "off",
      database: "MongoDB connected"
    }
  });
});


app.get("/api/socket-status", protect, restrictTo("super_admin"), sensitiveActionLimiter, (req, res) => {
  try {
    const socketStatus = {
      initialized: !!global.io,
      connections: global.io?.engine?.clientsCount || 0,
      rooms: global.io?.sockets?.adapter?.rooms?.size || 0,
      redis: getRedis() ? "connected" : "off"
    };

    res.json({
      success: true,
      data: socketStatus,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});


app.get("/api/manual-overdue-check", protect, restrictTo("super_admin"), sensitiveActionLimiter, async (req, res) => {
  try {
    void 0;
    await checkAndMarkOverdueTasks();
    res.json({
      success: true,
      message: "Manual overdue check completed",
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('❌ Error in manual overdue check:', error);
    res.status(500).json({ error: "Manual overdue check failed" });
  }
});


app.get("/api/manual-attendance-check", protect, restrictTo("super_admin"), sensitiveActionLimiter, async (req, res) => {
  try {
    void 0;
    await markDailyAbsent();
    res.json({
      success: true,
      message: "Manual attendance check completed",
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('❌ Error in manual attendance check:', error);
    res.status(500).json({ error: "Manual attendance check failed" });
  }
});


app.use((req, res) => {
  void 0;
  res.status(404).json({
    message: "Route not found",
    requested: `${req.method} ${req.originalUrl}`,
    available: "/api",
    timestamp: new Date().toISOString()
  });
});


app.use((err, req, res, next) => {
  console.error('🔥 Server Error:', {
    message: err.message,
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
    url: req.originalUrl,
    method: req.method
  });

  res.status(err.status || 500).json({
    error: "Internal server error",
    message: process.env.NODE_ENV === 'development' ? err.message : undefined,
    timestamp: new Date().toISOString()
  });
});


const PORT = process.env.PORT || 3000;


const startServer = async () => {
  // Do not accept API requests until MongoDB is ready. Previously the HTTP
  // port opened first, so initial page-permission requests could time out and
  // make CRM navigation disappear until a full refresh.
  await dbConnectionPromise;

  try {
    await attachRedisAdapter(io);
  } catch (e) {
    console.error('[socket] Redis adapter failed, falling back to memory:', e.message);
  }

  // Calling depends on two pieces of configuration that fail silently when they are missing: without
  // Redis the web and app backends cannot signal to each other, and without the Coturn secret
  // /api/chat/turn-credentials answers 503 and calls across networks never relay. Say so at boot.
  if (!process.env.REDIS_URL) {
    console.warn('[calls] REDIS_URL is not set: calls only work between users connected to THIS backend process (web <-> app calling will fail).');
  }
  if (!String(process.env.COTURN_STATIC_AUTH_SECRET || process.env.TURN_STATIC_AUTH_SECRET || '').trim()) {
    console.warn('[calls] COTURN_STATIC_AUTH_SECRET is not set: /api/chat/turn-credentials returns 503 and calls fall back to STUN only, so calls across different networks will drop.');
  }

  // Uniqueness is a prerequisite for safe concurrent group/event delivery.
  try {
    for (const model of [require('./HR-CDS/chat/models/Conversation'), require('./HR-CDS/chat/models/Message'), require('./HR-CDS/models/Notification')]) {
      await model.createIndexes();
    }
  } catch (err) {
    console.warn('[server] Non-fatal index creation error at boot:', err.message);
  }
  require('./HR-CDS/utils/projectChatWorker').start();

  try {
    await require('./services/marketingAdsConfigService').init();
  } catch (err) {
    console.error('Failed to initialize PlatformAdsConfig:', err.message);
  }

  if (process.env.ADS_INTEGRATION_ENCRYPTION_KEY) {
    for (const model of [require('./models/AdIntegration'), require('./models/AdOAuthSession'),
      require('./models/AdLeadWebhookLog'), require('./models/Lead')]) await model.createIndexes();
    require('./services/marketingAds/ingest').start();
  }

  server.listen(PORT, async () => {
    console.log(`Server listening on port ${PORT}`);

    try {
      const migrateTenantIndexes = require("./utils/tenantIndexMigration");
      await migrateTenantIndexes();
    } catch (err) {
      console.error("Failed to migrate tenant indexes:", err);
    }


    // Re-schedules reminders for every upcoming meeting; only the instance that runs scheduled jobs does this.
    if (scheduledJobsEnabled()) try {
      const { initMeetingScheduler } = require("./services/meetingSchedulerService");
      initMeetingScheduler();
    } catch (err) {
      console.error("Failed to initialize meeting scheduler:", err);
    }

    void 0;
  });
};

startServer().catch(error => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error("❌ Port already in use: " + PORT);
    process.exit(1);
  } else {
    console.error("Server error:", err);
  }
});
// Dashboard overview system active


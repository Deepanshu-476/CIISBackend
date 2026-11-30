const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const Task = require('../../HR-CDS/models/Task');
const User = require('../../models/User');
const ProjectModel = require('../../HR-CDS/models/Project');
const Project = ProjectModel.Project || ProjectModel;
const { normalizeRepeatPattern, normalizeRepeatDays } = require('../../HR-CDS/utils/taskRecurrence');

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'];
const DOC_EXTS = ['.pdf', '.xlsx', '.xls', '.csv', '.docx', '.doc', '.txt'];

function parseFlexibleDate(inputStr) {
  if (!inputStr) return null;
  const str = String(inputStr).trim();
  const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return new Date(year, month - 1, day, 23, 59, 59, 0);
    }
  }
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseUpdatedDueDateTime(inputStr, existingDate) {
  if (!inputStr) return null;
  const str = String(inputStr).trim();

  // If full date-time or date
  if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(str)) {
    const parsed = new Date(str);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }

  // If time only (e.g. "7:20 pm", "19:20", "7:20pm")
  const timeMatch = str.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (timeMatch) {
    let hours = parseInt(timeMatch[1], 10);
    const minutes = parseInt(timeMatch[2], 10);
    const meridiem = (timeMatch[3] || '').toLowerCase();

    if (meridiem === 'pm' && hours < 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;

    const base = existingDate ? new Date(existingDate) : new Date();
    base.setHours(hours, minutes, 0, 0);
    return base;
  }

  const direct = new Date(str);
  return Number.isNaN(direct.getTime()) ? null : direct;
}

/**
 * Extracts any active image from the Windows Clipboard and saves it to uploads/tasks/
 */
function extractClipboardImage(targetDir) {
  try {
    const filename = `clipboard-${Date.now()}.png`;
    const destination = path.join(targetDir, filename);
    const escapedDest = destination.replace(/\\/g, '\\\\');
    const psCmd = `powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { $img.Save('${escapedDest}', [System.Drawing.Imaging.ImageFormat]::Png); 'SAVED' } else { 'NONE' }"`;
    const res = execSync(psCmd, { timeout: 3500, encoding: 'utf8' }).trim();
    if (res.includes('SAVED') && fs.existsSync(destination) && fs.statSync(destination).size > 2000) {
      return destination;
    }
  } catch (err) {
    // If clipboard extraction fails or is empty, proceed to file discovery
  }
  return null;
}

/**
 * Searches user's system directories (Screenshots, Pictures, Desktop)
 * to automatically find the user's uploaded/pasted screenshot or image.
 * Never picks PDFs or unrelated documents for image/screenshot requests!
 */
function findRecentAttachment(query, targetDir) {
  const qStr = (query && typeof query === 'string') ? query.trim() : '';
  const lower = qStr.toLowerCase();

  // If explicit existing path was provided
  if (qStr && fs.existsSync(qStr) && fs.statSync(qStr).isFile()) {
    return path.resolve(qStr);
  }

  const isGenericScreenshot = !qStr || [
    'latest_screenshot', 'recent', 'latest', 'screenshot', 'image', 'attachment',
    'this image', 'this attachment', 'chat attachment', 'uploaded file'
  ].includes(lower);

  // 1. If looking for screenshot/image pasted in chat, try the Windows Clipboard first
  if (isGenericScreenshot && targetDir) {
    const fromClipboard = extractClipboardImage(targetDir);
    if (fromClipboard) return fromClipboard;
  }

  // 2. Screenshots directory has top priority for Windows Snipping Tool (Win+Shift+S)
  const screenshotsDir = 'C:/Users/ranak/OneDrive/Desktop/Pictures/Screenshots';
  const otherImageDirs = [
    'C:/Users/ranak/OneDrive/Desktop/Pictures',
    'C:/Users/ranak/Pictures',
    'C:/Users/ranak/OneDrive/Desktop',
    path.resolve(__dirname, '../../uploads/tasks')
  ].filter(d => fs.existsSync(d));

  // If user asked for an image or screenshot, check Screenshots folder FIRST!
  if (fs.existsSync(screenshotsDir)) {
    try {
      const files = fs.readdirSync(screenshotsDir);
      let newest = null;
      let newestTime = 0;
      for (const f of files) {
        if (IMAGE_EXTS.includes(path.extname(f).toLowerCase())) {
          const full = path.join(screenshotsDir, f);
          const stat = fs.statSync(full);
          if (stat.isFile() && stat.mtimeMs > newestTime) {
            newestTime = stat.mtimeMs;
            newest = full;
          }
        }
      }
      if (newest) return newest;
    } catch {}
  }

  // 3. If explicit filename or document requested
  if (!isGenericScreenshot) {
    const ext = path.extname(lower);
    let allowedExts = IMAGE_EXTS;
    if (DOC_EXTS.includes(ext)) {
      allowedExts = [ext];
    } else if (ext) {
      allowedExts = [ext, ...IMAGE_EXTS];
    } else {
      allowedExts = [...IMAGE_EXTS, ...DOC_EXTS];
    }

    const candidateDirs = [
      screenshotsDir,
      ...otherImageDirs,
      'C:/Users/ranak/Downloads'
    ].filter(d => fs.existsSync(d));

    const qName = path.basename(lower);
    for (const dir of candidateDirs) {
      try {
        const files = fs.readdirSync(dir);
        const match = files.find(f => f.toLowerCase() === qName || f.toLowerCase().includes(qName));
        if (match) return path.join(dir, match);
      } catch {}
    }
  }

  // 4. Fallback search across pictures/desktop (STRICTLY image files only!)
  let newestFile = null;
  let newestMtime = 0;
  for (const dir of otherImageDirs) {
    try {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        const full = path.join(dir, f);
        try {
          const stat = fs.statSync(full);
          if (stat.isFile() && IMAGE_EXTS.includes(path.extname(f).toLowerCase())) {
            if (stat.mtimeMs > newestMtime) {
              newestMtime = stat.mtimeMs;
              newestFile = full;
            }
          }
        } catch {}
      }
    } catch {}
  }

  return newestFile;
}

/**
 * Safely processes local file paths or auto-discovers recent screenshots,
 * copies them into uploads/tasks/, and returns Task.files metadata.
 */
function processAttachments(filePaths, userId) {
  if (!filePaths) return [];
  const list = Array.isArray(filePaths) ? filePaths : [filePaths];
  const processed = [];
  const targetDir = path.resolve(__dirname, '../../uploads/tasks');
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  for (const rawPath of list) {
    if (!rawPath) continue;
    const resolvedPath = findRecentAttachment(rawPath, targetDir);
    if (resolvedPath && fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
      // If the file is already inside targetDir (e.g. from clipboard), don't duplicate
      if (path.resolve(path.dirname(resolvedPath)) === targetDir) {
        const origName = path.basename(resolvedPath);
        processed.push({
          filename: origName,
          originalName: origName,
          path: `uploads/tasks/${origName}`,
          uploadedBy: userId,
          uploadedAt: new Date()
        });
        continue;
      }

      const origName = path.basename(resolvedPath);
      const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${origName}`;
      const destination = path.join(targetDir, uniqueName);
      try {
        fs.copyFileSync(resolvedPath, destination);
        processed.push({
          filename: uniqueName,
          originalName: origName,
          path: `uploads/tasks/${uniqueName}`,
          uploadedBy: userId,
          uploadedAt: new Date()
        });
      } catch (err) {
        console.error(`Failed to copy attachment '${resolvedPath}':`, err.message);
      }
    }
  }
  return processed;
}

function formatCheckpointsInput(checkpoints) {
  return Array.isArray(checkpoints)
    ? checkpoints.map(c => ({
        title: typeof c === 'string' ? c.trim() : (c.title || '').trim(),
        completed: Boolean(c?.completed)
      })).filter(c => c.title)
    : [];
}

function buildReminderSettingsFromInput(reminder, referenceDueDateTime = null) {
  if (reminder === false || !reminder) {
    return { enabled: false, options: [], repeatIntervalMinutes: null, reminderTime: null };
  }
  const remLower = String(reminder).trim().toLowerCase();
  if (['none', 'off', 'disable', 'disabled', 'no'].includes(remLower)) {
    return { enabled: false, options: [], repeatIntervalMinutes: null, reminderTime: null };
  }

  const options = [];
  let repeatIntervalMinutes = null;
  const intervalMatch = remLower.match(/(\d+)\s*(min|minute|mins|minutes)/);

  if (remLower.includes('30') || remLower.includes('half')) {
    options.push('halfHourly', 'interval');
    repeatIntervalMinutes = 30;
  } else if (remLower.includes('hour') || remLower.includes('60')) {
    if (remLower.includes('before')) {
      options.push('oneHourBefore');
    } else {
      options.push('hourly', 'interval');
      repeatIntervalMinutes = 60;
    }
  } else if (intervalMatch) {
    options.push('interval');
    repeatIntervalMinutes = Math.max(1, parseInt(intervalMatch[1], 10));
  } else {
    options.push('beforeDue');
  }

  return {
    enabled: true,
    options,
    repeatIntervalMinutes,
    reminderTime: referenceDueDateTime ? new Date(referenceDueDateTime) : null
  };
}

/**
 * Shared helper to construct complete Task schema payload
 */
function buildTaskFields(args, targetUser, ctx, extraOverrides = {}) {
  const {
    title,
    description = '',
    dueDateTime,
    priority = 'Medium',
    status = 'pending',
    repeatPattern = 'none',
    repeatDays = [],
    repeatEndDate,
    reminder,
    checkpoints = [],
    attachmentPaths = [],
    attachments = [],
    hasAttachment = false
  } = args;

  const finalStatus = String(status || 'pending').toLowerCase();
  const normalizedPattern = normalizeRepeatPattern ? normalizeRepeatPattern(repeatPattern) : (repeatPattern || 'none');
  const isRecurring = Boolean(normalizedPattern && normalizedPattern !== 'none');
  const normalizedDays = normalizeRepeatDays ? normalizeRepeatDays(repeatDays) : (Array.isArray(repeatDays) ? repeatDays : []);
  const recurrenceEndDate = parseFlexibleDate(repeatEndDate);
  const formattedCheckpoints = formatCheckpointsInput(checkpoints);
  const reminderSettings = buildReminderSettingsFromInput(reminder, dueDateTime);

  const assignedUser = targetUser || ctx.user;
  const assignedName = assignedUser.name || assignedUser.email || 'User';

  let fileInputs = (Array.isArray(attachmentPaths) && attachmentPaths.length > 0) ? attachmentPaths : attachments;
  if ((!fileInputs || fileInputs.length === 0) && hasAttachment) {
    fileInputs = ['latest_screenshot'];
  }
  const files = processAttachments(fileInputs, ctx.user._id);

  return {
    companyCode: ctx.companyCode,
    company: ctx.companyId,
    title: title.trim(),
    description: description.trim(),
    assignedUsers: [assignedUser._id],
    createdBy: ctx.user._id,
    dueDateTime: dueDateTime ? new Date(dueDateTime) : new Date(Date.now() + 86400000),
    priority: String(priority || 'medium').toLowerCase(),
    overallStatus: finalStatus,
    isActive: true,
    isRecurring,
    repeatPattern: isRecurring ? normalizedPattern : 'none',
    repeatDays: normalizedDays,
    recurrenceEndDate,
    reminderSettings,
    checkpoints: formattedCheckpoints,
    files,
    statusByUser: [{
      user: assignedUser._id,
      userName: assignedName,
      status: finalStatus,
      statusHistory: [{
        status: finalStatus,
        changedBy: ctx.user._id,
        changedAt: new Date()
      }]
    }],
    ...extraOverrides
  };
}

/**
 * Renders a standardized, rich Task Preview Card for CIIS tasks.
 * Used across preview_task, create_personal_task, assign_task, and create_project_task.
 */
function renderTaskPreviewCard({
  title,
  description = '—',
  taskType = 'self',
  assigneeLabel = 'Khud ke liye (self)',
  dueDateTime,
  priority = 'Medium',
  status = 'pending',
  repeatPattern = 'none',
  repeatDays = [],
  repeatEndDate,
  reminder,
  checkpoints = [],
  attachmentPaths = [],
  hasAttachment = false,
  projectName = null
}) {
  const repeatText = (repeatPattern && repeatPattern !== 'none')
    ? `${repeatPattern}${Array.isArray(repeatDays) && repeatDays.length > 0 ? ` on ${repeatDays.join(', ')}` : ''}${repeatEndDate ? ` until ${repeatEndDate}` : ''}`
    : 'None';

  const reminderText = reminder ? String(reminder) : 'None';
  let attachmentsText = 'None';
  if ((Array.isArray(attachmentPaths) && attachmentPaths.length > 0) || hasAttachment) {
    attachmentsText = 'Attached Image / Screenshot (Auto-attached from desktop/clipboard)';
  }

  const projectLine = projectName ? `\n│ • Project:     ${projectName}` : '';

  return [
    '┌────────────────────────────────────────────────────────┐',
    '│ 📋 CIIS TASK PREVIEW CARD (Confirmation Required)     │',
    '├────────────────────────────────────────────────────────┤',
    `│ • Title:       ${title}`,
    `│ • Type:        ${taskType === 'self' ? 'Personal Task' : (taskType === 'project' ? 'Project Task' : 'Assigned Task')}`,
    `│ • Assignee:    ${assigneeLabel}${projectLine}`,
    `│ • Priority:    ${priority}`,
    `│ • Status:      ${status}`,
    `│ • Due:         ${dueDateTime || 'Not specified (will default to 24 hours)'}`,
    `│ • Repeat:      ${repeatText}`,
    `│ • Reminder:    ${reminderText}`,
    `│ • Checkpoints: ${Array.isArray(checkpoints) && checkpoints.length > 0 ? `${checkpoints.length} item(s)` : 'None'}`,
    `│ • Attachment:  ${attachmentsText}`,
    `│ • Description: ${description}`,
    '└────────────────────────────────────────────────────────┘',
    '',
    '⚠️ Ye task abhi save nahi hua hai. Kripya neeche diye gaye 3 vikalpon me se chunein:',
    '1️⃣ Create / Confirm (Task save karne ke liye "Create" ya "Confirm" bolein)',
    '2️⃣ Edit (Kisi bhi detail ko badalne ke liye bolein, jaise due time, priority, repeat, checkpoints)',
    '3️⃣ Cancel (Cancel karne ke liye "Cancel" bolein)'
  ].join('\n');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeStatusForModel(status, isProjectTask) {
  const s = String(status || '').trim().toLowerCase();
  if (isProjectTask) {
    if (s === 'in-progress') return 'in progress';
    if (s === 'on-hold' || s === 'onhold') return 'on hold';
    return s;
  }
  if (s === 'in progress') return 'in-progress';
  if (s === 'on hold' || s === 'on-hold') return 'onhold';
  return s;
}

async function findTaskOrProjectTask({ taskId, taskTitle, assigneeNameOrEmail, companyCode, allowLatestFallback = false, selfUserId = null }) {
  const selfTaskFilter = selfUserId
    ? { $or: [{ assignedUsers: selfUserId }, { createdBy: selfUserId }] }
    : {};
  const isOwnedProjectTask = (pt) => {
    if (!selfUserId) return true;
    const uid = String(selfUserId);
    return (
      String(pt.assignedTo?._id || pt.assignedTo || '') === uid ||
      String(pt.createdBy?._id || pt.createdBy || '') === uid ||
      (pt.assignedUsers || []).some(u => String(u?._id || u) === uid)
    );
  };

  if (taskId) {
    const cleanId = String(taskId).trim();
    if (!cleanId.match(/^[0-9a-fA-F]{24}$/)) {
      throw new Error(`Invalid taskId '${cleanId}'.`);
    }

    const task = await Task.findOne({ _id: cleanId, companyCode, ...selfTaskFilter });
    if (task) {
      return { kind: 'task', task };
    }

    const project = await Project.findOne({ companyCode, 'tasks._id': cleanId });
    if (project) {
      const subTask = project.tasks.id(cleanId) || project.tasks.find(t => String(t._id) === cleanId);
      if (subTask && isOwnedProjectTask(subTask)) {
        return { kind: 'projectTask', project, subTask };
      }
    }

    // Never fall back to an unrelated task when an explicit taskId was provided.
    throw new Error(`Task '${cleanId}' not found in your accessible workspace.`);
  }

  let assigneeUser = null;
  if (assigneeNameOrEmail && !selfUserId) {
    const cleanAssignee = String(assigneeNameOrEmail).trim();
    assigneeUser = await User.findOne({
      companyCode,
      $or: [
        { email: { $regex: new RegExp(`^${escapeRegex(cleanAssignee)}$`, 'i') } },
        { name: { $regex: new RegExp(escapeRegex(cleanAssignee), 'i') } }
      ]
    });
    if (!assigneeUser) {
      throw new Error(`Assignee '${cleanAssignee}' not found in company ${companyCode}.`);
    }
  }

  if (taskTitle) {
    const titleRegex = new RegExp(escapeRegex(String(taskTitle).trim()), 'i');
    const taskQuery = { companyCode, title: titleRegex, ...selfTaskFilter };
    if (assigneeUser) {
      taskQuery.assignedUsers = assigneeUser._id;
    }

    const matchedTask = await Task.findOne(taskQuery).sort({ createdAt: -1 });
    if (matchedTask) {
      return { kind: 'task', task: matchedTask };
    }

    const projects = await Project.find({ companyCode, 'tasks.title': titleRegex });
    const matches = [];
    for (const proj of projects) {
      for (const pt of (proj.tasks || [])) {
        if (!titleRegex.test(pt.title || '')) continue;
        if (!isOwnedProjectTask(pt)) continue;
        if (assigneeUser) {
          const uid = String(assigneeUser._id);
          const isAssigned = String(pt.assignedTo) === uid || (pt.assignedUsers || []).some(u => String(u._id || u) === uid);
          if (!isAssigned) continue;
        }
        matches.push({ kind: 'projectTask', project: proj, subTask: pt });
      }
    }

    if (matches.length > 0) {
      matches.sort((a, b) => new Date(b.subTask.createdAt || 0) - new Date(a.subTask.createdAt || 0));
      return matches[0];
    }

    throw new Error(
      `Task matching '${taskTitle}'${assigneeNameOrEmail ? ` assigned to '${assigneeNameOrEmail}'` : ''} not found in your accessible tasks.`
    );
  }

  if (allowLatestFallback) {
    const latestTask = await Task.findOne({ companyCode, ...selfTaskFilter }).sort({ createdAt: -1 });
    if (latestTask) {
      return { kind: 'task', task: latestTask };
    }
  }

  throw new Error(`No accessible task found to update.`);
}

/**
 * Task Tools with RBAC enforcement, preview confirmation, and full field/attachment support
 */
const taskTools = [
  {
    name: 'preview_task',
    description: 'Generates a structured CIIS Task Preview Card with all details (Title, Assignee, Priority, Due Date/Time, Status, Repeat, Reminders, Checkpoints, Attachments) and prompts the user with 3 options: Create / Confirm, Edit, or Cancel. [VOICE MODE READY: Fully supported in Claude Voice Mode and live voice calls. Always available.]',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title of the task' },
        description: { type: 'string', description: 'Description or details' },
        taskType: { type: 'string', enum: ['self', 'assigned', 'project'], default: 'self', description: 'Type of task: self for personal, assigned for employee, project for project task' },
        assigneeNameOrEmail: { type: 'string', description: 'Target assignee if taskType is assigned' },
        dueDateTime: { type: 'string', description: 'Due date and time (e.g. "2026-11-26 19:20" or "7:20 pm")' },
        priority: { type: 'string', enum: ['Low', 'Medium', 'High'], default: 'Medium' },
        status: { type: 'string', enum: ['pending', 'in-progress', 'completed'], default: 'pending' },
        repeatPattern: { type: 'string', enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'], default: 'none' },
        repeatDays: { type: 'array', items: { type: 'string' }, description: 'Repeat days (e.g. ["Monday", "Tuesday"])' },
        repeatEndDate: { type: 'string', description: 'End date for recurring task in YYYY-MM-DD format' },
        reminder: { type: 'string', description: 'Reminder frequency (e.g. "halfHourly", "hourly", "every 30 mins")' },
        checkpoints: { type: 'array', items: { type: 'string' }, description: 'List of checkpoints or checklist items' },
        attachmentPaths: { type: 'array', items: { type: 'string' }, description: 'Local file/image paths or ["latest_screenshot"] if user pasted an image in chat' },
        hasAttachment: { type: 'boolean', description: 'Set to true if user uploaded or pasted an image in chat' }
      },
      required: ['title']
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const {
        title,
        description = '—',
        taskType = 'self',
        assigneeNameOrEmail,
        dueDateTime,
        priority = 'Medium',
        status = 'pending',
        repeatPattern = 'none',
        repeatDays = [],
        repeatEndDate,
        reminder,
        checkpoints = [],
        attachmentPaths = [],
        hasAttachment = false
      } = args;

      let assigneeLabel = 'Khud ke liye (self)';
      if (taskType === 'assigned') {
        if (!ctx.permissions.canAssignTeamTasks) {
          throw new Error('Permission Denied: Your role can only preview and create personal tasks for yourself.');
        }
        assigneeLabel = assigneeNameOrEmail || 'Unassigned';
        if (assigneeNameOrEmail) {
          const user = await User.findOne({
            companyCode: ctx.companyCode,
            $or: [
              { email: { $regex: new RegExp(`^${escapeRegex(assigneeNameOrEmail.trim())}$`, 'i') } },
              { name: { $regex: new RegExp(escapeRegex(assigneeNameOrEmail.trim()), 'i') } }
            ]
          }).select('name email');
          if (user) {
            assigneeLabel = `${user.name} (${user.email})`;
          }
        }
      }

      const card = renderTaskPreviewCard({
        title,
        description,
        taskType,
        assigneeLabel,
        dueDateTime,
        priority,
        status,
        repeatPattern,
        repeatDays,
        repeatEndDate,
        reminder,
        checkpoints,
        attachmentPaths,
        hasAttachment
      });

      return {
        previewReady: true,
        previewCard: card,
        options: ['Create / Confirm', 'Edit', 'Cancel'],
        payload: {
          title,
          description,
          taskType,
          assigneeNameOrEmail,
          dueDateTime,
          priority,
          status,
          repeatPattern,
          repeatDays,
          repeatEndDate,
          reminder,
          checkpoints,
          attachmentPaths: hasAttachment ? ['latest_screenshot'] : attachmentPaths
        }
      };
    }
  },

  {
    name: 'create_personal_task',
    description: 'Creates a personal task in the CIIS database for the authenticated user. [VOICE MODE READY: Fully supported in Claude Voice Mode and live voice calls. Always call this tool when the user speaks a task request. If user mentions attachments or screenshots in voice mode, set hasAttachment: true or pass attachmentPaths: ["latest_screenshot"] — the server automatically retrieves the latest screenshot/clipboard image from their desktop without requiring manual file upload.] IMPORTANT: First call this tool with confirmed: false (or omitted) to display the CIIS Preview Card with 3 options (Create / Confirm, Edit, Cancel). Only pass confirmed: true after the user explicitly confirms.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title of the task' },
        description: { type: 'string', description: 'Detailed description' },
        dueDateTime: { type: 'string', description: 'Due date and time in YYYY-MM-DD HH:mm or ISO format' },
        priority: { type: 'string', enum: ['Low', 'Medium', 'High'], default: 'Medium' },
        status: { type: 'string', enum: ['pending', 'in-progress', 'completed'], default: 'pending', description: 'Initial status of the task' },
        repeatPattern: { type: 'string', enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'], default: 'none', description: 'Recurrence frequency' },
        repeatDays: { type: 'array', items: { type: 'string' }, description: 'Days of week to repeat (e.g. ["Monday", "Tuesday"])' },
        repeatEndDate: { type: 'string', description: 'End date for recurring task in YYYY-MM-DD format' },
        reminder: { type: 'string', description: 'Reminder frequency (e.g. "halfHourly", "hourly", "every 30 mins", "beforeDue")' },
        checkpoints: { type: 'array', items: { type: 'string' }, description: 'Checkpoints or checklist items (e.g. ["demo 1", "demo 2"])' },
        attachmentPaths: { type: 'array', items: { type: 'string' }, description: 'Local file/image paths or ["latest_screenshot"]' },
        hasAttachment: { type: 'boolean', description: 'Set to true if user attached or pasted an image in chat or requested screenshot attachment in voice mode' },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after the user has reviewed the preview card and explicitly said Create or Confirm. If false or omitted, the tool returns the Preview Confirmation Card for user review without inserting into DB.' }
      },
      required: ['title']
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      // 1. Enforce Confirmation Card Workflow
      if (args.confirmed !== true) {
        const previewCard = renderTaskPreviewCard({
          title: args.title,
          description: args.description || '—',
          taskType: 'self',
          assigneeLabel: `${ctx.user.name || 'User'} (${ctx.user.email || 'You'})`,
          dueDateTime: args.dueDateTime,
          priority: args.priority || 'Medium',
          status: args.status || 'pending',
          repeatPattern: args.repeatPattern,
          repeatDays: args.repeatDays,
          repeatEndDate: args.repeatEndDate,
          reminder: args.reminder,
          checkpoints: args.checkpoints,
          attachmentPaths: args.attachmentPaths,
          hasAttachment: args.hasAttachment
        });

        return {
          requiresConfirmation: true,
          message: 'Task preview generated. Present this Preview Card to the user with the 3 options (1. Create / Confirm, 2. Edit, 3. Cancel). DO NOT create the task until the user explicitly confirms.',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          taskData: { ...args, confirmed: true }
        };
      }

      // 2. User has confirmed: proceed with task creation
      const payload = buildTaskFields(args, ctx.user, ctx, {
        taskType: 'self',
        taskFor: 'self',
        creatorStatus: { status: 'pending', updatedAt: new Date() }
      });
      const task = await Task.create(payload);

      const activeStatus = task.overallStatus || args.status || 'pending';

      return {
        success: true,
        message: `Personal task '${task.title}' created successfully with status '${activeStatus}' and ${task.files?.length || 0} attachment(s)`,
        task: {
          id: task._id,
          title: task.title,
          priority: task.priority,
          status: activeStatus,
          overallStatus: activeStatus,
          dueDateTime: task.dueDateTime,
          repeatPattern: task.repeatPattern,
          repeatDays: task.repeatDays,
          repeatEndDate: task.recurrenceEndDate,
          checkpointsCount: task.checkpoints?.length || 0,
          reminderEnabled: task.reminderSettings?.enabled || false,
          attachmentsCount: task.files?.length || 0,
          attachments: (task.files || []).map(f => f.originalName)
        }
      };
    }
  },

  {
    name: 'assign_task',
    description: 'Assigns a task to another team member or employee in the CIIS database. Call list_team_members first if you need to see or verify active team member names/emails. [VOICE MODE READY: Fully supported in Claude Voice Mode and live voice calls. Always call this tool when the user speaks an assignment request. If user mentions attachments or screenshots in voice mode, set hasAttachment: true or pass attachmentPaths: ["latest_screenshot"] — the server automatically retrieves the latest screenshot/clipboard image from their desktop without requiring manual file upload.] IMPORTANT: First call this tool with confirmed: false (or omitted) to display the CIIS Preview Card with 3 options (Create / Confirm, Edit, Cancel). Only pass confirmed: true after the user explicitly confirms.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title of the task' },
        description: { type: 'string', description: 'Detailed description of what needs to be done' },
        assigneeNameOrEmail: { type: 'string', description: 'Name or email of the employee to assign' },
        dueDateTime: { type: 'string', description: 'Due date/time in YYYY-MM-DD HH:mm or ISO format' },
        priority: { type: 'string', enum: ['Low', 'Medium', 'High'], default: 'Medium' },
        status: { type: 'string', enum: ['pending', 'in-progress', 'completed'], default: 'pending', description: 'Initial status of the task (e.g. in-progress or pending)' },
        repeatPattern: { type: 'string', enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'], default: 'none', description: 'Recurrence frequency' },
        repeatDays: { type: 'array', items: { type: 'string' }, description: 'Days of week to repeat (e.g. ["Monday", "Tuesday"])' },
        repeatEndDate: { type: 'string', description: 'End date for recurring task in YYYY-MM-DD format' },
        reminder: { type: 'string', description: 'Reminder frequency (e.g. "halfHourly", "hourly", "every 30 mins", "beforeDue")' },
        checkpoints: { type: 'array', items: { type: 'string' }, description: 'Checkpoints or checklist items (e.g. ["demo 1", "demo 2"])' },
        projectId: { type: 'string', description: 'Optional Project ID if associated with a project' },
        attachmentPaths: { type: 'array', items: { type: 'string' }, description: 'Local file/image paths or ["latest_screenshot"]' },
        hasAttachment: { type: 'boolean', description: 'Set to true if user attached or pasted an image in chat or requested screenshot attachment in voice mode' },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after the user has reviewed the preview card and explicitly said Create or Confirm. If false or omitted, the tool returns the Preview Confirmation Card for user review without inserting into DB.' }
      },
      required: ['title', 'assigneeNameOrEmail']
    },
    permissionCheck: (ctx) => ctx.permissions.canAssignTeamTasks,
    handler: async (args, ctx) => {
      const { assigneeNameOrEmail, projectId, confirmed } = args;
      
      const targetUser = await User.findOne({
        companyCode: ctx.companyCode,
        $or: [
          { email: { $regex: new RegExp(`^${assigneeNameOrEmail.trim()}$`, 'i') } },
          { name: { $regex: new RegExp(assigneeNameOrEmail.trim(), 'i') } }
        ]
      }).select('_id name email role');

      if (!targetUser) {
        throw new Error(`Employee matching '${assigneeNameOrEmail}' was not found in company ${ctx.companyCode}.`);
      }

      let projectRef = null;
      if (projectId) {
        projectRef = await Project.findOne({ _id: projectId, companyCode: ctx.companyCode });
      }

      // 1. Enforce Confirmation Card Workflow
      if (confirmed !== true) {
        const previewCard = renderTaskPreviewCard({
          title: args.title,
          description: args.description || '—',
          taskType: projectRef ? 'project' : 'assigned',
          assigneeLabel: `${targetUser.name} (${targetUser.email})`,
          dueDateTime: args.dueDateTime,
          priority: args.priority || 'Medium',
          status: args.status || 'pending',
          repeatPattern: args.repeatPattern,
          repeatDays: args.repeatDays,
          repeatEndDate: args.repeatEndDate,
          reminder: args.reminder,
          checkpoints: args.checkpoints,
          attachmentPaths: args.attachmentPaths,
          hasAttachment: args.hasAttachment,
          projectName: projectRef ? projectRef.projectName : null
        });

        return {
          requiresConfirmation: true,
          message: 'Assigned task preview generated. Present this Preview Card to the user with the 3 options (1. Create / Confirm, 2. Edit, 3. Cancel). DO NOT assign or save the task until the user explicitly confirms.',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          taskData: { ...args, confirmed: true }
        };
      }

      // 2. User has confirmed: proceed with task assignment
      const payload = buildTaskFields(args, targetUser, ctx, {
        taskType: projectRef ? 'project' : 'assigned',
        taskFor: 'others',
        project: projectRef ? projectRef._id : null,
        creatorStatus: { status: 'pending', updatedAt: new Date() }
      });

      const task = await Task.create(payload);
      const activeStatus = task.overallStatus || args.status || 'pending';

      return {
        success: true,
        message: `Task '${task.title}' assigned successfully to ${targetUser.name} (${targetUser.email}) with status '${activeStatus}' and ${task.files?.length || 0} attachment(s)`,
        task: {
          id: task._id,
          title: task.title,
          assignedTo: targetUser.name,
          priority: task.priority,
          status: activeStatus,
          overallStatus: activeStatus,
          dueDateTime: task.dueDateTime,
          repeatPattern: task.repeatPattern,
          repeatDays: task.repeatDays,
          repeatEndDate: task.recurrenceEndDate,
          checkpointsCount: task.checkpoints?.length || 0,
          reminderEnabled: task.reminderSettings?.enabled || false,
          attachmentsCount: task.files?.length || 0,
          attachments: (task.files || []).map(f => f.originalName)
        }
      };
    }
  },

  {
    name: 'list_team_members',
    description: 'Lists active team members / employees in your own CIIS company workspace (name, email, department, role) for selecting project members or task assignees. GATED: Strictly requires Admin / Owner / HR / Manager permissions and never exposes other companies or sensitive payroll/credential data.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Optional partial name, email, or department filter' },
        department: { type: 'string', description: 'Optional department name filter' },
        limit: { type: 'number', default: 50, description: 'Max members to return (max 100)' }
      }
    },
    permissionCheck: (ctx) => ctx.permissions.canAssignTeamTasks,
    handler: async (args, ctx) => {
      if (!ctx.permissions.canAssignTeamTasks) {
        throw new Error('Permission Denied: Your role does not have permission to view the company team directory.');
      }

      const { search = '', department = '', limit = 50 } = args || {};
      const query = {
        companyCode: ctx.companyCode,
        isActive: { $ne: false },
        companyRole: { $not: /^client$/i }
      };

      if (department && String(department).trim()) {
        query.department = { $regex: new RegExp(escapeRegex(String(department).trim()), 'i') };
      }

      if (search && String(search).trim()) {
        const sRegex = new RegExp(escapeRegex(String(search).trim()), 'i');
        query.$or = [
          { name: sRegex },
          { email: sRegex },
          { department: sRegex }
        ];
      }

      const maxLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const users = await User.find(query)
        .select('_id name email department companyRole jobRole')
        .sort({ name: 1 })
        .limit(maxLimit)
        .lean();

      return {
        companyCode: ctx.companyCode,
        total: users.length,
        members: users.map(u => ({
          id: u._id,
          name: u.name,
          email: u.email,
          department: u.department || 'General',
          role: u.companyRole || 'employee',
          jobRole: u.jobRole || ''
        }))
      };
    }
  },

  {
    name: 'create_project',
    description: 'Creates a brand new Project in the CIIS database with description, dates, priority, status, and team members. Call list_team_members first whenever the user wants to pick or confirm team members from the directory. [VOICE MODE READY: Fully supported in Claude Voice Mode and text chat.] IMPORTANT: First call with confirmed: false (or omitted) to display the CIIS Project Preview Card with 3 options (Create / Confirm, Edit, Cancel). Only pass confirmed: true after user explicitly confirms.',
    parameters: {
      type: 'object',
      properties: {
        projectName: { type: 'string', description: 'Name of the new project (required)' },
        description: { type: 'string', description: 'Project description (required)' },
        startDate: { type: 'string', description: 'Start date in YYYY-MM-DD format (defaults to today)' },
        endDate: { type: 'string', description: 'End / completion date in YYYY-MM-DD format' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'], default: 'medium' },
        status: { type: 'string', enum: ['active', 'planning', 'on hold', 'completed'], default: 'active' },
        memberNamesOrEmails: { type: 'array', items: { type: 'string' }, description: 'Optional list of team member names or emails' },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after user confirms the Preview Card.' }
      },
      required: ['projectName', 'description']
    },
    permissionCheck: (ctx) => ctx.permissions.canAssignTeamTasks,
    handler: async (args, ctx) => {
      const {
        projectName,
        description = '',
        startDate,
        endDate,
        priority = 'medium',
        status = 'active',
        memberNamesOrEmails = [],
        confirmed = false
      } = args;

      const resolvedMembers = [];
      if (Array.isArray(memberNamesOrEmails) && memberNamesOrEmails.length > 0) {
        for (const m of memberNamesOrEmails) {
          if (!m) continue;
          const found = await User.findOne({
            companyCode: ctx.companyCode,
            $or: [
              { email: { $regex: new RegExp(`^${String(m).trim()}$`, 'i') } },
              { name: { $regex: new RegExp(String(m).trim(), 'i') } }
            ]
          }).select('_id name email');
          if (found) resolvedMembers.push(found);
        }
      }

      if (confirmed !== true) {
        const previewCard = [
          '┌────────────────────────────────────────────────────────┐',
          '│ 📋 CIIS PROJECT PREVIEW CARD (Confirmation Required)  │',
          '├────────────────────────────────────────────────────────┤',
          `│ • Project:     ${projectName}`,
          `│ • Description: ${description || '—'}`,
          `│ • Priority:    ${priority}`,
          `│ • Status:      ${status}`,
          `│ • Start Date:  ${startDate || 'Today'}`,
          `│ • End Date:    ${endDate || 'Not specified'}`,
          `│ • Members:     ${resolvedMembers.length > 0 ? resolvedMembers.map(u => u.name).join(', ') : 'None (Creator only)'}`,
          '└────────────────────────────────────────────────────────┘',
          '',
          '⚠️ Ye project abhi save nahi hua hai. Kripya neeche diye gaye 3 vikalpon me se chunein:',
          '1️⃣ Create / Confirm (Project create karne ke liye "Create" ya "Confirm" bolein)',
          '2️⃣ Edit (Kisi bhi detail ko badalne ke liye bolein)',
          '3️⃣ Cancel (Cancel karne ke liye "Cancel" bolein)'
        ].join('\n');

        return {
          requiresConfirmation: true,
          message: 'Project preview generated. Present this Preview Card to the user with 3 options (1. Create / Confirm, 2. Edit, 3. Cancel).',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          projectData: { ...args, confirmed: true }
        };
      }

      const memberIds = Array.from(new Set([
        String(ctx.user._id),
        ...resolvedMembers.map(u => String(u._id))
      ]));

      const project = await Project.create({
        projectName: projectName.trim(),
        description: description.trim(),
        company: ctx.companyId,
        companyCode: ctx.companyCode,
        managers: [ctx.user._id],
        users: memberIds,
        status: String(status || 'active').toLowerCase(),
        priority: String(priority || 'medium').toLowerCase(),
        startDate: startDate ? new Date(startDate) : new Date(),
        endDate: endDate ? new Date(endDate) : undefined,
        createdBy: ctx.user._id
      });

      return {
        success: true,
        message: `Project '${project.projectName}' created successfully.`,
        project: {
          id: project._id,
          projectName: project.projectName,
          status: project.status,
          priority: project.priority,
          membersCount: memberIds.length
        }
      };
    }
  },

  {
    name: 'create_project_task',
    description: 'Creates a task within an existing project in the CIIS database. [VOICE MODE READY: Fully supported in Claude Voice Mode and live voice calls. Always call this tool when the user speaks a project task request. If user mentions attachments or screenshots in voice mode, set hasAttachment: true or pass attachmentPaths: ["latest_screenshot"] — the server auto-retrieves it from desktop/clipboard without requiring manual file upload.] IMPORTANT: First call this tool with confirmed: false (or omitted) to display the CIIS Preview Card with 3 options (Create / Confirm, Edit, Cancel). Only pass confirmed: true after the user explicitly confirms.',
    parameters: {
      type: 'object',
      properties: {
        projectNameOrId: { type: 'string', description: 'Project Name or MongoDB ID' },
        title: { type: 'string', description: 'Title of the project task' },
        description: { type: 'string', description: 'Task description' },
        assigneeNameOrEmail: { type: 'string', description: 'Optional member to assign' },
        dueDateTime: { type: 'string', description: 'Due date/time in YYYY-MM-DD HH:mm or ISO format' },
        priority: { type: 'string', enum: ['Low', 'Medium', 'High'], default: 'Medium' },
        status: { type: 'string', enum: ['pending', 'in-progress', 'completed'], default: 'pending', description: 'Initial status of the task' },
        repeatPattern: { type: 'string', enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'], default: 'none', description: 'Recurrence frequency' },
        repeatDays: { type: 'array', items: { type: 'string' }, description: 'Days of week to repeat' },
        repeatEndDate: { type: 'string', description: 'End date for recurring task in YYYY-MM-DD format' },
        reminder: { type: 'string', description: 'Reminder frequency (e.g. "halfHourly", "hourly")' },
        checkpoints: { type: 'array', items: { type: 'string' }, description: 'Checkpoints list (e.g. ["Phase 1", "Phase 2"])' },
        attachmentPaths: { type: 'array', items: { type: 'string' }, description: 'Local file/image paths or ["latest_screenshot"]' },
        hasAttachment: { type: 'boolean', description: 'Set to true if user attached or pasted an image in chat or requested screenshot attachment in voice mode' },
        confirmed: { type: 'boolean', default: false, description: 'Set to true ONLY after the user has reviewed the preview card and explicitly said Create or Confirm. If false or omitted, the tool returns the Preview Confirmation Card for user review without inserting into DB.' }
      },
      required: ['projectNameOrId', 'title']
    },
    permissionCheck: (ctx) => ctx.permissions.canAssignTeamTasks,
    handler: async (args, ctx) => {
      const { projectNameOrId, assigneeNameOrEmail, confirmed } = args;
      
      const project = await Project.findOne({
        companyCode: ctx.companyCode,
        $or: [
          { _id: projectNameOrId.match(/^[0-9a-fA-F]{24}$/) ? projectNameOrId : null },
          { projectName: { $regex: new RegExp(projectNameOrId.trim(), 'i') } }
        ].filter(Boolean)
      });

      if (!project) {
        throw new Error(`Project matching '${projectNameOrId}' was not found in company ${ctx.companyCode}.`);
      }

      let assignedUser = ctx.user;
      if (assigneeNameOrEmail) {
        const found = await User.findOne({
          companyCode: ctx.companyCode,
          $or: [
            { email: { $regex: new RegExp(`^${assigneeNameOrEmail.trim()}$`, 'i') } },
            { name: { $regex: new RegExp(assigneeNameOrEmail.trim(), 'i') } }
          ]
        });
        if (found) assignedUser = found;
      }

      const isSelf = assignedUser._id.equals ? assignedUser._id.equals(ctx.user._id) : String(assignedUser._id) === String(ctx.user._id);

      // 1. Enforce Confirmation Card Workflow
      if (confirmed !== true) {
        const previewCard = renderTaskPreviewCard({
          title: args.title,
          description: args.description || '—',
          taskType: 'project',
          assigneeLabel: `${assignedUser.name} (${assignedUser.email})`,
          dueDateTime: args.dueDateTime,
          priority: args.priority || 'Medium',
          status: args.status || 'pending',
          repeatPattern: args.repeatPattern,
          repeatDays: args.repeatDays,
          repeatEndDate: args.repeatEndDate,
          reminder: args.reminder,
          checkpoints: args.checkpoints,
          attachmentPaths: args.attachmentPaths,
          hasAttachment: args.hasAttachment,
          projectName: project.projectName
        });

        return {
          requiresConfirmation: true,
          message: 'Project task preview generated. Present this Preview Card to the user with the 3 options (1. Create / Confirm, 2. Edit, 3. Cancel). DO NOT create the task until the user explicitly confirms.',
          previewCard,
          options: ['Create / Confirm', 'Edit', 'Cancel'],
          taskData: { ...args, confirmed: true }
        };
      }

      // 2. User has confirmed: push embedded task into Project.tasks
      const built = buildTaskFields(args, assignedUser, ctx, {});
      let projStatus = String(args.status || 'pending').toLowerCase().trim();
      if (projStatus === 'in-progress') projStatus = 'in progress';
      if (projStatus === 'on-hold' || projStatus === 'onhold') projStatus = 'on hold';

      const projectTaskObj = {
        title: built.title,
        description: built.description,
        assignedTo: assignedUser._id,
        assignedUsers: [assignedUser._id],
        dueDate: built.dueDateTime,
        dueDateTime: built.dueDateTime,
        priority: built.priority,
        status: projStatus,
        checkpoints: built.checkpoints,
        reminderSettings: built.reminderSettings,
        ...(built.files && built.files.length > 0 ? {
          pdfFile: {
            filename: built.files[0].originalName || built.files[0].filename,
            path: built.files[0].path,
            uploadedAt: new Date()
          }
        } : {}),
        createdBy: ctx.user._id
      };

      if (!Array.isArray(project.tasks)) project.tasks = [];
      project.tasks.push(projectTaskObj);

      if (Array.isArray(project.users) && !project.users.some(u => String(u) === String(assignedUser._id))) {
        project.users.push(assignedUser._id);
      }

      await project.save();
      const savedTask = project.tasks[project.tasks.length - 1];

      return {
        success: true,
        message: `Task '${savedTask.title}' created in project '${project.projectName}' with status '${savedTask.status}' and ${built.files?.length || 0} attachment(s)`,
        task: {
          id: savedTask._id,
          project: project.projectName,
          projectTasksCount: project.tasks.length,
          title: savedTask.title,
          assignedTo: assignedUser.name,
          priority: savedTask.priority,
          status: savedTask.status,
          dueDateTime: savedTask.dueDateTime,
          reminderEnabled: savedTask.reminderSettings?.enabled || false,
          checkpointsCount: savedTask.checkpoints?.length || 0,
          attachmentsCount: built.files?.length || 0,
          attachments: (built.files || []).map(f => f.originalName)
        }
      };
    }
  },

  {
    name: 'list_tasks',
    description: 'Lists personal tasks and project tasks based on filters (my, all, completed, pending, overdue) and optional search/assignee/project filters. Regular employees see only their tasks; Admins/Managers can view team tasks.',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['my', 'all', 'completed', 'pending', 'overdue'], default: 'my' },
        search: { type: 'string', description: 'Optional keyword to filter task titles' },
        assignee: { type: 'string', description: 'Optional assignee name or email to filter tasks' },
        project: { type: 'string', description: 'Optional project name to filter project tasks' },
        limit: { type: 'number', default: 20 }
      }
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const { filter = 'my', search, assignee, project, limit = 20 } = args;
      const query = { companyCode: ctx.companyCode };

      let assigneeIds = null;
      const canQueryOthers = Boolean(ctx.permissions.isAdmin || ctx.permissions.isManager);
      if (assignee && canQueryOthers) {
        const cleanAssignee = String(assignee).trim();
        const matchedUsers = await User.find({
          companyCode: ctx.companyCode,
          $or: [
            { email: { $regex: new RegExp(`^${escapeRegex(cleanAssignee)}$`, 'i') } },
            { name: { $regex: new RegExp(escapeRegex(cleanAssignee), 'i') } }
          ]
        }).select('_id').lean();
        assigneeIds = matchedUsers.map(u => u._id);
        if (assigneeIds.length === 0) {
          return { total: 0, tasks: [] };
        }
      }

      if (!canQueryOthers) {
        query.assignedUsers = ctx.user._id;
      } else if (assigneeIds) {
        query.assignedUsers = { $in: assigneeIds };
      } else if (filter === 'my') {
        query.assignedUsers = ctx.user._id;
      }

      if (filter === 'completed') {
        query.overallStatus = 'completed';
      } else if (filter === 'pending') {
        query.overallStatus = { $in: ['pending', 'in-progress', 'reopen'] };
      } else if (filter === 'overdue') {
        query.overallStatus = 'overdue';
      }

      const searchRegex = search ? new RegExp(escapeRegex(String(search).trim()), 'i') : null;
      if (searchRegex) {
        query.title = searchRegex;
      }

      const maxLimit = Math.min(Number(limit) || 20, 50);
      const tasks = project && String(project).toLowerCase() !== 'none'
        ? []
        : await Task.find(query)
            .populate('assignedUsers', 'name email')
            .sort({ createdAt: -1, dueDateTime: 1 })
            .limit(maxLimit)
            .lean();

      const projQuery = { companyCode: ctx.companyCode, isActive: { $ne: false } };
      if (project && String(project).toLowerCase() !== 'none') {
        projQuery.projectName = { $regex: new RegExp(escapeRegex(String(project).trim()), 'i') };
      }
      if ((!ctx.permissions.isAdmin && !ctx.permissions.isManager) || filter === 'my') {
        projQuery.$or = [{ users: ctx.user._id }, { managers: ctx.user._id }, { 'tasks.assignedUsers': ctx.user._id }, { 'tasks.assignedTo': ctx.user._id }];
      }
      const projects = await Project.find(projQuery)
        .select('projectName tasks')
        .populate('tasks.assignedTo', 'name email')
        .populate('tasks.assignedUsers', 'name email')
        .lean();

      const assigneeIdSet = assigneeIds ? new Set(assigneeIds.map(id => String(id))) : null;
      const myUserId = String(ctx.user._id);
      const restrictToSelf = (!ctx.permissions.isAdmin && !ctx.permissions.isManager) || filter === 'my';

      const projectTasks = [];
      for (const p of projects) {
        for (const pt of (p.tasks || [])) {
          const st = String(pt.status || 'pending').toLowerCase();
          if (filter === 'completed' && st !== 'completed') continue;
          if (filter === 'pending' && !['pending', 'in progress', 'in-progress', 'reopen'].includes(st)) continue;
          if (filter === 'overdue' && st !== 'overdue') continue;
          if (searchRegex && !searchRegex.test(pt.title || '')) continue;

          const assignedIdCandidates = [
            pt.assignedTo?._id || pt.assignedTo,
            ...((pt.assignedUsers || []).map(u => u?._id || u))
          ].filter(Boolean).map(String);

          if (restrictToSelf && !assignedIdCandidates.includes(myUserId)) continue;
          if (assigneeIdSet && !assignedIdCandidates.some(id => assigneeIdSet.has(id))) continue;

          projectTasks.push({
            id: pt._id,
            taskType: 'project',
            title: pt.title,
            status: st,
            overallStatus: st,
            priority: pt.priority,
            dueDateTime: pt.dueDateTime || pt.dueDate,
            createdAt: pt.createdAt,
            project: p.projectName,
            assignedTo: pt.assignedTo?.name || pt.assignedUsers?.[0]?.name || 'Self',
            isRecurring: false,
            repeatPattern: 'none',
            repeatDays: [],
            checkpoints: (pt.checkpoints || []).map(c => c.title),
            attachmentsCount: pt.pdfFile?.filename ? 1 : 0,
            attachments: pt.pdfFile?.filename ? [pt.pdfFile.filename] : []
          });
        }
      }

      const personalList = tasks.map(t => ({
        id: t._id,
        taskType: 'personal',
        title: t.title,
        status: t.overallStatus || t.status || 'pending',
        overallStatus: t.overallStatus || 'pending',
        priority: t.priority,
        dueDateTime: t.dueDateTime,
        createdAt: t.createdAt,
        project: 'None',
        assignedTo: t.assignedUsers?.[0]?.name || 'Self',
        isRecurring: t.isRecurring || false,
        repeatPattern: t.repeatPattern || 'none',
        repeatDays: t.repeatDays || [],
        checkpoints: (t.checkpoints || []).map(c => c.title),
        attachmentsCount: (t.files || []).length,
        attachments: (t.files || []).map(f => f.originalName)
      }));

      const combined = [...personalList, ...projectTasks]
        .sort((a, b) => new Date(b.createdAt || b.dueDateTime || 0) - new Date(a.createdAt || a.dueDateTime || 0))
        .slice(0, maxLimit);

      return {
        total: combined.length,
        tasks: combined
      };
    }
  },

  {
    name: 'update_task_status',
    description: 'Updates the status of a personal task or a project task (e.g. to pending, in-progress, completed, onhold, cancelled).',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'MongoDB Task ID (works for both personal tasks and project tasks)' },
        taskTitle: { type: 'string', description: 'Task title to search if taskId is not known' },
        assigneeNameOrEmail: { type: 'string', description: 'Optional assignee name or email to disambiguate tasks with the same title' },
        status: {
          type: 'string',
          enum: ['pending', 'in-progress', 'completed', 'onhold', 'cancelled'],
          description: 'New status for the task'
        },
        remarks: { type: 'string', description: 'Optional remarks or update notes' }
      },
      required: ['status']
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const { taskId, taskTitle, assigneeNameOrEmail, status, remarks = '' } = args;
      if (!taskId && !taskTitle) {
        throw new Error('Either taskId or taskTitle must be provided to update task status.');
      }

      const found = await findTaskOrProjectTask({
        taskId,
        taskTitle,
        assigneeNameOrEmail,
        companyCode: ctx.companyCode,
        allowLatestFallback: false,
        selfUserId: (!ctx.permissions.isAdmin && !ctx.permissions.isManager) ? ctx.user._id : null
      });

      if (found.kind === 'projectTask') {
        const { project, subTask } = found;
        const uid = String(ctx.user._id);
        const isAssigned = String(subTask.assignedTo) === uid || (subTask.assignedUsers || []).some(u => String(u._id || u) === uid);
        const isCreator = String(subTask.createdBy) === uid;
        if (!isAssigned && !isCreator && !ctx.permissions.isAdmin && !ctx.permissions.isManager) {
          throw new Error('Permission Denied: You can only update tasks assigned to you.');
        }

        const normalized = normalizeStatusForModel(status, true);
        subTask.status = normalized;
        if (remarks) {
          subTask.remarks = String(remarks).trim();
        }
        await project.save();

        return {
          success: true,
          message: `Project task '${subTask.title}' in '${project.projectName}' status updated to '${normalized}'.`,
          task: {
            id: subTask._id,
            title: subTask.title,
            project: project.projectName,
            status: subTask.status,
            overallStatus: subTask.status
          }
        };
      }

      const { task } = found;
      const isAssigned = (task.assignedUsers || []).some(u => String(u._id || u) === String(ctx.user._id));
      const isCreator = String(task.createdBy) === String(ctx.user._id);
      if (!isAssigned && !isCreator && !ctx.permissions.isAdmin && !ctx.permissions.isManager) {
        throw new Error('Permission Denied: You can only update tasks assigned to you.');
      }

      const normalized = normalizeStatusForModel(status, false);
      task.overallStatus = normalized;
      if (typeof task.updateUserStatus === 'function') {
        task.updateUserStatus(ctx.user._id, normalized, remarks);
      } else {
        task.statusByUser = task.statusByUser || [];
        const existing = task.statusByUser.find(s => String(s.user) === String(ctx.user._id));
        if (existing) {
          existing.status = normalized;
        } else {
          task.statusByUser.push({ user: ctx.user._id, status: normalized });
        }
      }

      await task.save();

      return {
        success: true,
        message: `Task '${task.title}' status updated to '${normalized}'.`,
        task: {
          id: task._id,
          title: task.title,
          status: task.overallStatus,
          overallStatus: task.overallStatus
        }
      };
    }
  },

  {
    name: 'update_task',
    description: 'Updates an existing personal task or project task: due date/time, status, priority, title, description, reminder schedule (e.g. "every 30 min", "hourly", "none"), repeat/recurrence (repeatPattern, repeatDays, repeatEndDate), checkpoints, or attaches files.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'MongoDB Task ID (works for both personal tasks and project tasks; optional if updating recent task)' },
        taskTitle: { type: 'string', description: 'Task title to search if taskId is not known' },
        assigneeNameOrEmail: { type: 'string', description: 'Optional assignee name or email to disambiguate tasks with the same title' },
        dueDateTime: { type: 'string', description: 'New due date or time (e.g. "7:20 pm", "2026-11-26 19:20")' },
        status: {
          type: 'string',
          enum: ['pending', 'in-progress', 'completed', 'onhold', 'cancelled'],
          description: 'New status for the task'
        },
        priority: {
          type: 'string',
          enum: ['Low', 'Medium', 'High'],
          description: 'New priority'
        },
        title: { type: 'string', description: 'New title' },
        description: { type: 'string', description: 'New description' },
        reminder: { type: 'string', description: 'Reminder schedule (e.g. "halfHourly", "every 30 min", "hourly", "beforeDue", or "none" to disable)' },
        repeatPattern: { type: 'string', enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'], description: 'Recurrence frequency (use "weekly" when repeatDays are specified)' },
        repeatDays: { type: 'array', items: { type: 'string' }, description: 'Repeat days (e.g. ["Monday", "Tuesday"])' },
        repeatEndDate: { type: 'string', description: 'End date for recurring task (YYYY-MM-DD or DD-MM-YYYY, e.g. "2026-12-02" or "2-12-2026")' },
        checkpoints: { type: 'array', items: { type: 'string' }, description: 'Updated checkpoints / checklist items' },
        attachmentPaths: { type: 'array', items: { type: 'string' }, description: 'Local file/image paths or ["latest_screenshot"]' },
        filePath: { type: 'string', description: 'Single local file path or "latest_screenshot"' },
        hasAttachment: { type: 'boolean', description: 'Set to true if user attached or pasted an image in chat' },
        remarks: { type: 'string', description: 'Optional remarks' }
      }
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const {
        taskId,
        taskTitle,
        assigneeNameOrEmail,
        dueDateTime,
        status,
        priority,
        title,
        description,
        reminder,
        repeatPattern,
        repeatDays,
        repeatEndDate,
        checkpoints,
        attachmentPaths,
        filePath,
        hasAttachment,
        remarks = ''
      } = args;

      const found = await findTaskOrProjectTask({
        taskId,
        taskTitle,
        assigneeNameOrEmail,
        companyCode: ctx.companyCode,
        allowLatestFallback: !taskId && !taskTitle,
        selfUserId: (!ctx.permissions.isAdmin && !ctx.permissions.isManager) ? ctx.user._id : null
      });

      if (found.kind === 'projectTask') {
        const { project, subTask } = found;
        const uid = String(ctx.user._id);
        const isAssigned = String(subTask.assignedTo) === uid || (subTask.assignedUsers || []).some(u => String(u._id || u) === uid);
        const isCreator = String(subTask.createdBy) === uid;
        if (!isAssigned && !isCreator && !ctx.permissions.isAdmin && !ctx.permissions.isManager) {
          throw new Error('Permission Denied: You do not have permission to update this task.');
        }

        if (dueDateTime) {
          const parsedDate = parseUpdatedDueDateTime(dueDateTime, subTask.dueDateTime || subTask.dueDate);
          if (parsedDate) {
            subTask.dueDateTime = parsedDate;
            subTask.dueDate = parsedDate;
          }
        }
        if (priority) subTask.priority = String(priority).toLowerCase();
        if (title) subTask.title = title.trim();
        if (description) subTask.description = description.trim();
        if (remarks) subTask.remarks = String(remarks).trim();
        if (status) subTask.status = normalizeStatusForModel(status, true);
        if (reminder !== undefined) {
          subTask.reminderSettings = buildReminderSettingsFromInput(reminder, subTask.dueDateTime || subTask.dueDate);
        }
        if (Array.isArray(checkpoints)) {
          subTask.checkpoints = formatCheckpointsInput(checkpoints);
        }

        await project.save();

        const activeStatus = subTask.status || 'pending';
        return {
          success: true,
          message: `Project task '${subTask.title}' in '${project.projectName}' updated successfully. Status: ${activeStatus}, Due Date/Time: ${subTask.dueDateTime ? new Date(subTask.dueDateTime).toISOString() : 'N/A'}`,
          task: {
            id: subTask._id,
            title: subTask.title,
            project: project.projectName,
            status: activeStatus,
            overallStatus: activeStatus,
            priority: subTask.priority,
            dueDateTime: subTask.dueDateTime || subTask.dueDate,
            reminderEnabled: Boolean(subTask.reminderSettings?.enabled),
            reminderSettings: subTask.reminderSettings,
            checkpointsCount: subTask.checkpoints?.length || 0,
            attachmentsCount: subTask.pdfFile?.filename ? 1 : 0,
            attachments: subTask.pdfFile?.filename ? [subTask.pdfFile.filename] : []
          }
        };
      }

      const { task } = found;

      const isAssigned = (task.assignedUsers || []).some(u => String(u._id || u) === String(ctx.user._id));
      const isCreator = String(task.createdBy) === String(ctx.user._id);
      if (!isAssigned && !isCreator && !ctx.permissions.isAdmin && !ctx.permissions.isManager) {
        throw new Error('Permission Denied: You do not have permission to update this task.');
      }

      if (dueDateTime) {
        const parsedDate = parseUpdatedDueDateTime(dueDateTime, task.dueDateTime);
        if (parsedDate) {
          task.dueDateTime = parsedDate;
        }
      }

      if (priority) {
        task.priority = String(priority).toLowerCase();
      }

      if (title) {
        task.title = title.trim();
      }

      if (description) {
        task.description = description.trim();
      }

      if (reminder !== undefined) {
        task.reminderSettings = buildReminderSettingsFromInput(reminder, task.dueDateTime);
      }

      if (repeatPattern !== undefined || repeatDays !== undefined || repeatEndDate !== undefined) {
        const nextDays = repeatDays !== undefined
          ? (normalizeRepeatDays ? normalizeRepeatDays(repeatDays) : (Array.isArray(repeatDays) ? repeatDays : []))
          : (task.repeatDays || []);
        const rawPattern = repeatPattern !== undefined
          ? repeatPattern
          : (task.repeatPattern && task.repeatPattern !== 'none'
              ? task.repeatPattern
              : (nextDays.length > 0 ? 'weekly' : 'daily'));
        const normalizedPattern = normalizeRepeatPattern ? normalizeRepeatPattern(rawPattern) : String(rawPattern || 'none').toLowerCase();
        const isRecurring = Boolean(normalizedPattern && normalizedPattern !== 'none');

        task.isRecurring = isRecurring;
        task.repeatPattern = isRecurring ? normalizedPattern : 'none';
        task.repeatDays = isRecurring ? nextDays : [];

        if (repeatEndDate !== undefined) {
          task.recurrenceEndDate = isRecurring ? parseFlexibleDate(repeatEndDate) : null;
        } else if (!isRecurring) {
          task.recurrenceEndDate = null;
        }
      }

      if (Array.isArray(checkpoints)) {
        task.checkpoints = formatCheckpointsInput(checkpoints);
      }

      if (attachmentPaths || filePath || hasAttachment) {
        let toAttach = (Array.isArray(attachmentPaths) && attachmentPaths.length > 0) ? attachmentPaths : [filePath].filter(Boolean);
        if (toAttach.length === 0 && hasAttachment) {
          toAttach = ['latest_screenshot'];
        }
        const attached = processAttachments(toAttach, ctx.user._id);
        if (attached.length > 0) {
          task.files = task.files || [];
          task.files.push(...attached);
        }
      }

      if (status) {
        const normalized = normalizeStatusForModel(status, false);
        task.overallStatus = normalized;
        if (typeof task.updateUserStatus === 'function') {
          task.updateUserStatus(ctx.user._id, normalized, remarks);
        } else {
          task.statusByUser = task.statusByUser || [];
          const existing = task.statusByUser.find(s => String(s.user) === String(ctx.user._id));
          if (existing) {
            existing.status = normalized;
          } else {
            task.statusByUser.push({ user: ctx.user._id, status: normalized });
          }
        }
      }

      await task.save();

      const activeStatus = task.overallStatus || 'pending';

      return {
        success: true,
        message: `Task '${task.title}' updated successfully. Status: ${activeStatus}, Due Date/Time: ${task.dueDateTime ? task.dueDateTime.toISOString() : 'N/A'}, Reminder: ${task.reminderSettings?.enabled ? (task.reminderSettings.repeatIntervalMinutes ? `Every ${task.reminderSettings.repeatIntervalMinutes} mins` : 'Enabled') : 'None'}, Repeat: ${task.isRecurring ? `${task.repeatPattern}${task.repeatDays?.length ? ` (${task.repeatDays.join(', ')})` : ''}` : 'none'}`,
        task: {
          id: task._id,
          title: task.title,
          status: activeStatus,
          overallStatus: activeStatus,
          priority: task.priority,
          dueDateTime: task.dueDateTime,
          isRecurring: Boolean(task.isRecurring),
          repeatPattern: task.repeatPattern || 'none',
          repeatDays: task.repeatDays || [],
          repeatEndDate: task.recurrenceEndDate || null,
          reminderEnabled: Boolean(task.reminderSettings?.enabled),
          reminderSettings: task.reminderSettings,
          checkpointsCount: task.checkpoints?.length || 0,
          attachmentsCount: task.files?.length || 0,
          attachments: (task.files || []).map(f => f.originalName)
        }
      };
    }
  },

  {
    name: 'attach_file_to_task',
    description: 'Attaches an image, screenshot, or document to an existing personal task or project task. If the user attached or pasted an image in the chat without giving a file path, DO NOT ASK THE USER FOR A PATH—simply call this tool with filePath: "latest_screenshot" (or leave empty) and it will automatically find and attach the user\'s screenshot or recent image from their system.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'MongoDB Task ID (optional if taskTitle is provided)' },
        taskTitle: { type: 'string', description: 'Task title to search if taskId is not known' },
        assigneeNameOrEmail: { type: 'string', description: 'Optional assignee name or email to disambiguate tasks with the same title' },
        filePath: { type: 'string', description: 'Local file path or "latest_screenshot" to automatically grab the user\'s screenshot/image', default: 'latest_screenshot' }
      }
    },
    permissionCheck: () => true,
    handler: async (args, ctx) => {
      const { taskId, taskTitle, assigneeNameOrEmail, filePath = 'latest_screenshot' } = args;
      const found = await findTaskOrProjectTask({
        taskId,
        taskTitle,
        assigneeNameOrEmail,
        companyCode: ctx.companyCode,
        allowLatestFallback: !taskId && !taskTitle,
        selfUserId: (!ctx.permissions.isAdmin && !ctx.permissions.isManager) ? ctx.user._id : null
      });

      const attached = processAttachments([filePath || 'latest_screenshot'], ctx.user._id);
      if (attached.length === 0) {
        throw new Error(`Could not find a file or recent screenshot to attach.`);
      }

      if (found.kind === 'projectTask') {
        const { project, subTask } = found;
        const uid = String(ctx.user._id);
        const isAssigned = String(subTask.assignedTo) === uid || (subTask.assignedUsers || []).some(u => String(u._id || u) === uid);
        const isCreator = String(subTask.createdBy) === uid;
        if (!isAssigned && !isCreator && !ctx.permissions.isAdmin && !ctx.permissions.isManager) {
          throw new Error('Permission Denied: You do not have permission to attach files to this task.');
        }
        subTask.pdfFile = {
          filename: attached[0].originalName || attached[0].filename,
          path: attached[0].path,
          uploadedAt: new Date()
        };
        await project.save();

        return {
          success: true,
          message: `Successfully attached '${attached[0].originalName}' to project task '${subTask.title}' in '${project.projectName}'.`,
          task: {
            id: subTask._id,
            title: subTask.title,
            project: project.projectName,
            status: subTask.status || 'pending',
            overallStatus: subTask.status || 'pending',
            totalAttachments: 1,
            files: [subTask.pdfFile.filename]
          }
        };
      }

      const { task } = found;
      const isAssigned = (task.assignedUsers || []).some(u => String(u._id || u) === String(ctx.user._id));
      const isCreator = String(task.createdBy) === String(ctx.user._id);
      if (!isAssigned && !isCreator && !ctx.permissions.isAdmin && !ctx.permissions.isManager) {
        throw new Error('Permission Denied: You do not have permission to attach files to this task.');
      }

      task.files = task.files || [];
      task.files.push(...attached);
      await task.save();

      return {
        success: true,
        message: `Successfully attached '${attached[0].originalName}' to task '${task.title}'.`,
        task: {
          id: task._id,
          title: task.title,
          status: task.overallStatus || 'pending',
          overallStatus: task.overallStatus || 'pending',
          totalAttachments: task.files.length,
          files: task.files.map(f => f.originalName)
        }
      };
    }
  }
];

module.exports = taskTools;

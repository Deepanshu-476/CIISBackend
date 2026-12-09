const CHECKPOINT_LOCKED_MESSAGE = 'Checkpoints can only be updated while the task is In Progress.';
const CHECKPOINT_CONFLICT_MESSAGE = 'The task changed while saving the checkpoint. Refresh and try again.';

const isCheckpointStatus = status =>
  /^in[\s_-]*progress$/i.test(String(status || '').trim());

const isCheckpointWriteConflict = error =>
  ['DocumentNotFoundError', 'VersionError'].includes(error.name);

// Task edits change the checklist structure. Preserve the saved progress of entries that remain.
const preserveCheckpointProgress = (saved, edited) => {
  const remaining = new Set(saved || []);
  const byId = new Map([...remaining].map(checkpoint => [String(checkpoint._id), checkpoint]));
  return edited.map(({ _id, title }) => {
    const checkpoint = _id
      ? byId.get(String(_id))
      : [...remaining].find(item => item.title === title);
    const keep = remaining.delete(checkpoint);
    return {
      title,
      ...(keep ? { _id: checkpoint._id } : {}),
      completed: Boolean(keep && checkpoint.completed),
      completedAt: (keep && checkpoint.completedAt) || null,
      completedBy: (keep && checkpoint.completedBy) || null,
      ...(keep && checkpoint.completed && checkpoint.durationSeconds != null
        ? { durationSeconds: checkpoint.durationSeconds }
        : {}),
    };
  });
};

// ---- Checkpoint timing ----------------------------------------------------
// A checkpoint's time is the In Progress time between the previous marker and the
// moment it was ticked. The first marker is when the task went In Progress; after
// that, each ticked checkpoint (in the order they were ticked) starts the next one.
// On Hold / Pending gaps in between are not counted.

const STATUS_KEYS = {
  inprogress: 'in-progress', onhold: 'onhold', pending: 'pending', completed: 'completed',
  reopen: 'reopen', cancelled: 'cancelled', rejected: 'rejected', overdue: 'overdue', approved: 'completed',
};
const statusKey = value => STATUS_KEYS[String(value || '').toLowerCase().replace(/[\s_-]/g, '')] || '';
const timeOf = value => {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
};

// Status changes of a personal/assigned task (statusHistory), a client task
// (activityLogs.newValues.status) or a project task (activityLogs.newValue).
const checkpointStatusEvents = task => {
  const history = (task?.statusHistory || []).map(entry => ({
    status: statusKey(entry?.status),
    at: timeOf(entry?.changedAt || entry?.createdAt),
  }));
  const logs = (task?.activityLogs || []).map(log => ({
    status: statusKey(log?.newValues?.status ?? log?.newValue),
    at: timeOf(log?.performedAt || log?.createdAt),
  }));
  return [...history, ...logs]
    .filter(event => event.status && event.at !== null)
    .sort((a, b) => a.at - b.at);
};

const inProgressIntervals = (task, now) => {
  const nowMs = timeOf(now) ?? Date.now();
  const current = statusKey(task?.overallStatus || task?.status);
  const intervals = [];
  let openAt = null;
  for (const event of checkpointStatusEvents(task)) {
    if (event.status === 'in-progress') {
      if (openAt === null) openAt = event.at;
    } else if (openAt !== null) {
      intervals.push([openAt, event.at]);
      openAt = null;
    }
  }
  if (openAt === null && current === 'in-progress') {
    openAt = timeOf(task?.inProgressSince);
  }
  if (openAt !== null) intervals.push([openAt, nowMs]);
  if (!intervals.length) {
    // No recorded status change: count from the task's start.
    const start = timeOf(task?.inProgressSince) ?? timeOf(task?.startedAt) ?? timeOf(task?.createdAt);
    if (start !== null) intervals.push([start, nowMs]);
  }
  return intervals;
};

const overlapSeconds = (intervals, from, to) => intervals.reduce((sum, [start, end]) => {
  const a = Math.max(start, from);
  const b = Math.min(end, to);
  return b > a ? sum + (b - a) : sum;
}, 0) / 1000;

// Sets durationSeconds on every ticked checkpoint (and clears it on unticked ones).
const applyCheckpointDurations = (task, now = new Date()) => {
  const checkpoints = task?.checkpoints || [];
  const intervals = inProgressIntervals(task, now);
  const firstStart = intervals.length ? intervals[0][0] : null;
  const done = checkpoints
    .filter(item => item?.completed && timeOf(item.completedAt) !== null)
    .sort((a, b) => timeOf(a.completedAt) - timeOf(b.completedAt));
  checkpoints.forEach(item => { if (item && !item.completed) item.durationSeconds = null; });
  let previous = -Infinity;
  done.forEach(item => {
    const end = timeOf(item.completedAt);
    let seconds = overlapSeconds(intervals, previous, end);
    if (seconds <= 0) {
      // Status history missing for this stretch: fall back to the plain gap.
      const from = Number.isFinite(previous) ? previous : firstStart;
      seconds = from !== null && end > from ? (end - from) / 1000 : 0;
    }
    item.durationSeconds = Math.max(0, Math.floor(seconds));
    previous = end;
  });
  return done;
};

const formatCheckpointDuration = value => {
  const total = Math.max(0, Math.floor(Number(value) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
};

// Activity text for a ticked/unticked checkpoint, with its time when ticked.
const checkpointActivityText = (checkpoint, isCompleted) => (
  isCompleted && checkpoint?.durationSeconds != null
    ? `Completed checkpoint: ${checkpoint.title} (took ${formatCheckpointDuration(checkpoint.durationSeconds)})`
    : `${isCompleted ? 'Completed' : 'Reopened'} checkpoint: ${checkpoint?.title}`
);

module.exports = {
  CHECKPOINT_LOCKED_MESSAGE,
  CHECKPOINT_CONFLICT_MESSAGE,
  isCheckpointStatus,
  isCheckpointWriteConflict,
  preserveCheckpointProgress,
  applyCheckpointDurations,
  checkpointActivityText,
  formatCheckpointDuration,
};

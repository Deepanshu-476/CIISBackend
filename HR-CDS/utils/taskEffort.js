const EFFORT_POINTS = Object.freeze({ small: 1, medium: 2, large: 3 });

const LARGE_KEYWORDS = /\b(architecture|migration|migrate|redesign|rebuild|overhaul|integration|integrate|audit|deployment|deploy|infrastructure|refactor|security|compliance|onboarding|framework|pipeline|dashboard|automation|end[- ]to[- ]end|full[- ]stack|multi[- ]module|campaign|proposal|presentation|comprehensive|database|schema)\b/i;
const SMALL_KEYWORDS = /\b(quick|minor|typo|fix typo|rename|ping|follow[- ]?up|call|reminder|check|verify|update status|share|send mail|email|reply|upload|copy|hotfix|label|badge|spacing|alignment)\b/i;

const normalizeEffortSize = value => {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 's' || normalized === 'low' || normalized === '1') return 'small';
  if (normalized === 'm' || normalized === '2') return 'medium';
  if (normalized === 'l' || normalized === '3') return 'large';
  return Object.prototype.hasOwnProperty.call(EFFORT_POINTS, normalized) ? normalized : '';
};

const requireEffortSize = value => {
  const effortSize = normalizeEffortSize(value);
  if (!effortSize) {
    const error = new Error('Choose a task effort estimate: Small, Medium, or Large.');
    error.statusCode = 400;
    throw error;
  }
  return effortSize;
};

/**
 * Estimates task effort size (small=1, medium=2, large=3) deterministically
 * from task complexity signals when no explicit estimate is supplied.
 */
const estimateTaskEffort = ({
  title = '',
  description = '',
  checkpoints = [],
  priority = 'medium',
  dueDateTime = null,
  startDateTime = null,
  repeatPattern = 'none',
} = {}) => {
  const cleanTitle = String(title || '').trim();
  const cleanDesc = String(description || '').trim();
  const combined = `${cleanTitle} ${cleanDesc}`.trim();
  const checkpointCount = Array.isArray(checkpoints) ? checkpoints.length : 0;
  const normalizedPriority = String(priority || 'medium').trim().toLowerCase();

  let score = 0;
  const reasons = [];

  if (checkpointCount >= 5) {
    score += 3;
    reasons.push(`${checkpointCount} checkpoints`);
  } else if (checkpointCount >= 2) {
    score += 1;
    reasons.push(`${checkpointCount} checkpoints`);
  }

  if (LARGE_KEYWORDS.test(combined)) {
    score += 3;
    reasons.push('multi-step technical/deliverable scope');
  } else if (SMALL_KEYWORDS.test(combined) && cleanDesc.length < 90 && checkpointCount <= 1) {
    score -= 2;
    reasons.push('quick single-step action');
  }

  if (cleanDesc.length >= 220) {
    score += 2;
    reasons.push('detailed specification');
  } else if (cleanDesc.length >= 90) {
    score += 1;
  } else if (cleanDesc.length > 0 && cleanDesc.length < 35 && checkpointCount === 0 && !LARGE_KEYWORDS.test(combined)) {
    score -= 1;
  }

  if (startDateTime && dueDateTime) {
    const startMs = new Date(startDateTime).getTime();
    const dueMs = new Date(dueDateTime).getTime();
    if (!Number.isNaN(startMs) && !Number.isNaN(dueMs) && dueMs > startMs) {
      const spanHours = (dueMs - startMs) / 3600000;
      if (spanHours >= 72) {
        score += 1;
        reasons.push('multi-day window');
      } else if (spanHours <= 3 && !LARGE_KEYWORDS.test(combined) && checkpointCount === 0) {
        score -= 1;
      }
    }
  }

  if (normalizedPriority === 'high' && (checkpointCount > 0 || cleanDesc.length >= 80)) {
    score += 1;
  } else if (normalizedPriority === 'low' && score <= 0 && checkpointCount === 0) {
    score -= 1;
  }

  if (repeatPattern && repeatPattern !== 'none' && score === 0) {
    score -= 1;
    reasons.push('routine recurring deliverable');
  }

  let effortSize = 'medium';
  if (score >= 3) effortSize = 'large';
  else if (score <= -1) effortSize = 'small';

  return {
    effortSize,
    points: EFFORT_POINTS[effortSize],
    source: 'ai-heuristic',
    reason: reasons.length ? reasons.slice(0, 2).join(', ') : 'standard deliverable scope',
  };
};

module.exports = { EFFORT_POINTS, normalizeEffortSize, requireEffortSize, estimateTaskEffort };

// CRM pages are grouped into hubs in the app (same groups as the frontend's
// src/config/crmHubs.js). Access to any page of a hub counts for every page of
// that hub, so people keep access after the old pages were combined.
const admin = slug => `/ciisUser/crm/admin/${slug}`;
const report = slug => `/ciisUser/crm/reports/${slug}`;
const telecaller = slug => `/ciisUser/telecaller/${slug}`;

const CRM_HUB_PATHS = [
  [admin('dashboard')],
  ['all-leads', 'lead-overview', 'add-lead', 'import-export-leads'].map(admin),
  [
    'call-overview', 'assigned-calls', 'todays-calls', 'pending-calls', 'scheduled-calls',
    'completed-calls', 'converted-calls', 'transferred-calls', 'call-history', 'follow-ups',
  ].map(admin),
  ['assignments', 'assignment-bulk', 'workload', 'assignment-history'].map(admin),
  [
    'overview', 'leads', 'calls', 'visits', 'follow-ups',
    'team-performance', 'conversion-funnel', 'user-activity',
  ].map(report),
  ['lead-sources', 'lead-types'].map(admin),
  ['dashboard', 'call-dashboard'].map(telecaller),
  [
    'assigned-calls', 'todays-calls', 'pending-calls', 'scheduled-calls', 'completed-calls',
    'converted-leads', 'call-workspace', 'lead-detail', 'add-lead',
  ].map(telecaller),
  [telecaller('follow-ups')],
  [telecaller('call-history')],
];

const normalize = path => String(path || '').trim().toLowerCase().replace(/\/+$/, '');

const HUB_BY_PATH = new Map();
CRM_HUB_PATHS.forEach(group => group.forEach(path => HUB_BY_PATH.set(normalize(path), group)));

// Adds the other pages of each path's hub; keeps the given paths first.
const expandCrmHubPaths = (paths = []) => {
  const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
  const result = [...list];
  const seen = new Set(list.map(normalize));
  list.forEach(path => {
    (HUB_BY_PATH.get(normalize(path)) || []).forEach(mate => {
      if (!seen.has(normalize(mate))) {
        seen.add(normalize(mate));
        result.push(mate);
      }
    });
  });
  return result;
};

module.exports = { CRM_HUB_PATHS, expandCrmHubPaths };

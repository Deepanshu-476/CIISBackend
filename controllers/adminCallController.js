const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const CallLog = require('../models/CallLog');
const FollowUp = require('../models/Followup');
const User = require('../models/User');
const JobRole = require('../models/JobRole');
const LeadAssignmentHistory = require('../models/LeadAssignmentHistory');
const { telecallerFilter, telecallerUserIds } = require('../utils/telecallerUsers');
require('../models/LeadSource');
require('../models/LeadType');
const {
  formatLeadForClient,  
  formatCallLogForClient,
  formatFollowUpForClient,
  formatAssignmentHistoryForClient
} = require('../services/cascadeSyncEngine');
const { isPagedRequest, sendLeadPage, sendCallLogPage, sendFollowUpPage } = require('../services/crmListQuery');
const { getOrSetCached } = require('../utils/inMemoryCache');

// Dashboard and call overview run ~100 aggregate queries over every lead/call of the company and are also
// polled by sidebar badges. Cache per company for 60s; the `crmList|` prefix is cleared on any CRM write.
const CRM_SUMMARY_TTL_MS = 60 * 1000;
const cachedCrmSummary = (name, company, build) => getOrSetCached(`crmList|${name}|${company}`, build, CRM_SUMMARY_TTL_MS);

function getDayBounds(date = new Date()) {
  const istOffset = 5.5 * 60 * 60000;
  const local = new Date(date.getTime() + istOffset);
  local.setUTCHours(0, 0, 0, 0);
  const start = new Date(local.getTime() - istOffset);
  const end = new Date(start.getTime() + 24 * 60 * 60000);
  return { start, end };
}

function getIstDateKey(date) {
  const istOffset = 5.5 * 60 * 60000;
  return new Date(date.getTime() + istOffset).toISOString().slice(0, 10);
}

function displayDateTime(date) {
  return new Date(date).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// 1. Dashboard Aggregations
exports.dashboard = async (req, res, next) => {
  try {
    const rawRange = String(req.query?.range || 'all').toLowerCase().trim();
    const range = ['today', 'yesterday', '7d', '30d', 'all'].includes(rawRange) ? rawRange : 'all';
    const rawAgentId = String(req.query?.agentId || '').trim();
    const agentId = mongoose.isValidObjectId(rawAgentId) ? rawAgentId : '';
    const source = String(req.query?.source || '').trim().slice(0, 100);
    const params = { range, agentId, source };
    if (String(req.query?.refresh || '') === '1') {
      return res.json(await buildDashboard(req.crmCompany, params));
    }
    const cacheKey = `dashboard:${range}:${agentId || 'all'}:${source || 'all'}`;
    res.json(await cachedCrmSummary(cacheKey, String(req.crmCompany), () => buildDashboard(req.crmCompany, params)));
  } catch (error) { next(error); }
};

const formatHourLabel = (hour) => {
  const h = ((Number(hour) % 24) + 24) % 24;
  if (h === 0) return '12 AM';
  if (h < 12) return `${h} AM`;
  if (h === 12) return '12 PM';
  return `${h - 12} PM`;
};

const calcDeltaPct = (curr, prev) => {
  if (!prev && !curr) return 0;
  if (!prev) return 100;
  return Math.round(((curr - prev) / prev) * 100);
};

const getRangeWindow = (range, todayStart, todayEnd) => {
  const DAY_MS = 24 * 60 * 60000;
  if (range === 'today') {
    return {
      periodStart: todayStart,
      periodEnd: todayEnd,
      deltaCurrStart: todayStart,
      deltaCurrEnd: todayEnd,
      deltaPrevStart: new Date(todayStart.getTime() - DAY_MS),
      deltaPrevEnd: todayStart,
      deltaLabel: 'vs yesterday'
    };
  }
  if (range === 'yesterday') {
    const yStart = new Date(todayStart.getTime() - DAY_MS);
    return {
      periodStart: yStart,
      periodEnd: todayStart,
      deltaCurrStart: yStart,
      deltaCurrEnd: todayStart,
      deltaPrevStart: new Date(yStart.getTime() - DAY_MS),
      deltaPrevEnd: yStart,
      deltaLabel: 'vs prior day'
    };
  }
  if (range === '7d') {
    const periodStart = new Date(todayStart.getTime() - 6 * DAY_MS);
    return {
      periodStart,
      periodEnd: null,
      deltaCurrStart: periodStart,
      deltaCurrEnd: null,
      deltaPrevStart: new Date(periodStart.getTime() - 7 * DAY_MS),
      deltaPrevEnd: periodStart,
      deltaLabel: 'vs prev 7d'
    };
  }
  if (range === '30d') {
    const periodStart = new Date(todayStart.getTime() - 29 * DAY_MS);
    return {
      periodStart,
      periodEnd: null,
      deltaCurrStart: periodStart,
      deltaCurrEnd: null,
      deltaPrevStart: new Date(periodStart.getTime() - 30 * DAY_MS),
      deltaPrevEnd: periodStart,
      deltaLabel: 'vs prev 30d'
    };
  }
  const deltaCurrStart = new Date(todayStart.getTime() - 6 * DAY_MS);
  return {
    periodStart: null,
    periodEnd: null,
    deltaCurrStart,
    deltaCurrEnd: null,
    deltaPrevStart: new Date(deltaCurrStart.getTime() - 7 * DAY_MS),
    deltaPrevEnd: deltaCurrStart,
    deltaLabel: 'vs prev 7d'
  };
};

const buildDashboard = async (company, { range = 'all', agentId = '', source = '' } = {}) => {
  const now = new Date();
  const { start: todayStart, end: todayEnd } = getDayBounds(now);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60000);
  const companyObjectId = new mongoose.Types.ObjectId(String(company));
  const agentObjectId = agentId && mongoose.isValidObjectId(agentId)
    ? new mongoose.Types.ObjectId(String(agentId))
    : null;
  const sourceTrimmed = String(source || '').trim();
  const eligibleTelecallers = await telecallerUserIds(company);

  const {
    periodStart,
    periodEnd,
    deltaCurrStart,
    deltaCurrEnd,
    deltaPrevStart,
    deltaPrevEnd,
    deltaLabel
  } = getRangeWindow(range, todayStart, todayEnd);

  const periodCreatedMatch = periodStart
    ? { createdAt: { $gte: periodStart, ...(periodEnd ? { $lt: periodEnd } : {}) } }
    : {};
  const currCreatedMatch = { createdAt: { $gte: deltaCurrStart, ...(deltaCurrEnd ? { $lt: deltaCurrEnd } : {}) } };
  const prevCreatedMatch = { createdAt: { $gte: deltaPrevStart, $lt: deltaPrevEnd } };

  const leadAttrFilter = {
    ...(agentObjectId ? { assignedTo: agentObjectId } : {}),
    ...(sourceTrimmed ? { $or: [{ leadSourceName: sourceTrimmed }, { source: sourceTrimmed }] } : {})
  };
  const callAttrFilter = {
    ...(agentObjectId ? { agent: agentObjectId } : {}),
    ...(sourceTrimmed ? { leadSourceName: sourceTrimmed } : {})
  };
  const followUpAttrFilter = {
    ...(agentObjectId ? { agent: agentObjectId } : {})
  };

  const leadScopeFilter = { company: companyObjectId, ...periodCreatedMatch, ...leadAttrFilter };
  const callScopeFilter = { company: companyObjectId, ...periodCreatedMatch, ...callAttrFilter };
  const followUpScopeFilter = { company: companyObjectId, status: 'pending', ...followUpAttrFilter };

  const hourlyWindowStart = range === 'yesterday'
    ? new Date(todayStart.getTime() - 24 * 60 * 60000)
    : todayStart;
  const hourlyWindowEnd = range === 'yesterday' ? todayStart : todayEnd;

  const [
    totalLeads,
    totalCalls,
    todaysCalls,
    convertedLeads,
    unassignedLeads,
    unreturnedMissedCalls,
    pendingFollowUps,
    todaysFollowUps,
    overdueFollowUps,
    currWindowLeads,
    prevWindowLeads,
    currWindowCalls,
    prevWindowCalls,
    currWindowConverted,
    prevWindowConverted,
    activeUsersList,
    distinctSourcesFacet,
    leadStatusFacet,
    sourcePerformanceFacet,
    callHealthFacet,
    hourlyCallsFacet,
    recentCallsList,
    todaysScheduleList
  ] = await Promise.all([
    Lead.countDocuments(leadScopeFilter),
    CallLog.countDocuments(callScopeFilter),
    CallLog.countDocuments({ company: companyObjectId, createdAt: { $gte: todayStart, $lt: todayEnd }, ...callAttrFilter }),
    Lead.countDocuments({ ...leadScopeFilter, status: 'converted' }),
    Lead.countDocuments({
      company: companyObjectId,
      assignedTo: null,
      ...(sourceTrimmed ? { $or: [{ leadSourceName: sourceTrimmed }, { source: sourceTrimmed }] } : {})
    }),
    Lead.countDocuments({
      company: companyObjectId,
      lastMissedCallAt: { $ne: null },
      status: { $nin: ['converted', 'closed'] },
      ...leadAttrFilter
    }),
    FollowUp.countDocuments(followUpScopeFilter),
    FollowUp.countDocuments({ ...followUpScopeFilter, date: { $gte: todayStart, $lt: todayEnd } }),
    FollowUp.countDocuments({ ...followUpScopeFilter, date: { $lt: todayStart } }),
    Lead.countDocuments({ company: companyObjectId, ...currCreatedMatch, ...leadAttrFilter }),
    Lead.countDocuments({ company: companyObjectId, ...prevCreatedMatch, ...leadAttrFilter }),
    CallLog.countDocuments({ company: companyObjectId, ...currCreatedMatch, ...callAttrFilter }),
    CallLog.countDocuments({ company: companyObjectId, ...prevCreatedMatch, ...callAttrFilter }),
    Lead.countDocuments({ company: companyObjectId, status: 'converted', ...currCreatedMatch, ...leadAttrFilter }),
    Lead.countDocuments({ company: companyObjectId, status: 'converted', ...prevCreatedMatch, ...leadAttrFilter }),
    User.find(telecallerFilter(company, eligibleTelecallers)).select('name email role companyRole jobRole').lean(),
    Lead.aggregate([
      { $match: { company: companyObjectId } },
      { $group: { _id: { leadSourceName: '$leadSourceName', source: '$source' } } }
    ]),
    Lead.aggregate([
      { $match: leadScopeFilter },
      { $group: { _id: { status: '$status', assigned: { $ne: ['$assignedTo', null] } }, count: { $sum: 1 } } }
    ]),
    Lead.aggregate([
      { $match: leadScopeFilter },
      {
        $group: {
          _id: { leadSourceName: '$leadSourceName', source: '$source' },
          leads: { $sum: 1 },
          converted: { $sum: { $cond: [{ $eq: ['$status', 'converted'] }, 1, 0] } }
        }
      }
    ]),
    CallLog.aggregate([
      { $match: callScopeFilter },
      {
        $group: {
          _id: { status: '$status', callType: '$callType' },
          count: { $sum: 1 },
          totalDuration: { $sum: { $ifNull: ['$duration', 0] } }
        }
      }
    ]),
    CallLog.aggregate([
      { $match: { company: companyObjectId, createdAt: { $gte: hourlyWindowStart, $lt: hourlyWindowEnd }, ...callAttrFilter } },
      {
        $group: {
          _id: { $hour: { date: '$createdAt', timezone: '+05:30' } },
          calls: { $sum: 1 },
          connected: { $sum: { $cond: [{ $eq: ['$status', 'answered'] }, 1, 0] } }
        }
      },
      { $sort: { _id: 1 } }
    ]),
    CallLog.find(callScopeFilter)
      .sort({ createdAt: -1 })
      .limit(12)
      .populate('lead', 'name phone source')
      .populate('agent', 'name')
      .lean(),
    FollowUp.find({ ...followUpScopeFilter, date: { $gte: todayStart, $lt: todayEnd } })
      .sort({ date: 1 })
      .limit(12)
      .populate('lead', 'name phone')
      .populate('agent', 'name')
      .lean()
  ]);

  const activeUsersCount = activeUsersList.length;
  const conversionRate = totalLeads ? Number(((convertedLeads / totalLeads) * 100).toFixed(1)) : 0;

  let answeredCalls = 0;
  let missedCalls = 0;
  let notReachableCalls = 0;
  let rejectedCalls = 0;
  let outboundCalls = 0;
  let inboundCalls = 0;
  let totalTalkTimeSeconds = 0;

  for (const row of callHealthFacet || []) {
    const count = Number(row.count) || 0;
    const duration = Number(row.totalDuration) || 0;
    const status = String(row._id?.status || 'answered').toLowerCase().trim();
    const callType = String(row._id?.callType || 'outbound').toLowerCase().trim();

    totalTalkTimeSeconds += duration;
    if (callType === 'inbound') inboundCalls += count;
    else outboundCalls += count;

    if (status === 'answered') answeredCalls += count;
    else if (status === 'missed') missedCalls += count;
    else if (status === 'not reachable') notReachableCalls += count;
    else if (status === 'rejected') rejectedCalls += count;
    else answeredCalls += count;
  }

  const connectRate = totalCalls ? Number(((answeredCalls / totalCalls) * 100).toFixed(1)) : 0;
  const avgCallDurationSeconds = answeredCalls ? Math.round(totalTalkTimeSeconds / answeredCalls) : 0;

  const callBreakdown = [
    { key: 'answered', label: 'Connected', value: answeredCalls, color: '#10b981' },
    { key: 'missed', label: 'Missed', value: missedCalls, color: '#f59e0b' },
    { key: 'not reachable', label: 'Not Reachable', value: notReachableCalls, color: '#64748b' },
    { key: 'rejected', label: 'Rejected', value: rejectedCalls, color: '#ef4444' }
  ];

  // Filter options: distinct sources across the company
  const sourceNamesSet = new Set();
  for (const row of distinctSourcesFacet || []) {
    const name = String(row._id?.leadSourceName || row._id?.source || '').trim();
    if (name) sourceNamesSet.add(name);
  }
  const availableSources = [...sourceNamesSet].sort((a, b) => a.localeCompare(b));

  // Top Lead Sources ROI (normalized safely in JS)
  const sourceMap = new Map();
  for (const row of sourcePerformanceFacet || []) {
    const rawName = String(row._id?.leadSourceName || row._id?.source || '').trim() || 'Direct / Manual';
    const existing = sourceMap.get(rawName) || { source: rawName, leads: 0, converted: 0 };
    existing.leads += Number(row.leads) || 0;
    existing.converted += Number(row.converted) || 0;
    sourceMap.set(rawName, existing);
  }
  const sourcePerformance = [...sourceMap.values()]
    .sort((a, b) => (b.leads - a.leads) || (b.converted - a.converted))
    .slice(0, 6)
    .map(item => ({
      ...item,
      conversionRate: item.leads ? Number(((item.converted / item.leads) * 100).toFixed(1)) : 0
    }));

  const hourlyCallMap = new Map(
    (hourlyCallsFacet || [])
      .filter(row => Number.isFinite(Number(row._id)))
      .map(row => [Number(row._id), { calls: row.calls || 0, connected: row.connected || 0 }])
  );
  const hourSet = new Set(Array.from({ length: 12 }, (_, idx) => idx + 9));
  for (const h of hourlyCallMap.keys()) hourSet.add(h);
  const hourlyCalls = [...hourSet]
    .sort((a, b) => a - b)
    .map(hour => {
      const entry = hourlyCallMap.get(hour) || { calls: 0, connected: 0 };
      return {
        hour,
        label: formatHourLabel(hour),
        calls: entry.calls,
        connected: entry.connected
      };
    });

  const peakHourEntry = hourlyCalls.reduce(
    (best, row) => (row.calls > best.calls ? row : best),
    { hour: null, calls: 0 }
  );
  const peakHourLabel = peakHourEntry.calls > 0 && peakHourEntry.hour !== null
    ? `${formatHourLabel(peakHourEntry.hour)} – ${formatHourLabel(peakHourEntry.hour + 1)}`
    : '';

  // Pipeline Distribution
  const statusMap = (leadStatusFacet || []).reduce((acc, curr) => {
    const status = String(curr._id?.status || '').toLowerCase();
    acc[status] = (acc[status] || 0) + curr.count;
    acc[`${status}:${curr._id?.assigned ? 'assigned' : 'unassigned'}`] = curr.count;
    return acc;
  }, {});

  const pipelineData = [
    { name: 'New', value: statusMap['new:unassigned'] || 0, color: '#06b6d4' },
    { name: 'Assigned', value: statusMap['new:assigned'] || 0, color: '#2563eb' },
    { name: 'Interested', value: statusMap['interested'] || 0, color: '#10b981' },
    { name: 'Follow-up', value: statusMap['follow-up'] || 0, color: '#f59e0b' },
    { name: 'Converted', value: convertedLeads, color: '#8b5cf6' },
    { name: 'Closed', value: statusMap['closed'] || 0, color: '#ef4444' }
  ];

  // 30-Day Trend Aggregations for Leads, Calls, and scheduled Follow-Ups
  const [leadDays, callDays, followUpDays] = await Promise.all([
    Lead.aggregate([
      { $match: { company: companyObjectId, createdAt: { $gte: thirtyDaysAgo }, ...leadAttrFilter } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } }, count: { $sum: 1 } } }
    ]),
    CallLog.aggregate([
      { $match: { company: companyObjectId, createdAt: { $gte: thirtyDaysAgo }, ...callAttrFilter } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } }, count: { $sum: 1 } } }
    ]),
    FollowUp.aggregate([
      { $match: { company: companyObjectId, date: { $gte: thirtyDaysAgo }, ...followUpAttrFilter } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: '+05:30' } }, count: { $sum: 1 } } }
    ])
  ]);

  const leadDayMap = (leadDays || []).reduce((acc, r) => ({ ...acc, [r._id]: r.count }), {});
  const callDayMap = (callDays || []).reduce((acc, r) => ({ ...acc, [r._id]: r.count }), {});
  const followUpDayMap = (followUpDays || []).reduce((acc, r) => ({ ...acc, [r._id]: r.count }), {});

  const trendData = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60000);
    const key = getIstDateKey(d);
    const dayStr = new Date(`${key}T00:00:00.000Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
    trendData.push({
      date: dayStr,
      leads: leadDayMap[key] || 0,
      calls: callDayMap[key] || 0,
      followUps: followUpDayMap[key] || 0
    });
  }

  // Team Performance & Live Today Pulse Aggregation (always computes full team unless source filtered)
  const teamCallScope = {
    company: companyObjectId,
    ...periodCreatedMatch,
    ...(sourceTrimmed ? { leadSourceName: sourceTrimmed } : {})
  };
  const teamTodayCallScope = {
    company: companyObjectId,
    createdAt: { $gte: todayStart, $lt: todayEnd },
    ...(sourceTrimmed ? { leadSourceName: sourceTrimmed } : {})
  };
  const teamLeadScope = {
    company: companyObjectId,
    assignedTo: { $ne: null },
    ...periodCreatedMatch,
    ...(sourceTrimmed ? { $or: [{ leadSourceName: sourceTrimmed }, { source: sourceTrimmed }] } : {})
  };

  const [agentCallsFacet, agentTodayCallsFacet, agentLeadsFacet, agentFollowUpsFacet] = await Promise.all([
    CallLog.aggregate([
      { $match: teamCallScope },
      {
        $group: {
          _id: '$agent',
          totalCalls: { $sum: 1 },
          connectedCalls: { $sum: { $cond: [{ $eq: ['$status', 'answered'] }, 1, 0] } },
          totalDuration: { $sum: { $ifNull: ['$duration', 0] } },
          lastCallAt: { $max: '$createdAt' }
        }
      }
    ]),
    CallLog.aggregate([
      { $match: teamTodayCallScope },
      {
        $group: {
          _id: '$agent',
          todaysCalls: { $sum: 1 },
          todaysDuration: { $sum: { $ifNull: ['$duration', 0] } },
          lastCallAt: { $max: '$createdAt' }
        }
      }
    ]),
    Lead.aggregate([
      { $match: teamLeadScope },
      {
        $group: {
          _id: '$assignedTo',
          totalLeads: { $sum: 1 },
          converted: { $sum: { $cond: [{ $eq: ['$status', 'converted'] }, 1, 0] } }
        }
      }
    ]),
    FollowUp.aggregate([
      { $match: { company: companyObjectId, ...periodCreatedMatch } },
      { $group: { _id: '$agent', totalFollowUps: { $sum: 1 } } }
    ])
  ]);
  const agentCallMap = (agentCallsFacet || []).reduce((acc, c) => ({ ...acc, [String(c._id)]: c }), {});
  const agentTodayCallMap = (agentTodayCallsFacet || []).reduce((acc, c) => ({ ...acc, [String(c._id)]: c }), {});
  const agentLeadMap = (agentLeadsFacet || []).reduce((acc, l) => ({ ...acc, [String(l._id)]: l }), {});
  const agentFollowUpMap = (agentFollowUpsFacet || []).reduce((acc, f) => ({ ...acc, [String(f._id)]: f.totalFollowUps }), {});

  const todaysTalkTimeSeconds = (agentTodayCallsFacet || []).reduce((sum, row) => {
    if (agentObjectId && String(row._id) !== String(agentObjectId)) return sum;
    return sum + (Number(row.todaysDuration) || 0);
  }, 0);

  const jobRoleIds = [...new Set(activeUsersList
    .map(user => user.jobRole)
    .filter(value => mongoose.isValidObjectId(String(value)))
    .map(String))];
  const jobRoles = jobRoleIds.length
    ? await JobRole.find({ company, _id: { $in: jobRoleIds } }).select('name').lean()
    : [];
  const roleNamesById = new Map(jobRoles.map(role => [String(role._id), role.name]));

  const teamPerformance = activeUsersList.map(user => {
    const uId = String(user._id);
    const callStats = agentCallMap[uId] || {};
    const todayStats = agentTodayCallMap[uId] || {};
    const uCalls = callStats.totalCalls || 0;
    const uConnected = callStats.connectedCalls || 0;
    const uDuration = Number(callStats.totalDuration) || 0;
    const uTodaysCalls = todayStats.todaysCalls || 0;
    const uTodaysTalkTime = Number(todayStats.todaysDuration) || 0;
    const lastCallAt = todayStats.lastCallAt || callStats.lastCallAt || null;
    const uLeadStats = agentLeadMap[uId] || { totalLeads: 0, converted: 0 };
    const rawRoles = [user.jobRole, user.companyRole, user.role].filter(Boolean);
    const resolvedRole = rawRoles.map(value => roleNamesById.get(String(value))).find(Boolean)
      || rawRoles.find(value => !mongoose.isValidObjectId(String(value)))
      || 'Telecaller';
    const uConvRate = uLeadStats.totalLeads
      ? `${((uLeadStats.converted / uLeadStats.totalLeads) * 100).toFixed(1)}%`
      : '0%';

    return {
      id: uId,
      member: user.name || 'User',
      role: resolvedRole,
      roleBadge: /marketing/i.test(resolvedRole) ? 'purple' : 'blue',
      calls: uCalls,
      connectedCalls: uConnected,
      connectRate: uCalls ? Math.round((uConnected / uCalls) * 100) : 0,
      talkTimeSeconds: uDuration,
      todaysCalls: uTodaysCalls,
      todaysTalkTimeSeconds: uTodaysTalkTime,
      lastCallAt,
      isActiveToday: uTodaysCalls > 0,
      followUps: agentFollowUpMap[uId] || 0,
      leads: uLeadStats.totalLeads,
      converted: uLeadStats.converted || 0,
      conversion: uConvRate,
      conversionHigh: parseFloat(uConvRate) >= 10
    };
  }).sort((a, b) => (b.todaysCalls - a.todaysCalls) || (b.calls - a.calls) || (b.converted - a.converted) || (b.leads - a.leads));

  const activeAgentsToday = teamPerformance.filter(u => u.isActiveToday).length;
  const idleTelecallersToday = Math.max(0, activeUsersCount - activeAgentsToday);
  const leadsDeltaPct = calcDeltaPct(currWindowLeads, prevWindowLeads);
  const callsDeltaPct = calcDeltaPct(currWindowCalls, prevWindowCalls);
  const convertedDeltaPct = calcDeltaPct(currWindowConverted, prevWindowConverted);

  const recentActivities = (recentCallsList || []).map((call, idx) => ({
    id: String(call._id || idx + 1),
    title: `Call: ${call.lead?.name || call.leadName || 'Lead'}`,
    leadName: call.lead?.name || call.leadName || 'Lead',
    phone: call.lead?.phone || call.leadPhone || '',
    agentId: call.agent?._id ? String(call.agent._id) : (call.agent ? String(call.agent) : ''),
    agentName: call.agent?.name || call.agentName || 'Agent',
    role: call.agent?.name || call.agentName || 'Agent',
    roleType: 'telecaller',
    status: call.status || 'answered',
    callType: call.callType || 'Outbound',
    duration: Number(call.duration) || 0,
    notes: call.notes || '',
    recordingUrl: call.recordingUrl || '',
    hasRecording: Boolean(call.recordingUrl),
    action: `Call Logged (${call.status || 'answered'})`,
    time: displayDateTime(call.createdAt),
    type: 'call'
  }));

  const todaysSchedule = (todaysScheduleList || []).map(item => ({
    id: String(item._id),
    date: item.date,
    time: displayDateTime(item.date),
    lead: item.lead?.name || 'Lead',
    phone: item.lead?.phone || '',
    agentId: item.agent?._id ? String(item.agent._id) : (item.agent ? String(item.agent) : ''),
    agent: item.agent?.name || 'Unassigned',
    priority: item.priority || 'medium',
    note: item.note || ''
  }));

  return {
    filters: {
      range,
      agentId: agentObjectId ? String(agentObjectId) : '',
      source: sourceTrimmed,
      agents: activeUsersList.map(user => ({ id: String(user._id), name: user.name || 'User' })),
      sources: availableSources
    },
    metrics: {
      totalLeads,
      totalCalls,
      todaysCalls,
      outboundCalls,
      inboundCalls,
      todaysFollowUps,
      overdueFollowUps,
      convertedLeads,
      conversionRate: `${conversionRate}%`,
      pendingFollowUps,
      activeUsers: activeUsersCount,
      activeAgentsToday,
      idleTelecallersToday,
      unassignedLeads,
      unreturnedMissedCalls,
      answeredCalls,
      missedCalls,
      connectRate,
      totalTalkTimeSeconds,
      todaysTalkTimeSeconds,
      avgCallDurationSeconds,
      leadsDeltaPct,
      callsDeltaPct,
      convertedDeltaPct,
      deltaLabel,
      peakHourLabel
    },
    alerts: {
      unassignedLeads,
      overdueFollowUps,
      unreturnedMissedCalls,
      idleTelecallersToday
    },
    trendData,
    pipelineData,
    sourcePerformance,
    callBreakdown,
    hourlyCalls,
    teamPerformance,
    recentActivities,
    todaysSchedule
  };
};

// 2. Call Overview (KPIs, Weekly Trends, Outcome Donut, Recent Calls)
exports.overview = async (req, res, next) => {
  try {
    res.json(await cachedCrmSummary('overview', String(req.crmCompany), () => buildOverview(req.crmCompany)));
  } catch (error) { next(error); }
};

const buildOverview = async (company) => {
  const now = new Date();
  const { start: todayStart, end: todayEnd } = getDayBounds(now);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60000);

  const [
    assignedLeads,
    todaysCalls,
    pendingFollowups,
    convertedCalls,
    pendingCalls,
    scheduledCalls,
    completedCalls,
    totalCalls,
    recentLogs,
    trendLogs,
    outcomeLogs,
    nextFollowUps
  ] = await Promise.all([
    Lead.countDocuments({ company, assignedTo: { $ne: null } }),
    CallLog.countDocuments({ company, createdAt: { $gte: todayStart, $lt: todayEnd } }),
    FollowUp.countDocuments({ company, status: 'pending' }),
    Lead.countDocuments({ company, status: 'converted' }),
    Lead.countDocuments({ company, assignedTo: { $ne: null }, status: { $in: ['new', 'follow-up'] } }),
    // Same filter as the Scheduled Calls list this card opens (overdue callbacks included).
    Lead.countDocuments({ company, nextFollowUp: { $ne: null } }),
    Lead.countDocuments({ company, status: { $in: ['converted', 'closed'] } }),
    CallLog.countDocuments({ company }),
    CallLog.find({ company })
      .sort({ createdAt: -1 })
      .limit(20)
      .populate({ path: 'lead', select: 'name phone source leadType leadSource', populate: [{ path: 'leadType', select: 'name' }, { path: 'leadSource', select: 'name' }] })
      .populate('agent', 'name email')
      .lean(),
    CallLog.aggregate([
      { $match: { company: new mongoose.Types.ObjectId(String(company)), createdAt: { $gte: thirtyDaysAgo } } },
      { $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } },
        total: { $sum: 1 },
        connected: { $sum: { $cond: [{ $eq: ['$status', 'answered'] }, 1, 0] } }
      } }
    ]),
    CallLog.aggregate([
      { $match: { company: new mongoose.Types.ObjectId(String(company)) } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]),
    FollowUp.find({ company, status: 'pending', date: { $gte: todayStart } })
      .sort({ date: 1 })
      .limit(10)
      .populate('lead', 'name phone')
      .populate('agent', 'name')
      .lean()
  ]);

  // Trend Data for 7 days & 30 days
  const trendMap = (trendLogs || []).reduce((acc, row) => ({ ...acc, [row._id]: row }), {});
  const daysName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  
  // Helper to format date string matching MongoDB's '+05:30' timezone
  const getISTKey = (date) => {
    const istDate = new Date(date.getTime() + (5.5 * 60 * 60 * 1000));
    return istDate.toISOString().slice(0, 10);
  };

  // 7-day trend
  const trendData = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60000);
    const key = getISTKey(d);
    const entry = trendMap[key] || { total: 0, connected: 0 };
    trendData.push({
      day: daysName[d.getDay()],
      date: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      calls: entry.total,
      connected: entry.connected
    });
  }

  // 30-day trend
  const trendData30d = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60000);
    const key = getISTKey(d);
    const entry = trendMap[key] || { total: 0, connected: 0 };
    trendData30d.push({
      day: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      date: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      calls: entry.total,
      connected: entry.connected
    });
  }

  // Outcome Data
  const totalOutcomes = outcomeLogs.reduce((sum, item) => sum + item.count, 0) || 1;
  const colorMap = {
    answered: '#10b981',
    missed: '#f59e0b',
    'not reachable': '#06b6d4',
    rejected: '#ef4444'
  };
  const outcomeData = outcomeLogs.map(item => ({
    name: (item._id || 'answered').toUpperCase(),
    value: item.count,
    percent: `${((item.count / totalOutcomes) * 100).toFixed(1)}% of calls`,
    color: colorMap[String(item._id).toLowerCase()] || '#6366f1'
  }));

  // Recent calls formatting
  const recentCalls = recentLogs.map((log, index) => ({
    sl: index + 1,
    id: log._id,
    lead: `#LD-${String(log.lead?._id || index + 1).slice(-3)}`,
    name: log.lead?.name || 'Lead',
    phone: log.lead?.phone || '—',
    source: log.lead?.leadSource?.name || log.lead?.source || 'Direct',
    leadType: log.lead?.leadType?.name || 'General',
    callType: 'Outbound',
    outcome: log.status ? log.status.charAt(0).toUpperCase() + log.status.slice(1) : 'Answered',
    remarks: log.notes || '—',
    callTime: new Date(log.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    caller: log.agent?.name || 'Agent',
    duration: log.duration ? `${Math.floor(log.duration / 60)}m ${log.duration % 60}s` : '0s'
  }));

  const formatFollowUp = item => ({
    id: item._id,
    leadId: item.lead?._id,
    name: item.lead?.name || 'Lead',
    phone: item.lead?.phone || '',
    date: item.date,
    priority: item.priority || 'medium',
    note: item.note || '',
    agent: item.agent?.name || 'Telecaller'
  });
  const todayFollowUps = nextFollowUps
    .filter(item => new Date(item.date) < todayEnd)
    .map(formatFollowUp);
  const upcomingFollowUps = nextFollowUps
    .filter(item => new Date(item.date) >= todayEnd)
    .slice(0, 5)
    .map(formatFollowUp);

  const kpis = {
    assignedLeads,
    todaysCalls,
    pendingFollowups,
    convertedCalls,
    pendingCalls,
    scheduledCalls,
    completedCalls,
    totalCalls
  };

  return {
    kpis,
    statCards: [
      { title: "Assigned Leads", value: String(assignedLeads), badge: "Active Leads", badgeType: "purple" },
      { title: "Today's Calls", value: String(todaysCalls), badge: "Completed Today", badgeType: "teal" },
      { title: "Pending Follow Ups", value: String(pendingFollowups), badge: "Needs Attention", badgeType: "amber" },
      { title: "Converted Calls", value: String(convertedCalls), badge: "Total Converted", badgeType: "cyan" }
    ],
    quickAccessCounts: {
      assigned: assignedLeads,
      today: todaysCalls,
      pending: pendingCalls,
      scheduled: scheduledCalls,
      completed: completedCalls,
      converted: convertedCalls,
      transferred: 0,
      history: totalCalls,
      followUps: pendingFollowups
    },
    trendData,
    trendData30d,
    outcomeData: outcomeData.length ? outcomeData : [
      { name: 'Answered', value: 0, percent: '0% of calls', color: '#10b981' }
    ],
    recentCalls,
    todayFollowUps,
    upcomingFollowUps
  };
};

// 3. Assigned Calls List
exports.assignedCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendLeadPage(req, res, { name: 'assigned', base: { company, assignedTo: { $ne: null } }, sort: { assignedAt: -1 } });
    const { assignedTo, source, type, from, to, search } = req.query;

    const filter = { company, assignedTo: { $ne: null } };
    if (assignedTo && mongoose.isValidObjectId(assignedTo)) filter.assignedTo = assignedTo;
    if (source && mongoose.isValidObjectId(source)) filter.leadSource = source;
    if (type && mongoose.isValidObjectId(type)) filter.leadType = type;
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(from);
      if (to) filter.createdAt.$lte = new Date(`${to}T23:59:59.999Z`);
    }

    if (search) {
      const q = String(search).trim();
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { name: { $regex: escaped, $options: 'i' } },
        { phone: { $regex: escaped, $options: 'i' } },
        { assignedToName: { $regex: escaped, $options: 'i' } }
      ];
    }

    const items = await Lead.find(filter)
      .sort({ assignedAt: -1, createdAt: -1 })
      .lean();

    res.json({ items: items.map(formatLeadForClient) });
  } catch (error) { next(error); }
};

// 4. Today's Calls List
exports.todaysCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    const { start: todayStart, end: todayEnd } = getDayBounds(new Date());

    const calls = await CallLog.find({
      company,
      createdAt: { $gte: todayStart, $lt: todayEnd }
    })
      .sort({ createdAt: -1 })
      .lean();

    res.json({ items: calls.map(formatCallLogForClient) });
  } catch (error) { next(error); }
};

// 5. Call History List
exports.callHistory = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendCallLogPage(req, res, { name: 'history', base: { company } });
    const { agentId, status, from, to, search } = req.query;

    const filter = { company };
    if (agentId && mongoose.isValidObjectId(agentId)) filter.agent = agentId;
    if (status) filter.status = status;
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(from);
      if (to) filter.createdAt.$lte = new Date(`${to}T23:59:59.999Z`);
    }
    if (search) {
      const q = String(search).trim();
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { leadName: { $regex: escaped, $options: 'i' } },
        { leadPhone: { $regex: escaped, $options: 'i' } },
        { agentName: { $regex: escaped, $options: 'i' } }
      ];
    }

    const items = await CallLog.find(filter)
      .sort({ createdAt: -1 })
      .populate({
        path: 'lead',
        select: 'name phone email source leadSource leadSourceName leadType leadTypeName status address gender remarks',
        populate: [
          { path: 'leadSource', select: 'name' },
          { path: 'leadType', select: 'name' }
        ]
      })
      .populate('agent', 'name email role companyRole jobRole')
      .lean();

    res.json({ items: items.map(formatCallLogForClient) });
  } catch (error) { next(error); }
};

// 6. Pending Calls List
exports.pendingCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendLeadPage(req, res, { name: 'pending', base: { company, assignedTo: { $ne: null }, status: { $in: ['new', 'follow-up', 'interested'] } }, sort: { assignedAt: -1 } });
    const { assignedTo, source, leadType, search } = req.query;

    const filter = {
      company,
      assignedTo: { $ne: null },
      status: { $in: ['new', 'follow-up', 'interested'] }
    };
    if (assignedTo && mongoose.isValidObjectId(assignedTo)) filter.assignedTo = assignedTo;
    if (source && mongoose.isValidObjectId(source)) filter.leadSource = source;
    if (leadType && mongoose.isValidObjectId(leadType)) filter.leadType = leadType;
    if (search) {
      const q = String(search).trim();
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { name: { $regex: escaped, $options: 'i' } },
        { phone: { $regex: escaped, $options: 'i' } },
        { assignedToName: { $regex: escaped, $options: 'i' } }
      ];
    }

    const items = await Lead.find(filter)
      .sort({ assignedAt: -1, createdAt: -1 })
      .lean();

    res.json({ items: items.map(formatLeadForClient) });
  } catch (error) { next(error); }
};

// 7. Scheduled Calls List
exports.scheduledCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendLeadPage(req, res, { name: 'scheduled', base: { company, nextFollowUp: { $ne: null } }, sort: { nextFollowUp: 1 } });
    const { assignedTo, date, source, leadType } = req.query;

    const filter = {
      company,
      nextFollowUp: { $ne: null }
    };
    if (assignedTo && mongoose.isValidObjectId(assignedTo)) filter.assignedTo = assignedTo;
    if (source && mongoose.isValidObjectId(source)) filter.leadSource = source;
    if (leadType && mongoose.isValidObjectId(leadType)) filter.leadType = leadType;
    if (date) {
      const dStart = new Date(`${date}T00:00:00.000Z`);
      const dEnd = new Date(`${date}T23:59:59.999Z`);
      filter.nextFollowUp = { $gte: dStart, $lte: dEnd };
    }

    const items = await Lead.find(filter)
      .sort({ nextFollowUp: 1 })
      .lean();

    res.json({ items: items.map(formatLeadForClient) });
  } catch (error) { next(error); }
};

// 8. Completed Calls List
exports.completedCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendLeadPage(req, res, { name: 'completed', base: { company, status: { $in: ['converted', 'closed'] } }, sort: { updatedAt: -1 } });
    const items = await Lead.find({
      company,
      status: { $in: ['converted', 'closed'] }
    })
      .sort({ updatedAt: -1 })
      .lean();

    res.json({ items: items.map(formatLeadForClient) });
  } catch (error) { next(error); }
};

// 9. Converted Calls List
exports.convertedCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendLeadPage(req, res, { name: 'converted', base: { company, status: 'converted' }, sort: { updatedAt: -1 } });
    const items = await Lead.find({
      company,
      status: 'converted'
    })
      .sort({ updatedAt: -1 })
      .lean();

    res.json({ items: items.map(formatLeadForClient) });
  } catch (error) { next(error); }
};

// 10. Transferred Calls List
exports.transferredCalls = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    const history = await LeadAssignmentHistory.find({ company, action: 'reassigned' })
      .sort({ createdAt: -1 })
      .lean();

    const formattedHistory = history.map(formatAssignmentHistoryForClient);

    const items = formattedHistory.map(entry => {
      const isHandled = ['converted', 'closed', 'interested', 'not interested'].includes(entry.lead?.status);
      const status = isHandled ? 'Handled' : 'Transferred';

      const methodLabel = entry.method === 'round-robin' ? 'Round Robin'
        : entry.method === 'load-balanced' ? 'Load Balanced'
          : entry.method === 'equal-distribution' ? 'Equal Distribution'
            : entry.method === 'single' ? 'Manual Reassignment' : entry.method || '';
      const transferReason = entry.reason || entry.lead?.remarks || (methodLabel ? `Reassigned via ${methodLabel}` : 'Lead reassigned');

      return {
        _id: entry._id,
        leadId: entry.lead?._id || entry.lead,
        name: entry.lead?.name || entry.leadName || '',
        phone: entry.lead?.phone || entry.leadPhone || '',
        status,
        transferredFrom: entry.fromUser,
        assignedTo: entry.toUser,
        transferredBy: entry.performedBy,
        transferReason,
        method: methodLabel || 'Manual Reassignment',
        assignedAt: entry.createdAt,
        remarks: entry.lead?.remarks || entry.leadRemarks || ''
      };
    });

    res.json({ items });
  } catch (error) { next(error); }
};

// 11. Follow-Up Center List
exports.followUps = async (req, res, next) => {
  try {
    const company = req.crmCompany;
    if (isPagedRequest(req)) return await sendFollowUpPage(req, res, { name: 'follow-ups', base: { company } });
    const items = await FollowUp.find({ company })
      .sort({ date: 1 })
      .lean();

    res.json({ items: items.map(formatFollowUpForClient) });
  } catch (error) { next(error); }
};

const Client = require('../models/Client');
const Service = require('../models/Service');
const ClientPlan = require('../models/ClientPlan');
const ClientTask = require('../models/ClientTask');
const User = require('../../models/User');
const SupportTicket = require('../../models/SupportTicket');
const Department = require('../../models/Department');
const JobRole = require('../../models/JobRole');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Company = require('../../models/Company');
const emailService = require('../../services/emailService'); 
const { isEmailModuleEnabled } = require('../../services/emailSettingsService');
const multer = require('multer');
const path = require('path');
const { getPaginationOptions, buildPaginationMeta } = require('../../utils/pagination');
const { isSuperAdminUser } = require('../../middleware/authMiddleware');
const { syncClient } = require('../utils/clientChatService');
const { subscriptionExpiresAt, planTaskDueDate, latestSubscription, nextSubscriptionNo } = require('../utils/subscriptionDates');
const { postSubscriptionTasksMessage } = require('../utils/subscriptionChat');


const DEFAULT_CLIENT_DEPARTMENT_ID = '69ae555c9a1e47e80a40204c';

const DEFAULT_CLIENT_JOB_ROLE_ID = '69ae559b9a1e47e80a4020a2';

const normalizeCompanyCode = (companyCode) => companyCode?.trim().toUpperCase();
const normalizeEmail = (email) => email?.trim().toLowerCase();
const normalizeName = (value) => value?.trim();
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let clientMultiCompanyIndexPromise = null;

const buildCompanyScopeFilter = ({ companyCode, companyName } = {}) => {
  const scopeFilter = [];
  const normalizedCompanyCode = normalizeCompanyCode(companyCode);
  const normalizedCompanyName = normalizeName(companyName);

  if (normalizedCompanyCode) {
    scopeFilter.push({ companyCode: normalizedCompanyCode });
  }

  if (normalizedCompanyName) {
    scopeFilter.push({
      company: {
        $regex: `^${escapeRegExp(normalizedCompanyName)}$`,
        $options: 'i'
      }
    });
  }

  if (scopeFilter.length === 0) return null;
  return scopeFilter.length === 1 ? scopeFilter[0] : { $or: scopeFilter };
};

const getBranchClientFilter = async (companyCode, branchId) => {
  if (!companyCode || !branchId || !mongoose.Types.ObjectId.isValid(branchId)) return null;

  const branchClientUsers = await User.find({
    companyCode,
    isActive: true,
    companyRole: /^client$/i,
    $or: [
      { branch: branchId },
      { branchId },
      { assignedBranches: branchId }
    ]
  }).select('_id').lean();

  const branchUserIds = branchClientUsers.map(user => user._id).filter(Boolean);

  return {
    $or: [
      { branch: branchId },
      ...(branchUserIds.length ? [{ userId: { $in: branchUserIds } }] : [])
    ]
  };
};

const isIndexKey = (index, expectedKey) => {
  const key = index?.key || {};
  const keyNames = Object.keys(key);
  const expectedNames = Object.keys(expectedKey);
  return keyNames.length === expectedNames.length &&
    expectedNames.every(name => Number(key[name]) === Number(expectedKey[name]));
};

const ensureClientMultiCompanyIndexes = async () => {
  if (clientMultiCompanyIndexPromise) return clientMultiCompanyIndexPromise;

  clientMultiCompanyIndexPromise = (async () => {
    try {
      const indexes = await Client.collection.indexes();
      const oldUniqueIndex = indexes.find(index => (
        index.unique === true &&
        isIndexKey(index, { client: 1, companyCode: 1 })
      ));

      if (oldUniqueIndex?.name) {
        await Client.collection.dropIndex(oldUniqueIndex.name);
      }

      await Client.collection.createIndex(
        { client: 1, company: 1, companyCode: 1 },
        { unique: true, name: 'client_1_company_1_companyCode_1' }
      );
      await Client.collection.createIndex(
        { parentClientId: 1, companyCode: 1 },
        { name: 'parentClientId_1_companyCode_1' }
      );
      await Client.collection.createIndex(
        { parentClientName: 1, companyCode: 1 },
        { name: 'parentClientName_1_companyCode_1' }
      );
    } catch (error) {
      clientMultiCompanyIndexPromise = null;
      console.error('Client multi-company index sync failed:', error);
    }
  })();

  return clientMultiCompanyIndexPromise;
};

const sendConflict = (res, message, field, extra = {}) => {
  return res.status(409).json({
    success: false,
    message,
    field,
    ...extra
  });
};

const getPlanServiceNames = plan => (
  Array.isArray(plan?.services)
    ? [...new Set(plan.services.map(item => String(item.service || '').trim()).filter(Boolean))]
    : []
);

const createSubscriptionFromInput = ({ sub = {}, plan = null, fallbackNo = 1 }) => {
  const servicesSnapshot = plan?.services?.map(item => ({
    service: item.service,
    tasks: (item.tasks || []).map(task => ({
      name: task.name,
      description: task.description || task.name,
      priority: task.priority || 'Medium',
      dueInDays: Number(task.dueInDays || 0)
    }))
  })) || [];

  return {
    subscriptionNo: fallbackNo,
    planId: plan?._id || sub.planId || null,
    planName: plan?.name || sub.planName || '',
    servicesSnapshot,
    startDate: new Date(sub.startDate),
    endDate: new Date(sub.endDate),
    price: plan ? Number(plan.price || 0) : Number(sub.price || 0),
    status: sub.status || 'Active',
    extraTasks: Number(sub.extraTasks || 0),
    benefits: sub.benefits || ''
  };
};

const getClientCompanyFilter = (client) => ({
  companyCode: client.companyCode,
  $or: [
    { parentClientId: client._id },
    { _id: client._id },
    {
      $or: [{ parentClientId: null }, { parentClientId: { $exists: false } }],
      client: { $regex: `^${escapeRegExp(client.client || '')}$`, $options: 'i' }
    }
  ]
});

const getLatestSubscription = (client) => (
  Array.isArray(client?.subscription) && client.subscription.length > 0
    ? client.subscription[client.subscription.length - 1]
    : null
);

const getClientRevenueTotal = (client) => {
  const approvedReceiptTotal = Array.isArray(client?.paymentReceipts)
    ? client.paymentReceipts
      .filter(receipt => ['Approved', 'Paid'].includes(receipt.status))
      .reduce((sum, receipt) => sum + Number(receipt.amount || 0), 0)
    : 0;

  if (approvedReceiptTotal > 0) return approvedReceiptTotal;

  const paidInvoiceTotal = Array.isArray(client?.dueInvoices)
    ? client.dueInvoices
      .filter(invoice => invoice.status === 'Paid')
      .reduce((sum, invoice) => sum + Number(invoice.amount || 0), 0)
    : 0;

  if (paidInvoiceTotal > 0) return paidInvoiceTotal;

  return Array.isArray(client?.subscription)
    ? client.subscription.reduce((sum, subscription) => sum + Number(subscription.price || 0), 0)
    : 0;
};

const toCompanyCard = (client, taskSummary = {}) => {
  const latestSubscription = getLatestSubscription(client);
  const approvedPayments = Array.isArray(client.paymentReceipts)
    ? client.paymentReceipts.filter(receipt => receipt.status === 'Approved')
    : [];
  const lastPayment = approvedPayments
    .sort((a, b) => new Date(b.verifiedAt || b.uploadDate || 0) - new Date(a.verifiedAt || a.uploadDate || 0))[0] || null;

  return {
    _id: client._id,
    parentClientId: client.parentClientId || client._id,
    parentClientName: client.parentClientName || client.client,
    companyLogo: client.companyLogo || client.logo || '',
    companyName: client.company || client.businessName || client.client,
    company: client.company || client.businessName || client.client,
    clientCode: client.clientCode || client.code || `CL-${String(client._id).slice(-4).toUpperCase()}`,
    gst: client.gst || '',
    pan: client.pan || '',
    email: client.email || '',
    phone: client.phone || '',
    status: client.status,
    activePlan: latestSubscription?.planName || '',
    totalServices: Array.isArray(client.services) ? client.services.length : 0,
    totalTasks: taskSummary.total || 0,
    completedTasks: taskSummary.completed || 0,
    pendingTasks: taskSummary.pending || 0,
    overdueTasks: taskSummary.overdue || 0,
    lastPayment: lastPayment ? {
      amount: lastPayment.amount || 0,
      date: lastPayment.verifiedAt || lastPayment.uploadDate || null,
      receiptNumber: lastPayment.receiptNumber || ''
    } : null,
    client
  };
};

const normalizeMatchValue = value => String(value || '').trim().toLowerCase();
const normalizePhoneValue = value => String(value || '').replace(/\D/g, '');

const getIdValues = value => {
  if (!value) return [];
  if (typeof value === 'object') {
    return [
      value._id,
      value.id,
      value.userId,
      value.clientId,
      value.clientUserId
    ].map(normalizeMatchValue).filter(Boolean);
  }
  return [normalizeMatchValue(value)].filter(Boolean);
};

const parseAdditionalDetails = value => {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
};

const getClientMatchValues = client => ({
  ids: [
    ...getIdValues(client?._id),
    ...getIdValues(client?.id),
    ...getIdValues(client?.userId),
    ...getIdValues(client?.clientId),
    ...getIdValues(client?.clientUserId),
    ...getIdValues(client?.user),
    ...getIdValues(client?.clientUser)
  ],
  emails: [
    client?.email,
    client?.clientEmail,
    client?.userEmail,
    client?.contactEmail,
    client?.companyEmail,
    client?.user?.email,
    client?.clientUser?.email
  ].map(normalizeMatchValue).filter(Boolean),
  names: [
    client?.client,
    client?.name,
    client?.clientName,
    client?.fullName,
    client?.company,
    client?.companyName,
    client?.contactName,
    client?.username,
    client?.user?.name,
    client?.user?.fullName,
    client?.clientUser?.name
  ].map(normalizeMatchValue).filter(Boolean),
  phones: [
    client?.phone,
    client?.mobile,
    client?.contactPhone,
    client?.contactMobile,
    client?.user?.phone,
    client?.clientUser?.phone
  ].map(normalizePhoneValue).filter(Boolean)
});

const getUserMatchValues = user => {
  const additionalDetails = parseAdditionalDetails(user?.additionalDetails);
  return {
    ids: [
      ...getIdValues(user?._id),
      ...getIdValues(user?.id),
      ...getIdValues(user?.userId),
      ...getIdValues(user?.clientId),
      ...getIdValues(user?.clientUserId),
      ...getIdValues(user?.employeeType),
      ...getIdValues(user?.client),
      ...getIdValues(user?.clientUser),
      ...getIdValues(additionalDetails?.clientId),
      ...(Array.isArray(additionalDetails?.clientIds) ? additionalDetails.clientIds.flatMap(getIdValues) : [])
    ],
    emails: [
      user?.email,
      user?.clientEmail,
      user?.userEmail,
      user?.companyEmail,
      user?.client?.email,
      user?.clientUser?.email
    ].map(normalizeMatchValue).filter(Boolean),
    names: [
      user?.name,
      user?.fullName,
      user?.client,
      user?.clientName,
      user?.company,
      user?.companyName,
      user?.organizationName,
      user?.username,
      user?.client?.name,
      user?.client?.client,
      user?.client?.company,
      user?.clientUser?.name
    ].map(normalizeMatchValue).filter(Boolean),
    phones: [
      user?.phone,
      user?.mobile,
      user?.clientPhone,
      user?.clientMobile,
      user?.client?.phone,
      user?.clientUser?.phone
    ].map(normalizePhoneValue).filter(Boolean)
  };
};

const hasIntersection = (left = [], right = []) => left.some(value => right.includes(value));

const isClientForLoggedInUser = (client, user) => {
  const clientValues = getClientMatchValues(client);
  const userValues = getUserMatchValues(user);

  return (
    hasIntersection(clientValues.ids, userValues.ids) ||
    hasIntersection(clientValues.emails, userValues.emails) ||
    hasIntersection(clientValues.names, userValues.names) ||
    hasIntersection(clientValues.phones, userValues.phones)
  );
};

const getPersonName = person => {
  if (!person) return '';
  if (typeof person === 'string') return person;
  return person.name || person.fullName || person.employeeName || person.username || person.email || '';
};

const getPersonEmail = person => (
  typeof person === 'object' && person
    ? person.email || person.employeeEmail || person.userEmail || ''
    : ''
);

const getPersonRole = person => {
  if (!person || typeof person !== 'object') return 'Project Team';
  const rawJobRole = typeof person.jobRole === 'string' && !/^[a-f\d]{24}$/i.test(person.jobRole.trim())
    ? person.jobRole
    : '';
  return (
    person.jobRoleName ||
    person.role ||
    person.designation ||
    person.position ||
    person.employeeRole ||
    rawJobRole ||
    'Project Team'
  );
};

const normalizeProjectMember = person => {
  const name = getPersonName(person).trim();
  if (!name) return null;
  return {
    _id: typeof person === 'object' && person ? person._id || person.id || person.userId || person.employeeId || name : name,
    name: typeof person === 'object' && person?.name ? person.name : name,
    email: getPersonEmail(person),
    phone: typeof person === 'object' && person ? person.phone || person.mobile || '' : '',
    role: getPersonRole(person),
    avatar: typeof person === 'object' && person ? person.avatar || person.profileImage || person.image || '' : '',
  };
};

const addUniqueProjectMember = (membersMap, person) => {
  const member = normalizeProjectMember(person);
  if (!member) return;
  const key = String(member.email || member._id || member.name).toLowerCase();
  if (!membersMap.has(key)) membersMap.set(key, member);
};

const findUserForAssignedMember = (member, users = []) => {
  const memberId = typeof member === 'object' && member ? member._id || member.id || member.userId || member.employeeId : '';
  const memberName = getPersonName(member).trim().toLowerCase();
  const memberEmail = getPersonEmail(member).trim().toLowerCase();

  return users.find(user => {
    const userId = String(user._id || user.id || user.userId || user.employeeId || '').toLowerCase();
    const userName = String(user.name || user.fullName || user.employeeName || '').trim().toLowerCase();
    const userEmail = String(user.email || user.employeeEmail || '').trim().toLowerCase();
    if (memberId && userId && String(memberId).toLowerCase() === userId) return true;
    if (memberEmail && userEmail && memberEmail === userEmail) return true;
    if (memberName && userName) {
      if (memberName === userName) return true;
      const cleanMember = memberName.replace(/[^a-z0-9]/g, '');
      const cleanUser = userName.replace(/[^a-z0-9]/g, '');
      if (cleanMember.length >= 3 && (cleanUser.startsWith(cleanMember) || cleanMember.startsWith(cleanUser))) {
        return true;
      }
    }
    return false;
  });
};

const collectProjectMembers = (currentClient, users = []) => {
  const membersMap = new Map();
  [currentClient?.projectManagers, currentClient?.projectManager, currentClient?.accountManager, currentClient?.assignedTo].forEach(group => {
    if (Array.isArray(group)) {
      group.forEach(person => addUniqueProjectMember(membersMap, findUserForAssignedMember(person, users) || person));
    } else if (group) {
      addUniqueProjectMember(membersMap, findUserForAssignedMember(group, users) || group);
    }
  });
  return Array.from(membersMap.values());
};

const normalizeClientTaskStatus = task => {
  if (task.completed) return 'completed';
  const status = String(task.status || 'pending').toLowerCase();
  const dueDate = task.dueDate ? new Date(task.dueDate) : null;
  if (status !== 'onhold' && dueDate && !Number.isNaN(dueDate.getTime()) && dueDate < new Date()) {
    return 'overdue';
  }
  return status;
};

const serializeSupportTicketForClient = ticket => ({
  _id: ticket._id,
  id: ticket._id,
  ticketNumber: ticket.ticketNumber,
  subject: ticket.subject,
  title: ticket.subject,
  description: ticket.description,
  status: ticket.status,
  category: ticket.category,
  priority: ticket.priority,
  createdAt: ticket.createdAt,
  updatedAt: ticket.updatedAt,
  lastMessageAt: ticket.lastMessageAt,
});

const getSubscriptionMonthSpan = subscription => {
  const start = new Date(subscription?.startDate);
  const end = new Date(subscription?.endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 1;
  const months = ((end.getFullYear() - start.getFullYear()) * 12) + (end.getMonth() - start.getMonth());
  return Math.max(1, months || 1);
};

const createRenewalDueInvoice = ({ subscription, plan = null }) => {
  const amount = Number(subscription?.price || 0);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const planName = subscription?.planName || plan?.name || 'Subscription Renewal';
  const months = getSubscriptionMonthSpan(subscription);

  return {
    title: `${planName} Renewal`,
    subscriptionId: subscription._id,
    subscriptionNo: subscription.subscriptionNo,
    planName,
    periodStart: subscription.startDate,
    periodEnd: subscription.endDate,
    billingCycle: `${months} Month${months === 1 ? '' : 's'}`,
    amount,
    dueDate: subscription.startDate || new Date(),
    note: `Auto generated bill for Subscription ${subscription.subscriptionNo}`,
    status: 'Due'
  };
};

// All of a subscription's plan tasks are inserted at once: insertMany skips the per-task chat
// events, so the group gets one summary (announcePlanTasks, once the write is committed)
// instead of one "created task" message per task.
const generateTasksForSubscription = async ({ client, subscription, plan, session }) => {
  if (!plan || !subscription?._id) return [];
  const now = new Date();
  const docs = (plan.services || []).flatMap(serviceTemplate => (serviceTemplate.tasks || []).map(taskTemplate => ({
    clientId: client._id,
    subscriptionId: subscription._id,
    subscriptionNo: subscription.subscriptionNo,
    planId: plan._id,
    planName: plan.name,
    templateTaskId: taskTemplate._id,
    isPlanTask: true,
    service: serviceTemplate.service,
    name: taskTemplate.name,
    description: taskTemplate.description || taskTemplate.name,
    dueDate: planTaskDueDate(subscription, taskTemplate.dueInDays, Number(plan.months) || 0),
    dueDateSource: 'subscription',
    priority: taskTemplate.priority || 'Medium',
    status: 'pending',
    completed: false,
    activityLogs: [{
      action: 'created_from_plan',
      userName: 'System',
      description: `Generated from ${plan.name} / Subscription ${subscription.subscriptionNo}`,
      createdAt: now
    }]
  })));
  if (!docs.length) return [];

  const tasks = await ClientTask.insertMany(docs, { session });
  await Client.updateOne(
    { _id: client._id, 'subscription._id': subscription._id },
    { $set: { 'subscription.$.generatedTaskIds': tasks.map(task => task._id) } },
    { session }
  );
  return tasks;
};

const announcePlanTasks = (clientId, subscription, tasks) =>
  postSubscriptionTasksMessage('plan_tasks_created', clientId, subscription, tasks)
    .catch(error => console.error('[client-chat] plan tasks message', String(clientId), error.message));

// The edit form sends the subscriptions back, often only the latest one without its _id.
// Keep each stored subscription (its _id, number, plan and generated tasks) and only
// apply the edited dates and price, so tasks stay linked to their subscription.
const mergeEditedSubscriptions = (existing = [], incoming = []) => {
  const stored = existing.map(sub => (typeof sub?.toObject === 'function' ? sub.toObject() : { ...sub }));
  const edit = (base, sub) => ({
    ...base,
    startDate: sub.startDate ? new Date(sub.startDate) : base.startDate || null,
    endDate: sub.endDate ? new Date(sub.endDate) : base.endDate || null,
    price: sub.price !== undefined && sub.price !== '' ? Number(sub.price) || 0 : base.price || 0,
    status: sub.status || base.status || 'Active'
  });
  const byId = new Map(stored.map(sub => [String(sub._id), sub]));
  if (incoming.length === 1 && !incoming[0]?._id && stored.length) {
    const latest = latestSubscription(stored);
    return stored.map(sub => (sub === latest ? edit(sub, incoming[0]) : sub));
  }
  return incoming.map((sub, index) => {
    const base = sub?._id ? byId.get(String(sub._id)) : null;
    return edit(base || { subscriptionNo: index + 1 }, sub || {});
  });
};

const getSubscriptionEndDateChanges = (existing = [], next = []) => {
  const before = new Map(existing.map(sub => [String(sub._id), sub]));
  return next
    .filter(sub => sub?._id && before.has(String(sub._id)) && sub.endDate)
    .filter(sub => new Date(before.get(String(sub._id)).endDate || 0).getTime() !== new Date(sub.endDate).getTime())
    .map(sub => ({
      subscriptionId: sub._id, subscriptionNo: sub.subscriptionNo || null,
      previousEndDate: before.get(String(sub._id)).endDate, endDate: new Date(sub.endDate)
    }));
};

// Tasks due on a subscription's last day move with it when that date is edited (tasks with
// their own plan day keep it), and tasks that went overdue only because it ended are open
// again if it now ends later.
const moveSubscriptionTasksToEndDate = async ({ clientId, subscriptionId, subscriptionNo, previousEndDate, endDate }) => {
  const dueDate = subscriptionExpiresAt({ endDate });
  if (!clientId || !subscriptionId || !dueDate) return;
  const now = new Date();
  const filter = {
    clientId: new mongoose.Types.ObjectId(String(clientId)),
    subscriptionId,
    completed: { $ne: true },
    status: { $nin: ['completed', 'onhold', 'on hold', 'cancelled'] },
    dueDateSource: { $ne: 'manual' }
  };
  // Older tasks hold the raw end date; newer ones its end of day.
  const previousDueDates = previousEndDate
    ? [new Date(previousEndDate), subscriptionExpiresAt({ endDate: previousEndDate })].filter(Boolean)
    : [];
  const log = {
    action: 'subscription_end_date_changed',
    userName: 'System',
    description: `Due date moved to subscription end ${dueDate.toISOString()}`,
    newValues: { dueDate, subscriptionNo, subscriptionId },
    createdAt: now
  };
  // Raw writes: an admin date edit should not post one chat message per task.
  const tasks = ClientTask.collection;
  await tasks.updateMany(
    { ...filter, ...(previousDueDates.length ? { dueDate: { $in: previousDueDates } } : {}) },
    { $set: { dueDate, updatedAt: now }, $inc: { __v: 1 }, $push: { activityLogs: { ...log, _id: new mongoose.Types.ObjectId() } } }
  );
  if (dueDate > now) {
    await tasks.updateMany(
      { ...filter, status: 'overdue', 'activityLogs.action': 'subscription_expired_task_overdue' },
      { $set: { status: 'pending', updatedAt: now }, $inc: { __v: 1 } }
    );
  }
};

const getWelcomeEmailTemplate = (name, company, email, password, loginUrl) => {
  const currentYear = new Date().getFullYear();
  
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Welcome to CIIS NETWORK</title>
        <style>
            * {
                margin: 0;
                padding: 0;
                box-sizing: border-box;
            }
            
            body {
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
                line-height: 1.6;
                color: #333;
                background-color: #f4f7fb;
            }
            
            .email-container {
                max-width: 600px;
                margin: 20px auto;
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                border-radius: 16px;
                overflow: hidden;
                box-shadow: 0 20px 40px rgba(0,0,0,0.1);
            }
            
            .email-header {
                background: rgba(255,255,255,0.1);
                padding: 40px 30px;
                text-align: center;
                border-bottom: 1px solid rgba(255,255,255,0.2);
            }
            
            .email-header h1 {
                color: white;
                font-size: 32px;
                margin-bottom: 10px;
                font-weight: 700;
                text-shadow: 0 2px 4px rgba(0,0,0,0.1);
            }
            
            .email-header p {
                color: rgba(255,255,255,0.9);
                font-size: 18px;
            }
            
            .email-body {
                background: white;
                padding: 40px 30px;
                border-radius: 24px 24px 0 0;
                margin-top: -20px;
            }
            
            .welcome-message {
                text-align: center;
                margin-bottom: 30px;
            }
            
            .welcome-message h2 {
                color: #2d3748;
                font-size: 24px;
                margin-bottom: 10px;
            }
            
            .welcome-message p {
                color: #718096;
                font-size: 16px;
            }
            
            .credentials-card {
                background: linear-gradient(135deg, #f6f9fc 0%, #edf2f7 100%);
                border-radius: 16px;
                padding: 30px;
                margin: 30px 0;
                border: 1px solid #e2e8f0;
            }
            
            .credential-item {
                display: flex;
                align-items: center;
                padding: 15px 0;
                border-bottom: 1px solid #e2e8f0;
            }
            
            .credential-item:last-child {
                border-bottom: none;
            }
            
            .credential-label {
                flex: 0 0 120px;
                font-weight: 600;
                color: #4a5568;
            }
            
            .credential-value {
                flex: 1;
                font-family: 'Courier New', monospace;
                background: white;
                padding: 10px 15px;
                border-radius: 8px;
                border: 1px solid #cbd5e0;
                color: #2d3748;
                font-size: 14px;
                word-break: break-all;
            }
            
            .important-note {
                background: #fff3cd;
                border-left: 4px solid #ffc107;
                padding: 20px;
                margin: 30px 0;
                border-radius: 8px;
            }
            
            .important-note h4 {
                color: #856404;
                margin-bottom: 10px;
                font-size: 16px;
            }
            
            .important-note p {
                color: #856404;
                font-size: 14px;
            }
            
            .button-container {
                text-align: center;
                margin: 30px 0;
            }
            
            .login-button {
                display: inline-block;
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                color: white;
                text-decoration: none;
                padding: 15px 40px;
                border-radius: 40px;
                font-weight: 600;
                font-size: 16px;
                box-shadow: 0 10px 20px rgba(102, 126, 234, 0.3);
                transition: transform 0.2s, box-shadow 0.2s;
            }
            
            .login-button:hover {
                transform: translateY(-2px);
                box-shadow: 0 15px 30px rgba(102, 126, 234, 0.4);
            }
            
            .features-grid {
                display: grid;
                grid-template-columns: repeat(2, 1fr);
                gap: 20px;
                margin: 30px 0;
            }
            
            .feature-item {
                text-align: center;
                padding: 20px;
                background: #f8fafc;
                border-radius: 12px;
            }
            
            .feature-icon {
                font-size: 32px;
                margin-bottom: 10px;
            }
            
            .feature-item h4 {
                color: #2d3748;
                margin-bottom: 5px;
                font-size: 16px;
            }
            
            .feature-item p {
                color: #718096;
                font-size: 13px;
            }
            
            .email-footer {
                text-align: center;
                padding: 30px;
                background: #f8fafc;
                border-top: 1px solid #e2e8f0;
            }
            
            .email-footer p {
                color: #718096;
                font-size: 14px;
                margin-bottom: 10px;
            }
            
            .email-footer a {
                color: #667eea;
                text-decoration: none;
            }
            
            .company-badge {
                display: inline-block;
                background: rgba(102, 126, 234, 0.1);
                color: #667eea;
                padding: 5px 15px;
                border-radius: 20px;
                font-size: 14px;
                font-weight: 500;
                margin-top: 10px;
            }
            
            @media (max-width: 600px) {
                .email-container {
                    margin: 10px;
                    border-radius: 12px;
                }
                
                .email-header {
                    padding: 30px 20px;
                }
                
                .email-body {
                    padding: 30px 20px;
                }
                
                .credential-item {
                    flex-direction: column;
                    align-items: flex-start;
                }
                
                .credential-label {
                    margin-bottom: 5px;
                }
                
                .credential-value {
                    width: 100%;
                }
                
                .features-grid {
                    grid-template-columns: 1fr;
                }
            }
        </style>
    </head>
    <body>
        <div class="email-container">
            <div class="email-header">
                <h1>🎉 Welcome to CIIS NETWORK!</h1>
                <p>Your account has been created successfully</p>
            </div>
            
            <div class="email-body">
                <div class="welcome-message">
                    <h2>Hello ${name}!</h2>
                    <p>Thank you for joining CIIS NETWORK. We're excited to have you on board!</p>
                    <div class="company-badge">${company} • ${email}</div>
                </div>
                
                <div class="credentials-card">
                    <h3 style="margin-bottom: 20px; color: #2d3748;">🔐 Your Login Credentials</h3>
                    
                    <div class="credential-item">
                        <div class="credential-label">Email:</div>
                        <div class="credential-value">${email}</div>
                    </div>
                    
                    <div class="credential-item">
                        <div class="credential-label">Password:</div>
                        <div class="credential-value">${password}</div>
                    </div>
                </div>
                
                <div class="important-note">
                    <h4>⚠️ Important Security Notes:</h4>
                    <p>• Please change your password after first login</p>
                    <p>• Never share your password with anyone</p>
                    <p>• Use a strong, unique password for your account</p>
                    <p>• Enable two-factor authentication for added security</p>
                </div>
                
                <div class="button-container">
                    <a href="${loginUrl}" class="login-button" target="_blank">
                        🔑 Login to Your Account
                    </a>
                </div>
                
                <div class="features-grid">
                    <div class="feature-item">
                        <div class="feature-icon">📊</div>
                        <h4>Dashboard</h4>
                        <p>View your personalized dashboard</p>
                    </div>
                    
                    <div class="feature-item">
                        <div class="feature-icon">👥</div>
                        <h4>Team Management</h4>
                        <p>Manage your team efficiently</p>
                    </div>
                    
                    <div class="feature-item">
                        <div class="feature-icon">📅</div>
                        <h4>Leave Management</h4>
                        <p>Track and manage leaves</p>
                    </div>
                    
                    <div class="feature-item">
                        <div class="feature-icon">📈</div>
                        <h4>Reports</h4>
                        <p>Generate insightful reports</p>
                    </div>
                </div>
                
                <div style="text-align: center; margin-top: 30px; padding: 20px; background: #f0f9ff; border-radius: 12px;">
                    <p style="color: #0369a1; font-size: 15px;">
                        <strong>Need help?</strong> Our support team is here for you 24/7
                    </p>
                </div>
            </div>
            
            <div class="email-footer">
                <p>© ${currentYear} CIIS NETWORK. All rights reserved.</p>
                <p>
                    <a href="#">Privacy Policy</a> • 
                    <a href="#">Terms of Service</a> • 
                    <a href="#">Contact Support</a>
                </p>
                <p style="font-size: 12px; margin-top: 20px;">
                    This email was sent to ${email} regarding your CIIS NETWORK account.
                </p>
            </div>
        </div>
    </body>
    </html>
  `;
};


const getCompanyLoginUrl = (companyCode) => {
  const normalizedCompanyCode = companyCode?.trim();
  if (!normalizedCompanyCode) {
    return 'https://ciisnetwork.com/login';
  }

  return `https://ciisnetwork.com/company/${normalizedCompanyCode}/login`;
};

const sendWelcomeEmail = async (email, name, company, password, companyCode) => {
  try {
    const isEnabled = await isEmailModuleEnabled('client_welcome');
    if (!isEnabled) {
      console.log(`ℹ️ [Email Settings] Client welcome email skipped for ${email}: 'client_welcome' module is turned OFF in Email Settings`);
      return {
        success: true,
        skipped: true,
        disabled: true,
        moduleKey: 'client_welcome',
        message: 'Client welcome email is disabled in Email Settings'
      };
    }

    const fullLoginUrl = getCompanyLoginUrl(companyCode);
    const emailHtml = getWelcomeEmailTemplate(name, company, email, password, fullLoginUrl);
    
    const result = await emailService.sendEmail(
      email,
      `🎉 Welcome to CIIS NETWORK - Your Account Has Been Created (${company})`,
      emailHtml,
      {
        priority: 'high',
        referenceId: `client-welcome-${Date.now()}`,
        notificationType: 'email_notification',
        notificationTargetPath: '/ciisUser/ClientDashboard',
        notificationMessage: `Your CIIS account for ${company} has been created. Please check your email for login details.`,
        notificationPriority: 'high',
        emailModuleKey: 'client_welcome',
        headers: {
          'X-Email-Type': 'client-welcome',
          'X-Company': company,
          'X-Company-Code': companyCode || '',
          'X-User-Email': email
        }
      }
    );
    
    if (result.success) {
      void 0;
    } else {
      console.warn(`⚠️ Welcome email sending failed but continuing: ${result.error}`);
    }
    
    return result;
  } catch (error) {
    console.error('❌ Error sending welcome email:', error);
    return { success: false, error: error.message };
  }
};

const getAllClients = async (req, res) => {
  void 0;
  try {
    const {
      page = 1,
      limit = 1000,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      search,
      status,
      projectManager,
      service,
      companyCode: queryCompanyCode,
      companyName,
      branch,
      branchId,
      groupByClient = 'false'
    } = req.query;

    const userIsSuper = req.user && isSuperAdminUser(req.user);
    const userCompanyCode = req.user?.companyCode || req.user?.company?.companyCode;

    if (!userIsSuper && queryCompanyCode && userCompanyCode && queryCompanyCode.toUpperCase() !== userCompanyCode.toUpperCase()) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only view clients of your own company.'
      });
    }

    const effectiveCompanyCode = userIsSuper 
      ? (queryCompanyCode || userCompanyCode)
      : userCompanyCode;

    const filter = buildCompanyScopeFilter({ 
      companyCode: effectiveCompanyCode, 
      companyName: userIsSuper ? companyName : undefined 
    });

    if (!filter) {
      console.warn('⚠️ No companyCode provided in request or user session');
      return res.status(400).json({
        success: false,
        message: 'Company code or company name is required'
      });
    }

    const branchFilter = await getBranchClientFilter(normalizeCompanyCode(effectiveCompanyCode), branch || branchId);
    if (branchFilter) {
      filter.$and = [...(filter.$and || []), branchFilter];
    }
    
    if (status && status !== 'All') {
      filter.status = { $regex: new RegExp(`^${escapeRegExp(status.trim())}$`, 'i') };
    }
    
    if (projectManager && projectManager !== 'All') {
      filter.projectManager = projectManager;
    }
    
    if (service && service !== 'All') {
      filter.services = service;
    }
    
    if (search && search.trim()) {
      const searchRegex = new RegExp(search.trim(), 'i');
      filter.$or = [
        { client: searchRegex },
        { company: searchRegex },
        { city: searchRegex },
        { email: searchRegex },
        { description: searchRegex },
        { 'projectManager': { $regex: searchRegex } }
      ];
    }

    const sortOptions = {};
    const validSortFields = ['client', 'company', 'city', 'status', 'createdAt', 'updatedAt'];
    
    if (validSortFields.includes(sortBy)) {
      sortOptions[sortBy] = sortOrder === 'desc' ? -1 : 1;
    } else {
      sortOptions.createdAt = -1;
    }

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 1000, 1), 1000);
    const safePage = Math.max(parseInt(page, 10) || 1, 1);
    const skip = (safePage - 1) * safeLimit;
    
    const [clients, total] = await Promise.all([
      Client.find(filter)
        .sort(sortOptions)
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      Client.countDocuments(filter)
    ]);

    if (groupByClient === 'true') {
      const clientIds = clients.map(client => client._id);
      const nowCutoff = new Date();
      const taskCounts = await ClientTask.aggregate([
        { $match: { clientId: { $in: clientIds } } },
        {
          $group: {
            _id: '$clientId',
            total: { $sum: 1 },
            completed: { $sum: { $cond: [{ $eq: ['$completed', true] }, 1, 0] } },
            overdue: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ['$completed', true] },
                      { $ne: ['$status', 'onhold'] },
                      { $ne: ['$dueDate', null] },
                      { $lt: ['$dueDate', nowCutoff] }
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            pending: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ['$completed', true] },
                      { $ne: ['$status', 'onhold'] },
                      {
                        $or: [
                          { $eq: ['$dueDate', null] },
                          { $gte: ['$dueDate', nowCutoff] }
                        ]
                      }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          }
        }
      ]);
      const taskSummaryByClient = taskCounts.reduce((acc, item) => {
        acc[String(item._id)] = item;
        return acc;
      }, {});
      const groupedMap = new Map();

      clients.forEach(companyClient => {
        const normalizedGroupName = String(
          companyClient.parentClientName || companyClient.company || companyClient.client || ''
        ).trim().toLowerCase();
        const key = String(companyClient.parentClientId || normalizedGroupName || companyClient._id);
        const latestSubscription = getLatestSubscription(companyClient);
        const revenue = getClientRevenueTotal(companyClient);
        const isExpired = latestSubscription?.endDate
          ? subscriptionExpiresAt(latestSubscription) < new Date()
          : companyClient.status !== 'Active';

        if (!groupedMap.has(key)) {
          groupedMap.set(key, {
            _id: companyClient.parentClientId || companyClient._id,
            client: companyClient.parentClientName || companyClient.client,
            company: companyClient.company || companyClient.businessName || companyClient.client,
            clientCode: companyClient.clientCode || companyClient.code || `CL-${String(companyClient._id).slice(-4).toUpperCase()}`,
            companyCode: companyClient.companyCode,
            totalCompanies: 0,
            activeCompanies: 0,
            expiredCompanies: 0,
            totalRevenue: 0,
            companies: []
          });
        }

        const group = groupedMap.get(key);
        group.totalCompanies += 1;
        group.activeCompanies += companyClient.status === 'Active' && !isExpired ? 1 : 0;
        group.expiredCompanies += isExpired ? 1 : 0;
        group.totalRevenue += revenue;
        group.companies.push(toCompanyCard(companyClient, taskSummaryByClient[String(companyClient._id)]));
      });

      return res.json({
        success: true,
        data: Array.from(groupedMap.values()),
        count: groupedMap.size,
        total,
        pagination: buildPaginationMeta({ page: safePage, limit: safeLimit, total })
      });
    }

    res.json({
      success: true,
      data: clients,
      count: clients.length,
      total,
      pagination: buildPaginationMeta({ page: safePage, limit: safeLimit, total })
    });
  } catch (error) {
    console.error('❌ Error fetching clients:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching clients',
      error: error.message
    });
  }
};

const getClientDashboardOverview = async (req, res) => {
  try {
    const companyCode = normalizeCompanyCode(req.query.companyCode || req.user?.companyCode);
    const selectedClientId = String(req.query.selectedClientId || req.query.clientId || '').trim();

    if (!companyCode) {
      return res.status(400).json({
        success: false,
        message: 'Company code is required'
      });
    }

    const currentUser = req.user || {};
    const userCompanyId = currentUser.company?._id || currentUser.company || currentUser.companyId || null;
    const companyRole = String(currentUser.companyRole || currentUser.role || currentUser.userRole || '').toLowerCase();
    const jobRole = String(currentUser.jobRole || '').toLowerCase();
    const isPrivilegedPortalViewer = ['owner', 'company_owner', 'companyowner', 'admin', 'super_admin', 'superadmin', 'hr', 'manager'].includes(companyRole) ||
      ['owner', 'company_owner', 'companyowner', 'admin', 'super_admin', 'superadmin', 'hr', 'manager'].includes(jobRole) ||
      currentUser.isSuperAdmin === true;

    const usersFilter = {
      isActive: true,
      companyRole: { $not: /^client$/i },
      ...(userCompanyId ? { company: userCompanyId } : { companyCode })
    };
    if (companyRole === 'employee' && currentUser.department) {
      usersFilter.department = currentUser.department?._id || currentUser.department;
    }

    const [clients, companyUsers, supportTickets] = await Promise.all([
      Client.find({ companyCode }).sort({ createdAt: -1 }).limit(1000).lean(),
      User.find(usersFilter)
        .select('_id id name fullName employeeName email employeeEmail role companyRole jobRole jobRoleName designation phone department isActive')
        .lean(),
      SupportTicket.find({
        companyCode,
        ...(isPrivilegedPortalViewer ? {} : { requester: currentUser._id }),
      }).sort({ updatedAt: -1 }).limit(100).lean(),
    ]);

    const userMatchedClients = clients.filter(client => isClientForLoggedInUser(client, currentUser));
    userMatchedClients.sort((a, b) => {
      const targetEmail = String(currentUser.email || '').trim().toLowerCase();
      const rawDetails = parseAdditionalDetails(currentUser.additionalDetails);
      const targetClientId = String(rawDetails.clientId || currentUser.clientId || currentUser.employeeType || '');
      const aEmailMatch = String(a.email || '').trim().toLowerCase() === targetEmail ? 2 : 0;
      const bEmailMatch = String(b.email || '').trim().toLowerCase() === targetEmail ? 2 : 0;
      const aIdMatch = targetClientId && String(a._id) === targetClientId ? 1 : 0;
      const bIdMatch = targetClientId && String(b._id) === targetClientId ? 1 : 0;
      return (bEmailMatch + bIdMatch) - (aEmailMatch + aIdMatch);
    });
    const availableClients = userMatchedClients.length > 0
      ? userMatchedClients
      : (isPrivilegedPortalViewer ? clients : []);
    const currentClient = (
      selectedClientId
        ? availableClients.find(client => String(client._id) === selectedClientId || String(client.id || '') === selectedClientId)
        : null
    ) || availableClients[0] || null;

    if (!currentClient) {
      return res.json({
        success: true,
        data: {
          availableClients: [],
          client: null,
          services: [],
          projectManagers: [],
          serviceTasks: [],
          supportTickets: supportTickets.map(serializeSupportTicketForClient),
        }
      });
    }

    const availableClientIds = availableClients.map(c => c._id).filter(Boolean);
    const services = Array.isArray(currentClient.services) ? currentClient.services : [];

    const [serviceTasks, allAvailableClientTasks, taskStatsAggregation] = await Promise.all([
      ClientTask.find({
        clientId: currentClient._id,
        ...(services.length ? {
          $or: [
            { service: { $in: services } },
            { service: { $in: services.map(s => new RegExp(`^${escapeRegExp(s)}$`, 'i')) } }
          ]
        } : {})
      })
        .select('_id name task title service completed status dueDate createdAt updatedAt')
        .sort({ updatedAt: -1, createdAt: -1 })
        .lean(),
      availableClientIds.length
        ? ClientTask.find({ clientId: { $in: availableClientIds } })
            .select('clientId service')
            .lean()
        : Promise.resolve([]),
      ClientTask.aggregate([
        {
          $match: {
            $or: [
              { clientId: currentClient._id },
              ...(mongoose.Types.ObjectId.isValid(currentClient._id) ? [{ clientId: new mongoose.Types.ObjectId(currentClient._id) }] : [])
            ]
          }
        },
        {
          $group: {
            _id: '$service',
            total: { $sum: 1 },
            completed: { $sum: { $cond: [{ $eq: ['$completed', true] }, 1, 0] } },
            inProgress: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ['$completed', true] },
                      { $regexMatch: { input: { $ifNull: ['$status', ''] }, regex: /progress/i } }
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            open: { $sum: { $cond: [{ $ne: ['$completed', true] }, 1, 0] } },
            overdue: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ['$completed', true] },
                      { $in: [{ $toLower: { $ifNull: ['$status', ''] } }, ['overdue']] }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          }
        }
      ]),
    ]);

    let overall = { total: 0, completed: 0, inProgress: 0, open: 0, overdue: 0 };
    const serviceStatsMap = {};
    (taskStatsAggregation || []).forEach(item => {
      overall.total += item.total || 0;
      overall.completed += item.completed || 0;
      overall.inProgress += item.inProgress || 0;
      overall.open += item.open || 0;
      overall.overdue += item.overdue || 0;
      serviceStatsMap[item._id] = {
        total: item.total || 0,
        completed: item.completed || 0,
        inProgress: item.inProgress || 0,
        open: item.open || 0,
        overdue: item.overdue || 0,
        progress: item.total ? Math.round(((item.completed || 0) / item.total) * 100) : 0,
      };
    });

    const clientTaskCountMap = {};
    allAvailableClientTasks.forEach(task => {
      const cId = String(task.clientId || '');
      if (!cId) return;
      clientTaskCountMap[cId] = (clientTaskCountMap[cId] || 0) + 1;
    });

    const enrichedAvailableClients = availableClients.map(c => {
      const cId = String(c._id || '');
      const count = clientTaskCountMap[cId] ?? (Array.isArray(c.tasks) ? c.tasks.length : 0);
      return {
        ...c,
        totalTasks: count,
        taskCount: count,
      };
    });

    return res.json({
      success: true,
      data: {
        availableClients: enrichedAvailableClients,
        client: currentClient,
        services,
        projectManagers: collectProjectMembers(currentClient, companyUsers),
        taskStats: {
          total: overall.total,
          completed: overall.completed,
          inProgress: overall.inProgress,
          open: overall.open,
          overdue: overall.overdue,
          pending: Math.max(0, overall.open - overall.overdue),
        },
        serviceTaskStats: serviceStatsMap,
        serviceTasks: serviceTasks.map(task => ({
          ...task,
          serviceName: task.service,
          completed: Boolean(task.completed || String(task.status || '').toLowerCase() === 'completed'),
          status: normalizeClientTaskStatus(task),
        })),
        supportTickets: supportTickets.map(serializeSupportTicketForClient),
      }
    });
  } catch (error) {
    console.error('❌ Error fetching client dashboard overview:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch client dashboard overview',
      error: error.message
    });
  }
};

const getClientDashboardStats = async (req, res) => {
  try {
    const { clientId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(clientId)) {
      return res.status(400).json({ success: false, message: 'Invalid client id' });
    }

    const tasks = await ClientTask.find({ clientId }).select('completed status dueDate service').lean();
    const stats = tasks.reduce((acc, task) => {
      const status = normalizeClientTaskStatus(task);
      acc.total += 1;
      acc[status] = (acc[status] || 0) + 1;
      if (task.service) {
        acc.byService[task.service] = acc.byService[task.service] || { total: 0, completed: 0, pending: 0, overdue: 0, inProgress: 0, onhold: 0 };
        acc.byService[task.service].total += 1;
        if (status === 'completed') acc.byService[task.service].completed += 1;
        else if (status === 'overdue') acc.byService[task.service].overdue += 1;
        else if (status === 'in-progress') acc.byService[task.service].inProgress += 1;
        else if (status === 'onhold') acc.byService[task.service].onhold += 1;
        else acc.byService[task.service].pending += 1;
      }
      return acc;
    }, { total: 0, completed: 0, pending: 0, overdue: 0, 'in-progress': 0, onhold: 0, byService: {} });

    return res.json({ success: true, stats, data: stats });
  } catch (error) {
    console.error('❌ Error fetching client dashboard stats:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch client dashboard stats' });
  }
};

const getClientById = async (req, res) => {
  void 0;
  try {
    const { id } = req.params;
    
    const client = await Client.findById(id).lean();
    if (!client) {
      console.warn('⚠️ Client not found with id:', id);
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }
    if (!(await require('../../middleware/pageAccess').canSeeClient(req.user, client._id))) {
      return res.status(403).json({ success: false, message: 'You can only see your own client account.' });
    }
    // Employees of another company must not open this client by id.
    const callerCompanyCode = String(req.user?.companyCode || req.user?.company?.companyCode || '').trim().toUpperCase();
    if (callerCompanyCode && client.companyCode && String(client.companyCode).trim().toUpperCase() !== callerCompanyCode) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    res.json({
      success: true,
      data: client
    });
  } catch (error) {
    console.error('❌ Error fetching client:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching client',
      error: error.message
    });
  }
};

const getClientCompanies = async (req, res) => {
  try {
    const { clientId } = req.params;
    const parentClient = await Client.findById(clientId).lean();

    if (!parentClient) {
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    const companies = await Client.find(getClientCompanyFilter(parentClient))
      .sort({ company: 1, createdAt: -1 })
      .lean();
    const clientIds = companies.map(company => company._id);
    const taskCounts = await ClientTask.aggregate([
      { $match: { clientId: { $in: clientIds } } },
      {
        $group: {
          _id: '$clientId',
          total: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ['$completed', true] }, 1, 0] } },
          pending: { $sum: { $cond: [{ $eq: ['$completed', true] }, 0, 1] } }
        }
      }
    ]);
    const taskSummaryByClient = taskCounts.reduce((acc, item) => {
      acc[String(item._id)] = item;
      return acc;
    }, {});

    res.json({
      success: true,
      data: companies.map(company => toCompanyCard(company, taskSummaryByClient[String(company._id)])),
      count: companies.length
    });
  } catch (error) {
    console.error('Error fetching client companies:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching companies',
      error: error.message
    });
  }
};

const getCompanyById = async (req, res) => {
  req.params.id = req.params.companyId;
  return getClientById(req, res);
};

const addClientCompany = async (req, res) => {
  try {
    const { clientId } = req.params;
    const parentClient = await Client.findById(clientId).lean();

    if (!parentClient) {
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    req.body = {
      ...req.body,
      client: parentClient.client,
      parentClientId: parentClient.parentClientId || parentClient._id,
      parentClientName: parentClient.parentClientName || parentClient.client,
      companyCode: req.body.companyCode || parentClient.companyCode,
      projectManager: req.body.projectManager || parentClient.projectManager || [],
      city: req.body.city || parentClient.city
    };

    return addClient(req, res);
  } catch (error) {
    console.error('Error adding client company:', error);
    res.status(500).json({
      success: false,
      message: 'Error adding company',
      error: error.message
    });
  }
};

const updateCompany = async (req, res) => {
  req.params.id = req.params.companyId;
  return updateClient(req, res);
};

const deleteCompany = async (req, res) => {
  req.params.id = req.params.companyId;
  return deleteClient(req, res);
};

const addClient = async (req, res) => {
  void 0;
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    await ensureClientMultiCompanyIndexes();
    const {
      client,
      company,
      city,
      companyCode,
      branch,
      branchId,
      projectManager,
      services,
      status,
      progress,
      email,
      phone,
      address,
      description,
      notes,
      clientPlanId,
      subscription,
      parentClientId,
      parentClientName,
      companyLogo,
      industry,
      gst,
      pan,
      website,
      state,
      country,
      pincode
    } = req.body;

    void 0;

    
    const errors = [];
    
    if (!client || client.trim().length === 0) {
      errors.push('Client name is required');
    }
    
    if (!company || company.trim().length === 0) {
      errors.push('Company name is required');
    }
    
    if (!city || city.trim().length === 0) {
      errors.push('City is required');
    }
    
    if (!companyCode || companyCode.trim().length === 0) {
      errors.push('Company code is required');
    }
    
    if (!projectManager || !Array.isArray(projectManager) || projectManager.length === 0) {
      errors.push('At least one project manager is required');
    } else {
      const validManagers = projectManager.filter(manager => 
        manager && typeof manager === 'string' && manager.trim().length > 0
      );
      
      if (validManagers.length === 0) {
        errors.push('Valid project managers are required');
      }
    }
    
    if (errors.length > 0) {
      console.warn('⚠️ Validation errors:', errors);
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors
      });
    }

    const cleanCompanyCode = normalizeCompanyCode(companyCode);
    const cleanClientName = normalizeName(client);
    const cleanCompanyName = normalizeName(company);
    const cleanCity = normalizeName(city);
    const cleanProjectManagers = projectManager.map(manager => normalizeName(manager));
    const cleanBranchId = branch || branchId;
    const validBranchId = mongoose.Types.ObjectId.isValid(cleanBranchId) ? cleanBranchId : null;
    let selectedClientPlan = null;
    if (clientPlanId) {
      selectedClientPlan = await ClientPlan.findOne({
        _id: clientPlanId,
        companyCode: cleanCompanyCode,
        isActive: true
      }).session(session);
      if (!selectedClientPlan) {
        await session.abortTransaction();
        return res.status(404).json({
          success: false,
          message: 'Selected client plan not found'
        });
      }
    }
    const finalServices = selectedClientPlan ? getPlanServiceNames(selectedClientPlan) : (services || []);
    const requestedParentId = parentClientId ? String(parentClientId) : '';
    const requestedParentName = normalizeName(parentClientName) || cleanClientName;
    const isSameParentClient = existing => {
      const existingParentId = existing.parentClientId ? String(existing.parentClientId) : '';
      const existingParentName = normalizeName(existing.parentClientName) || existing.client;
      return (
        String(existing._id) === requestedParentId ||
        (requestedParentId && existingParentId === requestedParentId) ||
        String(existing.client || '').toLowerCase() === cleanClientName.toLowerCase() ||
        String(existingParentName || '').toLowerCase() === requestedParentName.toLowerCase()
      );
    };

    
    const existingClient = await Client.findOne({
      client: { $regex: `^${escapeRegExp(cleanClientName)}$`, $options: 'i' },
      company: { $regex: `^${escapeRegExp(cleanCompanyName)}$`, $options: 'i' },
      companyCode: cleanCompanyCode
    }).session(session);

    if (existingClient) {
      console.warn('⚠️ Client already exists:', existingClient._id);
      await session.abortTransaction();
      return sendConflict(res, 'This client already exists for this company.', 'client');
    }

    
    let cleanEmail = normalizeEmail(email) || '';
    let reusableClientUser = null;
    if (cleanEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        console.warn('⚠️ Invalid email format:', cleanEmail);
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: "Invalid email format"
        });
      }
      const existingClientsWithEmail = await Client.find({
        email: cleanEmail,
        companyCode: cleanCompanyCode
      }).session(session);
      const emailBelongsToDifferentClient = existingClientsWithEmail.some(existing => !isSameParentClient(existing));
      if (emailBelongsToDifferentClient) {
        console.warn('Client email already in use by another client:', cleanEmail);
        await session.abortTransaction();
        return sendConflict(res, 'This email is already used by another client.', 'email');
      }

      const existingUser = await User.findOne({
        email: cleanEmail,
        companyCode: cleanCompanyCode
      }).session(session);
      if (existingUser) {
        if (existingClientsWithEmail.length > 0 && String(existingUser.companyRole || '').toLowerCase() === 'client') {
          reusableClientUser = existingUser;
        } else {
          console.warn('Email already in use:', cleanEmail);
          await session.abortTransaction();
          return sendConflict(res, 'This email is already registered. Please use another email.', 'email');
        }
      }
    } else {
      const clientSlug = cleanClientName.toLowerCase().replace(/[^a-z0-9]/g, '');
      const companySlug = cleanCompanyName.toLowerCase().replace(/[^a-z0-9]/g, '');
      const emailBase = [clientSlug, companySlug].filter(Boolean).join('-') || `client-${Date.now()}`;
      const emailDomain = `${cleanCompanyCode.toLowerCase()}.com`;
      cleanEmail = `${emailBase}@${emailDomain}`;
      void 0;

      let suffix = 1;
      while (
        await User.findOne({ email: cleanEmail }).session(session) ||
        await Client.findOne({ email: cleanEmail }).session(session)
      ) {
        suffix += 1;
        cleanEmail = `${emailBase}-${suffix}@${emailDomain}`;
      }
    }

    
    if (finalServices && finalServices.length > 0) {
      const serviceNames = finalServices.filter(s => s && typeof s === 'string' && s.trim().length > 0);
      if (serviceNames.length > 0) {
        const existingServices = await Service.find({ 
          servicename: { $in: serviceNames },
          companyCode: cleanCompanyCode
        }).session(session);
        
        if (existingServices.length !== serviceNames.length) {
          const missingServices = serviceNames.filter(name => 
            !existingServices.some(s => s.servicename === name)
          );
          
          console.warn('⚠️ Missing services:', missingServices);
          await session.abortTransaction();
          return res.status(400).json({
            success: false,
            message: 'Some services do not exist for this company',
            missingServices
          });
        }
      }
    }

    
    const currentUserId = req.user?.id || null;
    
    const companyExists = await Company.findOne({ companyCode: cleanCompanyCode }).session(session);
    if (!companyExists) {
      console.error('❌ Company not found with code:', companyCode);
      await session.abortTransaction();
      return res.status(404).json({
        success: false,
        message: "Company not found"
      });
    }

    // 1. Find or create the company-specific 'client' department
    let clientDept = await Department.findOne({
      company: companyExists._id,
      name: { $regex: /^client$/i },
      isActive: true
    }).session(session);

    if (!clientDept) {
      clientDept = new Department({
        name: 'client',
        description: 'Department for clients',
        company: companyExists._id,
        companyCode: cleanCompanyCode,
        isActive: true,
        createdBy: currentUserId
      });
      await clientDept.save({ session });
    }

    // 2. Find or create the 'client' job role inside that department
    let clientRole = await JobRole.findOne({
      company: companyExists._id,
      department: clientDept._id,
      name: { $regex: /^client$/i },
      isActive: true
    }).session(session);

    if (!clientRole) {
      clientRole = new JobRole({
        name: 'client',
        description: 'Job role for clients',
        department: clientDept._id,
        company: companyExists._id,
        companyCode: cleanCompanyCode,
        isActive: true,
        createdBy: currentUserId
      });
      await clientRole.save({ session });
    }

    const generatePassword = (name) => {
      const baseName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      return `${baseName}@${randomNum}`;
    };

    const autoPassword = reusableClientUser ? '' : generatePassword(client);
    
    const employeeId = `CLT${Date.now()}${Math.floor(Math.random() * 1000)}`;

    let createdUser = reusableClientUser;
    if (!createdUser) {
    const userData = {
      name: client.trim(),
      email: cleanEmail,
      password: autoPassword,
      department: clientDept._id,
      jobRole: clientRole._id,
      company: companyExists._id,
      companyCode: cleanCompanyCode,
      branch: validBranchId,
      assignedBranches: validBranchId ? [validBranchId] : [],
      employeeId,
      phone: phone?.trim() || '',
      address: address?.trim() || '',
      gender: 'other',
      maritalStatus: 'single',
      dob: null,
      salary: null,
      accountNumber: '',
      ifsc: '',
      bankName: '',
      bankHolderName: '',
      employeeType: 'client', 
      companyRole: 'client',
      properties: [],
      propertyOwned: '',
      additionalDetails: JSON.stringify({
        clientId: null,
        isClientRepresentative: true,
        companyName: cleanCompanyName,
        city: cleanCity
      }),
      fatherName: '',
      motherName: '',
      emergencyName: '',
      emergencyPhone: '',
      emergencyRelation: '',
      emergencyAddress: '',
      isActive: true,
      isVerified: false,
      verificationToken: crypto.randomBytes(32).toString('hex'),
      createdBy: currentUserId
    };

    const createdUsers = await User.create([userData], { session });
    createdUser = createdUsers[0];
    }
    void 0;

    
    let subscriptionArray = [];
    if (subscription && Array.isArray(subscription) && subscription.length > 0) {
      subscriptionArray = subscription.map((sub, index) => createSubscriptionFromInput({
        sub,
        plan: selectedClientPlan,
        fallbackNo: index + 1
      }));
      void 0;
    }

    
    const newClient = new Client({
      client: cleanClientName,
      parentClientId: parentClientId || null,
      parentClientName: normalizeName(parentClientName) || cleanClientName,
      company: cleanCompanyName,
      companyLogo: companyLogo ? companyLogo.trim() : '',
      industry: industry ? industry.trim() : '',
      gst: gst ? gst.trim().toUpperCase() : '',
      pan: pan ? pan.trim().toUpperCase() : '',
      website: website ? website.trim() : '',
      state: state ? state.trim() : '',
      country: country ? country.trim() : '',
      pincode: pincode ? pincode.trim() : '',
      city: cleanCity,
      companyCode: cleanCompanyCode,
      branch: validBranchId,
      projectManager: cleanProjectManagers,
      services: finalServices || [],
      activeClientPlan: selectedClientPlan?._id || null,
      status: status || 'Active',
      progress: progress || '0/0 (0%)',
      email: cleanEmail,
      phone: phone ? phone.trim() : '',
      address: address ? address.trim() : '',
      description: description ? description.trim() : '',
      notes: notes ? notes.trim() : '',
      subscription: subscriptionArray,
      userId: createdUser._id
    });

    await newClient.save({ session });
    let planTasks = [];
    if (selectedClientPlan && newClient.subscription.length > 0) {
      planTasks = await generateTasksForSubscription({
        client: newClient,
        subscription: newClient.subscription[newClient.subscription.length - 1],
        plan: selectedClientPlan,
        session
      });
    }

    if (Array.isArray(req.body.customTasks) && req.body.customTasks.length > 0) {
      const customDocs = req.body.customTasks.map(ct => ({
        clientId: newClient._id,
        subscriptionId: newClient.subscription?.[newClient.subscription.length - 1]?._id || null,
        subscriptionNo: newClient.subscription?.[newClient.subscription.length - 1]?.subscriptionNo || '',
        planId: selectedClientPlan?._id || null,
        planName: selectedClientPlan?.name || '',
        isPlanTask: false,
        service: ct.service || '',
        name: ct.name || ct.title || 'Task',
        description: ct.description || ct.name || '',
        dueDate: ct.dueDate || new Date(Date.now() + (Number(ct.dueInDays) || 30) * 86400000),
        dueDateSource: 'custom',
        priority: ['Low', 'Medium', 'High'].includes(ct.priority) ? ct.priority : 'Medium',
        status: 'pending',
        completed: false,
        activityLogs: [{
          action: 'created_from_agent',
          userName: req.user?.name || 'System',
          description: `Custom service task created via AI`,
          createdAt: new Date()
        }]
      })).filter(t => t.name);
      if (customDocs.length > 0) {
        await ClientTask.insertMany(customDocs, { session });
      }
    }
    void 0;
    void 0;

    
    const updatedAdditionalDetails = JSON.parse(createdUser.additionalDetails || '{}');
    if (!reusableClientUser || !updatedAdditionalDetails.clientId) {
      updatedAdditionalDetails.clientId = newClient._id;
    }
    updatedAdditionalDetails.clientIds = Array.from(new Set([
      ...(Array.isArray(updatedAdditionalDetails.clientIds) ? updatedAdditionalDetails.clientIds.map(String) : []),
      String(newClient._id)
    ]));
    const userLinkUpdate = {
      additionalDetails: JSON.stringify(updatedAdditionalDetails)
    };
    if (validBranchId) {
      userLinkUpdate.branch = validBranchId;
      userLinkUpdate.assignedBranches = [validBranchId];
    }
    if (!reusableClientUser) {
      userLinkUpdate.employeeType = newClient._id.toString();
    }
    
    await User.findByIdAndUpdate(
      createdUser._id,
      { 
        $set: userLinkUpdate
      },
      { session }
    );

    await session.commitTransaction();
    syncClient(newClient._id).catch(err => console.error('Error syncing client chat on addClient:', err));
    announcePlanTasks(newClient._id, newClient.subscription[newClient.subscription.length - 1], planTasks);
    if (!reusableClientUser && req.body?.sendWelcomeEmail !== false) {
      sendWelcomeEmail(cleanEmail, cleanClientName, cleanCompanyName, autoPassword, cleanCompanyCode)
        .then(result => {
          if (result.success) {
            if (result.skipped) {
              console.log(`ℹ️ Client welcome email skipped for ${cleanEmail} (disabled in Email Settings)`);
            } else {
              void 0;
            }
          } else {
            console.warn('Welcome email sending failed:', result.error);
          }
        })
        .catch(err => {
          console.error('Unexpected error in email sending:', err);
        });
    }

    res.status(201).json({
      success: true,
      message: reusableClientUser
        ? 'Client company added successfully. Existing client email account reused.'
        : 'Client added successfully. User account created with auto-generated password.',
      data: {
        client: newClient,
        user: {
          id: createdUser._id,
          employeeId: createdUser.employeeId,
          name: createdUser.name,
          email: createdUser.email,
          autoPassword: autoPassword || undefined,
          reused: Boolean(reusableClientUser)
        }
      }
    });
  } catch (error) {
    await session.abortTransaction();
    console.error('❌ Error adding client:', error);
    
    if (error.code === 11000) {
      console.error('❌ Duplicate key error:', error.keyValue);
      if (error.keyValue?.email) {
        return sendConflict(res, 'This email is already registered. Please use another email.', 'email');
      }
      if (error.keyPattern?.client && error.keyPattern?.companyCode && !error.keyPattern?.company) {
        clientMultiCompanyIndexPromise = null;
        await ensureClientMultiCompanyIndexes();
        return sendConflict(
          res,
          'Old client index was refreshed. Please retry adding this company once.',
          'client'
        );
      }
      return sendConflict(res, 'This client already exists for this company.', 'client');
    }
    
    if (error.name === 'ValidationError') {
      const errors = Object.values(error.errors).map(err => err.message);
      console.error('❌ Validation errors:', errors);
      return res.status(400).json({
        success: false,
        message: 'Validation error',
        errors
      });
    }
    
    res.status(500).json({
      success: false,
      message: 'Error adding client',
      error: error.message
    });
  } finally {
    session.endSession();
  }
};

const updateClient = async (req, res) => {
  void 0;
  try {
    const { id } = req.params;
    const {
      client,
      company,
      city,
      companyCode,
      parentClientId,
      parentClientName,
      companyLogo,
      industry,
      gst,
      pan,
      website,
      state,
      country,
      pincode,
      branch,
      branchId,
      projectManager,
      services,
      status,
      progress,
      email,
      phone,
      address,
      description,
      notes,
      subscription
    } = req.body;

    const existingClient = await Client.findById(id);
    if (!existingClient) {
      console.warn('⚠️ Client not found for update:', id);
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    const errors = [];
    
    if (client !== undefined && (!client || client.trim().length === 0)) {
      errors.push('Client name cannot be empty');
    }
    
    if (company !== undefined && (!company || company.trim().length === 0)) {
      errors.push('Company name cannot be empty');
    }
    
    if (city !== undefined && (!city || city.trim().length === 0)) {
      errors.push('City cannot be empty');
    }
    
    if (companyCode !== undefined && (!companyCode || companyCode.trim().length === 0)) {
      errors.push('Company code cannot be empty');
    }
    
    if (projectManager !== undefined) {
      if (!Array.isArray(projectManager) || projectManager.length === 0) {
        errors.push('At least one project manager is required');
      } else {
        const validManagers = projectManager.filter(manager => 
          manager && typeof manager === 'string' && manager.trim().length > 0
        );
        
        if (validManagers.length === 0) {
          errors.push('Valid project managers are required');
        }
      }
    }
    
    if (errors.length > 0) {
      console.warn('⚠️ Validation errors:', errors);
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors
      });
    }

    if (client !== undefined && companyCode !== undefined) {
      const duplicateClient = await Client.findOne({
        _id: { $ne: id },
        client: { $regex: `^${escapeRegExp(client.trim())}$`, $options: 'i' },
        companyCode: companyCode.trim().toUpperCase()
      });

      if (duplicateClient) {
        console.warn('⚠️ Duplicate client name:', client);
        return res.status(400).json({
          success: false,
          message: 'Client name already exists for this company'
        });
      }
    }

    if (services !== undefined) {
      const serviceNames = services.filter(s => s && typeof s === 'string' && s.trim().length > 0);
      if (serviceNames.length > 0) {
        const companyCodeToUse = companyCode || existingClient.companyCode;
        const existingServices = await Service.find({ 
          servicename: { $in: serviceNames },
          companyCode: companyCodeToUse.trim().toUpperCase()
        });
        
        if (existingServices.length !== serviceNames.length) {
          const missingServices = serviceNames.filter(name => 
            !existingServices.some(s => s.servicename === name)
          );
          
          console.warn('⚠️ Missing services:', missingServices);
          return res.status(400).json({
            success: false,
            message: 'Some services do not exist for this company',
            missingServices
          });
        }
      }
    }

    if (email !== undefined) {
      const cleanEmail = normalizeEmail(email) || '';
      if (cleanEmail) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanEmail)) {
          return res.status(400).json({
            success: false,
            message: 'Invalid email format',
            field: 'email'
          });
        }

        if (cleanEmail !== existingClient.email) {
          const duplicateClientEmail = await Client.findOne({
            _id: { $ne: id },
            email: cleanEmail
          });

          if (duplicateClientEmail) {
            return sendConflict(res, 'This email is already used by another client.', 'email');
          }

          const duplicateUserEmail = await User.findOne({ email: cleanEmail });
          if (duplicateUserEmail) {
            return sendConflict(res, 'This email is already registered. Please use another email.', 'email');
          }
        }
      }
    }

    
    const updateData = {};
    
    if (client !== undefined) updateData.client = client.trim();
    if (company !== undefined) updateData.company = company.trim();
    if (parentClientId !== undefined) updateData.parentClientId = parentClientId || null;
    if (parentClientName !== undefined) updateData.parentClientName = parentClientName.trim();
    if (companyLogo !== undefined) updateData.companyLogo = typeof companyLogo === 'string' ? companyLogo.trim() : '';
    if (industry !== undefined) updateData.industry = industry.trim();
    if (gst !== undefined) updateData.gst = gst.trim().toUpperCase();
    if (pan !== undefined) updateData.pan = pan.trim().toUpperCase();
    if (website !== undefined) updateData.website = website.trim();
    if (state !== undefined) updateData.state = state.trim();
    if (country !== undefined) updateData.country = country.trim();
    if (pincode !== undefined) updateData.pincode = pincode.trim();
    if (city !== undefined) updateData.city = city.trim();
    if (companyCode !== undefined) updateData.companyCode = companyCode.trim().toUpperCase();
    if (branch !== undefined || branchId !== undefined) {
      const requestedBranchId = branch || branchId;
      updateData.branch = mongoose.Types.ObjectId.isValid(requestedBranchId) ? requestedBranchId : null;
    }
    
    if (projectManager !== undefined) {
      updateData.projectManager = projectManager
        .filter(manager => manager && typeof manager === 'string' && manager.trim().length > 0)
        .map(manager => manager.trim());
    }
    
    if (services !== undefined) updateData.services = services;
    if (status !== undefined) updateData.status = status;
    if (progress !== undefined) updateData.progress = progress;
    if (email !== undefined) updateData.email = normalizeEmail(email) || '';
    if (phone !== undefined) updateData.phone = phone.trim();
    if (address !== undefined) updateData.address = address.trim();
    if (description !== undefined) updateData.description = description.trim();
    if (notes !== undefined) updateData.notes = notes.trim();
    
    let subscriptionDateChanges = [];
    if (subscription !== undefined) {
      
      if (Array.isArray(subscription) && subscription.length > 0) {
        updateData.subscription = mergeEditedSubscriptions(existingClient.subscription || [], subscription);
        subscriptionDateChanges = getSubscriptionEndDateChanges(existingClient.subscription || [], updateData.subscription);
      } else if (subscription !== null && subscription.length === 0) {
        updateData.subscription = [];
        void 0;
      }
    }

    const updatedClient = await Client.findByIdAndUpdate(
      id,
      updateData,
      { new: true, runValidators: true }
    );
    for (const change of subscriptionDateChanges) {
      await moveSubscriptionTasksToEndDate({ clientId: id, ...change });
    }

    if ((branch !== undefined || branchId !== undefined) && updatedClient?.userId) {
      const requestedBranchId = branch || branchId;
      const validBranchId = mongoose.Types.ObjectId.isValid(requestedBranchId) ? requestedBranchId : null;
      await User.findByIdAndUpdate(updatedClient.userId, {
        $set: {
          branch: validBranchId,
          assignedBranches: validBranchId ? [validBranchId] : []
        }
      });
    }

    if (updatedClient?.userId) {
      const userUpdate = {};
      if (updateData.client) userUpdate.name = updateData.client;
      if (updateData.phone) userUpdate.phone = updateData.phone;
      if (Object.keys(userUpdate).length > 0) {
        await User.findByIdAndUpdate(updatedClient.userId, { $set: userUpdate });
      }
    }

    void 0;
    void 0;
    if (updatedClient?._id) {
      syncClient(updatedClient._id).catch(err => console.error('Error syncing client chat on updateClient:', err));
    }
    
    res.json({
      success: true,
      message: 'Client updated successfully',
      data: updatedClient
    });
  } catch (error) {
    console.error('❌ Error updating client:', error);
    
    if (error.code === 11000) {
      if (error.keyValue?.email) {
        return sendConflict(res, 'This email is already registered. Please use another email.', 'email');
      }
      return sendConflict(res, 'Client name already exists for this company.', 'client');
    }
    
    if (error.name === 'ValidationError') {
      const errors = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: 'Validation error',
        errors
      });
    }
    
    res.status(500).json({
      success: false,
      message: 'Error updating client',
      error: error.message
    });
  }
};

const updateClientProgress = async (req, res) => {
  void 0;
  try {
    const { id } = req.params;
    const { completed, total } = req.body;

    if (completed === undefined || total === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Completed and total values are required'
      });
    }

    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    await client.updateProgress(parseInt(completed), parseInt(total));

    res.json({
      success: true,
      message: 'Client progress updated successfully',
      data: client
    });
  } catch (error) {
    console.error('❌ Error updating client progress:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating client progress',
      error: error.message
    });
  }
};

const deleteClient = async (req, res) => {
  void 0;
  try {
    const { id } = req.params;
    
    const client = await Client.findByIdAndDelete(id);
    if (!client) {
      console.warn('⚠️ Client not found for deletion:', id);
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    res.json({
      success: true,
      message: 'Client deleted successfully',
      data: client
    });
  } catch (error) {
    console.error('❌ Error deleting client:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting client',
      error: error.message
    });
  }
};

const getClientStats = async (req, res) => {
  void 0;
  try {
    const { companyCode: queryCompanyCode, companyName, branch, branchId } = req.query;
    const userIsSuper = req.user && isSuperAdminUser(req.user);
    const userCompanyCode = req.user?.companyCode || req.user?.company?.companyCode;

    if (!userIsSuper && queryCompanyCode && userCompanyCode && queryCompanyCode.toUpperCase() !== userCompanyCode.toUpperCase()) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only view statistics for your own company.'
      });
    }

    const effectiveCompanyCode = userIsSuper 
      ? (queryCompanyCode || userCompanyCode)
      : userCompanyCode;
    const normalizedCompanyCode = normalizeCompanyCode(effectiveCompanyCode);
    const filter = buildCompanyScopeFilter({ 
      companyCode: effectiveCompanyCode, 
      companyName: userIsSuper ? companyName : undefined 
    }) || {};
    const branchManagerFilter = await getBranchClientFilter(normalizedCompanyCode, branch || branchId);

    if (branchManagerFilter) {
      filter.$and = [branchManagerFilter];
    }

    const [total, active, onHold, inactive] = await Promise.all([
      Client.countDocuments(filter),
      Client.countDocuments({ ...filter, status: 'Active' }),
      Client.countDocuments({ ...filter, status: 'On Hold' }),
      Client.countDocuments({ ...filter, status: 'Inactive' })
    ]);

    const stats = { total, active, onHold, inactive, avgProgress: 0 };
    
    res.json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error('❌ Error fetching client statistics:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching client statistics',
      error: error.message
    });
  }
};

const getManagerStats = async (req, res) => {
  void 0;
  try {
    const { companyCode: queryCompanyCode } = req.query;
    const userIsSuper = req.user && isSuperAdminUser(req.user);
    const userCompanyCode = req.user?.companyCode || req.user?.company?.companyCode;

    if (!userIsSuper && queryCompanyCode && userCompanyCode && queryCompanyCode.toUpperCase() !== userCompanyCode.toUpperCase()) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only view manager statistics for your own company.'
      });
    }
    const effectiveCompanyCode = userIsSuper 
      ? (queryCompanyCode || userCompanyCode)
      : userCompanyCode;
    
    const stats = await Client.getManagerStats(effectiveCompanyCode);
    
    res.json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error('❌ Error fetching manager statistics:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching manager statistics',
      error: error.message
    });
  }
};

const addProjectManager = async (req, res) => {
  void 0;
  const { id } = req.params;
  const { managerName } = req.body;

  try {
    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    await client.addProjectManager(managerName);
    syncClient(client._id).catch(err => console.error('Error syncing client chat on addProjectManager:', err));

    res.json({
      success: true,
      message: 'Project manager added successfully',
      data: client
    });
  } catch (error) {
    console.error('❌ Error adding project manager:', error);
    res.status(500).json({
      success: false,
      message: 'Error adding project manager',
      error: error.message
    });
  }
};

const removeProjectManager = async (req, res) => {
  void 0;
  const { id } = req.params;
  const { managerName } = req.body;

  try {
    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({
        success: false,
        message: 'Client not found'
      });
    }

    await client.removeProjectManager(managerName);
    syncClient(client._id).catch(err => console.error('Error syncing client chat on removeProjectManager:', err));

    res.json({
      success: true,
      message: 'Project manager removed successfully',
      data: client
    });
  } catch (error) {
    console.error('❌ Error removing project manager:', error);
    res.status(500).json({
      success: false,
      message: 'Error removing project manager',
      error: error.message
    });
  }
};

const getClientsByCompany = async (req, res) => {
  void 0;
  try {
    const { companyCode } = req.params;
    
    if (!companyCode) {
      return res.status(400).json({
        success: false,
        message: 'Company code is required'
      });
    }

    const userIsSuper = req.user && isSuperAdminUser(req.user);
    const userCompanyCode = req.user?.companyCode || req.user?.company?.companyCode;

    if (!userIsSuper && userCompanyCode && companyCode.toUpperCase() !== userCompanyCode.toUpperCase()) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only view clients of your own company.'
      });
    }

    const effectiveCode = userIsSuper ? companyCode : (userCompanyCode || companyCode);
    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 25, maxLimit: 100 });
    const filter = { companyCode: effectiveCode.toUpperCase() };
    const [clients, total] = await Promise.all([
      Client.find(filter)
        .sort({ client: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Client.countDocuments(filter)
    ]);

    res.json({
      success: true,
      data: clients,
      count: clients.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total })
    });
  } catch (error) {
    console.error('❌ Error fetching clients by company:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching clients',
      error: error.message
    });
  }
};

// Subscriptions added without choosing a plan (extend, payment approval) use the client's
// active plan, so the new period gets its own number and plan tasks like a renewal does.
const loadActiveClientPlan = async client => (client.activeClientPlan
  ? ClientPlan.findOne({ _id: client.activeClientPlan, companyCode: client.companyCode, isActive: true })
  : null);

const extendClientSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    const { days = 30, price = 0 } = req.body;

    const client = await Client.findById(id);

    if (!client) {
      return res.status(404).json({ message: "Client not found" });
    }

    const now = new Date();

    let startDate = now;

    if (client.subscription.length > 0) {
      const last = client.subscription[client.subscription.length - 1];

      if (new Date(last.endDate) > now) {
        startDate = new Date(last.endDate);
      }
    }

    const endDate = new Date(startDate);
    endDate.setDate(endDate.getDate() + days);

    const plan = await loadActiveClientPlan(client);
    client.subscription.push({
      ...createSubscriptionFromInput({ sub: { startDate, endDate, status: 'Active' }, plan, fallbackNo: nextSubscriptionNo(client.subscription) }),
      price: Number(price) || 0
    });
    client.reminder5DaysSent = false;
    client.reminder3DaysSent = false;
    client.expiredMailSent = false;
    client.expiredReminderLastSentAt = null;

    await client.save();
    if (plan) {
      const subscription = client.subscription[client.subscription.length - 1];
      announcePlanTasks(client._id, subscription, await generateTasksForSubscription({ client, subscription, plan }));
    }

    res.json({
      success: true,
      message: "Subscription extended successfully",
      data: client
    });

  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const renewClientSubscription = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const { id } = req.params;
    const { startDate, endDate, price, extraTasks = 0, benefits = '', clientPlanId } = req.body;

    const client = await Client.findById(id).session(session);

    if (!client) {
      await session.abortTransaction();
      return res.status(404).json({ success: false, message: "Client not found" });
    }

    let selectedClientPlan = null;
    if (clientPlanId) {
      selectedClientPlan = await ClientPlan.findOne({
        _id: clientPlanId,
        companyCode: client.companyCode,
        isActive: true
      }).session(session);
      if (!selectedClientPlan) {
        await session.abortTransaction();
        return res.status(404).json({ success: false, message: "Selected client plan not found" });
      }
    }

    client.subscription.forEach(sub => {
      if (sub.status === 'Active') sub.status = 'Expired';
    });
    client.reminder5DaysSent = false;
    client.reminder3DaysSent = false;
    client.expiredMailSent = false;
    client.expiredReminderLastSentAt = null;

    const subscriptionNo = nextSubscriptionNo(client.subscription);
    const nextSub = createSubscriptionFromInput({
      sub: { startDate, endDate, price, status: 'Active', extraTasks, benefits },
      plan: selectedClientPlan,
      fallbackNo: subscriptionNo
    });

    
    client.subscription.push(nextSub);
    if (selectedClientPlan) {
      client.activeClientPlan = selectedClientPlan._id;
      client.services = getPlanServiceNames(selectedClientPlan);
    }

    await client.save({ session });
    const createdSub = client.subscription[client.subscription.length - 1];

    const planTasks = selectedClientPlan
      ? await generateTasksForSubscription({ client, subscription: createdSub, plan: selectedClientPlan, session })
      : [];

    await session.commitTransaction();
    announcePlanTasks(client._id, createdSub, planTasks);
    const updatedClient = await Client.findById(id).lean();

    res.json({
      success: true,
      message: "Subscription renewed successfully",
      data: updatedClient
    });

  } catch (error) {
    await session.abortTransaction();
    console.error('Error renewing subscription:', error);
    res.status(500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

const addClientDueInvoice = async (req, res) => {
  try {
    const { id } = req.params;
    const { title = 'Subscription Due', amount, dueDate, note = '', status = 'Due' } = req.body;

    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    const dueAmount = Number(amount || 0);
    if (!Number.isFinite(dueAmount) || dueAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Please enter a valid due amount' });
    }

    const parsedDueDate = dueDate ? new Date(dueDate) : new Date();
    if (Number.isNaN(parsedDueDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid due date' });
    }

    const allowedStatuses = ['Due', 'Pending Verification', 'Paid', 'Cancelled'];
    const finalStatus = allowedStatuses.includes(status) ? status : 'Due';

    if (!client.dueInvoices) client.dueInvoices = [];
    client.dueInvoices.push({
      title: String(title || 'Subscription Due').trim(),
      amount: dueAmount,
      dueDate: parsedDueDate,
      note: String(note || '').trim(),
      status: finalStatus
    });

    if (finalStatus === 'Due' || finalStatus === 'Pending Verification') {
      client.status = 'On Hold';
    }
    await client.save();

    res.json({
      success: true,
      message: 'Due payment added successfully',
      data: client
    });
  } catch (error) {
    console.error('Error adding client due invoice:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const removeClientSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    const client = await Client.findById(id);

    if (!client) {
      return res.status(404).json({ success: false, message: "Client not found" });
    }

    // Only the latest subscription is removed; older ones are the client's history.
    const latest = latestSubscription(client.subscription);
    if (!latest) {
      return res.status(404).json({ success: false, message: "Client has no subscription to remove" });
    }
    const subscriptionId = latest._id;
    client.subscription.pull(subscriptionId);
    await client.save();

    // Its unfinished tasks go with it; completed work stays. Raw delete: one removal should
    // not post a chat message per task.
    const removed = await ClientTask.collection.deleteMany({
      clientId: client._id,
      subscriptionId,
      completed: { $ne: true },
      status: { $ne: 'completed' }
    });
    syncClient(client._id).catch(err => console.error('Error syncing client chat on removeClientSubscription:', err));

    res.json({
      success: true,
      message: `Subscription ${latest.subscriptionNo || ''} removed successfully`.replace(/ +/g, ' '),
      data: client,
      removedTasks: removed.deletedCount || 0
    });
  } catch (error) {
    console.error('Error removing subscription:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const uploadClientReceipt = async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, transactionId, dueInvoiceId } = req.body;

    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Receipt image file is required' });
    }

    const receiptImage = `uploads/receipts/${req.file.filename}`;

    if (!client.paymentReceipts) {
      client.paymentReceipts = [];
    }

    const receipt = {
      dueInvoiceId: dueInvoiceId || null,
      amount: amount ? parseFloat(amount) : 0,
      transactionId: transactionId || '',
      receiptImage,
      uploadDate: new Date(),
      status: 'Pending'
    };

    client.paymentReceipts.push(receipt);

    const addedReceipt = client.paymentReceipts[client.paymentReceipts.length - 1];
    if (dueInvoiceId && client.dueInvoices) {
      const dueInvoice = client.dueInvoices.id(dueInvoiceId);
      if (dueInvoice) {
        dueInvoice.status = 'Pending Verification';
        dueInvoice.receiptId = addedReceipt._id;
      }
    }

    await client.save();

    res.json({
      success: true,
      message: 'Receipt uploaded successfully',
      data: client
    });
  } catch (error) {
    console.error('Error uploading client receipt:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const updateClientReceiptStatus = async (req, res) => {
  try {
    const { id, receiptId } = req.params;
    const { status, notes = '', activateClient = true, startDate, endDate } = req.body;
    const cleanStatus = String(status || '').trim();

    if (!['Approved', 'Rejected'].includes(cleanStatus)) {
      return res.status(400).json({ success: false, message: 'Status must be Approved or Rejected' });
    }

    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    const receipt = client.paymentReceipts?.id(receiptId);
    if (!receipt) {
      return res.status(404).json({ success: false, message: 'Receipt not found' });
    }

    receipt.status = cleanStatus;
    receipt.verifiedAt = new Date();
    receipt.notes = String(notes || '').trim();

    let linkedDue = null;
    if (receipt.dueInvoiceId && client.dueInvoices) {
      linkedDue = client.dueInvoices.id(receipt.dueInvoiceId);
    }
    if (!linkedDue && client.dueInvoices) {
      linkedDue = client.dueInvoices.find(invoice => String(invoice.receiptId || '') === String(receipt._id));
    }

    if (linkedDue) {
      linkedDue.status = cleanStatus === 'Approved' ? 'Paid' : 'Due';
      linkedDue.clearedAt = cleanStatus === 'Approved' ? new Date() : undefined;
    }

    let activatedPlan = null;
    let activatedSubscriptionId = null;
    if (cleanStatus === 'Approved' && activateClient) {
      const subStart = startDate ? new Date(startDate) : new Date();
      const subEnd = endDate ? new Date(endDate) : null;
      const latestDueDate = linkedDue?.dueDate ? new Date(linkedDue.dueDate) : null;
      const fallbackEnd = latestDueDate && latestDueDate > subStart
        ? latestDueDate
        : new Date(subStart.getTime() + 30 * 24 * 60 * 60 * 1000);

      client.status = 'Active';
      activatedPlan = await loadActiveClientPlan(client);
      client.subscription.push({
        ...createSubscriptionFromInput({
          sub: {
            startDate: Number.isNaN(subStart.getTime()) ? new Date() : subStart,
            endDate: subEnd && !Number.isNaN(subEnd.getTime()) ? subEnd : fallbackEnd,
            status: 'Active',
            extraTasks: 0,
            benefits: 'Activated after payment verification'
          },
          plan: activatedPlan,
          fallbackNo: nextSubscriptionNo(client.subscription)
        }),
        price: Number(receipt.amount || linkedDue?.amount || 0)
      });
      activatedSubscriptionId = client.subscription[client.subscription.length - 1]._id;
      client.reminder5DaysSent = false;
      client.reminder3DaysSent = false;
      client.expiredMailSent = false;
      client.expiredReminderLastSentAt = null;
    }

    await client.save();
    if (activatedPlan && activatedSubscriptionId) {
      const subscription = client.subscription.id(activatedSubscriptionId);
      announcePlanTasks(client._id, subscription, await generateTasksForSubscription({ client, subscription, plan: activatedPlan }));
    }

    res.json({
      success: true,
      message: `Receipt ${cleanStatus.toLowerCase()} successfully`,
      data: client
    });
  } catch (error) {
    console.error('Error updating receipt status:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const markClientReceiptPaymentDone = async (req, res) => {
  req.body = {
    ...req.body,
    status: 'Approved',
    activateClient: true,
    notes: req.body?.notes || 'Payment status marked done by team'
  };

  return updateClientReceiptStatus(req, res);
};

const deleteClientReceipt = async (req, res) => {
  try {
    const { id, receiptId } = req.params;
    const client = await Client.findById(id);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    const receipt = client.paymentReceipts?.id(receiptId);
    if (!receipt) {
      return res.status(404).json({ success: false, message: 'Receipt not found' });
    }

    if (receipt.dueInvoiceId && client.dueInvoices) {
      const dueInvoice = client.dueInvoices.id(receipt.dueInvoiceId);
      if (dueInvoice && dueInvoice.status === 'Pending Verification') {
        dueInvoice.status = 'Due';
        dueInvoice.receiptId = null;
      }
    }

    if (receipt.receiptUrl) {
      const filePath = path.join(__dirname, '../uploads/receipts', path.basename(receipt.receiptUrl));
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (e) { /* ignore */ }
      }
    }

    client.paymentReceipts.pull({ _id: receiptId });
    await client.save();

    return res.json({
      success: true,
      message: 'Payment proof removed successfully',
      data: client
    });
  } catch (error) {
    console.error('Error deleting client receipt:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  getWelcomeEmailTemplate,
  getCompanyLoginUrl,
  getClientDashboardOverview,
  getClientDashboardStats,
  getAllClients,
  getClientById,
  getClientCompanies,
  getCompanyById,
  addClient,
  addClientCompany,
  updateClient,
  updateCompany,
  updateClientProgress,
  deleteClient,
  deleteCompany,
  getClientStats,
  getManagerStats,
  addProjectManager,
  removeProjectManager,
  getClientsByCompany,
  extendClientSubscription,
  renewClientSubscription,
  removeClientSubscription,
  addClientDueInvoice,
  uploadClientReceipt,
  updateClientReceiptStatus,
  markClientReceiptPaymentDone,
  deleteClientReceipt
};

void 0;

// Preserve authenticated actor across all existing controller aliases and callbacks.
for (const [key, handler] of Object.entries(module.exports)) {
  if (typeof handler === 'function') module.exports[key] = (...args) => {
    const req = args[0];
    if (!req?.user) return handler(...args);
    return require('../utils/projectChatEvents').context.run({ actor: req.user.id || req.user._id }, () => handler(...args));
  };
}
module.exports.internal = { mergeEditedSubscriptions, moveSubscriptionTasksToEndDate, collectProjectMembers };

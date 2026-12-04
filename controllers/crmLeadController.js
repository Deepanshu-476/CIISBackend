const mongoose = require('mongoose');
const validator = require('validator');
const Lead = require('../models/Lead');
const LeadType = require('../models/LeadType');
const LeadSource = require('../models/LeadSource');
let crmListQuery = {};
try { crmListQuery = require('../services/crmListQuery'); } catch (e) {}
let formatLeadForClient = item => item;
let cascadeLeadUpdate = async () => {};
try {
  const engine = require('../services/cascadeSyncEngine');
  if (engine && typeof engine.formatLeadForClient === 'function') formatLeadForClient = engine.formatLeadForClient;
  if (engine && typeof engine.cascadeLeadUpdate === 'function') cascadeLeadUpdate = engine.cascadeLeadUpdate;
} catch (e) {}

function toTitleCase(str = '') {
  return String(str)
    .trim()
    .toLowerCase()
    .replace(/(?:^|\s|-|\.)\S/g, char => char.toUpperCase());
}

function validate(body = {}) {
  const errors = {};
  const data = {};
  const limits = { fullName: 100, email: 254, phone: 30, gender: 10, leadDate: 10, address: 1000, remarks: 5000,
    customField1: 1000, customField2: 1000, customField3: 1000, customField4: 1000, customField5: 1000 };
  for (const [key, limit] of Object.entries(limits)) {
    data[key] = typeof body[key] === 'string' ? body[key].trim() : '';
    if (data[key].length > limit) errors[key] = `Maximum ${limit} characters allowed.`;
  }
  const rawFullName = body.fullName || body.name || '';
  data.fullName = toTitleCase(rawFullName.trim());
  data.email = data.email.toLowerCase();
  if (data.email && !validator.isEmail(data.email)) errors.email = 'Enter a valid email address.';
  if (!/^\d{10}$/.test(data.phone)) errors.phone = 'Enter a valid 10-digit phone number.';
  if (!['', 'Male', 'Female', 'Other'].includes(data.gender)) errors.gender = 'Choose a valid gender.';
  if (data.leadDate && (!/^\d{4}-\d{2}-\d{2}$/.test(data.leadDate) || !validator.isDate(data.leadDate, { format: 'YYYY-MM-DD', strictMode: true }))) errors.leadDate = 'Enter a valid lead date.';
  for (const key of ['leadType', 'leadSource']) {
    data[key] = typeof body[key] === 'string' ? body[key] : '';
    if (data[key] && !mongoose.isValidObjectId(data[key])) errors[key] = `Select a valid ${key === 'leadType' ? 'lead type' : 'lead source'}.`;
    if (!data[key]) data[key] = null;
  }
  if (!data.remarks && typeof body.notes === 'string') {
    data.remarks = body.notes.trim();
  }
  const { fullName, ...fields } = data;
  return { data: { ...fields, name: fullName }, errors };
}
exports.validate = validate;
exports.options = async (req, res, next) => {
  try {
    const filter = { company: req.crmCompany, status: 'Active' };
    const [types, sources] = await Promise.all([
      LeadType.find(filter).select('name').sort({ name: 1 }).lean(),
      LeadSource.find(filter).select('name').sort({ name: 1 }).lean()
    ]);
    res.json({ types, sources });
  } catch (error) { next(error); }
};
// Shared by the admin Add Lead page (lead stays unassigned) and the telecaller's own Add Lead
// (assignToSelf: the lead is assigned to the telecaller who adds it).
const createLead = async (req, res, next, { company, assignToSelf = false }) => {
  try {
    const { data, errors } = validate(req.body);
    // Custom fields named by the admin are checked against their type (number, date, dropdown, required).
    const pipeline = require('./crmPipelineController');
    if (typeof pipeline.loadFieldConfig === 'function') {
      Object.assign(errors, pipeline.validateCustomValues(await pipeline.loadFieldConfig(company), data, { requireRequired: false }));
    }
    if (Object.keys(errors).length) return res.status(400).json({ message: 'Please check the highlighted fields.', errors });
    const [type, source] = await Promise.all([
      data.leadType ? LeadType.findOne({ _id: data.leadType, company, status: 'Active' }).lean() : null,
      data.leadSource ? LeadSource.findOne({ _id: data.leadSource, company, status: 'Active' }).lean() : null
    ]);
    if (data.leadType && !type) errors.leadType = 'This lead type is unavailable or inactive. Select an active type.';
    if (data.leadSource && !source) errors.leadSource = 'This lead source is unavailable or inactive. Select an active source.';
    if (Object.keys(errors).length) return res.status(400).json({ message: 'Please update the lead classification.', errors });
    // Same rule as the Excel import (leadTransferService): phone or email already used in this company.
    const existing = await Lead.findOne({ company, $or: [{ phone: data.phone }, ...(data.email ? [{ email: data.email }] : [])] }).select('name phone email').lean();
    if (existing) {
      const field = existing.phone === data.phone ? 'phone' : 'email';
      return res.status(409).json({
        message: `A lead with this ${field} already exists (${existing.name || 'existing lead'}).`,
        errors: { [field]: `This ${field} is already used by lead "${existing.name || 'existing lead'}".` }
      });
    }
    const item = await Lead.create({
      ...data,
      company,
      source: source?.name || '',
      leadSourceName: source?.name || '',
      leadTypeName: type?.name || '',
      status: 'new',
      assignedTo: null,
      ...(assignToSelf ? {
        assignedTo: req.user._id || req.user.id,
        assignedToName: req.user.name || '',
        assignedToEmail: req.user.email || '',
        assignedToRole: req.user.role || req.user.companyRole || '',
        assignedAt: new Date(),
      } : {}),
      createdBy: req.user._id || req.user.id,
      createdByName: req.user.name || ''
    });
    if (assignToSelf) {
      try {
        const LeadAssignmentHistory = require('../models/LeadAssignmentHistory');
        await LeadAssignmentHistory.create({ company, lead: item._id, fromUser: null,
          toUser: item.assignedTo, toUserName: item.assignedToName, toUserEmail: item.assignedToEmail,
          performedBy: item.assignedTo, performedByName: item.assignedToName, performedByEmail: item.assignedToEmail,
          action: 'assigned', method: 'single' });
      } catch (historyError) {
        console.error('Self-added lead assignment history failed:', historyError.message);
      }
    }
    res.status(201).json({ item });
  } catch (error) { next(error); }
};
exports.createLead = createLead;
exports.create = (req, res, next) => createLead(req, res, next, { company: req.crmCompany });
exports.getOne = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid lead ID.' });
    const item = await Lead.findOne({ _id: req.params.id, company: req.crmCompany }).lean();
    return item ? res.json({ item }) : res.status(404).json({ message: 'Lead not found.' });
  } catch (error) { next(error); }
};
exports.activity = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid lead ID.' });
    const lead = await Lead.findOne({ _id: req.params.id, company: req.crmCompany }).select('createdAt createdByName activityHistory callHistory notes').lean();
    if (!lead) return res.status(404).json({ message: 'Lead not found.' });
    const assignments = await require('../models/LeadAssignmentHistory').find({ company: req.crmCompany, lead: lead._id }).lean();
    const events = [
      { action: 'Lead created', userName: lead.createdByName || 'Unknown', createdAt: lead.createdAt },
      ...(lead.activityHistory || []),
      ...assignments.map(a => ({ action: `Lead ${a.action}${a.toUserName ? ` to ${a.toUserName}` : ''}`, userName: a.performedByName || 'Unknown', createdAt: a.createdAt })),
      ...(lead.callHistory || []).map(c => ({ action: `Call: ${c.outcome || c.callType || 'recorded'}`, userName: c.createdByName || 'Unknown', createdAt: c.date })),
      ...(lead.notes || []).filter(n => /^Stage changed from /.test(n.message || '')).map(n => ({ action: n.message, createdAt: n.createdAt }))
    ].filter(e => e.createdAt).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return res.json({ events });
  } catch (error) { next(error); }
};
exports.update = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid lead ID.' });
    const lead = await Lead.findOne({ _id: req.params.id, company: req.crmCompany });
    if (!lead) return res.status(404).json({ message: 'Lead not found.' });
    const fields = ['name', 'email', 'phone', 'gender', 'leadDate', 'address', 'remarks', 'customField1', 'customField2', 'customField3', 'customField4', 'customField5'];
    const input = Object.fromEntries(fields.map(key => [key, Object.prototype.hasOwnProperty.call(req.body, key) ? req.body[key] : (lead[key] || '')]));
    input.fullName = input.name;
    const { data, errors } = validate(input);
    if (Object.keys(errors).length) return res.status(400).json({ message: 'Please check the highlighted fields.', errors });
    const existing = await Lead.findOne({ company: req.crmCompany, _id: { $ne: lead._id }, $or: [{ phone: data.phone }, ...(data.email ? [{ email: data.email }] : [])] }).lean();
    if (existing) return res.status(409).json({ message: `A lead with this ${existing.phone === data.phone ? 'phone' : 'email'} already exists.` });
    const changes = [];
    for (const key of fields) if (Object.prototype.hasOwnProperty.call(req.body, key)) {
      if (String(lead[key] || '') !== String(data[key] || '')) changes.push({ field: key, from: String(lead[key] || ''), to: String(data[key] || '') });
      lead[key] = data[key];
    }
    for (const [key, Model, label] of [['leadType', LeadType, 'lead type'], ['leadSource', LeadSource, 'lead source']]) {
      if (!Object.prototype.hasOwnProperty.call(req.body, key)) continue;
      const value = req.body[key];
      if (value && !mongoose.isValidObjectId(value)) return res.status(400).json({ message: `Invalid ${label}.` });
      const selected = value ? await Model.findOne({ _id: value, company: req.crmCompany, status: 'Active' }).lean() : null;
      if (value && !selected) return res.status(400).json({ message: `This ${label} is unavailable or inactive.` });
      if (String(lead[key] || '') !== String(selected?._id || '')) changes.push({ field: key, from: lead[`${key}Name`] || '', to: selected?.name || '' });
      lead[key] = selected?._id || null;
      lead[`${key}Name`] = selected?.name || '';
      if (key === 'leadSource') lead.source = selected?.name || '';
    }
    if (changes.length) lead.activityHistory.push({ action: 'Lead updated', user: req.user._id || req.user.id, userName: req.user.name || 'Unknown', changes });
    await lead.save();
    return res.json({ item: lead });
  } catch (error) { next(error); }
};
exports.list = async (req, res, next) => {
  try {
    if (typeof crmListQuery.isPagedRequest === 'function' && crmListQuery.isPagedRequest(req)) {
      return await crmListQuery.sendLeadPage(req, res, { name: 'all-leads', base: { company: req.crmCompany }, sort: { createdAt: -1 } });
    }
    const items = await Lead.find({ company: req.crmCompany }).sort({ createdAt: -1, _id: -1 })
      .populate('leadType', 'name').populate('leadSource', 'name').populate('assignedTo', 'name').lean();
    res.json({ items: (items || []).map(formatLeadForClient) });
  } catch (error) { next(error); }
};

exports.team = async (req, res, next) => {
  try {
    const User = require('../models/User');
    let clientUserIds = [];
    try {
      const Client = mongoose.models.Client || require('../HR-CDS/models/Client');
      const companyCode = req.user?.companyCode || req.user?.company?.companyCode;
      const clients = await Client.find({ ...(companyCode ? { companyCode } : {}), userId: { $exists: true, $ne: null } }).select('userId').lean();
      clientUserIds = clients.map(c => String(c.userId));
    } catch (e) {
      // Ignore if Client model not available
    }

    const users = await User.find({ company: req.crmCompany, isActive: { $ne: false } })
      .select('name email role jobRole companyRole')
      .sort({ name: 1 })
      .lean();

    const employees = users.filter(u => {
      const cRole = String(u.companyRole || '').trim().toLowerCase();
      const r = String(u.role || '').trim().toLowerCase();
      const isClientRole = cRole === 'client' || r === 'client';
      const isClientUser = clientUserIds.includes(String(u._id));
      return !isClientRole && !isClientUser;
    });

    res.json({ users: employees });
  } catch (error) { next(error); }
};

exports.assign = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid lead ID.' });
    }

    const lead = await Lead.findOne({ _id: id, company: req.crmCompany });
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found.' });
    }

    const previousAssignee = lead.assignedTo || null;
    const previousAssignedAt = lead.assignedAt || null;
    const { userId } = req.body;
    const reason = String(req.body?.reason || '').trim().replace(/\s+/g, ' ').slice(0, 500);
    if (!userId) {
      lead.assignedTo = null;
      lead.assignedToName = '';
      lead.assignedToEmail = '';
      lead.assignedToRole = '';
      lead.assignedAt = null;
      await lead.save();
      try { await cascadeLeadUpdate(lead._id, lead); } catch (e) {}
      try {
        if (previousAssignee) {
          const LeadAssignmentHistory = require('../models/LeadAssignmentHistory');
          if (typeof LeadAssignmentHistory.create === 'function') {
            await LeadAssignmentHistory.create({ company: req.crmCompany, lead: lead._id, fromUser: previousAssignee,
              toUser: null, performedBy: mongoose.isValidObjectId(req.user?._id || req.user?.id) ? (req.user._id || req.user.id) : null,
              action: 'unassigned', method: 'single' });
          }
        }
      } catch (historyError) {
        lead.assignedTo = previousAssignee;
        lead.assignedAt = previousAssignedAt;
        await lead.save();
        throw historyError;
      }
      const populatedLead = await Lead.findById(lead._id)
        .populate('leadType', 'name')
        .populate('leadSource', 'name')
        .lean();
      return res.json({ message: 'Lead unassigned successfully.', item: populatedLead });
    }

    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ message: 'Invalid user ID.' });
    }
    const isReassignment = Boolean(previousAssignee) && String(previousAssignee) !== String(userId);
    if (previousAssignee && !isReassignment) {
      return res.status(400).json({ message: 'This lead is already assigned to the selected user.' });
    }
    if (isReassignment && !reason) {
      return res.status(400).json({ message: 'Enter a transfer reason before reassigning this lead.' });
    }

    const User = require('../models/User');
    const user = await User.findOne({ _id: userId, company: req.crmCompany }).lean();
    if (!user) {
      return res.status(404).json({ message: 'Selected user was not found in your company.' });
    }

    const Client = require('../HR-CDS/models/Client');
    const isClient = ['role', 'companyRole'].some(key => String(user[key] || '').trim().toLowerCase() === 'client');
    const clientRecord = await Client.findOne({ userId: user._id }).select('_id').lean();
    if (user.isActive === false || isClient || clientRecord) {
      return res.status(400).json({ message: 'Choose an active company employee.' });
    }

    lead.assignedTo = user._id;
    lead.assignedToName = user.name || '';
    lead.assignedToEmail = user.email || '';
    lead.assignedToRole = user.jobRole || user.role || user.companyRole || 'Telecaller';
    lead.assignedAt = new Date();
    await lead.save();
    try { await cascadeLeadUpdate(lead._id, lead); } catch (e) {}

    const LeadAssignmentHistory = require('../models/LeadAssignmentHistory');
    try {
      if (typeof LeadAssignmentHistory.create === 'function') {
        await LeadAssignmentHistory.create({ company: req.crmCompany, lead: lead._id, fromUser: previousAssignee,
          toUser: user._id, performedBy: mongoose.isValidObjectId(req.user?._id || req.user?.id) ? (req.user._id || req.user.id) : null,
          action: previousAssignee ? 'reassigned' : 'assigned', method: 'single', reason: isReassignment ? reason : '' });
      }
    } catch (historyError) {
      lead.assignedTo = previousAssignee;
      lead.assignedAt = previousAssignedAt;
      await lead.save();
      throw historyError;
    }

    if (mongoose.connection?.readyState === 1) {
      try {
        const { notifyDirectUsers } = require('../HR-CDS/utils/systemNotificationService');
        await notifyDirectUsers({
          userIds: [user._id],
          targetPath: '/ciisUser/telecaller/assigned-calls',
          targetScreen: 'My Assigned Calls',
          type: previousAssignee ? 'lead_transferred' : 'lead_assigned',
          title: previousAssignee ? 'Lead transferred to you' : 'New lead assigned',
          message: `${lead.name || 'A lead'} has been ${previousAssignee ? 'transferred' : 'assigned'} to you.${reason ? ` Reason: ${reason}` : ''}`,
          actor: req.user?._id || req.user?.id,
          company: req.crmCompany,
          data: { leadId: String(lead._id), reason }
        });
      } catch (notificationError) {
        console.error('Lead assignment notification failed:', notificationError.message);
      }
    }

    const populatedLead = await Lead.findById(lead._id)
      .populate('leadType', 'name')
      .populate('leadSource', 'name')
      .populate('assignedTo', 'name')
      .lean();

    res.json({ message: `Lead assigned to ${user.name} successfully.`, item: populatedLead });
  } catch (error) { next(error); }
};

const mongoose = require('mongoose');
const AiChatSession = require('../models/AiChatSession');
const Company = require('../models/Company');
const User = require('../models/User');
const { getReviewableTerms } = require('../services/ai/aiAssistantAnalytics');

exports.listEmployees = async (req, res) => {
  try {
    const companyId = String(req.query.companyId || '');
    if (!mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: 'Valid companyId is required.' });
    }
    const companyExists = await Company.exists({ _id: companyId });
    if (!companyExists) return res.status(404).json({ success: false, message: 'Company not found.' });

    const employees = await User.find({ company: companyId })
      .select('name email employeeId isActive')
      .sort({ name: 1 })
      .limit(2000)
      .lean();

    return res.json({
      success: true,
      employees: employees.map(employee => ({
        id: String(employee._id),
        name: employee.name || 'Employee',
        email: employee.email || '',
        employeeId: employee.employeeId || '',
        active: employee.isActive !== false,
      })),
      limited: employees.length === 2000,
    });
  } catch (error) {
    console.error('[ai-chat-review] employee list failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load company employees.' });
  }
};

exports.listEmployeeSessions = async (req, res) => {
  try {
    const companyId = String(req.query.companyId || '');
    const employeeId = String(req.query.employeeId || '');
    if (!mongoose.Types.ObjectId.isValid(companyId) || !mongoose.Types.ObjectId.isValid(employeeId)) {
      return res.status(400).json({ success: false, message: 'Select a valid company and employee.' });
    }

    const employee = await User.findOne({ _id: employeeId, company: companyId }).select('_id').lean();
    if (!employee) return res.status(404).json({ success: false, message: 'Employee does not belong to this company.' });

    const sessions = await AiChatSession.find({
      user: employeeId,
      $or: [{ company: companyId }, { company: null }],
    })
      .select('sessionId title timestamp messages language status createdAt updatedAt')
      .sort({ timestamp: -1, updatedAt: -1 })
      .limit(30)
      .lean();

    return res.json({
      success: true,
      sessions: sessions.map(session => ({
        id: session.sessionId,
        title: session.title || 'Conversation',
        timestamp: Number(session.timestamp) || new Date(session.updatedAt || session.createdAt || Date.now()).getTime(),
        language: session.language || 'unknown',
        status: session.status || 'open',
        messages: (Array.isArray(session.messages) ? session.messages : []).map((message, index) => {
          const role = message?.role === 'user' ? 'user' : 'assistant';
          const text = typeof message?.text === 'string' ? message.text : '';
          return {
            id: String(message?.id || `${role}-${index}`),
            role,
            text,
            // Candidates are a review aid from the current shortcut vocabulary,
            // not a claim that the LLM itself cannot understand these words.
            candidateTerms: role === 'user' ? getReviewableTerms(text) : [],
            timestamp: message?.timestamp || message?.createdAt || null,
          };
        }),
      })),
    });
  } catch (error) {
    console.error('[ai-chat-review] session list failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load employee chat history.' });
  }
};

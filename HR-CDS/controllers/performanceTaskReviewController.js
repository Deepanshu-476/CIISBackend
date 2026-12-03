const mongoose = require('mongoose');
const Task = require('../models/Task');
const ClientTask = require('../models/ClientTask');
const { Project } = require('../models/Project');
const Client = require('../models/Client');

const canReview = user => {
  if (user?.isSuperAdmin === true || user?.superAdmin === true) return true;
  const roles = [user?.companyRole, user?.role, user?.jobRole, user?.jobRoleName]
    .filter(Boolean).map(value => String(value).toLowerCase().replace(/[\s_-]/g, ''));
  return roles.some(role => ['owner', 'admin', 'companyadmin', 'hr', 'manager', 'director', 'superadmin'].includes(role));
};

exports.submitReview = async (req, res) => {
  try {
    if (!canReview(req.user)) return res.status(403).json({ success: false, message: 'Only an authorized company manager can review task quality.' });
    const outcome = String(req.body?.outcome || '').trim().toLowerCase();
    if (!['pass', 'needs-rework'].includes(outcome)) return res.status(400).json({ success: false, message: 'Select Pass or Needs Rework.' });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    const source = String(req.body?.source || '').toLowerCase();
    const taskId = String(req.params.taskId || '');
    const companyCode = String(req.user?.companyCode || '').trim().toUpperCase();
    if (!companyCode || !mongoose.Types.ObjectId.isValid(taskId)) return res.status(400).json({ success: false, message: 'Valid company and task are required.' });

    let task;
    let projectDoc = null;
    if (source === 'project') {
      const projectId = String(req.body?.projectId || '');
      if (!mongoose.Types.ObjectId.isValid(projectId)) return res.status(400).json({ success: false, message: 'Project ID is required.' });
      projectDoc = await Project.findOne({ _id: projectId, companyCode, 'tasks._id': taskId });
      task = projectDoc?.tasks?.id(taskId);
    } else if (source === 'client') {
      task = await ClientTask.findById(taskId);
      const client = task ? await Client.findOne({ _id: task.clientId, companyCode }).select('_id').lean() : null;
      if (!client) task = null;
    } else {
      task = await Task.findOne({ _id: taskId, companyCode });
    }
    if (!task) return res.status(404).json({ success: false, message: 'Task not found in your company.' });
    const normalizeReviewStatus = value => String(value || '').toLowerCase().replace(/[\s_]+/g, '-');
    const status = normalizeReviewStatus(task.userStatus || task.status || task.overallStatus || '');
    const anyAssigneeDone = Array.isArray(task.statusByUser)
      && task.statusByUser.some(entry => ['completed', 'approved'].includes(normalizeReviewStatus(entry?.status)));
    if (!['completed', 'approved'].includes(status) && !anyAssigneeDone) {
      return res.status(409).json({ success: false, message: 'Only completed tasks can receive a quality review.' });
    }

    const review = { outcome, reviewedBy: req.user._id, reviewedAt: new Date(), note };
    if (!Array.isArray(task.qualityReviews)) task.qualityReviews = [];
    task.qualityReviews.push(review);
    if (projectDoc) {
      projectDoc.markModified('tasks');
      await projectDoc.save();
    } else {
      await task.save();
    }
    return res.json({ success: true, review: { ...review, reviewedBy: String(req.user._id) } });
  } catch (error) {
    console.error('[Task quality review] Failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not save the quality review.' });
  }
};

exports.canReview = canReview;

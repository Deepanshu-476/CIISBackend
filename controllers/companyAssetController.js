const CompanyAsset = require('../models/CompanyAsset');
const AssetRequest = require('../HR-CDS/models/AssetRequest');
const { getPaginationOptions, buildPaginationMeta } = require('../utils/pagination');
const { isPlatformOwner } = require('../middleware/authMiddleware');
const Branch = require('../models/Branch');
const mongoose = require('mongoose');




const getCompanyAssets = async (req, res) => {
  try {
    void 0;
    void 0;

    if (!req.user || (!req.user.companyCode && !isPlatformOwner(req.user))) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated or company code missing'
      });
    }

    let targetCompanyCode = req.user.companyCode;
    if (isPlatformOwner(req.user) && req.query.companyCode) {
      targetCompanyCode = req.query.companyCode;
    } else if (req.query.companyCode && req.query.companyCode !== req.user.companyCode) {
      return res.status(403).json({
        success: false,
        message: 'Access denied - You cannot view assets of another company'
      });
    }

    const { page, limit, skip } = getPaginationOptions(req.query, { limit: 25, maxLimit: 100 });
    const query = { companyCode: targetCompanyCode };

    const requestedBranch = req.query.branch || req.query.branchId;
    if (requestedBranch && mongoose.Types.ObjectId.isValid(requestedBranch)) {
      if (req.userBranchScope && !req.userBranchScope.includes(String(requestedBranch))) {
        return res.json({
          success: true,
          assets: [],
          count: 0,
          total: 0,
          pagination: buildPaginationMeta({ page, limit, total: 0 })
        });
      }
      query.branch = requestedBranch;
    } else if (req.userBranchScope && req.userBranchScope.length > 0) {
      query.branch = { $in: req.userBranchScope };
    }

    const search = String(req.query.search || req.query.q || '').trim();
    if (search) {
      const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { name: searchRegex },
        { description: searchRegex },
        { status: searchRegex }
      ];
    }
    void 0;

    const [assets, total] = await Promise.all([
      CompanyAsset.find(query)
        .populate('branch', 'name branchCode')
        .populate('assignedTo', 'name email role jobRole department profileImage')
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CompanyAsset.countDocuments(query)
    ]);

    const assetIds = assets.map(asset => asset._id);
    const assignments = await AssetRequest.find({
      asset: { $in: assetIds },
      status: { $in: ['approved', 'return_requested', 'pending_verification'] },
    }).select('asset user').lean();
    const usersByAsset = new Map();
    assignments.forEach(request => {
      const key = String(request.asset);
      if (!usersByAsset.has(key)) usersByAsset.set(key, new Set());
      if (request.user) usersByAsset.get(key).add(String(request.user));
    });
    const assetsWithCounts = assets.map(asset => {
      const users = usersByAsset.get(String(asset._id)) || new Set();
      const directUser = asset.assignedTo?._id || asset.assignedTo;
      if (directUser) users.add(String(directUser));
      return { ...asset, assignedUsersCount: users.size };
    });

    res.json({
      success: true,
      assets: assetsWithCounts,
      count: assets.length,
      total,
      pagination: buildPaginationMeta({ page, limit, total })
    });
  } catch (error) {
    console.error('❌ Get company assets error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fetching company assets',
      error: error.message
    });
  }
};




const createCompanyAsset = async (req, res) => {
  try {
    void 0;
    void 0;

    
    if (!req.user) {
      void 0;
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    const { name, description, quantity, branch } = req.body;

    
    if (!name || !name.trim()) {
      void 0;
      return res.status(400).json({
        success: false,
        message: 'Asset name is required'
      });
    }

    
    if (!req.user.companyCode) {
      void 0;
      return res.status(400).json({
        success: false,
        message: 'Company code not found for user'
      });
    }

    if (branch) {
      if (!mongoose.Types.ObjectId.isValid(branch)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid branch ID'
        });
      }
      const userCompanyId = req.user.company?._id || req.user.company || req.user.companyId;
      const branchDoc = await Branch.findOne({ _id: branch, company: userCompanyId });
      if (!branchDoc) {
        return res.status(404).json({
          success: false,
          message: 'Branch not found for this company'
        });
      }
    }

    if (req.userBranchScope && req.userBranchScope.length > 0) {
      if (!branch || !req.userBranchScope.includes(String(branch))) {
        return res.status(403).json({
          success: false,
          message: 'Access denied - You do not have permission to create assets for this branch according to Page Management'
        });
      }
    }

    
    let branchName = '';
    if (branch) {
      const branchDoc = await Branch.findById(branch).select('name');
      if (branchDoc) branchName = branchDoc.name;
    }

    const assetData = {
      name: name.trim(),
      description: description ? description.trim() : '',
      quantity: quantity || 0,
      status: 'Available',
      branch: branch || null,
      branchName: branchName,
      company: req.user.companyName || req.user.company || 'Unknown',
      companyCode: req.user.companyCode,
      createdBy: req.user._id
    };

    void 0;

    
    const asset = await CompanyAsset.create(assetData);
    void 0;
    void 0; 

    
    await asset.populate('createdBy', 'name email');
    await asset.populate('branch', 'name branchCode');
    await asset.populate('assignedTo', 'name email role jobRole department profileImage');

    res.status(201).json({
      success: true,
      message: 'Company asset created successfully',
      asset
    });
  } catch (error) {
    console.error('❌ Create company asset error:', error);
    
    
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: messages
      });
    }

    
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: 'Duplicate entry found'
      });
    }

    res.status(500).json({
      success: false,
      message: 'Server error while creating company asset',
      error: error.message
    });
  }
};

const updateCompanyAssetStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const allowedStatuses = ['Available', 'Assigned', 'Maintenance'];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid asset status'
      });
    }

    const asset = await CompanyAsset.findById(req.params.id);

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: 'Company asset not found'
      });
    }

    if (asset.companyCode !== req.user.companyCode && !isPlatformOwner(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied - Asset belongs to different company'
      });
    }

    if (req.userBranchScope && req.userBranchScope.length > 0) {
      if (!req.userBranchScope.includes(String(asset.branch))) {
        return res.status(403).json({
          success: false,
          message: 'Access denied - You do not have permission to update assets for this branch according to Page Management'
        });
      }
    }

    asset.status = status;
    await asset.save();
    await asset.populate('createdBy', 'name email');
    await asset.populate('branch', 'name branchCode');

    return res.json({
      success: true,
      message: 'Company asset status updated successfully',
      asset
    });
  } catch (error) {
    console.error('❌ Update company asset status error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error while updating company asset status',
      error: error.message
    });
  }
};






const deleteCompanyAsset = async (req, res) => {
  try {
    void 0;
    void 0;

    const asset = await CompanyAsset.findById(req.params.id);

    if (!asset) {
      void 0;
      return res.status(404).json({
        success: false,
        message: 'Company asset not found'
      });
    }

    void 0;
    void 0;
    void 0;

    
    if (asset.companyCode !== req.user.companyCode && !isPlatformOwner(req.user)) {
      void 0;
      return res.status(403).json({
        success: false,
        message: 'Access denied - Asset belongs to different company'
      });
    }

    if (req.userBranchScope && req.userBranchScope.length > 0) {
      if (!req.userBranchScope.includes(String(asset.branch))) {
        return res.status(403).json({
          success: false,
          message: 'Access denied - You do not have permission to delete assets for this branch according to Page Management'
        });
      }
    }

    await asset.deleteOne();
    void 0;

    res.json({
      success: true,
      message: 'Company asset deleted successfully'
    });
  } catch (error) {
    console.error('❌ Delete company asset error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while deleting company asset',
      error: error.message
    });
  }
};

module.exports = {
  getCompanyAssets,
  createCompanyAsset,
  updateCompanyAssetStatus,
  deleteCompanyAsset
};

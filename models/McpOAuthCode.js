const mongoose = require('mongoose');
const crypto = require('crypto');

const mcpOAuthCodeSchema = new mongoose.Schema({
  codeHash: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  clientId: {
    type: String,
    required: true,
    index: true,
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  company: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true,
    index: true,
  },
  companyCode: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
  },
  redirectUri: {
    type: String,
    required: true,
  },
  codeChallenge: {
    type: String,
    required: true,
  },
  codeChallengeMethod: {
    type: String,
    enum: ['S256'],
    default: 'S256',
  },
  scope: {
    type: String,
    default: 'mcp:tools',
  },
  usedAt: {
    type: Date,
    default: null,
  },
  expiresAt: {
    type: Date,
    required: true,
    index: { expireAfterSeconds: 0 },
  },
}, {
  timestamps: true,
});

mcpOAuthCodeSchema.statics.generateCode = function () {
  const rawCode = `ciis_code_${crypto.randomBytes(32).toString('hex')}`;
  const codeHash = crypto.createHash('sha256').update(rawCode).digest('hex');
  return { rawCode, codeHash };
};

mcpOAuthCodeSchema.statics.hashCode = function (rawCode) {
  return crypto.createHash('sha256').update(String(rawCode || '').trim()).digest('hex');
};

module.exports = mongoose.model('McpOAuthCode', mcpOAuthCodeSchema);

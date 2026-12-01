const mongoose = require('mongoose');
const crypto = require('crypto');

const mcpOAuthTokenSchema = new mongoose.Schema({
  accessTokenHash: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  refreshTokenHash: {
    type: String,
    sparse: true,
    unique: true,
    index: true,
  },
  accessPrefix: {
    type: String,
    required: true,
  },
  clientId: {
    type: String,
    required: true,
    index: true,
  },
  clientName: {
    type: String,
    default: 'ChatGPT MCP Client',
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
    index: true,
  },
  scope: {
    type: String,
    default: 'mcp:tools',
  },
  accessExpiresAt: {
    type: Date,
    required: true,
    index: true,
  },
  refreshExpiresAt: {
    type: Date,
    required: true,
    index: { expireAfterSeconds: 0 },
  },
  lastUsedAt: {
    type: Date,
    default: null,
  },
  isActive: {
    type: Boolean,
    default: true,
    index: true,
  },
}, {
  timestamps: true,
});

mcpOAuthTokenSchema.statics.generateTokenPair = function () {
  const accessToken = `ciis_oauth_${crypto.randomBytes(32).toString('hex')}`;
  const refreshToken = `ciis_rt_${crypto.randomBytes(32).toString('hex')}`;
  return {
    accessToken,
    refreshToken,
    accessTokenHash: this.hashToken(accessToken),
    refreshTokenHash: this.hashToken(refreshToken),
    accessPrefix: accessToken.slice(0, 16),
  };
};

mcpOAuthTokenSchema.statics.hashToken = function (rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '').trim()).digest('hex');
};

module.exports = mongoose.model('McpOAuthToken', mcpOAuthTokenSchema);

const mongoose = require('mongoose');
const crypto = require('crypto');

const mcpOAuthClientSchema = new mongoose.Schema({
  clientId: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  clientName: {
    type: String,
    trim: true,
    default: 'ChatGPT MCP Client',
  },
  redirectUris: {
    type: [String],
    required: true,
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length > 0,
      message: 'At least one redirect URI is required',
    },
  },
  grantTypes: {
    type: [String],
    default: ['authorization_code', 'refresh_token'],
  },
  responseTypes: {
    type: [String],
    default: ['code'],
  },
  tokenEndpointAuthMethod: {
    type: String,
    default: 'none',
  },
  clientSecretHash: {
    type: String,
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

mcpOAuthClientSchema.statics.generateClientId = function () {
  return `ciis_mcp_${crypto.randomBytes(16).toString('hex')}`;
};

mcpOAuthClientSchema.statics.hashSecret = function (secret) {
  return crypto.createHash('sha256').update(String(secret || '')).digest('hex');
};

module.exports = mongoose.model('McpOAuthClient', mcpOAuthClientSchema);

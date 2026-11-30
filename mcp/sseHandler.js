const express = require('express');
const router = express.Router();
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { authenticateMcpKey } = require('./auth');
const { createMcpServer } = require('./createMcpServer');
const { getPublicBaseUrl } = require('./oauthRouter');

// In-memory mapping of active transports by sessionId
const activeTransports = new Map();

function setOAuthChallengeHeader(req, res) {
  const baseUrl = getPublicBaseUrl(req);
  res.setHeader(
    'WWW-Authenticate',
    `Bearer realm="ciis-mcp", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
  );
}

/**
 * Middleware to extract and validate OAuth Bearer token or CIIS API Key
 */
async function mcpAuthMiddleware(req, res, next) {
  try {
    const rawKey = req.headers['x-ciis-api-key'] ||
                   req.headers.authorization ||
                   req.query.apiKey;

    if (!rawKey) {
      setOAuthChallengeHeader(req, res);
      return res.status(401).json({
        error: 'Unauthorized: Missing CIIS OAuth Bearer token or API Key.'
      });
    }

    const authContext = await authenticateMcpKey(String(rawKey));
    req.mcpAuth = authContext;
    next();
  } catch (error) {
    const status = error.statusCode || 401;
    if (status === 401) {
      setOAuthChallengeHeader(req, res);
    }
    return res.status(status).json({
      error: error.message || 'Unauthorized'
    });
  }
}

/**
 * ALL /api/mcp - Streamable HTTP transport (ChatGPT Custom MCP / modern MCP clients)
 */
router.all('/', mcpAuthMiddleware, async (req, res) => {
  try {
    if (req.method === 'DELETE') {
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'GET') {
      return res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST for Streamable HTTP or GET /api/mcp/sse for SSE.' },
        id: null
      });
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    const server = createMcpServer(req.mcpAuth);
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[CIIS MCP StreamableHTTP Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to process MCP Streamable HTTP request' });
    }
  }
});

/**
 * GET /api/mcp/sse - Establishes Server-Sent Events stream for ChatGPT / external AI
 */
router.get('/sse', mcpAuthMiddleware, async (req, res) => {
  try {
    res.setHeader('X-Accel-Buffering', 'no');
    const transport = new SSEServerTransport('/api/mcp/messages', res);
    const server = createMcpServer(req.mcpAuth);

    activeTransports.set(transport.sessionId, {
      transport,
      server,
      auth: req.mcpAuth
    });

    res.on('close', () => {
      activeTransports.delete(transport.sessionId);
    });

    await server.connect(transport);
  } catch (err) {
    console.error('[CIIS MCP SSE Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to establish MCP SSE connection' });
    }
  }
});

/**
 * POST /api/mcp/messages - Receives incoming JSON-RPC tool calls from SSE client
 */
router.post('/messages', async (req, res) => {
  try {
    const sessionId = String(req.query.sessionId || '');
    const session = activeTransports.get(sessionId);

    if (!session) {
      return res.status(404).json({ error: `MCP Session '${sessionId}' not found or closed.` });
    }

    await session.transport.handlePostMessage(req, res, req.body);
  } catch (err) {
    console.error('[CIIS MCP PostMessage Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to process MCP message' });
    }
  }
});

module.exports = router;

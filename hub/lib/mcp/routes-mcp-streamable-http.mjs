// MCP over HTTP at /mcp (the "streamable HTTP" transport, JSON responses only; no SDK, like
// `redocs mcp`). The method handling is the skill's transport-independent handleMcpRequest; this
// file only supplies the hub's tools for the caller's reader view:
//   POST /mcp  one JSON-RPC message or a batch -> application/json; only notifications -> 202
//   GET  /mcp  405 (no server-initiated stream)
// Anonymous callers see the books anonymous readers may read; `Authorization: Bearer rdh_read_...`
// gives that user's rights.

import { handleMcpRequest, rpcError } from '../../../skill/redocs/lib/command-mcp-server.mjs';
import { REDOCS_VERSION } from '../../../skill/redocs/lib/redocs-version.mjs';
import { callHubTool, HUB_MCP_INSTRUCTIONS, HUB_TOOL_SPECS } from '../query/hub-query-tools.mjs';
import { publicResult, readerView } from '../query/routes-query-and-search-api.mjs';

const SERVER_INFO = { name: 'redocs-hub', version: REDOCS_VERSION };
const MCP_TOOLS = HUB_TOOL_SPECS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema }));
const MAX_BATCH = 50;

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerMcpRoutes(app, hub) {
  app.post('/mcp', async (request, reply) => {
    const { view } = readerView(hub, request);
    const server = {
      listTools: () => MCP_TOOLS,
      callTool: (name, args) => publicResult(callHubTool(view, name, args)) ?? { ok: false, error: `Unknown tool: ${name}` },
      instructions: HUB_MCP_INSTRUCTIONS,
      serverInfo: SERVER_INFO,
    };
    const body = request.body;
    reply.header('cache-control', 'no-store');
    if (Array.isArray(body)) {
      if (!body.length || body.length > MAX_BATCH) return reply.status(400).send(rpcError(null, -32600, `A batch holds 1-${MAX_BATCH} messages`));
      const responses = body.map((message) => handleMcpRequest(message, server)).filter(Boolean);
      return responses.length ? reply.send(responses) : reply.status(202).send();
    }
    if (!body || typeof body !== 'object') return reply.status(400).send(rpcError(null, -32600, 'Invalid Request'));
    const response = handleMcpRequest(body, server);
    return response ? reply.send(response) : reply.status(202).send();
  });

  app.get('/mcp', async (_request, reply) => reply.status(405).header('allow', 'POST').send({ error: 'Use POST with a JSON-RPC message', code: 'ERR_METHOD_NOT_ALLOWED' }));
}

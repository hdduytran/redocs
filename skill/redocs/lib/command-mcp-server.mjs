// `redocs mcp <book>`: the agent query tools as an MCP server over stdio (newline-delimited
// JSON-RPC 2.0). No SDK dependency: initialize, ping, tools/list and tools/call are all an
// agent client needs here. stdout carries protocol messages only; diagnostics go to stderr.
//
// The server never writes to the book and never calls an LLM: the client's model does the
// reasoning, ReDocs answers deterministic lookups (approach D).

import { createInterface } from 'node:readline';
import { agentIndexFor, dispatch, loadAgentIndexes, TOOL_SPECS } from './query-book-index.mjs';
import { REDOCS_VERSION } from './redocs-version.mjs';

const SERVER_INFO = { name: 'redocs', version: REDOCS_VERSION };
const DEFAULT_PROTOCOL = '2025-06-18';

export const MCP_INSTRUCTIONS = `Read-only tools over one ReDocs system design book.
1. Call book_map first (pass a chapter for large books), then book_search and/or book_outline, then book_read only the sections you need.
2. Milestones are architecture states (v1, v2, target), not document versions. Every tool takes an optional "milestone" (default: the current one); answer at the milestone the user asks about and say which one you used.
3. Use book_entity for a component's lifecycle, dependencies and the pages that mention it; book_changes for what differs between milestones.
4. Cite every fact as page:<id>#<anchor>; check a draft with book_citations. If the book does not say it, say so; do not guess. TODO(owner) markers are unanswered questions, not facts.`;

export function toolsWithMilestone(milestones) {
  return TOOL_SPECS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: {
      ...t.input_schema,
      properties: { ...t.input_schema.properties, milestone: { type: 'string', enum: milestones, description: 'Milestone to read (default: current).' } },
    },
  }));
}

export const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
export const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** MCP tools/call result shape for a tool's JSON answer. */
export const toolCallResult = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: result.ok === false });

/**
 * Transport-independent MCP method handling (initialize, ping, tools/list, tools/call). The stdio
 * server below and the ReDocs hub's HTTP endpoint (`/mcp`) both feed it one JSON-RPC message at
 * a time; what differs is only where the tools come from.
 * @param {object} message one parsed JSON-RPC message
 * @param {{listTools: () => object[], callTool: (name: string, args: object) => object,
 *   instructions?: string, serverInfo?: {name: string, version: string}}} server
 *   callTool returns the tool's JSON answer (`{ok: false, error}` for a failed call); a throw
 *   becomes `{ok: false, error, hint}` too, so a bad argument never breaks the session.
 * @returns {object|null} the response, or null for a notification
 */
export function handleMcpRequest(message, { listTools, callTool, instructions = MCP_INSTRUCTIONS, serverInfo = SERVER_INFO }) {
  const { id, method, params = {} } = message || {};
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case 'initialize':
        return rpcResult(id, {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions,
        });
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: listTools() });
      case 'tools/call': {
        const { name, arguments: args = {} } = params;
        let result;
        try {
          result = callTool(name, args && typeof args === 'object' ? args : {});
        } catch (error) {
          result = { ok: false, error: error.message, hint: error.hint };
        }
        return rpcResult(id, toolCallResult(result));
      }
      default:
        if (!isRequest) return null; // notifications/initialized, notifications/cancelled, …
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    return isRequest ? rpcError(id, -32603, error.message) : null;
  }
}

/**
 * A transport-free handler over one book folder, so tests can drive the protocol without
 * spawning a process.
 * @returns {(message: object) => object|null} response, or null for notifications
 */
export function createMcpHandler({ book }) {
  const server = {
    listTools: () => toolsWithMilestone([...loadAgentIndexes(book).indexes.keys()]),
    callTool: (name, args) => {
      const { milestone, ...input } = args;
      return dispatch(agentIndexFor(book, milestone), name, input);
    },
  };
  return (message) => handleMcpRequest(message, server);
}

/** Serve until stdin closes. Resolves with the number of requests handled. */
export function runMcpServer({ book, input = process.stdin, output = process.stdout, log = process.stderr }) {
  loadAgentIndexes(book); // fail fast on a book that cannot load
  const handle = createMcpHandler({ book });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let handled = 0;
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      output.write(`${JSON.stringify(rpcError(null, -32700, 'Parse error'))}\n`);
      return;
    }
    const response = handle(message);
    handled += 1;
    if (response) output.write(`${JSON.stringify(response)}\n`);
  });
  log.write(`redocs mcp: serving ${book} over stdio\n`);
  return new Promise((resolve) => rl.on('close', () => resolve(handled)));
}

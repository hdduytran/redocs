// A local stand-in for an LLM provider (Anthropic Messages and OpenAI chat completions), so the
// hub's proxy is tested end to end: it records what the hub forwarded and answers with JSON or
// Server-Sent Events carrying usage, like the real APIs.
import http from 'node:http';

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))).on('error', reject);
  });
}

/** @param {{inputTokens?: number, outputTokens?: number}} [usage] tokens each answer reports */
export async function startFakeLlmUpstream({ inputTokens = 100, outputTokens = 20 } = {}) {
  const requests = [];
  /** status: answer with this HTTP status; delayMs: hold every answer this long (concurrency tests). */
  const state = { status: 200, delayMs: 0 };
  const server = http.createServer(async (request, response) => {
    const body = JSON.parse(await readBody(request) || '{}');
    requests.push({ path: request.url, headers: request.headers, body });
    if (state.delayMs) await new Promise((resolve) => { setTimeout(resolve, state.delayMs); });
    if (state.status !== 200) {
      response.writeHead(state.status, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: { message: `upstream says ${state.status}` } }));
    }
    const anthropic = request.url.endsWith('/messages');
    if (!body.stream) {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(anthropic
        ? { content: [{ type: 'text', text: 'Hello from upstream' }], usage: { input_tokens: inputTokens, output_tokens: outputTokens } }
        : { choices: [{ message: { role: 'assistant', content: 'Hello from upstream' } }], usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens } }));
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event, data) => response.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    if (anthropic) {
      send('message_start', { type: 'message_start', message: { usage: { input_tokens: inputTokens, output_tokens: 1 } } });
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } });
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'stream' } });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputTokens } });
      send('message_stop', { type: 'message_stop' });
    } else {
      send(null, { choices: [{ delta: { content: 'Hello ' } }] });
      send(null, { choices: [{ delta: { content: 'stream' }, finish_reason: 'stop' }] });
      if (body.stream_options?.include_usage) send(null, { choices: [], usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens } });
      response.write('data: [DONE]\n\n');
    }
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

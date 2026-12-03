// A minimal MCP streamable-HTTP server for smoke tests. Node built-ins only.
// Listens on 127.0.0.1 with an OS-assigned port. JSON responses only: no
// server-initiated stream (GET answers 405), no session id.
import { createServer } from 'node:http';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** The fixed tools the stub serves. Names are exported so callers can assert on them. */
export const STUB_TOOLS = [
  {
    name: 'smoke_echo',
    description: 'Echo the given text back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'smoke_ping',
    description: 'Answer pong.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function answer(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: SUPPORTED.includes(requested) ? requested : SUPPORTED[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'smoke-stub-gateway', version: '0.0.0' },
      },
    };
  }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: STUB_TOOLS } };
  if (method === 'tools/call') {
    const text = JSON.stringify({ echo: params?.name, arguments: params?.arguments ?? {} });
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
}

/**
 * Start the stub. `options.tools` overrides the served tool list (tests use it
 * to prove the smoke notices a missing tool).
 * @returns {Promise<{ url: string, origin: string, close: () => Promise<void>, requests: Array<{ method: string, rpc?: string, authorization?: string }> }>}
 */
export async function startStubGateway(options = {}) {
  const tools = options.tools ?? STUB_TOOLS;
  const requests = [];
  const server = createServer((req, res) => {
    void (async () => {
      const record = { method: req.method ?? '', authorization: req.headers.authorization };
      requests.push(record);
      if (req.method === 'GET') {
        res.writeHead(405, { Allow: 'POST, DELETE' }).end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(200).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      const messages = Array.isArray(body) ? body : [body];
      record.rpc = messages.map((m) => m.method ?? 'response').join(',');
      const replies = messages
        .filter((m) => m.id !== undefined && m.method !== undefined)
        .map((m) => (m.method === 'tools/list' ? { jsonrpc: '2.0', id: m.id, result: { tools } } : answer(m)));
      if (replies.length === 0) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${String(port)}`;
  return {
    url: `${origin}/mcp`,
    origin,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

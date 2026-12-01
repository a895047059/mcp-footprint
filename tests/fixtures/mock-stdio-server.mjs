#!/usr/bin/env node
const args = process.argv.slice(2);
const hang = args.includes('--hang');
const noResources = args.includes('--no-resources');
const polluteStdout = !args.includes('--clean-stdout');

if (polluteStdout) {
  process.stdout.write('[mock-mcp] starting up non-json banner\n');
}

if (hang) {
  // Intentionally stay silent to exercise timeout & process-group termination
  setInterval(() => {}, 10000);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl).replace(/\r$/, '').trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      continue;
    }
    if (hang) continue;

    if (req.id === undefined || (typeof req.method === 'string' && req.method.startsWith('notifications/'))) {
      continue;
    }

    if (req.method === 'initialize') {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: noResources ? { tools: {} } : { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
            instructions: 'Use search tools concisely.',
          },
        }) + '\n'
      );
      continue;
    }

    if (req.method === 'tools/list') {
      const cursor = req.params?.cursor;
      if (!cursor) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: [
                {
                  name: 'search_docs',
                  description: 'Search documentation index by keyword query.',
                  inputSchema: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                    required: ['query'],
                  },
                },
                {
                  name: 'removed_tool',
                  description: 'Filtered tool when disabled_tools is set.',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
              nextCursor: 'page-2',
            },
          }) + '\n'
        );
      } else if (cursor === 'page-2') {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: [
                {
                  name: 'read_page',
                  description: 'Fetch a single documentation page by path.',
                  inputSchema: {
                    type: 'object',
                    properties: { path: { type: 'string' } },
                    required: ['path'],
                  },
                },
              ],
            },
          }) + '\n'
        );
      }
      continue;
    }

    if (req.method === 'resources/list') {
      if (noResources) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32601, message: 'Method not found' },
          }) + '\n'
        );
      } else {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              resources: [{ uri: 'docs://index', name: 'Docs Index', mimeType: 'text/markdown' }],
            },
          }) + '\n'
        );
      }
      continue;
    }

    if (req.method === 'resources/templates/list') {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: 'Method not found' },
        }) + '\n'
      );
      continue;
    }

    if (req.method === 'prompts/list') {
      if (noResources) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32601, message: 'Method not found' },
          }) + '\n'
        );
      } else {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              prompts: [{ name: 'summarize_doc', description: 'Summarize a page' }],
            },
          }) + '\n'
        );
      }
      continue;
    }

    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Unknown method: ${req.method}` },
      }) + '\n'
    );
  }
});

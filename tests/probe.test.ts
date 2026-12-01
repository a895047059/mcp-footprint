import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFootprint } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_STDIO_PATH = path.resolve(__dirname, '../../tests/fixtures/mock-stdio-server.mjs');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-probe-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('probes live stdio server with pagination, stdout noise tolerance, and disabledTools filtering', async () => {
  await withTempDir(async (dir) => {
    const cfgPath = path.join(dir, 'codex.toml');
    await fs.writeFile(
      cfgPath,
      `
[mcp_servers.mock_docs]
command = "${process.execPath.replace(/\\/g, '\\\\')}"
args = ["${MOCK_STDIO_PATH.replace(/\\/g, '\\\\')}"]
disabled_tools = ["removed_tool"]

[mcp_servers.mock_no_res]
command = "${process.execPath.replace(/\\/g, '\\\\')}"
args = ["${MOCK_STDIO_PATH.replace(/\\/g, '\\\\')}", "--no-resources", "--clean-stdout"]
`,
      'utf8'
    );

    const report = await analyzeFootprint({
      configPaths: [cfgPath],
      includeGlobal: false,
      timeoutMs: 5000,
    });

    assert.equal(report.mode, 'live');
    assert.equal(report.servers.length, 2);

    const docsSrv = report.servers.find((s) => s.name === 'mock_docs')!;
    assert.equal(docsSrv.status, 'probed');
    assert.equal(docsSrv.transport, 'stdio');
    assert.equal(docsSrv.protocolVersion, '2025-03-26');
    assert.equal(docsSrv.toolCount, 2); // 3 total across 2 pages minus 1 disabled_tool
    assert.deepEqual(
      docsSrv.tools.map((t) => t.name).sort(),
      ['read_page', 'search_docs']
    );
    assert.equal(docsSrv.resourceCount, 1);
    assert.equal(docsSrv.promptCount, 1);
    assert.equal(docsSrv.stdoutPollutionCount, 1);
    assert.ok(docsSrv.totalTokens.primary > 40);

    const noResSrv = report.servers.find((s) => s.name === 'mock_no_res')!;
    assert.equal(noResSrv.status, 'probed');
    assert.equal(noResSrv.resourceCount, 0);
    assert.equal(noResSrv.promptCount, 0);
    assert.equal(noResSrv.toolCount, 3);
  });
});

test('handles hanging stdio server with PROBE_TIMEOUT cleanly', async () => {
  await withTempDir(async (dir) => {
    const cfgPath = path.join(dir, 'mcp.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          hanging_srv: {
            command: process.execPath,
            args: [MOCK_STDIO_PATH, '--hang'],
          },
        },
      }),
      'utf8'
    );

    const start = Date.now();
    const report = await analyzeFootprint({
      configPaths: [cfgPath],
      includeGlobal: false,
      timeoutMs: 350,
    });
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 4000, `Timeout cleanup took too long: ${elapsed}ms`);
    assert.equal(report.servers[0].status, 'failed');
    assert.ok(report.diagnostics.some((d) => d.ruleId === 'PROBE_TIMEOUT'));
  });
});

test('probes live Streamable HTTP server (JSON + SSE + 404 session re-init) and 401 AUTH_REQUIRED', async () => {
  let activeSession = 'sess-1';
  let expiredOnce = false;
  let deleteCalled = false;

  const server = http.createServer(async (req, res) => {
    if (req.url === '/auth-only') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'DELETE' && req.url === '/mcp') {
      deleteCalled = true;
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === 'POST' && req.url === '/mcp') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method: string;
      };

      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (body.method === 'initialize') {
        activeSession = expiredOnce ? 'sess-2' : 'sess-1';
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': activeSession,
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-mock', version: '1.0' },
            },
          })
        );
        return;
      }

      if (body.method === 'tools/list') {
        if (!expiredOnce && req.headers['mcp-session-id'] === 'sess-1') {
          expiredOnce = true;
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(': keepalive\n\n');
        res.write('event: message\n');
        res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n');
        const payloadLines = JSON.stringify(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'http_ping',
                  description: 'Ping remote HTTP service',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          },
          null,
          2
        )
          .split('\n')
          .map((line) => `data: ${line}`)
          .join('\n');
        res.write(`event: message\n${payloadLines}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: 'Method not found' },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await withTempDir(async (dir) => {
      const cfgPath = path.join(dir, 'mcp.json');
      await fs.writeFile(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            streamable_srv: { type: 'http', url: `${baseUrl}/mcp` },
            auth_srv: { type: 'http', url: `${baseUrl}/auth-only` },
          },
        }),
        'utf8'
      );

      const report = await analyzeFootprint({
        configPaths: [cfgPath],
        includeGlobal: false,
        timeoutMs: 5000,
      });

      const okSrv = report.servers.find((s) => s.name === 'streamable_srv')!;
      assert.equal(okSrv.status, 'probed');
      assert.equal(okSrv.transport, 'http');
      assert.equal(okSrv.toolCount, 1);
      assert.equal(okSrv.tools[0].name, 'http_ping');

      const authSrv = report.servers.find((s) => s.name === 'auth_srv')!;
      assert.equal(authSrv.status, 'failed');
      assert.ok(report.diagnostics.some((d) => d.serverName === 'auth_srv' && d.ruleId === 'AUTH_REQUIRED'));

      await new Promise((r) => setTimeout(r, 100));
      assert.equal(deleteCalled, true);
    });
  } finally {
    server.close();
  }
});

test('probes Legacy HTTP+SSE server and supports 405 fallback when transport unspecified', async () => {
  let sseClientRes: http.ServerResponse | undefined;

  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/sse-endpoint') {
      res.writeHead(405);
      res.end();
      return;
    }

    if (req.method === 'GET' && req.url === '/sse-endpoint') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      sseClientRes = res;
      res.write('event: endpoint\ndata: /messages?session=abc\n\n');
      req.on('close', () => {
        sseClientRes = undefined;
      });
      return;
    }

    if (req.method === 'POST' && req.url?.startsWith('/messages')) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method: string;
      };
      res.writeHead(202);
      res.end();

      if (body.id === undefined || !sseClientRes) return;

      let reply: Record<string, unknown>;
      if (body.method === 'initialize') {
        reply = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'legacy-sse', version: '0.1' },
          },
        };
      } else if (body.method === 'tools/list') {
        reply = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'legacy_tool',
                description: 'Legacy SSE tool',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        };
      } else {
        reply = {
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: 'Method not found' },
        };
      }

      sseClientRes.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await withTempDir(async (dir) => {
      const cfgPath = path.join(dir, 'mcp.json');
      await fs.writeFile(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            // Omit explicit type, even with non-/sse URL, wait -> use /sse-endpoint (doesn't end with /sse)
            legacy_auto: { url: `${baseUrl}/sse-endpoint` },
          },
        }),
        'utf8'
      );

      const report = await analyzeFootprint({
        configPaths: [cfgPath],
        includeGlobal: false,
        timeoutMs: 5000,
      });

      const srv = report.servers[0];
      assert.equal(srv.status, 'probed');
      assert.equal(srv.transport, 'sse');
      assert.equal(srv.toolCount, 1);
      assert.equal(srv.tools[0].name, 'legacy_tool');
    });
  } finally {
    sseClientRes?.end();
    server.close();
  }
});

test('redacts URL query params, credentials, CLI flags, and headers in live probe errors and stderr', async () => {
  await withTempDir(async (dir) => {
    const failFlagsScript = path.join(dir, 'fail-flags.mjs');
    await fs.writeFile(
      failFlagsScript,
      `process.stderr.write(
  'Failed https://api.example.com/mcp?api_key=secret123&region=us-east ' +
  '--token=mysecret1 --token mysecret2 --api-key=ak123 --api-key ak456 ' +
  '--secret=sec1 --password=pw1 --auth=au1\\n'
);
process.exit(1);
`,
      'utf8'
    );

    const failHeadersScript = path.join(dir, 'fail-headers.mjs');
    await fs.writeFile(
      failHeadersScript,
      `process.stderr.write(
  'Auth failed -H "Authorization: Bearer hdrSecret99" ' +
  'Authorization: Bearer rawBearer88 Authorization: Basic YWRtaW46c2VjcmV0\\n'
);
process.exit(1);
`,
      'utf8'
    );

    const cfgPath = path.join(dir, 'mcp.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          remote_cred_srv: {
            type: 'http',
            url: 'https://topUserSecret99:topPassSecret88@example.com/mcp?api_key=secret123&region=us',
          },
          stderr_flags_srv: {
            command: process.execPath,
            args: [failFlagsScript],
          },
          stderr_headers_srv: {
            command: process.execPath,
            args: [failHeadersScript],
          },
        },
      }),
      'utf8'
    );

    const report = await analyzeFootprint({
      configPaths: [cfgPath],
      includeGlobal: false,
      timeoutMs: 2000,
    });

    const remoteSrv = report.servers.find((s) => s.name === 'remote_cred_srv')!;
    const flagsSrv = report.servers.find((s) => s.name === 'stderr_flags_srv')!;
    const headersSrv = report.servers.find((s) => s.name === 'stderr_headers_srv')!;
    assert.equal(remoteSrv.status, 'failed');
    assert.equal(flagsSrv.status, 'failed');
    assert.equal(headersSrv.status, 'failed');
    assert.ok(remoteSrv.error?.includes('api_key=[REDACTED]'));
    assert.ok(remoteSrv.error?.includes('region=[REDACTED]'));
    assert.ok(flagsSrv.error?.includes('api_key=[REDACTED]'));
    assert.ok(flagsSrv.error?.includes('--token=[REDACTED]'));
    assert.ok(flagsSrv.error?.includes('--token [REDACTED]'));
    assert.ok(flagsSrv.error?.includes('--api-key=[REDACTED]'));
    assert.ok(flagsSrv.error?.includes('--secret=[REDACTED]'));
    assert.ok(flagsSrv.error?.includes('--password=[REDACTED]'));
    assert.ok(flagsSrv.error?.includes('--auth=[REDACTED]'));
    assert.ok(headersSrv.error?.includes('-H "Authorization: Bearer [REDACTED]"'));
    assert.ok(headersSrv.error?.includes('Authorization: Bearer [REDACTED]'));
    assert.ok(headersSrv.error?.includes('Authorization: Basic [REDACTED]'));

    const serialized = JSON.stringify(report);
    for (const secret of [
      'topUserSecret99',
      'topPassSecret88',
      'secret123',
      'us-east',
      'mysecret1',
      'mysecret2',
      'ak123',
      'ak456',
      'sec1',
      'pw1',
      'au1',
      'hdrSecret99',
      'rawBearer88',
      'YWRtaW46c2VjcmV0',
    ]) {
      assert.equal(serialized.includes(secret), false, `Secret leaked in live probe report: ${secret}`);
    }
  });
});

test('T5-02 & T5-07: live stdio probe handles null tool entries and multi-byte UTF-8 CJK/emoji split across stdout chunks', async () => {
  await withTempDir(async (dir) => {
    const splitServer = path.join(dir, 'split-utf8-null-server.mjs');
    await fs.writeFile(
      splitServer,
      `
let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    if (req.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');
    } else if (req.method === 'tools/list') {
      const payload = Buffer.from(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: [
            { name: 'utf8_tool', description: '中文测试🚀', inputSchema: null },
            null,
            'bad_entry',
          ],
        },
      }) + '\\n', 'utf8');
      const rocketIdx = payload.indexOf(Buffer.from('🚀', 'utf8'));
      const splitAt = rocketIdx + 2; // Split inside 4-byte UTF-8 emoji sequence
      process.stdout.write(payload.subarray(0, splitAt));
      setTimeout(() => process.stdout.write(payload.subarray(splitAt)), 25);
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    }
  }
});
`,
      'utf8'
    );

    const cfgPath = path.join(dir, 'mcp.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          utf8_null_srv: {
            command: process.execPath,
            args: [splitServer],
          },
        },
      }),
      'utf8'
    );

    const report = await analyzeFootprint({
      configPaths: [cfgPath],
      includeGlobal: false,
      timeoutMs: 5000,
    });

    const srv = report.servers[0];
    assert.equal(srv.status, 'probed');
    assert.equal(srv.toolCount, 1);
    assert.equal(srv.tools[0].name, 'utf8_tool');
    // '中文测试🚀' is 6 UTF-16 code units (4 CJK + 2 surrogate pair) without U+FFFD corruption (which would be 7)
    assert.equal(srv.tools[0].descriptionChars, '中文测试🚀'.length);
    assert.equal(JSON.stringify(report).includes('\uFFFD'), false, 'Detected UTF-8 replacement character \\uFFFD');
  });
});

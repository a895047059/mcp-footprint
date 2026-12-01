import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { countTokens, MCP_SERVER_TOOLS, PACKAGE_VERSION } from '../src/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'bin', 'cli.js');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-cli-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('CLI outputs --json, --markdown, --diff, --svg-badge, and enforces --max-tokens exit codes', async () => {
  await withTempDir(async (dir) => {
    const snapPath = path.join(dir, 'snapshot.json');
    await fs.writeFile(
      snapPath,
      JSON.stringify({
        servers: {
          demo: {
            tools: [
              {
                name: 'query_db',
                description: 'Run a read-only SQL query against analytics tables.',
                inputSchema: {
                  type: 'object',
                  properties: { sql: { type: 'string' } },
                  required: ['sql'],
                },
              },
            ],
          },
        },
      }),
      'utf8'
    );

    const { stdout: jsonOut } = await execFileAsync(process.execPath, [
      CLI_PATH,
      '--static',
      snapPath,
      '--json',
      '--max-tokens',
      '5000',
    ]);
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.summary.budgetExceeded, false);
    assert.equal(parsed.privacy.telemetry, false);

    // Exceeding --max-tokens returns exit code 1
    let exitCode = 0;
    try {
      await execFileAsync(process.execPath, [
        CLI_PATH,
        '--static',
        snapPath,
        '--json',
        '--max-tokens',
        '5',
      ]);
    } catch (err) {
      exitCode = (err as { code?: number }).code ?? 0;
    }
    assert.equal(exitCode, 1);

    const { stdout: mdOut } = await execFileAsync(process.execPath, [
      CLI_PATH,
      '--static',
      snapPath,
      '--markdown',
    ]);
    assert.ok(mdOut.includes('## MCP Footprint Report'));

    const { stdout: svgOut } = await execFileAsync(process.execPath, [
      CLI_PATH,
      '--static',
      snapPath,
      '--svg-badge',
    ]);
    assert.ok(svgOut.trim().startsWith('<svg '));

    // Invalid flag -> exit code 2
    let badFlagExit = 0;
    try {
      await execFileAsync(process.execPath, [CLI_PATH, '--max-tokens', 'not-a-number']);
    } catch (err) {
      badFlagExit = (err as { code?: number }).code ?? 0;
    }
    assert.equal(badFlagExit, 2);
  });
});

test('--mcp stdio server handles handshake, tools/list (< 500 schema tokens), and tools/call', async () => {
  const schemaTokensCl100k = countTokens(JSON.stringify(MCP_SERVER_TOOLS), 'cl100k_base');
  const schemaTokensO200k = countTokens(JSON.stringify(MCP_SERVER_TOOLS), 'o200k_base');
  assert.ok(schemaTokensCl100k < 500, `cl100k schema too large: ${schemaTokensCl100k}`);
  assert.ok(schemaTokensO200k < 500, `o200k schema too large: ${schemaTokensO200k}`);

  const child = spawn(process.execPath, [CLI_PATH, '--mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
    }
  });

  const send = (obj: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'inspect_mcp_snapshot',
      arguments: {
        snapshot_json: JSON.stringify({
          tools: [{ name: 'hello', description: 'Say hi', inputSchema: { type: 'object' } }],
        }),
      },
    },
  });
  send({ jsonrpc: '2.0', id: 5, method: 'unknown/method', params: {} });

  const deadline = Date.now() + 5000;
  while (responses.length < 5 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  child.stdin.end();
  await new Promise<void>((resolve) => child.on('exit', () => resolve()));

  assert.equal(responses.length, 5);
  assert.equal((responses[0].result as { protocolVersion: string }).protocolVersion, '2025-03-26');
  assert.deepEqual(responses[1].result, {});
  assert.equal((responses[2].result as { tools: unknown[] }).tools.length, 3);
  const toolCallText = ((responses[3].result as { content: Array<{ text: string }> }).content[0]).text;
  const parsedToolReport = JSON.parse(toolCallText);
  assert.equal(parsedToolReport.summary.totalTools, 1);
  assert.equal((responses[4].error as { code: number }).code, -32601);
});

test('Layer-A compliance: zero /go/, zero rel="sponsored", zero telemetry, bundler-safe tokenizer', async () => {
  const filesToScan = [
    path.join(REPO_ROOT, 'README.md'),
    path.join(REPO_ROOT, 'action.yml'),
    path.join(REPO_ROOT, 'smithery.yaml'),
    path.join(REPO_ROOT, 'bin', 'cli.ts'),
  ];

  const srcEntries = await fs.readdir(path.join(REPO_ROOT, 'src'));
  for (const name of srcEntries) {
    if (name.endsWith('.ts')) {
      filesToScan.push(path.join(REPO_ROOT, 'src', name));
    }
  }

  for (const file of filesToScan) {
    const text = await fs.readFile(file, 'utf8');
    assert.equal(text.includes('/go/'), false, `Forbidden /go/ link in ${file}`);
    assert.equal(text.includes('sponsored'), false, `Forbidden sponsored string in ${file}`);
  }

  const tokenizerText = await fs.readFile(path.join(REPO_ROOT, 'src', 'tokenizer.ts'), 'utf8');
  assert.equal(tokenizerText.includes('__dirname'), false);
  assert.equal(tokenizerText.includes("from 'js-tiktoken'"), false);
  assert.ok(tokenizerText.includes("from 'js-tiktoken/lite'"));

  const pkgJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    version: string;
    bin: Record<string, string>;
  };
  assert.equal(PACKAGE_VERSION, '0.1.3');
  assert.equal(PACKAGE_VERSION, pkgJson.version);
  assert.equal(pkgJson.bin['mcp-footprint'], 'dist/bin/cli.js');
  const { stdout: verOut } = await execFileAsync(process.execPath, [CLI_PATH, '--version']);
  assert.equal(verOut.trim(), pkgJson.version);
});

test('T5-03: --mcp stdio framing handles \\n\\n before \\r\\n\\r\\n, Content-Type before Content-Length, and trailing NDJSON without \\n at EOF', async () => {
  // 1) Content-Length with \n\n pipelined before \r\n\r\n + Content-Type before Content-Length
  const frame1Body = JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'ping', params: {} });
  const frame2Body = JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'ping', params: {} });
  const framedInput =
    `Content-Length: ${Buffer.byteLength(frame1Body, 'utf8')}\n\n${frame1Body}` +
    `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(frame2Body, 'utf8')}\r\n\r\n${frame2Body}`;

  const framedOut = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, '--mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) reject(new Error(`Framed --mcp exited ${code}`));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(framedInput);
  });

  const parsedIds = [...framedOut.matchAll(/"id":(\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(parsedIds, [101, 102]);

  // 2) Trailing NDJSON message lacking final newline on stdin EOF
  const ndjsonOut = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, '--mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) reject(new Error(`NDJSON --mcp exited ${code}`));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 202, method: 'ping', params: {} }));
  });

  const parsedNdjson = JSON.parse(ndjsonOut.trim()) as { id: number; result: Record<string, unknown> };
  assert.equal(parsedNdjson.id, 202);
  assert.deepEqual(parsedNdjson.result, {});
});

test('T5-R2-01: --mcp returns -32600 Invalid Request for null, [], and 123 without crashing and serves subsequent ping', async () => {
  const input = [
    'null',
    '[]',
    '123',
    JSON.stringify({ jsonrpc: '2.0', id: 303, method: 'ping', params: {} }),
  ].join('\n') + '\n';

  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, '--mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', reject);
    child.on('exit', (exitCode) => {
      resolve({
        code: exitCode,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.stdin.end(input);
  });

  assert.equal(code, 0, `Expected exit 0, got ${code}, stderr: ${stderr}`);
  assert.equal(stderr.trim(), '');

  const lines = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { jsonrpc: string; id: number | null; error?: { code: number; message: string }; result?: Record<string, unknown> });

  assert.equal(lines.length, 4);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(lines[i].jsonrpc, '2.0');
    assert.equal(lines[i].id, null);
    assert.equal(lines[i].error?.code, -32600);
    assert.equal(lines[i].error?.message, 'Invalid Request');
  }
  assert.equal(lines[3].id, 303);
  assert.deepEqual(lines[3].result, {});
});

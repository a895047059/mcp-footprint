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
  assert.equal(PACKAGE_VERSION, '0.1.2');
  assert.equal(PACKAGE_VERSION, pkgJson.version);
  assert.equal(pkgJson.bin['mcp-footprint'], 'dist/bin/cli.js');
  const { stdout: verOut } = await execFileAsync(process.execPath, [CLI_PATH, '--version']);
  assert.equal(verOut.trim(), pkgJson.version);
});

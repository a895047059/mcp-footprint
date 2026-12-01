import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  generatePruningDiff,
  generateSvgBadge,
  inspectStaticSnapshot,
} from '../src/index.js';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-ana-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('computes real cl100k_base & o200k_base BPE counts and detects bloat, complexity, cycles, and duplicates', async () => {
  const bloatedDesc = 'Detailed API instruction with verbose schema guidance. '.repeat(150); // > 600 tokens
  const recursiveSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      node: {
        type: 'object',
        properties: {
          branch: {
            anyOf: [
              { type: 'string' },
              { type: 'null' },
              {
                type: 'object',
                properties: {
                  deep: {
                    type: 'object',
                    properties: {
                      leaf: { type: 'string' },
                    },
                  },
                },
              },
              { type: 'number' },
            ],
          },
        },
      },
    },
  };
  // Deliberately create circular JS reference to verify cycle guard
  (recursiveSchema.properties as Record<string, unknown>).selfRef = recursiveSchema;

  const report = await inspectStaticSnapshot(
    {
      servers: {
        github: {
          client: 'codex',
          configPath: '/tmp/codex.toml',
          tools: [
            {
              name: 'create_issue',
              description: bloatedDesc,
              inputSchema: recursiveSchema,
            },
            {
              name: 'get_repo',
              description: 'Get repository metadata.',
              inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
            },
          ],
        },
        gitlab: {
          client: 'claude-code',
          configPath: '/tmp/.mcp.json',
          tools: [
            {
              name: 'create_issue',
              description: 'Create an issue.',
              inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
            },
            {
              name: 'getRepo',
              description: 'Get repo.',
              inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        },
      },
    },
    { tokenizer: 'cl100k_base', maxTokens: 500 }
  );

  assert.equal(report.mode, 'static');
  assert.equal(report.summary.serverCount, 2);
  assert.equal(report.summary.totalTools, 4);
  assert.ok(report.summary.totalTokensCl100k > 500);
  assert.ok(report.summary.totalTokensO200k > 400);
  assert.equal(report.summary.budgetExceeded, true);
  assert.equal(report.usageStats.logsDetected, false);
  assert.equal(report.usageStats.zombieCheckSkipped, true);
  assert.equal(report.summary.zombieServerCount, 0);
  assert.equal(report.summary.zombieToolCount, 0);

  const ruleIds = new Set(report.diagnostics.map((d) => d.ruleId));
  assert.ok(ruleIds.has('DESC_BLOAT'));
  assert.ok(ruleIds.has('SCHEMA_COMPLEXITY'));
  assert.ok(ruleIds.has('DUPLICATE_TOOL'));
  assert.ok(ruleIds.has('BUDGET_EXCEEDED'));
  assert.equal(ruleIds.has('ZOMBIE_SERVER'), false);

  const diff = generatePruningDiff(report);
  assert.ok(diff.estimatedTokensSaved > 0);
  assert.ok(diff.unifiedDiff.includes('disabled_tools') || diff.unifiedDiff.includes('disabledTools'));

  const svg = generateSvgBadge(report);
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes('mcp footprint'));
  const svgWithoutXmlns = svg.replace('http://www.w3.org/2000/svg', '');
  assert.equal(svgWithoutXmlns.includes('http://'), false);
  assert.equal(svgWithoutXmlns.includes('https://'), false);
  assert.equal(svg.includes('<script'), false);
  assert.equal(svg.includes('<image'), false);
});

test('correlates Claude & Codex session logs numerically (dot-normalized) without storing prompt text', async () => {
  await withTempDir(async (dir) => {
    const claudeProj = path.join(dir, 'claude-proj', 'demo');
    const codexSess = path.join(dir, 'codex-sess', '2026', '12', '01');
    await fs.mkdir(claudeProj, { recursive: true });
    await fs.mkdir(codexSess, { recursive: true });

    const nowIso = new Date().toISOString();
    const secretPromptText = 'TOP_SECRET_USER_PROMPT_DO_NOT_RETAIN_999';

    // Claude JSONL: dot in server name `my.server` logged as `mcp__my_server__active_tool`
    await fs.writeFile(
      path.join(claudeProj, 'session1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          timestamp: nowIso,
          message: { role: 'user', content: secretPromptText },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          message: {
            content: [
              {
                type: 'tool_use',
                id: 't1',
                name: 'mcp__my_server__active_tool',
                input: { secretInput: secretPromptText },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'tools-used',
          timestamp: nowIso,
          tools: ['mcp__my_server__active_tool'],
        }),
      ].join('\n'),
      'utf8'
    );

    // Codex JSONL
    await fs.writeFile(
      path.join(codexSess, 'rollout.jsonl'),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'mcp_tool_call',
          server: 'my.server',
          tool: 'active_tool',
          arguments: secretPromptText,
        },
      }) + '\n',
      'utf8'
    );

    const report = await inspectStaticSnapshot(
      {
        servers: {
          'my.server': {
            client: 'claude-code',
            configPath: '/tmp/.mcp.json',
            tools: [
              { name: 'active_tool', description: 'Used tool', inputSchema: { type: 'object' } },
              { name: 'unused_tool', description: 'Never called tool', inputSchema: { type: 'object' } },
            ],
          },
          dead_server: {
            client: 'claude-code',
            configPath: '/tmp/.mcp.json',
            tools: [{ name: 'dead_tool', description: 'Dead server tool', inputSchema: { type: 'object' } }],
          },
        },
      },
      {
        includeSessionLogs: true,
        sessionLogDirs: {
          claudeProjectsDir: path.join(dir, 'claude-proj'),
          codexSessionsDir: path.join(dir, 'codex-sess'),
          claudeConfigPath: path.join(dir, 'missing-claude.json'),
        },
      }
    );

    assert.equal(report.usageStats.logsDetected, true);
    assert.equal(report.usageStats.filesScanned, 2);
    assert.equal(report.summary.zombieServerCount, 1);
    assert.equal(report.summary.zombieToolCount, 1);

    const mySrv = report.servers.find((s) => s.name === 'my.server')!;
    const activeTool = mySrv.tools.find((t) => t.name === 'active_tool')!;
    const unusedTool = mySrv.tools.find((t) => t.name === 'unused_tool')!;
    assert.equal(activeTool.callCount, 3);
    assert.equal(unusedTool.callCount, 0);

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes(secretPromptText), false);
  });
});

test('supports all static snapshot envelopes ({ tools }, { result }, { snapshots })', async () => {
  const r1 = await inspectStaticSnapshot({
    tools: [{ name: 't1', description: 'Tool one', inputSchema: { type: 'object' } }],
  });
  assert.equal(r1.summary.totalTools, 1);

  const r2 = await inspectStaticSnapshot({
    jsonrpc: '2.0',
    id: 1,
    result: {
      tools: [{ name: 't2', description: 'Tool two', inputSchema: { type: 'object' } }],
    },
  });
  assert.equal(r2.summary.totalTools, 1);

  const r3 = await inspectStaticSnapshot({
    snapshots: [
      { name: 's1', tools: [{ name: 't3', description: 'Tool three', inputSchema: { type: 'object' } }] },
    ],
  });
  assert.equal(r3.summary.totalTools, 1);
  assert.equal(r3.servers[0].name, 's1');
});

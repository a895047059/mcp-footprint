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

test('generatePruningDiff & computePotentialSavings retain 1 canonical copy per duplicate group without double-counting', async () => {
  const reportTie = await inspectStaticSnapshot({
    servers: {
      alpha: {
        client: 'cursor',
        configPath: '/tmp/mcp.json',
        tools: [
          { name: 'read_file', description: 'Read file contents.', inputSchema: { type: 'object' } },
          { name: 'get_user', description: 'Get user profile.', inputSchema: { type: 'object' } },
          { name: 'alpha_only', description: 'Alpha exclusive tool.', inputSchema: { type: 'object' } },
        ],
      },
      beta: {
        client: 'cursor',
        configPath: '/tmp/mcp.json',
        tools: [
          { name: 'read_file', description: 'Read file contents from beta.', inputSchema: { type: 'object' } },
          { name: 'get-user', description: 'Get user profile from beta.', inputSchema: { type: 'object' } },
        ],
      },
    },
  });

  const alphaTie = reportTie.servers.find((s) => s.name === 'alpha')!;
  const betaTie = reportTie.servers.find((s) => s.name === 'beta')!;
  const expectedBetaSavings = betaTie.tools.reduce((sum, t) => sum + t.tokens.primary, 0);

  assert.equal(reportTie.summary.potentialSavingsTokens, expectedBetaSavings);
  assert.equal(reportTie.summary.duplicateToolCount, 2);
  const diffTie = generatePruningDiff(reportTie);
  assert.equal(diffTie.estimatedTokensSaved, expectedBetaSavings);
  assert.equal(diffTie.toolsToDisableByServer['/tmp/mcp.json#/servers/alpha'], undefined);
  assert.deepEqual(
    diffTie.toolsToDisableByServer['/tmp/mcp.json#/servers/beta'].tools.sort(),
    ['get-user', 'read_file']
  );
  assert.ok(alphaTie.tools.length === 3);

  // With usage counts: retain highest-callCount server per duplicate group
  await withTempDir(async (dir) => {
    const claudeProj = path.join(dir, 'claude-proj', 'demo');
    await fs.mkdir(claudeProj, { recursive: true });
    const nowIso = new Date().toISOString();
    const lines: string[] = [];
    // alpha:get_user called 5 times, beta:read_file called 8 times, alpha:read_file called 1 time
    for (let i = 0; i < 5; i++) {
      lines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          message: { content: [{ type: 'tool_use', id: `u${i}`, name: 'mcp__alpha__get_user' }] },
        })
      );
    }
    for (let i = 0; i < 8; i++) {
      lines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          message: { content: [{ type: 'tool_use', id: `r${i}`, name: 'mcp__beta__read_file' }] },
        })
      );
    }
    lines.push(
      JSON.stringify({
        type: 'assistant',
        timestamp: nowIso,
        message: { content: [{ type: 'tool_use', id: 'ar', name: 'mcp__alpha__read_file' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: nowIso,
        message: { content: [{ type: 'tool_use', id: 'bu', name: 'mcp__beta__get-user' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: nowIso,
        message: { content: [{ type: 'tool_use', id: 'ao', name: 'mcp__alpha__alpha_only' }] },
      })
    );
    await fs.writeFile(path.join(claudeProj, 'calls.jsonl'), lines.join('\n') + '\n', 'utf8');

    const reportUsage = await inspectStaticSnapshot(
      {
        servers: {
          alpha: {
            client: 'cursor',
            configPath: '/tmp/mcp.json',
            tools: [
              { name: 'read_file', description: 'Read file.', inputSchema: { type: 'object' } },
              { name: 'get_user', description: 'Get user.', inputSchema: { type: 'object' } },
              { name: 'alpha_only', description: 'Alpha only.', inputSchema: { type: 'object' } },
            ],
          },
          beta: {
            client: 'cursor',
            configPath: '/tmp/mcp.json',
            tools: [
              { name: 'read_file', description: 'Read file.', inputSchema: { type: 'object' } },
              { name: 'get-user', description: 'Get user.', inputSchema: { type: 'object' } },
            ],
          },
        },
      },
      {
        includeSessionLogs: true,
        sessionLogDirs: {
          claudeProjectsDir: path.join(dir, 'claude-proj'),
          codexSessionsDir: path.join(dir, 'missing-codex'),
          claudeConfigPath: path.join(dir, 'missing-claude.json'),
        },
      }
    );

    const alphaReadTok = reportUsage.servers[0].tools.find((t) => t.name === 'read_file')!.tokens.primary;
    const betaUserTok = reportUsage.servers[1].tools.find((t) => t.name === 'get-user')!.tokens.primary;
    const expectedSaved = alphaReadTok + betaUserTok;

    assert.equal(reportUsage.summary.potentialSavingsTokens, expectedSaved);
    const diffUsage = generatePruningDiff(reportUsage);
    assert.equal(diffUsage.estimatedTokensSaved, expectedSaved);
    assert.deepEqual(diffUsage.toolsToDisableByServer['/tmp/mcp.json#/servers/alpha'].tools, ['read_file']);
    assert.deepEqual(diffUsage.toolsToDisableByServer['/tmp/mcp.json#/servers/beta'].tools, ['get-user']);
  });
});

test('quotes Codex TOML table keys and keys multi-scope servers by jsonPointer in generatePruningDiff', async () => {
  const report = await inspectStaticSnapshot({
    servers: {
      'foo/bar~baz': {
        client: 'codex',
        configPath: '/tmp/codex.toml',
        jsonPointer: '/mcp_servers/foo~1bar~0baz',
        tools: [
          {
            name: 'bloated_tool',
            description: 'Verbose instruction text. '.repeat(80),
            inputSchema: { type: 'object' },
          },
        ],
      },
      github_top: {
        client: 'claude-code',
        configPath: '/tmp/.claude.json',
        jsonPointer: '/mcpServers/github',
        tools: [
          {
            name: 'shared_tool',
            description: 'Shared tool.',
            inputSchema: { type: 'object' },
          },
        ],
      },
      github_proj: {
        client: 'claude-code',
        configPath: '/tmp/.claude.json',
        jsonPointer: '/projects/~1proj~1a/mcpServers/github',
        tools: [
          {
            name: 'shared_tool',
            description: 'Shared tool.',
            inputSchema: { type: 'object' },
          },
        ],
      },
    },
  });

  // Override names to simulate exact same-name multi-scope servers in ~/.claude.json
  report.servers[1].name = 'github';
  report.servers[2].name = 'github';
  report.diagnostics.forEach((d) => {
    if (d.serverName === 'github_top' || d.serverName === 'github_proj') {
      d.serverName = 'github';
    }
  });

  const diff = generatePruningDiff(report);
  assert.ok(diff.unifiedDiff.includes('[mcp_servers."foo/bar~baz"]'));
  assert.equal(diff.unifiedDiff.includes('[mcp_servers.foo/bar~baz]'), false);
  // Multi-scope server keyed by jsonPointer preserves distinct key
  assert.ok(diff.toolsToDisableByServer['/tmp/.claude.json#/projects/~1proj~1a/mcpServers/github']);
  assert.equal(diff.toolsToDisableByServer['/tmp/.claude.json#/mcpServers/github'], undefined);
});

test('session-logs adversarial: malformed JSONL, oversized input ignored, dot/space normalized zombie matching', async () => {
  await withTempDir(async (dir) => {
    const claudeProj = path.join(dir, 'claude-proj', 'adv');
    await fs.mkdir(claudeProj, { recursive: true });
    const nowIso = new Date().toISOString();
    const secretMarker = 'SECRET_ADVERSARIAL_INPUT_987';

    await fs.writeFile(
      path.join(claudeProj, 'adversarial.jsonl'),
      [
        '{not valid json at all',
        'null',
        '["array-line"]',
        '   ',
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'adv1',
                name: 'mcp__my_server_two__do_work',
                input: { huge: 'X'.repeat(50000), prompt: secretMarker },
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const report = await inspectStaticSnapshot(
      {
        servers: {
          'my.server two': {
            client: 'claude-code',
            configPath: '/tmp/.mcp.json',
            tools: [
              { name: 'do.work', description: 'Active dot/space-normalized tool.', inputSchema: { type: 'object' } },
              { name: 'stale_tool', description: 'Unused tool.', inputSchema: { type: 'object' } },
            ],
          },
          'ghost server': {
            client: 'claude-code',
            configPath: '/tmp/.mcp.json',
            tools: [{ name: 'ghost_tool', description: 'Never called.', inputSchema: { type: 'object' } }],
          },
        },
      },
      {
        includeSessionLogs: true,
        sessionLogDirs: {
          claudeProjectsDir: path.join(dir, 'claude-proj'),
          codexSessionsDir: path.join(dir, 'missing-codex'),
          claudeConfigPath: path.join(dir, 'missing-claude.json'),
        },
      }
    );

    assert.equal(report.usageStats.logsDetected, true);
    assert.equal(report.summary.zombieServerCount, 1);
    assert.equal(report.summary.zombieToolCount, 1);

    const activeSrv = report.servers.find((s) => s.name === 'my.server two')!;
    assert.equal(activeSrv.tools.find((t) => t.name === 'do.work')!.callCount, 1);
    assert.equal(activeSrv.tools.find((t) => t.name === 'stale_tool')!.callCount, 0);

    assert.ok(report.diagnostics.some((d) => d.ruleId === 'ZOMBIE_TOOL' && d.toolName === 'stale_tool'));
    assert.ok(report.diagnostics.some((d) => d.ruleId === 'ZOMBIE_SERVER' && d.serverName === 'ghost server'));
    assert.equal(JSON.stringify(report).includes(secretMarker), false);
  });
});

test('counts duplicateToolCount accurately across 3 servers with exact and normalized collisions', async () => {
  const report = await inspectStaticSnapshot({
    servers: {
      alpha: {
        client: 'cursor',
        configPath: '/tmp/mcp3.json',
        tools: [
          { name: 'read_file', description: 'Read file contents.', inputSchema: { type: 'object' } },
          { name: 'get_user', description: 'Get user profile.', inputSchema: { type: 'object' } },
          { name: 'alpha_only', description: 'Alpha exclusive tool.', inputSchema: { type: 'object' } },
        ],
      },
      beta: {
        client: 'cursor',
        configPath: '/tmp/mcp3.json',
        tools: [
          { name: 'read_file', description: 'Read file contents from beta.', inputSchema: { type: 'object' } },
          { name: 'get-user', description: 'Get user profile from beta.', inputSchema: { type: 'object' } },
        ],
      },
      gamma: {
        client: 'cursor',
        configPath: '/tmp/mcp3.json',
        tools: [
          { name: 'read_file', description: 'Read file contents from gamma.', inputSchema: { type: 'object' } },
          { name: 'get-user', description: 'Get user profile from gamma.', inputSchema: { type: 'object' } },
        ],
      },
    },
  });

  const beta = report.servers.find((s) => s.name === 'beta')!;
  const gamma = report.servers.find((s) => s.name === 'gamma')!;
  const expectedSaved =
    beta.tools.reduce((sum, t) => sum + t.tokens.primary, 0) +
    gamma.tools.reduce((sum, t) => sum + t.tokens.primary, 0);

  // 2 redundant read_file copies (beta, gamma) + 2 redundant get_user/get-user copies (beta, gamma) = 4
  assert.equal(report.summary.duplicateToolCount, 4);
  assert.equal(report.summary.potentialSavingsTokens, expectedSaved);

  // No (serverName, toolName) pair should receive duplicate DUPLICATE_TOOL diagnostics
  const dupDiags = report.diagnostics.filter((d) => d.ruleId === 'DUPLICATE_TOOL');
  const dupPairs = dupDiags.map((d) => `${d.serverName}::${d.toolName}`);
  assert.equal(new Set(dupPairs).size, dupPairs.length);

  const diff = generatePruningDiff(report);
  assert.equal(diff.estimatedTokensSaved, expectedSaved);
  assert.equal(diff.toolsToDisableByServer['/tmp/mcp3.json#/servers/alpha'], undefined);
  assert.deepEqual(
    diff.toolsToDisableByServer['/tmp/mcp3.json#/servers/beta'].tools.sort(),
    ['get-user', 'read_file']
  );
  assert.deepEqual(
    diff.toolsToDisableByServer['/tmp/mcp3.json#/servers/gamma'].tools.sort(),
    ['get-user', 'read_file']
  );
});

test('T5-02: inspectStaticSnapshot guards against null and non-object entries in tools, resources, prompts, and inputSchema', async () => {
  const report = await inspectStaticSnapshot({
    tools: [
      { name: 'valid_tool', description: 'Valid tool', inputSchema: null },
      null,
      42,
      'bad',
      ['nested'],
    ],
    resources: [null, 'bad', { uri: 'file:///a', name: 'a' }],
    prompts: [null, 123, { name: 'p1', description: 'Prompt 1' }],
  } as unknown as Parameters<typeof inspectStaticSnapshot>[0]);

  assert.equal(report.summary.totalTools, 1);
  assert.equal(report.servers[0].tools[0].name, 'valid_tool');
  assert.equal(report.summary.totalResources, 1);
  assert.equal(report.summary.totalPrompts, 1);
});

test('T5-13: generatePruningDiff respects VS Code /mcp.servers/ and /mcp/servers/ jsonPointers in patchConfigByPath', async () => {
  const bloatedDesc = 'Verbose VS Code tool documentation '.repeat(120);
  const report = await inspectStaticSnapshot({
    servers: {
      dottedSrv: {
        client: 'vscode',
        configPath: '/tmp/.vscode/settings.json',
        jsonPointer: '/mcp.servers/dottedSrv',
        tools: [
          { name: 'bloated_dotted', description: bloatedDesc, inputSchema: { type: 'object' } },
          { name: 'lean_dotted', description: 'ok', inputSchema: { type: 'object' } },
        ],
      },
      nestedSrv: {
        client: 'vscode',
        configPath: '/tmp/.vscode/nested-settings.json',
        jsonPointer: '/mcp/servers/nestedSrv',
        tools: [
          { name: 'bloated_nested', description: bloatedDesc, inputSchema: { type: 'object' } },
        ],
      },
    },
  });

  const diff = generatePruningDiff(report);
  const dottedPatch = diff.patchConfigByPath['/tmp/.vscode/settings.json'] as Record<string, unknown>;
  assert.ok(dottedPatch && 'mcp.servers' in dottedPatch, 'Expected mcp.servers key for /mcp.servers/ jsonPointer');
  assert.equal('servers' in dottedPatch, false, 'Must not emit top-level servers key for .vscode/settings.json');
  assert.deepEqual(
    ((dottedPatch['mcp.servers'] as Record<string, unknown>).dottedSrv as { disabledTools: string[] }).disabledTools,
    ['bloated_dotted']
  );

  const nestedPatch = diff.patchConfigByPath['/tmp/.vscode/nested-settings.json'] as Record<string, unknown>;
  assert.ok(nestedPatch && 'mcp' in nestedPatch, 'Expected nested mcp.servers object for /mcp/servers/ jsonPointer');
  assert.equal('servers' in nestedPatch, false);
  const nestedServers = (nestedPatch.mcp as Record<string, unknown>).servers as Record<string, unknown>;
  assert.deepEqual(
    (nestedServers.nestedSrv as { disabledTools: string[] }).disabledTools,
    ['bloated_nested']
  );
});

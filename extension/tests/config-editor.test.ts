import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverConfigs, type FootprintReport, type PruningDiff } from '../../dist/src/index.js';
import {
  applyTextEditOps,
  planDisableServerEdits,
  planDisableToolEdits,
  planPruningDiffEdits,
} from '../src/config-editor.js';

test('surgical tool & server edits preserve JSONC comments and trailing commas', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-jsonc-'));
  try {
    const cfgPath = path.join(tmpDir, 'settings.json');
    const original = [
      '{',
      '  // Editor preferences',
      '  "editor.fontSize": 14,',
      '  "mcp.servers": {',
      '    /* Keep this comment intact */',
      '    "github.tools": {',
      '      "command": "npx",',
      '      "args": ["-y", "@modelcontextprotocol/server-github"],',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');

    const toolEdits = planDisableToolEdits(
      original,
      'jsonc',
      {
        name: 'github.tools',
        client: 'vscode',
        configPath: cfgPath,
        jsonPointer: '/mcp.servers/github.tools',
      },
      ['create_issue', 'fork_repository']
    );

    const afterTools = applyTextEditOps(original, toolEdits);
    assert.ok(afterTools.includes('// Editor preferences'));
    assert.ok(afterTools.includes('/* Keep this comment intact */'));
    assert.ok(afterTools.includes('"disabledTools": ["create_issue", "fork_repository"]'));

    // Second merge appends only missing tool without duplicating
    const toolEdits2 = planDisableToolEdits(
      afterTools,
      'jsonc',
      {
        name: 'github.tools',
        client: 'vscode',
        configPath: cfgPath,
        jsonPointer: '/mcp.servers/github.tools',
      },
      ['create_issue', 'list_commits']
    );
    const afterMerge = applyTextEditOps(afterTools, toolEdits2);
    assert.ok(afterMerge.includes('"create_issue", "fork_repository", "list_commits"'));

    // Disable server cleanly
    const srvEdits = planDisableServerEdits(afterMerge, 'jsonc', {
      name: 'github.tools',
      client: 'vscode',
      configPath: cfgPath,
      jsonPointer: '/mcp.servers/github.tools',
    });
    const afterDisable = applyTextEditOps(afterMerge, srvEdits);
    await fs.writeFile(cfgPath, afterDisable, 'utf8');

    const discovered = await discoverConfigs({ configPaths: [cfgPath], includeGlobal: false });
    assert.equal(discovered.servers.length, 1);
    assert.equal(discovered.servers[0].enabled, false);
    assert.deepEqual(discovered.servers[0].disabledTools, [
      'create_issue',
      'fork_repository',
      'list_commits',
    ]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('surgical TOML edits preserve comments, subtable boundaries, and sync enabled_tools', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-toml-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.toml');
    const original = [
      '# User Codex config',
      '[mcp_servers."my.codex"]',
      'command = "npx"',
      'enabled_tools = ["keep_me", "drop_me"]',
      '',
      '[mcp_servers."my.codex".env]',
      'API_TOKEN = "${CODEX_TOKEN}"',
      '',
      '[mcp_servers.zombie]',
      '# Never called',
      'command = "uvx"',
      'enabled = true',
      '',
    ].join('\n');

    const toolEdits = planDisableToolEdits(
      original,
      'toml',
      {
        name: 'my.codex',
        client: 'codex',
        configPath: cfgPath,
        jsonPointer: '/mcp_servers/my.codex',
      },
      ['drop_me']
    );
    const afterTools = applyTextEditOps(original, toolEdits);

    const srvEdits = planDisableServerEdits(afterTools, 'toml', {
      name: 'zombie',
      client: 'codex',
      configPath: cfgPath,
      jsonPointer: '/mcp_servers/zombie',
    });
    const finalToml = applyTextEditOps(afterTools, srvEdits);

    assert.ok(finalToml.includes('# User Codex config'));
    assert.ok(finalToml.includes('# Never called'));
    assert.ok(finalToml.includes('enabled = false'));
    assert.ok(finalToml.includes('disabled_tools = ["drop_me"]'));
    assert.ok(finalToml.includes('enabled_tools = ["keep_me"]'));
    // Must NOT put disabled_tools inside [mcp_servers."my.codex".env]
    const envSectionIdx = finalToml.indexOf('[mcp_servers."my.codex".env]');
    assert.ok(finalToml.indexOf('disabled_tools') < envSectionIdx);

    await fs.writeFile(cfgPath, finalToml, 'utf8');
    const discovered = await discoverConfigs({ configPaths: [cfgPath], includeGlobal: false });
    const myCodex = discovered.servers.find((s) => s.name === 'my.codex');
    const zombie = discovered.servers.find((s) => s.name === 'zombie');
    assert.ok(myCodex);
    assert.deepEqual(myCodex.disabledTools, ['drop_me']);
    assert.deepEqual(myCodex.enabledTools, ['keep_me']);
    assert.ok(zombie);
    assert.equal(zombie.enabled, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('planPruningDiffEdits batches multiple claude-code project zombie servers without overlap', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-claude-'));
  try {
    const cfgPath = path.join(tmpDir, '.claude.json');
    const original = JSON.stringify(
      {
        projects: {
          '/Users/dev/app': {
            mcpServers: {
              z1: { command: 'node', args: ['z1.js'] },
              z2: { command: 'node', args: ['z2.js'] },
              active: { command: 'node', args: ['active.js'] },
            },
          },
        },
      },
      null,
      2
    );

    const mockReport: FootprintReport = {
      version: '0.1.2',
      tokenizer: 'cl100k_base',
      mode: 'live',
      generatedAt: new Date().toISOString(),
      summary: {
        configFileCount: 1,
        serverCount: 3,
        activeServerCount: 3,
        disabledServerCount: 0,
        failedServerCount: 0,
        totalTools: 3,
        totalResources: 0,
        totalPrompts: 0,
        totalTokens: 300,
        totalTokensCl100k: 300,
        totalTokensO200k: 300,
        estimatedTokensPer10Turns: 3000,
        potentialSavingsTokens: 200,
        duplicateToolCount: 0,
        zombieServerCount: 2,
        zombieToolCount: 0,
        diagnosticCount: 2,
        budgetExceeded: false,
      },
      usageStats: {
        logsDetected: true,
        zombieCheckSkipped: false,
        filesScanned: 1,
        lookbackDays: 30,
        totalCallsObserved: 5,
      },
      configs: [],
      servers: [
        {
          name: 'z1',
          client: 'claude-code',
          sourceLabel: 'claude-code',
          configPath: cfgPath,
          format: 'json',
          jsonPointer: '/projects/~1Users~1dev~1app/mcpServers/z1',
          keyPath: 'projects./Users/dev/app.mcpServers.z1',
          transport: 'stdio',
          status: 'probed',
          toolCount: 1,
          resourceCount: 0,
          resourceTemplateCount: 0,
          promptCount: 0,
          instructionsTokens: 0,
          resourcesTokens: 0,
          promptsTokens: 0,
          totalTokens: { cl100k: 100, o200k: 100, primary: 100 },
          callCount: 0,
          tools: [],
        },
        {
          name: 'z2',
          client: 'claude-code',
          sourceLabel: 'claude-code',
          configPath: cfgPath,
          format: 'json',
          jsonPointer: '/projects/~1Users~1dev~1app/mcpServers/z2',
          keyPath: 'projects./Users/dev/app.mcpServers.z2',
          transport: 'stdio',
          status: 'probed',
          toolCount: 1,
          resourceCount: 0,
          resourceTemplateCount: 0,
          promptCount: 0,
          instructionsTokens: 0,
          resourcesTokens: 0,
          promptsTokens: 0,
          totalTokens: { cl100k: 100, o200k: 100, primary: 100 },
          callCount: 0,
          tools: [],
        },
      ],
      diagnostics: [],
      privacy: {
        telemetry: false,
        networkCallsToThirdParties: 0,
        secretsRetained: false,
        promptsRetained: false,
      },
    };

    const diff: PruningDiff = {
      serversToDisable: [
        { name: 'z1', client: 'claude-code', configPath: cfgPath, reason: '0 calls', tokensSaved: 100 },
        { name: 'z2', client: 'claude-code', configPath: cfgPath, reason: '0 calls', tokensSaved: 100 },
      ],
      toolsToDisableByServer: {},
      estimatedTokensSaved: 200,
      unifiedDiff: '',
      patchConfigByPath: {},
    };

    const fileMap = new Map([[cfgPath, { text: original, format: 'json' as const }]]);
    const edits = planPruningDiffEdits(fileMap, mockReport, diff);
    assert.equal(edits.length, 1);

    const updated = applyTextEditOps(original, edits);
    const parsed = JSON.parse(updated) as {
      projects: Record<string, { disabledMcpServers: string[] }>;
    };
    assert.deepEqual(parsed.projects['/Users/dev/app'].disabledMcpServers, ['z1', 'z2']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

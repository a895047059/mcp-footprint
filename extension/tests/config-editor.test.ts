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
      version: '0.1.3',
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

test('surgical TOML inline-table edits preserve TOML 1.0 syntax and round-trip cleanly via discoverConfigs()', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-toml-inline-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.toml');
    const original = [
      '# Codex inline table servers',
      '[mcp_servers]',
      'inline_srv = { command = "node", args = ["srv.js"], enabled_tools = ["keep_tool", "bloated_query"] }',
      'empty_srv = {}',
      'multi_srv = {',
      '  command = "uvx",',
      '  args = ["pkg"]',
      '}',
      'dotted_inline.command = "python3"',
      '',
    ].join('\n');

    // 1. Disable tool on inline_srv (syncs enabled_tools, no trailing comma)
    const toolEdits = planDisableToolEdits(
      original,
      'toml',
      {
        name: 'inline_srv',
        client: 'codex',
        configPath: cfgPath,
        jsonPointer: '/mcp_servers/inline_srv',
      },
      ['bloated_query']
    );
    const step1 = applyTextEditOps(original, toolEdits);
    assert.ok(!step1.includes('[mcp_servers.inline_srv]'), 'Must not append table header for inline table');
    assert.ok(!step1.includes(', }') && !step1.includes(',}'), 'Must obey TOML 1.0 no trailing comma');

    // Second merge on inline_srv
    const toolEdits2 = planDisableToolEdits(
      step1,
      'toml',
      {
        name: 'inline_srv',
        client: 'codex',
        configPath: cfgPath,
        jsonPointer: '/mcp_servers/inline_srv',
      },
      ['bloated_query', 'extra_noise']
    );
    const step2 = applyTextEditOps(step1, toolEdits2);

    // 2. Disable empty_srv and multi_srv
    const emptyEdits = planDisableServerEdits(step2, 'toml', {
      name: 'empty_srv',
      client: 'codex',
      configPath: cfgPath,
      jsonPointer: '/mcp_servers/empty_srv',
    });
    const step3 = applyTextEditOps(step2, emptyEdits);

    const multiEdits = planDisableServerEdits(step3, 'toml', {
      name: 'multi_srv',
      client: 'codex',
      configPath: cfgPath,
      jsonPointer: '/mcp_servers/multi_srv',
    });
    const finalToml = applyTextEditOps(step3, multiEdits);

    await fs.writeFile(cfgPath, finalToml, 'utf8');
    const discovered = await discoverConfigs({ configPaths: [cfgPath], includeGlobal: false });
    assert.equal(
      discovered.diagnostics.filter((d) => d.ruleId === 'CONFIG_PARSE_ERROR').length,
      0
    );

    const inlineSrv = discovered.servers.find((s) => s.name === 'inline_srv');
    assert.ok(inlineSrv);
    assert.deepEqual(inlineSrv.disabledTools, ['bloated_query', 'extra_noise']);
    assert.deepEqual(inlineSrv.enabledTools, ['keep_tool']);

    const emptySrv = discovered.servers.find((s) => s.name === 'empty_srv');
    const multiSrv = discovered.servers.find((s) => s.name === 'multi_srv');
    assert.equal(emptySrv?.enabled, false);
    assert.equal(multiSrv?.enabled, false);

    // Separate valid TOML file with root-level dotted inline table
    const rootCfgPath = path.join(tmpDir, 'root-inline.toml');
    const rootOriginal = 'mcp_servers.root_inline = { command = "npx", enabled = true, args = ["-y", "x"] }\n';
    const rootInlineEdits = planDisableServerEdits(rootOriginal, 'toml', {
      name: 'root_inline',
      client: 'codex',
      configPath: rootCfgPath,
      jsonPointer: '/mcp_servers/root_inline',
    });
    const rootFinal = applyTextEditOps(rootOriginal, rootInlineEdits);
    // Idempotency check on root_inline
    assert.deepEqual(
      planDisableServerEdits(rootFinal, 'toml', {
        name: 'root_inline',
        client: 'codex',
        configPath: rootCfgPath,
        jsonPointer: '/mcp_servers/root_inline',
      }),
      []
    );
    await fs.writeFile(rootCfgPath, rootFinal, 'utf8');
    const discoveredRoot = await discoverConfigs({ configPaths: [rootCfgPath], includeGlobal: false });
    assert.equal(
      discoveredRoot.diagnostics.filter((d) => d.ruleId === 'CONFIG_PARSE_ERROR').length,
      0
    );
    const rootInline = discoveredRoot.servers.find((s) => s.name === 'root_inline');
    assert.equal(rootInline?.enabled, false);
    assert.deepEqual(rootInline?.sanitizedArgs, ['-y', 'x']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('surgical TOML dotted-key edits emit dotted assignments and round-trip cleanly via discoverConfigs()', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-toml-dotted-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.toml');
    const original = [
      'mcp_servers.dotted_srv.command = "node" # trailing comment',
      'mcp_servers.dotted_srv.args = ["srv.js"]',
      'mcp_servers.dotted_srv.enabled_tools = ["keep", "ping"]',
      '',
      '[mcp_servers.dotted_srv.env]',
      'TOKEN_ENV = "ok"',
      '',
    ].join('\n');

    const edits1 = planDisableToolEdits(
      original,
      'toml',
      {
        name: 'dotted_srv',
        client: 'codex',
        configPath: cfgPath,
        jsonPointer: '/mcp_servers/dotted_srv',
      },
      ['ping']
    );
    const step1 = applyTextEditOps(original, edits1);
    assert.ok(!step1.includes('[mcp_servers.dotted_srv]'), 'Must not append table header for dotted server');
    assert.ok(step1.includes('mcp_servers.dotted_srv.disabled_tools = ["ping"]'));

    const editsDisableRoot = planDisableServerEdits(step1, 'toml', {
      name: 'dotted_srv',
      client: 'codex',
      configPath: cfgPath,
      jsonPointer: '/mcp_servers/dotted_srv',
    });
    const finalRoot = applyTextEditOps(step1, editsDisableRoot);
    await fs.writeFile(cfgPath, finalRoot, 'utf8');
    const discoveredRoot = await discoverConfigs({ configPaths: [cfgPath], includeGlobal: false });
    assert.equal(
      discoveredRoot.diagnostics.filter((d) => d.ruleId === 'CONFIG_PARSE_ERROR').length,
      0
    );
    const dottedSrv = discoveredRoot.servers.find((s) => s.name === 'dotted_srv');
    assert.deepEqual(dottedSrv?.disabledTools, ['ping']);
    assert.deepEqual(dottedSrv?.enabledTools, ['keep']);
    assert.equal(dottedSrv?.enabled, false);

    // Separate valid TOML file with [mcp_servers]-scoped dotted keys (including quoted key)
    const scopedCfgPath = path.join(tmpDir, 'scoped-dotted.toml');
    const scopedOriginal = [
      '[mcp_servers]',
      '"my.dotted".command = "uvx"',
      '"my.dotted".enabled = true',
      'scoped_srv.command = "python3"',
      '',
    ].join('\n');

    const edits2 = planDisableServerEdits(scopedOriginal, 'toml', {
      name: 'my.dotted',
      client: 'codex',
      configPath: scopedCfgPath,
      jsonPointer: '/mcp_servers/my.dotted',
    });
    const step2 = applyTextEditOps(scopedOriginal, edits2);

    const edits3 = planDisableServerEdits(step2, 'toml', {
      name: 'scoped_srv',
      client: 'codex',
      configPath: scopedCfgPath,
      jsonPointer: '/mcp_servers/scoped_srv',
    });
    const finalScoped = applyTextEditOps(step2, edits3);
    assert.ok(!finalScoped.includes('[mcp_servers."my.dotted"]'));
    assert.ok(!finalScoped.includes('[mcp_servers.scoped_srv]'));
    assert.ok(finalScoped.includes('scoped_srv.enabled = false'));

    await fs.writeFile(scopedCfgPath, finalScoped, 'utf8');
    const discoveredScoped = await discoverConfigs({ configPaths: [scopedCfgPath], includeGlobal: false });
    assert.equal(
      discoveredScoped.diagnostics.filter((d) => d.ruleId === 'CONFIG_PARSE_ERROR').length,
      0
    );

    const myDotted = discoveredScoped.servers.find((s) => s.name === 'my.dotted');
    const scopedSrv = discoveredScoped.servers.find((s) => s.name === 'scoped_srv');
    assert.equal(myDotted?.enabled, false);
    assert.equal(scopedSrv?.enabled, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('planPruningDiffEdits disables all flagged multi-project same-name ZOMBIE_SERVER entries in ~/.claude.json', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-claude-multi-'));
  try {
    const cfgPath = path.join(tmpDir, '.claude.json');
    const original = JSON.stringify(
      {
        projects: {
          '/Users/dev/app-one': {
            mcpServers: {
              'shared-srv': { command: 'node', args: ['one.js'] },
            },
          },
          '/Users/dev/app-two': {
            mcpServers: {
              'shared-srv': { command: 'node', args: ['two.js'] },
            },
          },
        },
      },
      null,
      2
    );

    const makeServer = (projPath: string, callCount: number) => ({
      name: 'shared-srv',
      client: 'claude-code' as const,
      sourceLabel: `claude-code (${path.basename(projPath)})`,
      configPath: cfgPath,
      format: 'json' as const,
      jsonPointer: `/projects/${projPath.replace(/\//g, '~1')}/mcpServers/shared-srv`,
      keyPath: `projects.${projPath}.mcpServers.shared-srv`,
      transport: 'stdio' as const,
      status: 'probed' as const,
      toolCount: 1,
      resourceCount: 0,
      resourceTemplateCount: 0,
      promptCount: 0,
      instructionsTokens: 0,
      resourcesTokens: 0,
      promptsTokens: 0,
      totalTokens: { cl100k: 120, o200k: 120, primary: 120 },
      callCount,
      tools: [],
    });

    const baseReport: FootprintReport = {
      version: '0.1.3',
      tokenizer: 'cl100k_base',
      mode: 'live',
      generatedAt: new Date().toISOString(),
      summary: {
        configFileCount: 1,
        serverCount: 2,
        activeServerCount: 2,
        disabledServerCount: 0,
        failedServerCount: 0,
        totalTools: 2,
        totalResources: 0,
        totalPrompts: 0,
        totalTokens: 240,
        totalTokensCl100k: 240,
        totalTokensO200k: 240,
        estimatedTokensPer10Turns: 2400,
        potentialSavingsTokens: 240,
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
        totalCallsObserved: 1,
      },
      configs: [],
      servers: [makeServer('/Users/dev/app-one', 0), makeServer('/Users/dev/app-two', 0)],
      diagnostics: [
        {
          severity: 'warning',
          ruleId: 'ZOMBIE_SERVER',
          message: '0 calls',
          serverName: 'shared-srv',
          tokenImpact: 120,
          configPath: cfgPath,
          jsonPointer: '/projects/~1Users~1dev~1app-one/mcpServers/shared-srv',
          keyPath: 'projects./Users/dev/app-one.mcpServers.shared-srv',
        },
        {
          severity: 'warning',
          ruleId: 'ZOMBIE_SERVER',
          message: '0 calls',
          serverName: 'shared-srv',
          tokenImpact: 120,
          configPath: cfgPath,
          jsonPointer: '/projects/~1Users~1dev~1app-two/mcpServers/shared-srv',
          keyPath: 'projects./Users/dev/app-two.mcpServers.shared-srv',
        },
      ],
      privacy: {
        telemetry: false,
        networkCallsToThirdParties: 0,
        secretsRetained: false,
        promptsRetained: false,
      },
    };

    const diffBoth: PruningDiff = {
      serversToDisable: [
        { name: 'shared-srv', client: 'claude-code', configPath: cfgPath, reason: '0 calls', tokensSaved: 120 },
        { name: 'shared-srv', client: 'claude-code', configPath: cfgPath, reason: '0 calls', tokensSaved: 120 },
      ],
      toolsToDisableByServer: {},
      estimatedTokensSaved: 240,
      unifiedDiff: '',
      patchConfigByPath: {},
    };

    const fileMap = new Map([[cfgPath, { text: original, format: 'json' as const }]]);
    const edits = planPruningDiffEdits(fileMap, baseReport, diffBoth);
    const updated = applyTextEditOps(original, edits);
    const parsed = JSON.parse(updated) as {
      projects: Record<string, { disabledMcpServers?: string[] }>;
    };
    assert.deepEqual(parsed.projects['/Users/dev/app-one'].disabledMcpServers, ['shared-srv']);
    assert.deepEqual(parsed.projects['/Users/dev/app-two'].disabledMcpServers, ['shared-srv']);

    // Idempotency: second run with same diff against updated file emits 0 edits
    const fileMap2 = new Map([[cfgPath, { text: updated, format: 'json' as const }]]);
    assert.deepEqual(planPruningDiffEdits(fileMap2, baseReport, diffBoth), []);

    // Partial zombie: only app-two is flagged ZOMBIE_SERVER while app-one is active (callCount=5)
    const partialReport: FootprintReport = {
      ...baseReport,
      servers: [makeServer('/Users/dev/app-one', 5), makeServer('/Users/dev/app-two', 0)],
      diagnostics: [baseReport.diagnostics[1]],
    };
    const diffOne: PruningDiff = {
      serversToDisable: [
        { name: 'shared-srv', client: 'claude-code', configPath: cfgPath, reason: '0 calls', tokensSaved: 120 },
      ],
      toolsToDisableByServer: {},
      estimatedTokensSaved: 120,
      unifiedDiff: '',
      patchConfigByPath: {},
    };
    const partialEdits = planPruningDiffEdits(fileMap, partialReport, diffOne);
    const partialParsed = JSON.parse(applyTextEditOps(original, partialEdits)) as {
      projects: Record<string, { disabledMcpServers?: string[] }>;
    };
    assert.equal(partialParsed.projects['/Users/dev/app-one'].disabledMcpServers, undefined);
    assert.deepEqual(partialParsed.projects['/Users/dev/app-two'].disabledMcpServers, ['shared-srv']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

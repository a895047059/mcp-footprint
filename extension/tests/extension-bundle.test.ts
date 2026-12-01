import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installVscodeMock, MockUri, MockVscodeHost } from './mock-vscode.js';

interface BundledExtensionModule {
  activate: (context: { subscriptions: Array<{ dispose(): void }> }) => {
    analyzer: {
      getState: () => {
        loading: boolean;
        trusted: boolean;
        liveProbeEnabled: boolean;
        snapshotPath: string | null;
      };
    };
    getReport: () => Record<string, unknown> | null;
    refreshNow: () => Promise<Record<string, unknown> | null>;
    treeProvider: {
      getChildren: (el?: unknown) => Array<Record<string, unknown>>;
      getTreeItem: (el: unknown) => Record<string, unknown>;
    };
    diagnosticsManager: {
      getDiagnosticsForUri: (uri: MockUri) => Array<Record<string, unknown>>;
    };
  };
  deactivate: () => void;
}

const BUNDLE_PATH = path.resolve(__dirname, '../dist/extension.js');

const STDIO_FIXTURE_SCRIPT = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const longDesc = 'Verbose database schema analyzer tool. '.repeat(25);
const tools = [
  {
    name: 'shared_search',
    description: 'Search workspace documents and indexes.',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
  },
  {
    name: 'bloated_query',
    description: longDesc,
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          anyOf: [
            { type: 'string' },
            { type: 'number' },
            { type: 'boolean' },
            { type: 'null' }
          ]
        }
      }
    }
  }
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`;

async function waitForCondition(fn: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for extension condition');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('bundled dist/extension.js activates safely, handles trust/live probe, diagnostics, CodeActions, prune & exports', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-bundle-'));
  const host = new MockVscodeHost();
  host.isTrusted = false;
  host.workspaceFolders = [{ uri: MockUri.file(tmpDir), name: 'ws', index: 0 }];
  host.setConfig('mcpFootprint.includeGlobalConfigs', false);
  host.setConfig('mcpFootprint.warningThreshold', 100);
  host.setConfig('mcpFootprint.errorThreshold', 1500);

  const restoreMock = installVscodeMock(host);
  try {
    // Write a real stdio MCP fixture server + JSONC .mcp.json with 2 servers exposing overlapping tool
    const serverScript = path.join(tmpDir, 'mock-mcp.mjs');
    await fs.writeFile(serverScript, STDIO_FIXTURE_SCRIPT, 'utf8');

    const mcpConfigPath = path.join(tmpDir, '.mcp.json');
    const initialConfig = [
      '{',
      '  // Workspace MCP configuration',
      '  "mcpServers": {',
      '    "alpha": {',
      `      "command": ${JSON.stringify(process.execPath)},`,
      `      "args": [${JSON.stringify(serverScript)}],`,
      '    },',
      '    "beta": {',
      `      "command": ${JSON.stringify(process.execPath)},`,
      `      "args": [${JSON.stringify(serverScript)}],`,
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');
    await fs.writeFile(mcpConfigPath, initialConfig, 'utf8');

    // Load ACTUAL compiled CJS bundle
    delete require.cache[BUNDLE_PATH];
    const extModule = require(BUNDLE_PATH) as BundledExtensionModule;
    const subscriptions: Array<{ dispose(): void }> = [];
    const api = extModule.activate({ subscriptions });

    // 1. Safe non-blocking dry-run on untrusted workspace
    await waitForCondition(() => api.getReport() !== null);
    const dryReport = api.getReport() as { mode: string; summary: { serverCount: number; activeServerCount: number } };
    assert.equal(dryReport.mode, 'dry-run');
    assert.equal(dryReport.summary.serverCount, 2);

    const statusItem = host.statusBarItems[0];
    assert.ok(String(statusItem.text).includes('2 srv (config-only)'));

    // Trying to probe live in Restricted Mode must be blocked and stay dry-run
    const restrictedProbe = (await host.commands.get('mcpFootprint.probeLive')!()) as { mode: string };
    assert.equal(restrictedProbe.mode, 'dry-run');
    assert.ok(host.warningMessages.some((m) => m.includes('Restricted Mode')));

    // 2. Inspect static snapshot with sentinel <static> / <none> paths (must NOT throw Uri.file('<none>'))
    const snapshotPath = path.join(tmpDir, 'snapshot.json');
    await fs.writeFile(
      snapshotPath,
      JSON.stringify({
        servers: {
          heavy: {
            tools: [
              {
                name: 'giant_tool',
                description: 'Very verbose schema description. '.repeat(35),
                inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
              },
            ],
          },
        },
      }),
      'utf8'
    );
    const staticReport = (await host.commands.get('mcpFootprint.inspectSnapshot')!(
      snapshotPath
    )) as { mode: string; summary: { totalTokens: number } };
    assert.equal(staticReport.mode, 'static');
    assert.ok(staticReport.summary.totalTokens > 150);
    assert.ok(String(statusItem.text).includes('[static]'));

    // Verify TreeView summary + client + server + tool nodes
    const rootNodes = api.treeProvider.getChildren();
    assert.ok(rootNodes.some((n) => n.kind === 'summary'));
    const clientNode = rootNodes.find((n) => n.kind === 'client');
    assert.ok(clientNode);
    const serverNodes = api.treeProvider.getChildren(clientNode);
    assert.equal(serverNodes.length, 1);
    const serverChildren = api.treeProvider.getChildren(serverNodes[0]);
    const toolNodes = serverChildren.filter((n) => n.kind === 'tool');
    assert.equal(toolNodes.length, 1);
    const toolItem = api.treeProvider.getTreeItem(toolNodes[0]);
    assert.ok(String(toolItem.description).includes('[BLOAT]'));

    // 3. Grant Workspace Trust and run real live JSON-RPC stdio probe against fixture servers
    host.grantTrust();
    const liveReport = (await host.commands.get('mcpFootprint.probeLive')!()) as {
      mode: string;
      summary: { totalTokens: number; duplicateToolCount: number; potentialSavingsTokens: number };
    };
    assert.equal(liveReport.mode, 'live');
    assert.ok(liveReport.summary.totalTokens > 200);
    assert.equal(liveReport.summary.duplicateToolCount, 2);
    assert.ok(liveReport.summary.potentialSavingsTokens > 0);
    assert.ok(String(statusItem.text).includes('tok (2 srv)'));
    assert.ok(statusItem.backgroundColor !== undefined);

    // 4. Verify real Diagnostics ranges on .mcp.json & CodeActions
    const cfgUri = MockUri.file(mcpConfigPath);
    await waitForCondition(() => api.diagnosticsManager.getDiagnosticsForUri(cfgUri).length > 0);
    const diags = api.diagnosticsManager.getDiagnosticsForUri(cfgUri);
    assert.ok(diags.some((d) => d.code === 'DUPLICATE_TOOL' && d.source === 'mcp-footprint'));
    assert.ok(diags.some((d) => d.code === 'DESC_BLOAT' && d.source === 'mcp-footprint'));

    const doc = await (host.buildVscodeApi().workspace as { openTextDocument: (u: MockUri) => Promise<unknown> }).openTextDocument(cfgUri);
    const dupDiag = diags.find((d) => d.code === 'DUPLICATE_TOOL')!;
    const provider = host.codeActionProviders[0].provider;
    const actions = provider.provideCodeActions(doc, dupDiag.range, { diagnostics: [dupDiag] }) as Array<{
      title: string;
      command?: { command: string; arguments?: unknown[] };
    }>;
    assert.ok(actions.some((a) => a.title.includes('Disable tool')));
    assert.ok(actions.some((a) => a.title.includes('Apply all recommended pruning fixes')));

    // 5. Execute surgical applyPruningDiff and confirm comments preserved + token tax dropped
    const applied = await host.commands.get('mcpFootprint.applyPruningDiff')!({ skipConfirm: true });
    assert.equal(applied, true);

    const updatedConfigText = await fs.readFile(mcpConfigPath, 'utf8');
    assert.ok(updatedConfigText.includes('// Workspace MCP configuration'));
    assert.ok(updatedConfigText.includes('"disabledTools"'));

    // 6. Verify exports (Markdown, JSON, SVG, Clipboard Diff) and Layer-A cleanliness
    const md = (await host.commands.get('mcpFootprint.exportMarkdown')!(
      path.join(tmpDir, 'out.md')
    )) as string;
    const jsonOut = (await host.commands.get('mcpFootprint.exportJson')!(
      path.join(tmpDir, 'out.json')
    )) as string;
    const svgOut = (await host.commands.get('mcpFootprint.exportSvgBadge')!(
      path.join(tmpDir, 'badge.svg')
    )) as string;
    await host.commands.get('mcpFootprint.copyPruningDiff')!();

    assert.ok(md.includes('MCP Footprint Report'));
    assert.ok(JSON.parse(jsonOut).privacy.telemetry === false);
    assert.ok(svgOut.startsWith('<svg') && svgOut.includes('mcp footprint'));
    for (const artifact of [md, jsonOut, svgOut, host.clipboardText]) {
      assert.ok(!artifact.includes('/go/'), 'Must never contain Layer-B /go/ links');
      assert.ok(!artifact.includes('sponsored'), 'Must never contain sponsored links');
    }

    extModule.deactivate();
    for (const sub of subscriptions) {
      sub.dispose();
    }
  } finally {
    restoreMock();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('bundled extension handles <none> budget sentinel, disableTool, disableServer, openConfigLocation & previewPruningDiff', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-edge-'));
  const host = new MockVscodeHost();
  host.isTrusted = true;
  host.workspaceFolders = [{ uri: MockUri.file(tmpDir), name: 'ws', index: 0 }];
  host.setConfig('mcpFootprint.includeGlobalConfigs', false);
  host.setConfig('mcpFootprint.maxTokensBudget', 10);

  const restoreMock = installVscodeMock(host);
  try {
    delete require.cache[BUNDLE_PATH];
    const extModule = require(BUNDLE_PATH) as BundledExtensionModule;
    const subscriptions: Array<{ dispose(): void }> = [];
    const api = extModule.activate({ subscriptions });
    await waitForCondition(() => api.getReport() !== null);

    // Inspect inline static snapshot with maxTokensBudget=10 -> triggers BUDGET_EXCEEDED on <static>
    const staticOverBudget = (await host.commands.get('mcpFootprint.inspectSnapshot')!(
      JSON.stringify({
        tools: [{ name: 't1', description: 'A tool with enough words to exceed 10 tokens easily.' }],
      })
    )) as { summary: { budgetExceeded: boolean } };
    assert.equal(staticOverBudget.summary.budgetExceeded, true);
    const statusItem = host.statusBarItems[0];
    assert.equal(
      (statusItem.backgroundColor as { id?: string } | undefined)?.id,
      'statusBarItem.errorBackground'
    );
    // Sentinel <static> must NOT produce a file:// DiagnosticCollection entry
    const diagMap = host.diagnosticCollections.get('mcp-footprint');
    assert.equal(diagMap?.size ?? 0, 0);

    // Create a workspace .mcp.json and test disableTool, disableServer, openConfigLocation & previewPruningDiff
    const cfgPath = path.join(tmpDir, '.mcp.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify(
        {
          mcpServers: {
            solo: { command: 'node', args: ['missing.js'] },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const toggled = (await host.commands.get('mcpFootprint.toggleLiveProbe')!()) as {
      mode: string;
    };
    assert.equal(toggled.mode, 'live');

    const opened = await host.commands.get('mcpFootprint.openConfigLocation')!({
      configPath: cfgPath,
      jsonPointer: '/mcpServers/solo',
    });
    assert.equal(opened, true);
    assert.ok(host.shownDocuments.some((d) => d.uri.fsPath === cfgPath));

    const toolDisabled = await host.commands.get('mcpFootprint.disableTool')!({
      serverName: 'solo',
      toolName: 'noisy_tool',
      configPath: cfgPath,
      jsonPointer: '/mcpServers/solo',
    });
    assert.equal(toolDisabled, true);

    const srvDisabled = await host.commands.get('mcpFootprint.disableServer')!({
      serverName: 'solo',
      configPath: cfgPath,
      jsonPointer: '/mcpServers/solo',
    });
    assert.equal(srvDisabled, true);

    const updated = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
      disabledMcpServers?: string[];
      mcpServers: { solo: { disabledTools?: string[] } };
    };
    assert.deepEqual(updated.mcpServers.solo.disabledTools, ['noisy_tool']);
    assert.deepEqual(updated.disabledMcpServers, ['solo']);

    const diffPreview = (await host.commands.get('mcpFootprint.previewPruningDiff')!()) as string;
    assert.equal(typeof diffPreview, 'string');

    extModule.deactivate();
    for (const sub of subscriptions) {
      sub.dispose();
    }
  } finally {
    restoreMock();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('bundled extension fixes TOML inline/dotted pruning, real smol-toml error lines, multi-project ~/.claude.json zombies, and staticSnapshotPath clearing', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-r2-'));
  const fakeHome = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  const origHome = process.env.HOME;
  process.env.HOME = fakeHome;

  const host = new MockVscodeHost();
  host.isTrusted = true;
  host.workspaceFolders = [{ uri: MockUri.file(wsDir), name: 'ws', index: 0 }];
  host.setConfig('mcpFootprint.includeGlobalConfigs', true);

  const restoreMock = installVscodeMock(host);
  try {
    await fs.mkdir(path.join(fakeHome, '.claude', 'projects', 'proj1'), { recursive: true });
    await fs.mkdir(path.join(wsDir, '.codex'), { recursive: true });

    const serverScript = path.join(tmpDir, 'mock-mcp.mjs');
    await fs.writeFile(serverScript, STDIO_FIXTURE_SCRIPT, 'utf8');

    // Session log calling shared_search on dotted_srv & inline_srv (so they stay active for tool pruning)
    // while shared-srv in ~/.claude.json has 0 calls (ZOMBIE_SERVER across both projects)
    const sessPath = path.join(fakeHome, '.claude', 'projects', 'proj1', 'sess.jsonl');
    await fs.writeFile(
      sessPath,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date().toISOString(),
          message: {
            content: [
              { type: 'tool_use', name: 'mcp__dotted_srv__shared_search' },
              { type: 'tool_use', name: 'mcp__inline_srv__shared_search' },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    // Multi-project ~/.claude.json with duplicate server name "shared-srv"
    const claudeJsonPath = path.join(fakeHome, '.claude.json');
    await fs.writeFile(
      claudeJsonPath,
      JSON.stringify(
        {
          projects: {
            '/Users/dev/app-one': {
              mcpServers: {
                'shared-srv': { command: process.execPath, args: [serverScript] },
              },
            },
            '/Users/dev/app-two': {
              mcpServers: {
                'shared-srv': { command: process.execPath, args: [serverScript] },
              },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    // Codex config.toml with BOTH an inline table and dotted keys under [mcp_servers]
    const codexTomlPath = path.join(wsDir, '.codex', 'config.toml');
    await fs.writeFile(
      codexTomlPath,
      [
        '[mcp_servers]',
        `dotted_srv.command = ${JSON.stringify(process.execPath)}`,
        `dotted_srv.args = [${JSON.stringify(serverScript)}]`,
        `inline_srv = { command = ${JSON.stringify(process.execPath)}, args = [${JSON.stringify(serverScript)}] }`,
        '',
      ].join('\n'),
      'utf8'
    );

    delete require.cache[BUNDLE_PATH];
    const extModule = require(BUNDLE_PATH) as BundledExtensionModule;
    const subscriptions: Array<{ dispose(): void }> = [];
    const api = extModule.activate({ subscriptions });
    await waitForCondition(() => api.getReport() !== null);

    // 1. Live probe detects bloated tools + multi-project ZOMBIE_SERVER
    const liveReport = (await host.commands.get('mcpFootprint.probeLive')!()) as {
      mode: string;
      diagnostics: Array<{ ruleId: string }>;
    };
    assert.equal(liveReport.mode, 'live');
    assert.ok(liveReport.diagnostics.some((d) => d.ruleId === 'ZOMBIE_SERVER'));

    // 2. Apply pruning diff -> must cleanly edit TOML inline+dotted AND both ~/.claude.json projects
    const applied = await host.commands.get('mcpFootprint.applyPruningDiff')!({ skipConfirm: true });
    assert.equal(applied, true);

    const updatedClaude = JSON.parse(await fs.readFile(claudeJsonPath, 'utf8')) as {
      projects: Record<string, { disabledMcpServers?: string[] }>;
    };
    assert.deepEqual(updatedClaude.projects['/Users/dev/app-one'].disabledMcpServers, ['shared-srv']);
    assert.deepEqual(updatedClaude.projects['/Users/dev/app-two'].disabledMcpServers, ['shared-srv']);

    // Re-probe after pruning -> 0 CONFIG_PARSE_ERRORs and applyPruningDiff is idempotent (false)
    const afterPrune = (await host.commands.get('mcpFootprint.probeLive')!()) as {
      diagnostics: Array<{ ruleId: string }>;
    };
    assert.equal(
      afterPrune.diagnostics.filter((d) => d.ruleId === 'CONFIG_PARSE_ERROR').length,
      0
    );
    const secondApply = await host.commands.get('mcpFootprint.applyPruningDiff')!({ skipConfirm: true });
    assert.equal(secondApply, false);

    // Also verify disabled_tools was written cleanly inside inline_srv & dotted_srv and test disableServer
    const codexTomlAfter = await fs.readFile(codexTomlPath, 'utf8');
    assert.ok(codexTomlAfter.includes('dotted_srv.disabled_tools'));
    assert.ok(!codexTomlAfter.includes('[mcp_servers.inline_srv]'));
    assert.ok(!codexTomlAfter.includes('[mcp_servers.dotted_srv]'));

    const disabledInline = await host.commands.get('mcpFootprint.disableServer')!({
      serverName: 'inline_srv',
      configPath: codexTomlPath,
      jsonPointer: '/mcp_servers/inline_srv',
    });
    assert.equal(disabledInline, true);
    const disabledDotted = await host.commands.get('mcpFootprint.disableServer')!({
      serverName: 'dotted_srv',
      configPath: codexTomlPath,
      jsonPointer: '/mcp_servers/dotted_srv',
    });
    assert.equal(disabledDotted, true);

    const afterDisableReprobe = (await host.commands.get('mcpFootprint.probeLive')!()) as {
      diagnostics: Array<{ ruleId: string }>;
      servers: Array<{ name: string; status: string }>;
    };
    assert.equal(
      afterDisableReprobe.diagnostics.filter((d) => d.ruleId === 'CONFIG_PARSE_ERROR').length,
      0
    );
    assert.equal(
      afterDisableReprobe.servers.find((s) => s.name === 'inline_srv')?.status,
      'disabled'
    );
    assert.equal(
      afterDisableReprobe.servers.find((s) => s.name === 'dotted_srv')?.status,
      'disabled'
    );

    // 3. Test real smol-toml CONFIG_PARSE_ERROR line resolution in DiagnosticCollection
    await fs.writeFile(
      codexTomlPath,
      [
        '[mcp_servers.broken]',
        'type = "stdio"',
        'args = ["a"]',
        'command = "node"',
        'broken_key = [1, 2, ',
      ].join('\n'),
      'utf8'
    );
    await api.refreshNow();
    const codexUri = MockUri.file(codexTomlPath);
    await waitForCondition(() => api.diagnosticsManager.getDiagnosticsForUri(codexUri).length > 0);
    const codexDiags = api.diagnosticsManager.getDiagnosticsForUri(codexUri) as Array<{
      code: string;
      range: { start: { line: number; character: number } };
    }>;
    const parseErrDiag = codexDiags.find((d) => d.code === 'CONFIG_PARSE_ERROR');
    assert.ok(parseErrDiag, 'Expected CONFIG_PARSE_ERROR diagnostic on malformed config.toml');
    assert.equal(parseErrDiag.range.start.line, 4);
    assert.ok(parseErrDiag.range.start.character >= 13);

    // 4. Test mcpFootprint.staticSnapshotPath clearing when latestReport is already non-null
    const snapPath = path.join(tmpDir, 'snap.json');
    await fs.writeFile(
      snapPath,
      JSON.stringify({ tools: [{ name: 'snap_tool', description: 'Static snapshot tool.' }] }),
      'utf8'
    );
    host.setConfig('mcpFootprint.staticSnapshotPath', snapPath);
    host.fireConfigChange('mcpFootprint');
    const snapReport = (await api.refreshNow()) as { mode: string };
    assert.equal(snapReport.mode, 'static');
    assert.equal(api.analyzer.getState().snapshotPath, snapPath);

    host.setConfig('mcpFootprint.staticSnapshotPath', '');
    host.fireConfigChange('mcpFootprint');
    assert.equal(api.analyzer.getState().snapshotPath, null);
    const clearedReport = (await api.refreshNow()) as { mode: string };
    assert.notEqual(clearedReport.mode, 'static');

    extModule.deactivate();
    for (const sub of subscriptions) {
      sub.dispose();
    }
  } finally {
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    restoreMock();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

import path from 'node:path';
import * as vscode from 'vscode';
import { AnalyzerService } from './analyzer-service.js';
import { FootprintCodeActionProvider, FootprintDiagnosticsManager } from './diagnostics.js';
import { registerCommands } from './export-commands.js';
import { StatusBarController } from './status-bar.js';
import { FootprintTreeDataProvider } from './tree-view.js';
import type { FootprintReport } from '../../dist/src/index.js';

const WATCH_GLOBS = [
  '**/{mcp.json,.mcp.json,claude_desktop_config.json,mcp_config.json}',
  '**/.cursor/mcp.json',
  '**/.vscode/{mcp,settings}.json',
  '**/.codex/config.{toml,json}',
];

const CONFIG_BASENAMES = new Set([
  'mcp.json',
  '.mcp.json',
  'claude_desktop_config.json',
  'mcp_config.json',
  '.claude.json',
  'settings.json',
  'config.toml',
  'config.json',
]);

function isRelevantConfigFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (!CONFIG_BASENAMES.has(base)) return false;
  if (base === 'settings.json') {
    const normalized = filePath.replace(/\\/g, '/').toLowerCase();
    return normalized.includes('/.vscode/') || normalized.includes('/code/user/');
  }
  if (base === 'config.toml' || base === 'config.json') {
    const normalized = filePath.replace(/\\/g, '/').toLowerCase();
    return normalized.includes('/.codex/');
  }
  return true;
}

export interface ActivatedExtensionApi {
  analyzer: AnalyzerService;
  statusBar: StatusBarController;
  treeProvider: FootprintTreeDataProvider;
  diagnosticsManager: FootprintDiagnosticsManager;
  getReport: () => FootprintReport | null;
  refreshNow: () => Promise<FootprintReport | null>;
}

let activeDebounceTimer: ReturnType<typeof setTimeout> | undefined;

export function activate(context: vscode.ExtensionContext): ActivatedExtensionApi {
  const analyzer = new AnalyzerService();
  const statusBar = new StatusBarController();
  const treeProvider = new FootprintTreeDataProvider();
  const diagnosticsManager = new FootprintDiagnosticsManager();
  const codeActionProvider = new FootprintCodeActionProvider(diagnosticsManager);

  const treeView = vscode.window.createTreeView('mcpFootprintTree', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  const scheduleRefresh = (delayMs = 350): void => {
    if (activeDebounceTimer) {
      clearTimeout(activeDebounceTimer);
    }
    activeDebounceTimer = setTimeout(() => {
      activeDebounceTimer = undefined;
      void analyzer.refresh();
    }, delayMs);
  };

  context.subscriptions.push(
    analyzer,
    statusBar,
    treeProvider,
    diagnosticsManager,
    treeView,
    analyzer.onDidUpdateReport((report) => {
      const state = analyzer.getState();
      statusBar.update(report, state);
      treeProvider.update(report, state.trusted);
      void diagnosticsManager.update(report);
    }),
    analyzer.onDidChangeState((state) => {
      statusBar.update(analyzer.getReport(), state);
    }),
    analyzer.onDidError((msg) => {
      void vscode.window.showErrorMessage(`MCP Footprint: ${msg}`);
    }),
    vscode.languages.registerCodeActionsProvider(
      [{ language: 'json' }, { language: 'jsonc' }, { language: 'toml' }],
      codeActionProvider,
      { providedCodeActionKinds: FootprintCodeActionProvider.providedCodeActionKinds }
    ),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void analyzer.onWorkspaceTrustGranted();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('mcpFootprint')) {
        analyzer.syncConfiguration();
        scheduleRefresh(150);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === 'file' && isRelevantConfigFile(doc.uri.fsPath)) {
        scheduleRefresh(250);
      }
    })
  );

  for (const glob of WATCH_GLOBS) {
    const watcher = vscode.workspace.createFileSystemWatcher(glob);
    context.subscriptions.push(
      watcher,
      watcher.onDidCreate(() => scheduleRefresh(350)),
      watcher.onDidChange(() => scheduleRefresh(350)),
      watcher.onDidDelete(() => scheduleRefresh(350))
    );
  }

  registerCommands(context, analyzer);

  // Non-blocking startup scan (safe dry-run unless Workspace Trust + live probeMode/autoProbeOnStartup)
  void analyzer.refresh();

  return {
    analyzer,
    statusBar,
    treeProvider,
    diagnosticsManager,
    getReport: () => analyzer.getReport(),
    refreshNow: () => analyzer.refresh(),
  };
}

export function deactivate(): void {
  if (activeDebounceTimer) {
    clearTimeout(activeDebounceTimer);
    activeDebounceTimer = undefined;
  }
}

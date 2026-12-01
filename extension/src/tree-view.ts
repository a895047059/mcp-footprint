import path from 'node:path';
import * as vscode from 'vscode';
import type {
  ClientType,
  DiagnosticItem,
  FootprintReport,
  ServerAnalysis,
  ToolAnalysis,
} from '../../dist/src/index.js';

export type FootprintTreeNode =
  | { kind: 'summary'; id: string; label: string; description: string; tooltip: string; iconId: string; iconColor?: string }
  | { kind: 'client'; id: string; client: ClientType; label: string; servers: ServerAnalysis[]; totalTokens: number }
  | { kind: 'server'; id: string; server: ServerAnalysis; diagnostics: DiagnosticItem[]; isZombie: boolean }
  | { kind: 'tool'; id: string; server: ServerAnalysis; tool: ToolAnalysis; diagnostics: DiagnosticItem[] }
  | { kind: 'diagnostic'; id: string; diagnostic: DiagnosticItem };

const CLIENT_LABELS: Record<ClientType, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  vscode: 'VS Code',
  'claude-desktop': 'Claude Desktop',
  windsurf: 'Windsurf',
  codex: 'OpenAI Codex',
  custom: 'Custom / Static',
};

function isRealFilePath(p: string): boolean {
  return Boolean(p) && !p.startsWith('<') && path.isAbsolute(p);
}

function makeServerKey(srv: Pick<ServerAnalysis, 'configPath' | 'jsonPointer' | 'name'>): string {
  return `${srv.configPath}#${srv.jsonPointer || srv.name}`;
}

export class FootprintTreeDataProvider
  implements vscode.TreeDataProvider<FootprintTreeNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<FootprintTreeNode | undefined | void>();
  public readonly onDidChangeTreeData = this.changeEmitter.event;

  private report: FootprintReport | null = null;
  private trusted = true;

  public update(report: FootprintReport | null, trusted: boolean): void {
    this.report = report;
    this.trusted = trusted;
    this.changeEmitter.fire();
  }

  public getTreeItem(element: FootprintTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case 'summary': {
        const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = 'summary';
        item.iconPath = new vscode.ThemeIcon(
          element.iconId,
          element.iconColor ? new vscode.ThemeColor(element.iconColor) : undefined
        );
        return item;
      }

      case 'client': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.Expanded
        );
        item.id = element.id;
        const activeCount = element.servers.filter(
          (s) => s.status === 'probed' || s.status === 'static' || s.status === 'skipped'
        ).length;
        item.description = `${element.totalTokens.toLocaleString('en-US')} tok · ${activeCount}/${element.servers.length} srv`;
        item.contextValue = 'mcpClient';
        item.iconPath = new vscode.ThemeIcon('folder-library');
        return item;
      }

      case 'server': {
        const srv = element.server;
        const hasChildren = srv.tools.length > 0 || element.diagnostics.length > 0;
        const item = new vscode.TreeItem(
          srv.name,
          hasChildren
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None
        );
        item.id = element.id;

        const badges: string[] = [];
        if (element.isZombie) badges.push('[ZOMBIE]');
        if (srv.status === 'disabled') badges.push('[DISABLED]');
        else if (srv.status === 'failed') badges.push('[FAILED]');
        else if (srv.status === 'skipped') badges.push('[DRY-RUN]');

        const tokText =
          srv.status === 'skipped'
            ? 'not probed'
            : `${srv.totalTokens.primary.toLocaleString('en-US')} tok (${srv.toolCount} tools)`;

        item.description = [tokText, ...badges].join(' ');
        item.tooltip = new vscode.MarkdownString(
          [
            `**${srv.name}** (\`${srv.client}\`)`,
            `- Status: \`${srv.status}\` · Transport: \`${srv.transport}\``,
            `- Tokens: **${srv.totalTokens.primary.toLocaleString('en-US')}** (\`cl100k\`: ${srv.totalTokens.cl100k}, \`o200k\`: ${srv.totalTokens.o200k})`,
            `- Config: \`${srv.configPath}\` (\`${srv.jsonPointer || '/'}\`)`,
            srv.error ? `- Error: ${srv.error}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        );

        const isPrunable =
          element.isZombie ||
          srv.status === 'probed' ||
          srv.status === 'static' ||
          srv.status === 'skipped';
        item.contextValue =
          srv.status === 'disabled'
            ? 'disabledServer'
            : isPrunable && element.isZombie
              ? 'prunableServer'
              : 'mcpServer';

        if (srv.status === 'disabled') {
          item.iconPath = new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('disabledForeground'));
        } else if (srv.status === 'failed') {
          item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
        } else if (element.isZombie) {
          item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
        } else if (srv.status === 'skipped') {
          item.iconPath = new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.blue'));
        } else {
          item.iconPath = new vscode.ThemeIcon('server-process', new vscode.ThemeColor('charts.green'));
        }

        if (isRealFilePath(srv.configPath)) {
          item.command = {
            command: 'mcpFootprint.openConfigLocation',
            title: 'Open Config Location',
            arguments: [{ configPath: srv.configPath, jsonPointer: srv.jsonPointer }],
          };
        }

        return item;
      }

      case 'tool': {
        const { tool, server, diagnostics } = element;
        const item = new vscode.TreeItem(tool.name, vscode.TreeItemCollapsibleState.None);
        item.id = element.id;

        const rules = new Set(diagnostics.map((d) => d.ruleId));
        const badges: string[] = [];
        if (rules.has('DUPLICATE_TOOL') || (tool.duplicateOf && tool.duplicateOf.length > 0)) {
          badges.push('[DUP]');
        }
        if (rules.has('DESC_BLOAT')) badges.push('[BLOAT]');
        if (rules.has('SCHEMA_COMPLEXITY')) badges.push('[COMPLEX]');
        if (rules.has('ZOMBIE_TOOL')) badges.push('[ZOMBIE]');
        if (tool.callCount !== null) badges.push(`calls=${tool.callCount}`);

        item.description = `${tool.tokens.primary.toLocaleString('en-US')} tok ${badges.join(' ')}`.trim();
        item.tooltip = new vscode.MarkdownString(
          [
            `**${tool.name}** on \`${server.name}\``,
            `- Total: **${tool.tokens.primary}** tok (desc: ${tool.tokens.description}, schema: ${tool.tokens.schema}, meta: ${tool.tokens.metadata})`,
            `- Complexity: depth=${tool.schemaDepth}, unions=${tool.unionCount}, props=${tool.propertyCount}`,
            tool.callCount !== null ? `- Observed Calls: ${tool.callCount}` : '- Observed Calls: n/a',
            tool.duplicateOf && tool.duplicateOf.length > 0
              ? `- Collides With: ${tool.duplicateOf.join(', ')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        );

        const isPrunable =
          rules.has('DUPLICATE_TOOL') ||
          rules.has('DESC_BLOAT') ||
          rules.has('SCHEMA_COMPLEXITY') ||
          rules.has('ZOMBIE_TOOL');
        item.contextValue = isPrunable ? 'prunableTool' : 'mcpTool';

        if (rules.has('DUPLICATE_TOOL') || rules.has('DESC_BLOAT')) {
          item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange'));
        } else if (rules.has('ZOMBIE_TOOL') || rules.has('SCHEMA_COMPLEXITY')) {
          item.iconPath = new vscode.ThemeIcon('info', new vscode.ThemeColor('charts.yellow'));
        } else {
          item.iconPath = new vscode.ThemeIcon('symbol-method');
        }

        if (isRealFilePath(server.configPath)) {
          item.command = {
            command: 'mcpFootprint.openConfigLocation',
            title: 'Open Server Config',
            arguments: [{ configPath: server.configPath, jsonPointer: server.jsonPointer }],
          };
        }

        return item;
      }

      case 'diagnostic': {
        const d = element.diagnostic;
        const item = new vscode.TreeItem(
          `[${d.ruleId}] ${d.message}`,
          vscode.TreeItemCollapsibleState.None
        );
        item.id = element.id;
        item.description = d.tokenImpact > 0 ? `~${d.tokenImpact} tok` : d.serverName;
        item.tooltip = d.suggestedFix ? `${d.message}\n\nFix: ${d.suggestedFix}` : d.message;
        item.contextValue = 'diagnostic';
        item.iconPath =
          d.severity === 'error'
            ? new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'))
            : d.severity === 'warning'
              ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'))
              : new vscode.ThemeIcon('info', new vscode.ThemeColor('charts.blue'));

        if (isRealFilePath(d.configPath)) {
          item.command = {
            command: 'mcpFootprint.openConfigLocation',
            title: 'Open Diagnostic Location',
            arguments: [
              {
                configPath: d.configPath,
                jsonPointer: d.jsonPointer,
                ruleId: d.ruleId,
                message: d.message,
              },
            ],
          };
        }
        return item;
      }
    }
  }

  public getChildren(element?: FootprintTreeNode): FootprintTreeNode[] {
    if (!this.report) {
      return [
        {
          kind: 'summary',
          id: 'summary:empty',
          label: 'Scanning MCP configs...',
          description: '',
          tooltip: 'Click Refresh to scan MCP configurations.',
          iconId: 'sync',
        },
      ];
    }

    const report = this.report;
    const { summary, usageStats } = report;

    if (!element) {
      const nodes: FootprintTreeNode[] = [];
      const dryRunDiscoveredCount = Math.max(0, summary.serverCount - summary.disabledServerCount);
      const modeDesc =
        report.mode === 'dry-run'
          ? `config-only (${dryRunDiscoveredCount} srv; click Probe Live)`
          : report.mode === 'static'
            ? `static (${summary.activeServerCount} srv)`
            : `live (${summary.activeServerCount} srv)`;

      nodes.push({
        kind: 'summary',
        id: 'summary:context-tax',
        label:
          report.mode === 'dry-run'
            ? `Mode: Config-Only (${dryRunDiscoveredCount} discovered)`
            : `Total Context Tax: ${summary.totalTokens.toLocaleString('en-US')} tok`,
        description:
          report.mode === 'dry-run'
            ? this.trusted
              ? 'Not probed'
              : 'Restricted Mode'
            : `${summary.estimatedTokensPer10Turns.toLocaleString('en-US')} / 10 turns · ${modeDesc}`,
        tooltip: `Tokenizer: ${report.tokenizer}\ncl100k: ${summary.totalTokensCl100k} | o200k: ${summary.totalTokensO200k}`,
        iconId: summary.budgetExceeded ? 'error' : 'pulse',
        iconColor: summary.budgetExceeded ? 'charts.red' : undefined,
      });

      nodes.push({
        kind: 'summary',
        id: 'summary:savings',
        label: `Potential Savings: ${summary.potentialSavingsTokens.toLocaleString('en-US')} tok`,
        description: `${summary.diagnosticCount} diagnostics · ${summary.duplicateToolCount} dup`,
        tooltip: `Zombie servers: ${summary.zombieServerCount}, Zombie tools: ${summary.zombieToolCount}`,
        iconId: summary.potentialSavingsTokens > 0 ? 'sparkle' : 'check',
        iconColor: summary.potentialSavingsTokens > 0 ? 'charts.yellow' : 'charts.green',
      });

      nodes.push({
        kind: 'summary',
        id: 'summary:logs',
        label: usageStats.logsDetected
          ? `Session Logs: ${usageStats.filesScanned} files`
          : 'Session Logs: Not detected',
        description: usageStats.logsDetected
          ? `${usageStats.totalCallsObserved} calls (${usageStats.lookbackDays}d)`
          : 'Zombie check skipped',
        tooltip: 'Numeric tool-call counts only. Zero prompt or secret retention.',
        iconId: 'history',
      });

      // Group servers by client
      const byClient = new Map<ClientType, ServerAnalysis[]>();
      for (const srv of report.servers) {
        const list = byClient.get(srv.client) ?? [];
        list.push(srv);
        byClient.set(srv.client, list);
      }

      const clientNodes: Array<Extract<FootprintTreeNode, { kind: 'client' }>> = [];
      for (const [client, servers] of byClient.entries()) {
        const totalTokens = servers.reduce((acc, s) => acc + s.totalTokens.primary, 0);
        clientNodes.push({
          kind: 'client',
          id: `client:${client}`,
          client,
          label: CLIENT_LABELS[client] ?? client,
          servers: [...servers].sort(
            (a, b) => b.totalTokens.primary - a.totalTokens.primary || a.name.localeCompare(b.name)
          ),
          totalTokens,
        });
      }

      clientNodes.sort(
        (a, b) => b.totalTokens - a.totalTokens || b.servers.length - a.servers.length || a.label.localeCompare(b.label)
      );
      nodes.push(...clientNodes);

      // Surface global/parse diagnostics whose config file produced 0 servers (e.g. CONFIG_PARSE_ERROR)
      const serverKeys = new Set(report.servers.map((s) => makeServerKey(s)));
      const orphanDiags = report.diagnostics.filter((d) => {
        if (d.ruleId === 'CONFIG_PARSE_ERROR') return true;
        const key = `${d.configPath}#${d.jsonPointer || d.serverName}`;
        return !serverKeys.has(key);
      });
      orphanDiags.forEach((d, idx) => {
        nodes.push({
          kind: 'diagnostic',
          id: `diag:root:${idx}:${d.ruleId}:${d.configPath}`,
          diagnostic: d,
        });
      });

      return nodes;
    }

    if (element.kind === 'client') {
      return element.servers.map((srv, idx) => {
        const srvKey = makeServerKey(srv);
        const srvDiags = report.diagnostics.filter(
          (d) => `${d.configPath}#${d.jsonPointer || d.serverName}` === srvKey
        );
        const isZombie = srvDiags.some((d) => d.ruleId === 'ZOMBIE_SERVER');
        return {
          kind: 'server',
          id: `server:${element.client}:${srvKey}:${idx}`,
          server: srv,
          diagnostics: srvDiags,
          isZombie,
        };
      });
    }

    if (element.kind === 'server') {
      const srv = element.server;
      const sortedTools = [...srv.tools].sort(
        (a, b) => b.tokens.primary - a.tokens.primary || a.name.localeCompare(b.name)
      );

      const toolNodes: FootprintTreeNode[] = sortedTools.map((tool, idx) => {
        const toolDiags = element.diagnostics.filter((d) => d.toolName === tool.name);
        return {
          kind: 'tool',
          id: `tool:${makeServerKey(srv)}:${tool.name}:${idx}`,
          server: srv,
          tool,
          diagnostics: toolDiags,
        };
      });

      const serverOnlyDiags: FootprintTreeNode[] = element.diagnostics
        .filter((d) => !d.toolName)
        .map((d, idx) => ({
          kind: 'diagnostic',
          id: `diag:srv:${makeServerKey(srv)}:${d.ruleId}:${idx}`,
          diagnostic: d,
        }));

      return [...toolNodes, ...serverOnlyDiags];
    }

    return [];
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}

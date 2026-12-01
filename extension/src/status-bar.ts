import * as vscode from 'vscode';
import { readExtensionSettings, type AnalyzerStateSnapshot } from './analyzer-service.js';
import type { FootprintReport } from '../../dist/src/index.js';

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      'mcp-footprint.status',
      vscode.StatusBarAlignment.Right,
      100
    );
    this.item.name = 'MCP Footprint';
    this.item.text = '$(pulse) MCP: Ready';
    this.item.command = 'mcpFootprint.refresh';
    this.item.show();
  }

  public update(report: FootprintReport | null, state: AnalyzerStateSnapshot): void {
    if (state.loading && !report) {
      this.item.text = '$(sync~spin) MCP: Scanning...';
      this.item.backgroundColor = undefined;
      this.item.command = 'mcpFootprint.refresh';
      this.item.tooltip = new vscode.MarkdownString('Scanning MCP configurations...');
      return;
    }

    if (!report) {
      this.item.text = '$(pulse) MCP: No report';
      this.item.backgroundColor = undefined;
      this.item.command = 'mcpFootprint.refresh';
      this.item.tooltip = new vscode.MarkdownString('Click to scan local MCP configurations.');
      return;
    }

    const settings = readExtensionSettings();
    const { summary } = report;
    const totalTok = summary.totalTokens;
    const hasErrorDiag = report.diagnostics.some((d) => d.severity === 'error');
    const isError = summary.budgetExceeded || (report.mode !== 'dry-run' && totalTok >= settings.errorThreshold);
    const isWarning =
      !isError &&
      (hasErrorDiag || (report.mode !== 'dry-run' && totalTok >= settings.warningThreshold));

    if (report.mode === 'dry-run') {
      const enabledCount = Math.max(0, summary.serverCount - summary.disabledServerCount);
      this.item.text = `$(pulse) MCP: ${enabledCount} srv (config-only)`;
      this.item.command = state.trusted ? 'mcpFootprint.probeLive' : 'mcpFootprint.refresh';
      this.item.backgroundColor = hasErrorDiag
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
    } else {
      const icon = isError ? '$(error)' : isWarning ? '$(warning)' : '$(pulse)';
      const modeTag = report.mode === 'static' ? ' [static]' : '';
      this.item.text = `${icon} MCP: ${totalTok.toLocaleString('en-US')} tok (${summary.activeServerCount} srv)${modeTag}`;
      this.item.command = 'mcpFootprint.refresh';
      this.item.backgroundColor = isError
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : isWarning
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined;
    }

    this.item.tooltip = this.buildTooltip(report, state);
  }

  private buildTooltip(report: FootprintReport, state: AnalyzerStateSnapshot): vscode.MarkdownString {
    const { summary } = report;
    const modeLabel =
      report.mode === 'dry-run'
        ? 'Config-only (not probed — click to probe live)'
        : report.mode === 'static'
          ? 'Static snapshot'
          : 'Live JSON-RPC probe';

    const lines: string[] = [
      `### MCP Footprint (${report.version})`,
      `- **Mode**: ${modeLabel}`,
      `- **Workspace Trust**: ${state.trusted ? 'Trusted' : 'Restricted (live probe disabled)'}`,
      `- **Tokenizer**: \`${report.tokenizer}\``,
      `- **Context Footprint**: **${summary.totalTokens.toLocaleString('en-US')}** tokens (${summary.estimatedTokensPer10Turns.toLocaleString('en-US')} / 10 turns)`,
      `  - \`cl100k_base\`: ${summary.totalTokensCl100k.toLocaleString('en-US')} | \`o200k_base\`: ${summary.totalTokensO200k.toLocaleString('en-US')}`,
      `- **Servers**: ${
        report.mode === 'dry-run'
          ? `${Math.max(0, summary.serverCount - summary.disabledServerCount)} discovered (${summary.disabledServerCount} disabled)`
          : `${summary.activeServerCount} active · ${summary.disabledServerCount} disabled · ${summary.failedServerCount} failed`
      }`,
      `- **Tools / Aux**: ${summary.totalTools} tools · ${summary.totalResources} resources · ${summary.totalPrompts} prompts`,
      `- **Potential Savings**: **${summary.potentialSavingsTokens.toLocaleString('en-US')}** tokens (${summary.duplicateToolCount} duplicates, ${summary.zombieServerCount} zombie srv, ${summary.zombieToolCount} zombie tools)`,
      `- **Privacy**: Zero telemetry · 0 network calls · Secrets redacted`,
      '',
      report.mode === 'dry-run'
        ? state.trusted
          ? '_Click status bar to run live JSON-RPC server probe._'
          : '_Restricted Mode: grant Workspace Trust to enable live probing._'
        : '_Click status bar to refresh MCP Footprint._',
    ];

    const md = new vscode.MarkdownString(lines.join('\n'));
    md.isTrusted = false;
    return md;
  }

  public dispose(): void {
    this.item.dispose();
  }
}

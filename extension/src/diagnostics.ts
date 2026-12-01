import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { resolveDiagnosticRange } from './range-mapper.js';
import type { DiagnosticItem, DiagnosticSeverity, FootprintReport } from '../../dist/src/index.js';

export function isRealFilesystemConfigPath(configPath: string): boolean {
  if (!configPath) return false;
  if (configPath === '<none>' || configPath === '<static>' || configPath === '<stdin>') {
    return false;
  }
  if (configPath.startsWith('<')) return false;
  return path.isAbsolute(configPath);
}

function mapSeverity(sev: DiagnosticSeverity): vscode.DiagnosticSeverity {
  switch (sev) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    default:
      return vscode.DiagnosticSeverity.Information;
  }
}

function inferFormat(filePath: string): 'json' | 'jsonc' | 'toml' {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.toml') return 'toml';
  if (ext === '.json') return 'json';
  return 'jsonc';
}

interface StoredDiagnosticEntry {
  diagnostic: vscode.Diagnostic;
  item: DiagnosticItem;
}

export class FootprintDiagnosticsManager implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly entriesByUri = new Map<string, StoredDiagnosticEntry[]>();

  constructor() {
    this.collection = vscode.languages.createDiagnosticCollection('mcp-footprint');
  }

  public async update(report: FootprintReport | null): Promise<void> {
    this.collection.clear();
    this.entriesByUri.clear();
    if (!report) return;

    const grouped = new Map<string, DiagnosticItem[]>();
    for (const d of report.diagnostics) {
      if (!isRealFilesystemConfigPath(d.configPath)) {
        continue;
      }
      const list = grouped.get(d.configPath) ?? [];
      list.push(d);
      grouped.set(d.configPath, list);
    }

    for (const [filePath, items] of grouped.entries()) {
      const uri = vscode.Uri.file(filePath);
      const text = await this.readDocumentOrFile(uri, filePath);
      const format = inferFormat(filePath);
      const vsDiagnostics: vscode.Diagnostic[] = [];
      const stored: StoredDiagnosticEntry[] = [];

      for (const item of items) {
        const coords =
          text !== undefined
            ? resolveDiagnosticRange(text, format, item)
            : { startLine: 0, startChar: 0, endLine: 0, endChar: 0 };

        const range = new vscode.Range(
          coords.startLine,
          coords.startChar,
          coords.endLine,
          coords.endChar
        );
        const message =
          item.tokenImpact > 0
            ? `${item.message} (~${item.tokenImpact.toLocaleString('en-US')} tokens)`
            : item.message;

        const vsDiag = new vscode.Diagnostic(range, message, mapSeverity(item.severity));
        vsDiag.source = 'mcp-footprint';
        vsDiag.code = item.ruleId;

        vsDiagnostics.push(vsDiag);
        stored.push({ diagnostic: vsDiag, item });
      }

      this.collection.set(uri, vsDiagnostics);
      this.entriesByUri.set(uri.toString(), stored);
    }
  }

  public findMatchingItem(uri: vscode.Uri, diag: vscode.Diagnostic): DiagnosticItem | undefined {
    const entries = this.entriesByUri.get(uri.toString());
    if (!entries) return undefined;
    const direct = entries.find((e) => e.diagnostic === diag);
    if (direct) return direct.item;
    return entries.find(
      (e) =>
        e.diagnostic.code === diag.code &&
        e.diagnostic.message === diag.message &&
        e.diagnostic.range.start.line === diag.range.start.line &&
        e.diagnostic.range.start.character === diag.range.start.character
    )?.item;
  }

  public getDiagnosticsForUri(uri: vscode.Uri): readonly vscode.Diagnostic[] {
    return this.collection.get(uri) ?? [];
  }

  private async readDocumentOrFile(uri: vscode.Uri, filePath: string): Promise<string | undefined> {
    const openDoc = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
    if (openDoc) {
      return openDoc.getText();
    }
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  public dispose(): void {
    this.collection.dispose();
    this.entriesByUri.clear();
  }
}

const TOOL_PRUNABLE_RULES = new Set([
  'ZOMBIE_TOOL',
  'DUPLICATE_TOOL',
  'DESC_BLOAT',
  'SCHEMA_COMPLEXITY',
]);

const ALL_PRUNABLE_RULES = new Set([
  'ZOMBIE_TOOL',
  'ZOMBIE_SERVER',
  'DUPLICATE_TOOL',
  'DESC_BLOAT',
  'SCHEMA_COMPLEXITY',
  'BUDGET_EXCEEDED',
]);

export class FootprintCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  constructor(private readonly diagnosticsManager: FootprintDiagnosticsManager) {}

  public provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    const seenKeys = new Set<string>();
    let addedBatchPrune = false;

    for (const diag of context.diagnostics) {
      if (diag.source !== 'mcp-footprint') continue;
      const item = this.diagnosticsManager.findMatchingItem(document.uri, diag);
      if (!item) continue;

      if (TOOL_PRUNABLE_RULES.has(item.ruleId) && item.toolName) {
        const key = `tool:${item.serverName}:${item.toolName}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const action = new vscode.CodeAction(
            `MCP Footprint: Disable tool "${item.toolName}" (~${item.tokenImpact} tok saved)`,
            vscode.CodeActionKind.QuickFix
          );
          action.diagnostics = [diag];
          action.isPreferred = item.ruleId === 'ZOMBIE_TOOL' || item.ruleId === 'DUPLICATE_TOOL';
          action.command = {
            command: 'mcpFootprint.disableTool',
            title: 'Disable MCP Tool',
            arguments: [
              {
                serverName: item.serverName,
                toolName: item.toolName,
                configPath: item.configPath,
                jsonPointer: item.jsonPointer,
              },
            ],
          };
          actions.push(action);
        }
      }

      if (item.ruleId === 'ZOMBIE_SERVER') {
        const key = `server:${item.serverName}:${item.configPath}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const action = new vscode.CodeAction(
            `MCP Footprint: Disable server "${item.serverName}" (~${item.tokenImpact} tok saved)`,
            vscode.CodeActionKind.QuickFix
          );
          action.diagnostics = [diag];
          action.isPreferred = true;
          action.command = {
            command: 'mcpFootprint.disableServer',
            title: 'Disable MCP Server',
            arguments: [
              {
                serverName: item.serverName,
                configPath: item.configPath,
                jsonPointer: item.jsonPointer,
              },
            ],
          };
          actions.push(action);
        }
      }

      if (!addedBatchPrune && ALL_PRUNABLE_RULES.has(item.ruleId)) {
        addedBatchPrune = true;
        const batchAction = new vscode.CodeAction(
          'MCP Footprint: Apply all recommended pruning fixes',
          vscode.CodeActionKind.QuickFix
        );
        batchAction.diagnostics = [diag];
        batchAction.command = {
          command: 'mcpFootprint.applyPruningDiff',
          title: 'Apply Recommended Pruning Diff',
        };
        actions.push(batchAction);
      }
    }

    return actions;
  }
}

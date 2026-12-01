import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import type { AnalyzerService } from './analyzer-service.js';
import {
  editOpsToVscodeRangeOps,
  planDisableServerEdits,
  planDisableToolEdits,
  planPruningDiffEdits,
  type ServerEditTarget,
  type TextEditOp,
} from './config-editor.js';
import { isRealFilesystemConfigPath } from './diagnostics.js';
import { resolveDiagnosticRange } from './range-mapper.js';
import type { FootprintTreeNode } from './tree-view.js';
import {
  formatJson,
  formatMarkdown,
  generatePruningDiff,
  generateSvgBadge,
  type FootprintReport,
  type ServerAnalysis,
} from '../../dist/src/index.js';

function inferConfigFormat(filePath: string): 'json' | 'jsonc' | 'toml' {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.toml') return 'toml';
  if (ext === '.json') return 'json';
  return 'jsonc';
}

async function readTextForConfig(filePath: string): Promise<string | undefined> {
  const uri = vscode.Uri.file(filePath);
  const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (openDoc) return openDoc.getText();
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function applyTextEditOpsViaVscode(ops: TextEditOp[]): Promise<boolean> {
  if (ops.length === 0) return false;

  const byFile = new Map<string, TextEditOp[]>();
  for (const op of ops) {
    const list = byFile.get(op.filePath) ?? [];
    list.push(op);
    byFile.set(op.filePath, list);
  }

  const workspaceEdit = new vscode.WorkspaceEdit();
  const targetUris: vscode.Uri[] = [];

  for (const [filePath, fileOps] of byFile.entries()) {
    const text = await readTextForConfig(filePath);
    if (text === undefined) continue;
    const uri = vscode.Uri.file(filePath);
    targetUris.push(uri);
    const rangeOps = editOpsToVscodeRangeOps(text, fileOps);
    for (const rop of rangeOps) {
      const range = new vscode.Range(rop.startLine, rop.startChar, rop.endLine, rop.endChar);
      workspaceEdit.replace(uri, range, rop.newText);
    }
  }

  const applied = await vscode.workspace.applyEdit(workspaceEdit);
  if (!applied) return false;

  // Save any dirty open documents so subsequent file-based discovery reflects edits immediately
  for (const uri of targetUris) {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (doc && doc.isDirty) {
      await doc.save();
    }
  }
  return true;
}

function resolveServerTargetFromReport(
  report: FootprintReport | null,
  rawArg: unknown
): { server?: ServerEditTarget; toolName?: string } {
  if (!rawArg || typeof rawArg !== 'object') return {};

  const obj = rawArg as Record<string, unknown>;
  // TreeView Server node
  if (obj.kind === 'server' && obj.server && typeof obj.server === 'object') {
    const srv = obj.server as ServerAnalysis;
    return {
      server: {
        name: srv.name,
        client: srv.client,
        configPath: srv.configPath,
        jsonPointer: srv.jsonPointer,
      },
    };
  }
  // TreeView Tool node
  if (obj.kind === 'tool' && obj.server && obj.tool) {
    const srv = obj.server as ServerAnalysis;
    const tool = obj.tool as { name: string };
    return {
      server: {
        name: srv.name,
        client: srv.client,
        configPath: srv.configPath,
        jsonPointer: srv.jsonPointer,
      },
      toolName: tool.name,
    };
  }

  // Command payload from CodeAction / programmatic call
  const serverName = typeof obj.serverName === 'string' ? obj.serverName : undefined;
  const toolName = typeof obj.toolName === 'string' ? obj.toolName : undefined;
  const configPath = typeof obj.configPath === 'string' ? obj.configPath : undefined;
  const jsonPointer = typeof obj.jsonPointer === 'string' ? obj.jsonPointer : '';

  if (serverName && configPath) {
    const matched = report?.servers.find(
      (s) =>
        s.name === serverName &&
        s.configPath === configPath &&
        (!jsonPointer || s.jsonPointer === jsonPointer)
    );
    return {
      server: {
        name: serverName,
        client: matched?.client ?? 'custom',
        configPath,
        jsonPointer: matched?.jsonPointer ?? jsonPointer,
      },
      toolName,
    };
  }

  return {};
}

async function exportContent(
  content: string,
  defaultFilename: string,
  language: string,
  filters: Record<string, string[]>,
  targetPath?: string
): Promise<string | undefined> {
  if (typeof targetPath === 'string' && targetPath.trim()) {
    await fs.writeFile(targetPath, content, 'utf8');
    return targetPath;
  }

  const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri
    ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, defaultFilename)
    : undefined;

  const saveUri = await vscode.window.showSaveDialog({
    defaultUri,
    filters,
    saveLabel: 'Save MCP Footprint Export',
  });

  if (saveUri) {
    await fs.writeFile(saveUri.fsPath, content, 'utf8');
    void vscode.window.showInformationMessage(`MCP Footprint: Exported to ${saveUri.fsPath}`);
    return saveUri.fsPath;
  }

  const doc = await vscode.workspace.openTextDocument({ content, language });
  await vscode.window.showTextDocument(doc, { preview: true });
  return undefined;
}

export function registerCommands(
  context: vscode.ExtensionContext,
  analyzer: AnalyzerService
): void {
  const ensureReport = async (): Promise<FootprintReport | null> => {
    return analyzer.getReport() ?? (await analyzer.refresh());
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('mcpFootprint.refresh', async () => {
      return analyzer.refresh();
    }),

    vscode.commands.registerCommand('mcpFootprint.probeLive', async () => {
      return analyzer.probeLive();
    }),

    vscode.commands.registerCommand('mcpFootprint.toggleLiveProbe', async () => {
      return analyzer.toggleLiveProbe();
    }),

    vscode.commands.registerCommand('mcpFootprint.inspectSnapshot', async (pathOrJson?: string) => {
      if (typeof pathOrJson === 'string' && pathOrJson.trim()) {
        return analyzer.inspectSnapshot(pathOrJson);
      }
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { 'JSON Snapshot': ['json'] },
        openLabel: 'Inspect MCP Snapshot',
      });
      if (!uris || uris.length === 0) return null;
      return analyzer.inspectSnapshot(uris[0].fsPath);
    }),

    vscode.commands.registerCommand(
      'mcpFootprint.applyPruningDiff',
      async (opts?: { skipConfirm?: boolean }) => {
        const report = await ensureReport();
        if (!report) return false;

        const diff = generatePruningDiff(report);
        const totalTargets =
          diff.serversToDisable.length + Object.keys(diff.toolsToDisableByServer).length;
        if (totalTargets === 0) {
          void vscode.window.showInformationMessage(
            'MCP Footprint: No pruning changes recommended for the current report.'
          );
          return false;
        }

        const fileMap = new Map<string, { text: string; format: 'json' | 'jsonc' | 'toml' }>();
        const candidatePaths = new Set<string>([
          ...diff.serversToDisable.map((s) => s.configPath),
          ...Object.values(diff.toolsToDisableByServer).map((t) => t.configPath),
        ]);

        for (const p of candidatePaths) {
          if (!isRealFilesystemConfigPath(p)) continue;
          const text = await readTextForConfig(p);
          if (text !== undefined) {
            fileMap.set(p, { text, format: inferConfigFormat(p) });
          }
        }

        const edits = planPruningDiffEdits(fileMap, report, diff);
        if (edits.length === 0) {
          void vscode.window.showWarningMessage(
            'MCP Footprint: Could not map pruning targets to editable config files on disk.'
          );
          return false;
        }

        if (!opts?.skipConfirm) {
          const confirm = await vscode.window.showInformationMessage(
            `Apply MCP Footprint pruning across ${fileMap.size} config file(s) to save ~${diff.estimatedTokensSaved.toLocaleString('en-US')} tokens?`,
            { modal: true },
            'Apply Pruning'
          );
          if (confirm !== 'Apply Pruning') {
            return false;
          }
        }

        const applied = await applyTextEditOpsViaVscode(edits);
        if (applied) {
          void vscode.window.showInformationMessage(
            `MCP Footprint: Applied pruning (~${diff.estimatedTokensSaved.toLocaleString('en-US')} tokens saved).`
          );
          await analyzer.refresh();
        }
        return applied;
      }
    ),

    vscode.commands.registerCommand('mcpFootprint.previewPruningDiff', async () => {
      const report = await ensureReport();
      if (!report) return undefined;
      const diff = generatePruningDiff(report);
      const doc = await vscode.workspace.openTextDocument({
        content: diff.unifiedDiff,
        language: 'diff',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
      return diff.unifiedDiff;
    }),

    vscode.commands.registerCommand('mcpFootprint.copyPruningDiff', async () => {
      const report = await ensureReport();
      if (!report) return undefined;
      const diff = generatePruningDiff(report);
      await vscode.env.clipboard.writeText(diff.unifiedDiff);
      void vscode.window.showInformationMessage(
        `MCP Footprint: Copied pruning diff (~${diff.estimatedTokensSaved.toLocaleString('en-US')} tokens savings) to clipboard.`
      );
      return diff.unifiedDiff;
    }),

    vscode.commands.registerCommand('mcpFootprint.disableTool', async (arg?: unknown) => {
      const report = await ensureReport();
      const { server, toolName } = resolveServerTargetFromReport(report, arg);
      if (!server || !toolName || !isRealFilesystemConfigPath(server.configPath)) {
        void vscode.window.showWarningMessage(
          'MCP Footprint: Select a specific MCP tool backed by a local config file to disable it.'
        );
        return false;
      }

      const text = await readTextForConfig(server.configPath);
      if (text === undefined) return false;
      const format = inferConfigFormat(server.configPath);
      const edits = planDisableToolEdits(text, format, server, [toolName]);
      if (edits.length === 0) return false;

      const applied = await applyTextEditOpsViaVscode(edits);
      if (applied) {
        void vscode.window.showInformationMessage(
          `MCP Footprint: Disabled tool "${toolName}" on "${server.name}".`
        );
        await analyzer.refresh();
      }
      return applied;
    }),

    vscode.commands.registerCommand('mcpFootprint.disableServer', async (arg?: unknown) => {
      const report = await ensureReport();
      const { server } = resolveServerTargetFromReport(report, arg);
      if (!server || !isRealFilesystemConfigPath(server.configPath)) {
        void vscode.window.showWarningMessage(
          'MCP Footprint: Select a server backed by a local config file to disable it.'
        );
        return false;
      }

      const text = await readTextForConfig(server.configPath);
      if (text === undefined) return false;
      const format = inferConfigFormat(server.configPath);
      const edits = planDisableServerEdits(text, format, server);
      if (edits.length === 0) return false;

      const applied = await applyTextEditOpsViaVscode(edits);
      if (applied) {
        void vscode.window.showInformationMessage(
          `MCP Footprint: Disabled server "${server.name}".`
        );
        await analyzer.refresh();
      }
      return applied;
    }),

    vscode.commands.registerCommand('mcpFootprint.openConfigLocation', async (arg?: unknown) => {
      let configPath: string | undefined;
      let jsonPointer = '';
      let ruleId: string | undefined;
      let message = '';

      if (arg && typeof arg === 'object') {
        const obj = arg as Record<string, unknown>;
        if (obj.kind === 'server' && obj.server) {
          const srv = obj.server as ServerAnalysis;
          configPath = srv.configPath;
          jsonPointer = srv.jsonPointer;
        } else if (obj.kind === 'diagnostic' && obj.diagnostic) {
          const d = obj.diagnostic as { configPath: string; jsonPointer: string; ruleId: string; message: string };
          configPath = d.configPath;
          jsonPointer = d.jsonPointer;
          ruleId = d.ruleId;
          message = d.message;
        } else if (typeof obj.configPath === 'string') {
          configPath = obj.configPath;
          jsonPointer = typeof obj.jsonPointer === 'string' ? obj.jsonPointer : '';
          ruleId = typeof obj.ruleId === 'string' ? obj.ruleId : undefined;
          message = typeof obj.message === 'string' ? obj.message : '';
        }
      }

      if (!configPath || !isRealFilesystemConfigPath(configPath)) {
        return false;
      }

      const uri = vscode.Uri.file(configPath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const coords = resolveDiagnosticRange(doc.getText(), inferConfigFormat(configPath), {
        ruleId: (ruleId as FootprintReport['diagnostics'][number]['ruleId']) ?? 'BUDGET_EXCEEDED',
        message,
        jsonPointer,
      });
      const range = new vscode.Range(
        coords.startLine,
        coords.startChar,
        coords.endLine,
        coords.endChar
      );
      await vscode.window.showTextDocument(doc, { selection: range, preview: false });
      return true;
    }),

    vscode.commands.registerCommand('mcpFootprint.exportMarkdown', async (targetPath?: string) => {
      const report = await ensureReport();
      if (!report) return undefined;
      const md = formatMarkdown(report);
      await exportContent(md, 'mcp-footprint-report.md', 'markdown', { Markdown: ['md'] }, targetPath);
      return md;
    }),

    vscode.commands.registerCommand('mcpFootprint.exportJson', async (targetPath?: string) => {
      const report = await ensureReport();
      if (!report) return undefined;
      const json = formatJson(report);
      await exportContent(json, 'mcp-footprint-report.json', 'json', { JSON: ['json'] }, targetPath);
      return json;
    }),

    vscode.commands.registerCommand('mcpFootprint.exportSvgBadge', async (targetPath?: string) => {
      const report = await ensureReport();
      if (!report) return undefined;
      const svg = generateSvgBadge(report);
      await exportContent(svg, 'mcp-footprint.svg', 'xml', { SVG: ['svg'] }, targetPath);
      return svg;
    })
  );
}

export type { FootprintTreeNode };

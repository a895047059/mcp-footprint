import path from 'node:path';
import * as vscode from 'vscode';
import {
  analyzeFootprint,
  inspectStaticSnapshot,
  type FootprintReport,
  type TokenizerName,
} from '../../dist/src/index.js';

export interface ExtensionSettings {
  probeMode: 'config-only' | 'live';
  autoProbeOnStartup: boolean;
  tokenizer: TokenizerName;
  warningThreshold: number;
  errorThreshold: number;
  maxTokensBudget: number;
  includeGlobalConfigs: boolean;
  probeTimeoutMs: number;
  lookbackDays: number;
  staticSnapshotPath: string;
}

export interface RefreshOptions {
  forceMode?: 'dry-run' | 'live' | 'static';
  snapshotPath?: string;
}

export interface AnalyzerStateSnapshot {
  loading: boolean;
  trusted: boolean;
  liveProbeEnabled: boolean;
  snapshotPath: string | null;
}

export function readExtensionSettings(): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration('mcpFootprint');
  const probeModeRaw = cfg.get<string>('probeMode', 'config-only');
  const probeMode: 'config-only' | 'live' = probeModeRaw === 'live' ? 'live' : 'config-only';
  const tokenizerRaw = cfg.get<string>('tokenizer', 'cl100k_base');
  const tokenizer: TokenizerName = tokenizerRaw === 'o200k_base' ? 'o200k_base' : 'cl100k_base';

  return {
    probeMode,
    autoProbeOnStartup: cfg.get<boolean>('autoProbeOnStartup', false),
    tokenizer,
    warningThreshold: Math.max(0, cfg.get<number>('warningThreshold', 10000)),
    errorThreshold: Math.max(0, cfg.get<number>('errorThreshold', 20000)),
    maxTokensBudget: Math.max(0, cfg.get<number>('maxTokensBudget', 0)),
    includeGlobalConfigs: cfg.get<boolean>('includeGlobalConfigs', true),
    probeTimeoutMs: Math.max(500, cfg.get<number>('probeTimeoutMs', 8000)),
    lookbackDays: Math.max(1, cfg.get<number>('lookbackDays', 30)),
    staticSnapshotPath: (cfg.get<string>('staticSnapshotPath', '') ?? '').trim(),
  };
}

export class AnalyzerService implements vscode.Disposable {
  private readonly reportEmitter = new vscode.EventEmitter<FootprintReport>();
  private readonly stateEmitter = new vscode.EventEmitter<AnalyzerStateSnapshot>();
  private readonly errorEmitter = new vscode.EventEmitter<string>();

  public readonly onDidUpdateReport = this.reportEmitter.event;
  public readonly onDidChangeState = this.stateEmitter.event;
  public readonly onDidError = this.errorEmitter.event;

  private latestReport: FootprintReport | null = null;
  private liveProbeEnabled = false;
  private activeSnapshotPath: string | null = null;
  private activeSnapshotFromSetting = false;
  private lastConfiguredSnapshotPath = '';
  private refreshChain: Promise<FootprintReport | null> = Promise.resolve(null);
  private loading = false;
  private disposed = false;

  constructor() {
    const initial = readExtensionSettings();
    this.liveProbeEnabled =
      vscode.workspace.isTrusted && (initial.probeMode === 'live' || initial.autoProbeOnStartup);
    this.lastConfiguredSnapshotPath = initial.staticSnapshotPath;
    this.activeSnapshotPath = initial.staticSnapshotPath || null;
    this.activeSnapshotFromSetting = Boolean(initial.staticSnapshotPath);
  }

  public getReport(): FootprintReport | null {
    return this.latestReport;
  }

  public getState(): AnalyzerStateSnapshot {
    return {
      loading: this.loading,
      trusted: vscode.workspace.isTrusted,
      liveProbeEnabled: this.liveProbeEnabled && vscode.workspace.isTrusted,
      snapshotPath: this.activeSnapshotPath,
    };
  }

  public syncConfiguration(): void {
    const settings = readExtensionSettings();
    this.liveProbeEnabled =
      vscode.workspace.isTrusted && (settings.probeMode === 'live' || settings.autoProbeOnStartup);
    if (settings.staticSnapshotPath) {
      this.activeSnapshotPath = settings.staticSnapshotPath;
      this.activeSnapshotFromSetting = true;
    } else if (
      this.activeSnapshotFromSetting ||
      (Boolean(this.lastConfiguredSnapshotPath) && !settings.staticSnapshotPath)
    ) {
      this.activeSnapshotPath = null;
      this.activeSnapshotFromSetting = false;
    }
    this.lastConfiguredSnapshotPath = settings.staticSnapshotPath;
    this.stateEmitter.fire(this.getState());
  }

  public async onWorkspaceTrustGranted(): Promise<FootprintReport | null> {
    const settings = readExtensionSettings();
    this.liveProbeEnabled = settings.probeMode === 'live' || settings.autoProbeOnStartup;
    this.stateEmitter.fire(this.getState());
    if (this.liveProbeEnabled) {
      return this.refresh({ forceMode: 'live' });
    }
    return this.refresh();
  }

  public async refresh(options: RefreshOptions = {}): Promise<FootprintReport | null> {
    if (this.disposed) return null;

    const run = this.refreshChain
      .catch(() => null)
      .then(() => {
        if (this.disposed) return null;
        return this.executeRefresh(options);
      });
    this.refreshChain = run;
    return run;
  }

  public async probeLive(): Promise<FootprintReport | null> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(
        'MCP Footprint: Live server probing is disabled in Restricted Mode. Grant Workspace Trust to probe MCP servers.'
      );
      return this.refresh({ forceMode: 'dry-run' });
    }
    this.activeSnapshotPath = null;
    this.activeSnapshotFromSetting = false;
    this.liveProbeEnabled = true;
    return this.refresh({ forceMode: 'live' });
  }

  public async toggleLiveProbe(): Promise<FootprintReport | null> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(
        'MCP Footprint: Live probing requires a trusted workspace. Staying in safe config-only mode.'
      );
      this.liveProbeEnabled = false;
      this.stateEmitter.fire(this.getState());
      return this.refresh({ forceMode: 'dry-run' });
    }
    this.liveProbeEnabled = !this.liveProbeEnabled;
    this.activeSnapshotPath = null;
    this.activeSnapshotFromSetting = false;
    this.stateEmitter.fire(this.getState());
    return this.refresh({ forceMode: this.liveProbeEnabled ? 'live' : 'dry-run' });
  }

  public async inspectSnapshot(pathOrJson?: string): Promise<FootprintReport | null> {
    if (pathOrJson !== undefined) {
      const trimmed = pathOrJson.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        this.activeSnapshotPath = trimmed || null;
        this.activeSnapshotFromSetting = false;
      }
      return this.refresh({ forceMode: 'static', snapshotPath: trimmed });
    }
    if (this.activeSnapshotPath) {
      return this.refresh({ forceMode: 'static', snapshotPath: this.activeSnapshotPath });
    }
    return null;
  }

  private resolveWorkspaceCwd(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder ? folder.uri.fsPath : process.cwd();
  }

  private resolveSnapshotTarget(rawPath: string, cwd: string): string {
    const trimmed = rawPath.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return trimmed;
    }
    return path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
  }

  private async executeRefresh(options: RefreshOptions): Promise<FootprintReport | null> {
    const settings = readExtensionSettings();
    const cwd = this.resolveWorkspaceCwd();
    const maxTokens = settings.maxTokensBudget > 0 ? settings.maxTokensBudget : undefined;
    const trusted = vscode.workspace.isTrusted;

    this.loading = true;
    this.stateEmitter.fire(this.getState());

    try {
      let report: FootprintReport;
      const snapshotCandidate = options.snapshotPath ?? this.activeSnapshotPath ?? settings.staticSnapshotPath;

      if (
        options.forceMode === 'static' ||
        (!options.forceMode && Boolean(snapshotCandidate))
      ) {
        const resolvedTarget = this.resolveSnapshotTarget(snapshotCandidate, cwd);
        const isInlineJson = resolvedTarget.startsWith('{') || resolvedTarget.startsWith('[');
        report = await inspectStaticSnapshot(resolvedTarget, {
          tokenizer: settings.tokenizer,
          maxTokens,
          days: settings.lookbackDays,
          includeSessionLogs: settings.includeGlobalConfigs,
          sourcePath: isInlineJson ? '<static>' : resolvedTarget,
        });
      } else {
        const wantLive =
          options.forceMode === 'live'
            ? true
            : options.forceMode === 'dry-run'
              ? false
              : this.liveProbeEnabled || settings.probeMode === 'live';

        // Strict Workspace Trust gate: never spawn child processes in untrusted workspaces
        const noProbe = !trusted || !wantLive;
        report = await analyzeFootprint({
          cwd,
          tokenizer: settings.tokenizer,
          maxTokens,
          timeoutMs: settings.probeTimeoutMs,
          days: settings.lookbackDays,
          includeGlobal: settings.includeGlobalConfigs,
          noProbe,
        });
      }

      if (!this.disposed) {
        this.latestReport = report;
        this.reportEmitter.fire(report);
      }
      return report;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!this.disposed) {
        this.errorEmitter.fire(msg);
      }
      return null;
    } finally {
      this.loading = false;
      if (!this.disposed) {
        this.stateEmitter.fire(this.getState());
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.reportEmitter.dispose();
    this.stateEmitter.dispose();
    this.errorEmitter.dispose();
  }
}

export type TokenizerName = 'cl100k_base' | 'o200k_base';

export type ClientType =
  | 'claude-code'
  | 'cursor'
  | 'vscode'
  | 'claude-desktop'
  | 'windsurf'
  | 'codex'
  | 'custom';

export type TransportType = 'stdio' | 'http' | 'sse' | 'static';

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export type DiagnosticRuleId =
  | 'DESC_BLOAT'
  | 'SCHEMA_COMPLEXITY'
  | 'DUPLICATE_TOOL'
  | 'ZOMBIE_SERVER'
  | 'ZOMBIE_TOOL'
  | 'BUDGET_EXCEEDED'
  | 'CONFIG_PARSE_ERROR'
  | 'PROBE_TIMEOUT'
  | 'PROBE_FAILED'
  | 'AUTH_REQUIRED'
  | 'ENV_VAR_UNRESOLVED';

export interface DiagnosticItem {
  severity: DiagnosticSeverity;
  ruleId: DiagnosticRuleId;
  message: string;
  serverName: string;
  toolName?: string;
  tokenImpact: number;
  configPath: string;
  jsonPointer: string;
  keyPath: string;
  suggestedFix?: string;
  collidingServers?: string[];
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface ResourceDefinition {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface ResourceTemplateDefinition {
  uriTemplate: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface PromptArgumentDefinition {
  name: string;
  description?: string;
  required?: boolean;
}

export interface PromptDefinition {
  name: string;
  description?: string;
  arguments?: PromptArgumentDefinition[];
}

export interface DiscoveredConfigFile {
  path: string;
  client: ClientType;
  scope: 'user' | 'project' | 'custom';
  format: 'json' | 'jsonc' | 'toml';
  exists: boolean;
  serverCount: number;
  parseError?: string;
}

export interface DiscoveredServer {
  name: string;
  client: ClientType;
  scope: 'user' | 'project' | 'custom';
  sourceLabel: string;
  configPath: string;
  format: 'json' | 'jsonc' | 'toml';
  jsonPointer: string;
  keyPath: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  explicitTransport?: 'stdio' | 'http' | 'sse';
  enabled: boolean;
  disabledReason?: string;
  command?: string;
  sanitizedArgs?: string[];
  sanitizedUrl?: string;
  envKeys: string[];
  headerKeys: string[];
  bearerTokenEnvVar?: string;
  unexpandedVars: string[];
  enabledTools?: string[];
  disabledTools?: string[];
  startupTimeoutSec?: number;
  cwd?: string;
  projectPath?: string;
}

export interface DiscoveredConfigResult {
  configs: DiscoveredConfigFile[];
  servers: DiscoveredServer[];
  diagnostics: DiagnosticItem[];
}

export interface DiscoverOptions {
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  configPaths?: string[];
  includeGlobal?: boolean;
  includeClaudeProjects?: boolean;
}

export interface ToolTokenBreakdown {
  cl100k: number;
  o200k: number;
  primary: number;
  description: number;
  schema: number;
  metadata: number;
}

export interface ToolAnalysis {
  name: string;
  title?: string;
  descriptionChars: number;
  schemaBytes: number;
  tokens: ToolTokenBreakdown;
  schemaDepth: number;
  unionCount: number;
  propertyCount: number;
  callCount: number | null;
  duplicateOf?: string[];
}

export interface ServerAnalysis {
  name: string;
  client: ClientType;
  sourceLabel: string;
  configPath: string;
  format: 'json' | 'jsonc' | 'toml' | 'static';
  jsonPointer: string;
  keyPath: string;
  transport: TransportType;
  status: 'probed' | 'disabled' | 'failed' | 'static' | 'skipped';
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  toolCount: number;
  resourceCount: number;
  resourceTemplateCount: number;
  promptCount: number;
  instructionsTokens: number;
  resourcesTokens: number;
  promptsTokens: number;
  totalTokens: {
    cl100k: number;
    o200k: number;
    primary: number;
  };
  callCount: number | null;
  stdoutPollutionCount?: number;
  tools: ToolAnalysis[];
  error?: string;
  unexpandedVars?: string[];
}

export interface SessionUsageStats {
  logsDetected: boolean;
  zombieCheckSkipped: boolean;
  filesScanned: number;
  lookbackDays: number;
  totalCallsObserved: number;
}

export interface FootprintSummary {
  configFileCount: number;
  serverCount: number;
  activeServerCount: number;
  disabledServerCount: number;
  failedServerCount: number;
  totalTools: number;
  totalResources: number;
  totalPrompts: number;
  totalTokens: number;
  totalTokensCl100k: number;
  totalTokensO200k: number;
  estimatedTokensPer10Turns: number;
  potentialSavingsTokens: number;
  duplicateToolCount: number;
  zombieServerCount: number;
  zombieToolCount: number;
  diagnosticCount: number;
  maxTokensBudget?: number;
  budgetExceeded: boolean;
}

export interface FootprintReport {
  version: string;
  tokenizer: TokenizerName;
  mode: 'live' | 'static' | 'dry-run';
  generatedAt: string;
  summary: FootprintSummary;
  usageStats: SessionUsageStats;
  configs: DiscoveredConfigFile[];
  servers: ServerAnalysis[];
  diagnostics: DiagnosticItem[];
  privacy: {
    telemetry: false;
    networkCallsToThirdParties: 0;
    secretsRetained: false;
    promptsRetained: false;
  };
}

export interface AnalyzeOptions extends DiscoverOptions {
  tokenizer?: TokenizerName;
  timeoutMs?: number;
  days?: number;
  maxTokens?: number;
  noProbe?: boolean;
  sessionLogDirs?: {
    claudeProjectsDir?: string;
    codexSessionsDir?: string;
    claudeConfigPath?: string;
  };
}

export interface StaticServerSnapshot {
  name?: string;
  client?: ClientType;
  configPath?: string;
  jsonPointer?: string;
  keyPath?: string;
  instructions?: string;
  tools?: ToolDefinition[];
  resources?: ResourceDefinition[];
  resourceTemplates?: ResourceTemplateDefinition[];
  prompts?: PromptDefinition[];
}

export type StaticSnapshotInput =
  | string
  | { tools: ToolDefinition[]; resources?: ResourceDefinition[]; resourceTemplates?: ResourceTemplateDefinition[]; prompts?: PromptDefinition[]; instructions?: string }
  | { jsonrpc?: string; id?: unknown; result: { tools: ToolDefinition[]; resources?: ResourceDefinition[]; resourceTemplates?: ResourceTemplateDefinition[]; prompts?: PromptDefinition[]; instructions?: string } }
  | { servers: Record<string, StaticServerSnapshot> }
  | { snapshots: StaticServerSnapshot[] };

export interface StaticOptions {
  tokenizer?: TokenizerName;
  maxTokens?: number;
  days?: number;
  homeDir?: string;
  includeSessionLogs?: boolean;
  sessionLogDirs?: AnalyzeOptions['sessionLogDirs'];
  sourcePath?: string;
}

export interface PruneOptions {
  includeBloated?: boolean;
  includeDuplicates?: boolean;
  descriptionTokenThreshold?: number;
}

export interface PruningDiff {
  serversToDisable: Array<{
    name: string;
    client: ClientType;
    configPath: string;
    reason: string;
    tokensSaved: number;
  }>;
  toolsToDisableByServer: Record<
    string,
    {
      serverName: string;
      client: ClientType;
      configPath: string;
      tools: string[];
      tokensSaved: number;
    }
  >;
  estimatedTokensSaved: number;
  unifiedDiff: string;
  patchConfigByPath: Record<string, unknown>;
}

export interface BadgeOptions {
  label?: string;
}

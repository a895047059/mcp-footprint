import fs from 'node:fs/promises';
import { discoverConfigsWithRuntime, makeServerInstanceKey } from './discovery.js';
import {
  evaluateDiagnostics,
  findRedundantDuplicateToolKeys,
  inspectSchemaComplexity,
} from './diagnostics.js';
import { probeServer } from './probe.js';
import {
  lookupServerCallCount,
  lookupToolCallCount,
  scanSessionToolUsage,
  type SessionCallIndex,
} from './session-logs.js';
import { countServerAuxiliaryTokens, countToolTokens } from './tokenizer.js';
import type {
  AnalyzeOptions,
  ClientType,
  DiagnosticItem,
  FootprintReport,
  PromptDefinition,
  ResourceDefinition,
  ResourceTemplateDefinition,
  ServerAnalysis,
  StaticOptions,
  StaticServerSnapshot,
  StaticSnapshotInput,
  TokenizerName,
  ToolAnalysis,
  ToolDefinition,
} from './types.js';

export const PACKAGE_VERSION = '0.1.3';

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function buildToolAnalyses(
  tools: ToolDefinition[],
  serverName: string,
  tokenizer: TokenizerName,
  sessionIndex: SessionCallIndex
): ToolAnalysis[] {
  return tools.filter(isPlainObject).map((tool) => {
    const name = typeof tool.name === 'string' && tool.name ? tool.name : 'unnamed_tool';
    const description = typeof tool.description === 'string' ? tool.description : '';
    const inputSchema = isPlainObject(tool.inputSchema) ? tool.inputSchema : {};
    const { breakdown, schemaBytes } = countToolTokens(
      { ...tool, name, description, inputSchema },
      tokenizer
    );
    const complexity = inspectSchemaComplexity(inputSchema);
    const callCount = lookupToolCallCount(sessionIndex, serverName, name);

    return {
      name,
      title: typeof tool.title === 'string' ? tool.title : undefined,
      descriptionChars: description.length,
      schemaBytes,
      tokens: breakdown,
      schemaDepth: complexity.maxDepth,
      unionCount: complexity.unionCount,
      propertyCount: complexity.propertyCount,
      callCount,
    };
  });
}

function computePotentialSavings(diagnostics: DiagnosticItem[], servers: ServerAnalysis[]): number {
  const seenTools = new Set<string>();
  const redundantDupKeys = findRedundantDuplicateToolKeys(servers, diagnostics);
  let savings = 0;

  // First count zombie servers completely
  const zombieServers = new Set<string>();
  for (const d of diagnostics) {
    if (d.ruleId === 'ZOMBIE_SERVER') {
      const key = makeServerInstanceKey({
        configPath: d.configPath,
        jsonPointer: d.jsonPointer,
        name: d.serverName,
      });
      if (!zombieServers.has(key)) {
        zombieServers.add(key);
        savings += d.tokenImpact;
      }
    }
  }

  // Then count zombie tools & redundant duplicates (retaining 1 canonical copy per duplicate group)
  for (const d of diagnostics) {
    if (d.ruleId === 'ZOMBIE_TOOL' || d.ruleId === 'DUPLICATE_TOOL') {
      const srvKey = makeServerInstanceKey({
        configPath: d.configPath,
        jsonPointer: d.jsonPointer,
        name: d.serverName,
      });
      if (zombieServers.has(srvKey)) continue;
      const toolKey = `${srvKey}::${d.toolName ?? ''}`;
      if (d.ruleId === 'DUPLICATE_TOOL' && !redundantDupKeys.has(toolKey)) {
        continue;
      }
      if (!seenTools.has(toolKey)) {
        seenTools.add(toolKey);
        savings += d.tokenImpact;
      }
    }
  }

  // Never exceed total primary tokens
  const totalTokens = servers.reduce((acc, s) => acc + s.totalTokens.primary, 0);
  return Math.min(savings, totalTokens);
}

function finalizeReport(params: {
  mode: 'live' | 'static' | 'dry-run';
  tokenizer: TokenizerName;
  configs: FootprintReport['configs'];
  servers: ServerAnalysis[];
  initialDiagnostics: DiagnosticItem[];
  sessionIndex: SessionCallIndex;
  maxTokens?: number;
}): FootprintReport {
  const activeServers = params.servers.filter(
    (s) => s.status === 'probed' || s.status === 'static'
  );
  const disabledServers = params.servers.filter((s) => s.status === 'disabled');
  const failedServers = params.servers.filter((s) => s.status === 'failed');

  const totalTokensCl100k = params.servers.reduce((sum, s) => sum + s.totalTokens.cl100k, 0);
  const totalTokensO200k = params.servers.reduce((sum, s) => sum + s.totalTokens.o200k, 0);
  const totalTokens = params.tokenizer === 'o200k_base' ? totalTokensO200k : totalTokensCl100k;

  const evalResult = evaluateDiagnostics({
    initialDiagnostics: params.initialDiagnostics,
    servers: params.servers,
    usageStats: params.sessionIndex.stats,
    totalTokens,
    maxTokens: params.maxTokens,
  });

  const potentialSavingsTokens = computePotentialSavings(evalResult.diagnostics, params.servers);

  return {
    version: PACKAGE_VERSION,
    tokenizer: params.tokenizer,
    mode: params.mode,
    generatedAt: new Date().toISOString(),
    summary: {
      configFileCount: params.configs.length,
      serverCount: params.servers.length,
      activeServerCount: activeServers.length,
      disabledServerCount: disabledServers.length,
      failedServerCount: failedServers.length,
      totalTools: params.servers.reduce((sum, s) => sum + s.toolCount, 0),
      totalResources: params.servers.reduce((sum, s) => sum + s.resourceCount, 0),
      totalPrompts: params.servers.reduce((sum, s) => sum + s.promptCount, 0),
      totalTokens,
      totalTokensCl100k,
      totalTokensO200k,
      estimatedTokensPer10Turns: totalTokens * 10,
      potentialSavingsTokens,
      duplicateToolCount: evalResult.duplicateToolCount,
      zombieServerCount: evalResult.zombieServerCount,
      zombieToolCount: evalResult.zombieToolCount,
      diagnosticCount: evalResult.diagnostics.length,
      maxTokensBudget: params.maxTokens,
      budgetExceeded: evalResult.budgetExceeded,
    },
    usageStats: params.sessionIndex.stats,
    configs: params.configs,
    servers: params.servers,
    diagnostics: evalResult.diagnostics,
    privacy: {
      telemetry: false,
      networkCallsToThirdParties: 0,
      secretsRetained: false,
      promptsRetained: false,
    },
  };
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function normalizeStaticInput(
  rawInput: unknown,
  sourcePath: string
): Array<{
  name: string;
  client: ClientType;
  configPath: string;
  jsonPointer: string;
  keyPath: string;
  instructions?: string;
  tools: ToolDefinition[];
  resources: ResourceDefinition[];
  resourceTemplates: ResourceTemplateDefinition[];
  prompts: PromptDefinition[];
}> {
  if (!isPlainObject(rawInput)) {
    throw new Error('Static snapshot must be a JSON object.');
  }

  // Case A: JSON-RPC envelope { result: { tools: [...] } }
  if (isPlainObject(rawInput.result) && Array.isArray(rawInput.result.tools)) {
    const r = rawInput.result;
    return [
      {
        name: typeof r.serverName === 'string' ? r.serverName : 'static-server',
        client: 'custom',
        configPath: sourcePath,
        jsonPointer: '/result/tools',
        keyPath: 'result.tools',
        instructions: typeof r.instructions === 'string' ? r.instructions : undefined,
        tools: (r.tools as unknown[]).filter(isPlainObject) as unknown as ToolDefinition[],
        resources: Array.isArray(r.resources)
          ? (r.resources.filter(isPlainObject) as unknown as ResourceDefinition[])
          : [],
        resourceTemplates: Array.isArray(r.resourceTemplates)
          ? (r.resourceTemplates.filter(isPlainObject) as unknown as ResourceTemplateDefinition[])
          : [],
        prompts: Array.isArray(r.prompts)
          ? (r.prompts.filter(isPlainObject) as unknown as PromptDefinition[])
          : [],
      },
    ];
  }

  // Case B: Raw tools/list { tools: [...] }
  if (Array.isArray(rawInput.tools)) {
    return [
      {
        name: typeof rawInput.name === 'string' ? rawInput.name : 'static-server',
        client: 'custom',
        configPath: sourcePath,
        jsonPointer: '/tools',
        keyPath: 'tools',
        instructions: typeof rawInput.instructions === 'string' ? rawInput.instructions : undefined,
        tools: rawInput.tools.filter(isPlainObject) as unknown as ToolDefinition[],
        resources: Array.isArray(rawInput.resources)
          ? (rawInput.resources.filter(isPlainObject) as unknown as ResourceDefinition[])
          : [],
        resourceTemplates: Array.isArray(rawInput.resourceTemplates)
          ? (rawInput.resourceTemplates.filter(isPlainObject) as unknown as ResourceTemplateDefinition[])
          : [],
        prompts: Array.isArray(rawInput.prompts)
          ? (rawInput.prompts.filter(isPlainObject) as unknown as PromptDefinition[])
          : [],
      },
    ];
  }

  // Case C: Multi-server map { servers: { name: { tools: [...] } } }
  if (isPlainObject(rawInput.servers)) {
    const out: ReturnType<typeof normalizeStaticInput> = [];
    for (const [name, srvRaw] of Object.entries(rawInput.servers)) {
      if (!isPlainObject(srvRaw)) continue;
      const srv = srvRaw as StaticServerSnapshot;
      const escaped = name.replace(/~/g, '~0').replace(/\//g, '~1');
      out.push({
        name,
        client: srv.client ?? 'custom',
        configPath: srv.configPath ?? sourcePath,
        jsonPointer: srv.jsonPointer ?? `/servers/${escaped}`,
        keyPath: srv.keyPath ?? `servers.${name}`,
        instructions: typeof srv.instructions === 'string' ? srv.instructions : undefined,
        tools: Array.isArray(srv.tools) ? srv.tools.filter(isPlainObject) : [],
        resources: Array.isArray(srv.resources) ? srv.resources.filter(isPlainObject) : [],
        resourceTemplates: Array.isArray(srv.resourceTemplates)
          ? srv.resourceTemplates.filter(isPlainObject)
          : [],
        prompts: Array.isArray(srv.prompts) ? srv.prompts.filter(isPlainObject) : [],
      });
    }
    return out;
  }

  // Case D: Snapshots array { snapshots: [...] }
  if (Array.isArray(rawInput.snapshots)) {
    return rawInput.snapshots.map((item, idx) => {
      const srv = isPlainObject(item) ? (item as StaticServerSnapshot) : {};
      const name = typeof srv.name === 'string' && srv.name ? srv.name : `snapshot-${idx + 1}`;
      return {
        name,
        client: srv.client ?? 'custom',
        configPath: srv.configPath ?? sourcePath,
        jsonPointer: srv.jsonPointer ?? `/snapshots/${idx}`,
        keyPath: srv.keyPath ?? `snapshots.${idx}`,
        instructions: typeof srv.instructions === 'string' ? srv.instructions : undefined,
        tools: Array.isArray(srv.tools) ? srv.tools.filter(isPlainObject) : [],
        resources: Array.isArray(srv.resources) ? srv.resources.filter(isPlainObject) : [],
        resourceTemplates: Array.isArray(srv.resourceTemplates)
          ? srv.resourceTemplates.filter(isPlainObject)
          : [],
        prompts: Array.isArray(srv.prompts) ? srv.prompts.filter(isPlainObject) : [],
      };
    });
  }

  throw new Error(
    'Unrecognized static snapshot format. Expected { tools: [...] }, { result: { tools: [...] } }, { servers: {...} }, or { snapshots: [...] }.'
  );
}

export async function inspectStaticSnapshot(
  snapshotOrPath: StaticSnapshotInput,
  options: StaticOptions = {}
): Promise<FootprintReport> {
  const tokenizer: TokenizerName = options.tokenizer ?? 'cl100k_base';
  let parsed: unknown;
  let sourcePath = options.sourcePath ?? '<static>';

  if (typeof snapshotOrPath === 'string') {
    const trimmed = snapshotOrPath.trim();
    if (trimmed === '-') {
      sourcePath = '<stdin>';
      const raw = await readStdinText();
      parsed = JSON.parse(raw);
    } else if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      parsed = JSON.parse(trimmed);
    } else {
      sourcePath = snapshotOrPath;
      const raw = await fs.readFile(snapshotOrPath, 'utf8');
      parsed = JSON.parse(raw);
    }
  } else {
    parsed = snapshotOrPath;
  }

  const normalizedServers = normalizeStaticInput(parsed, sourcePath);
  const sessionIndex = await scanSessionToolUsage({
    enabled: options.includeSessionLogs === true || Boolean(options.sessionLogDirs),
    homeDir: options.homeDir,
    days: options.days,
    claudeProjectsDir: options.sessionLogDirs?.claudeProjectsDir,
    codexSessionsDir: options.sessionLogDirs?.codexSessionsDir,
    claudeConfigPath: options.sessionLogDirs?.claudeConfigPath,
  });

  const servers: ServerAnalysis[] = normalizedServers.map((srv) => {
    const tools = buildToolAnalyses(srv.tools, srv.name, tokenizer, sessionIndex);
    const aux = countServerAuxiliaryTokens(
      {
        instructions: srv.instructions,
        resources: srv.resources,
        resourceTemplates: srv.resourceTemplates,
        prompts: srv.prompts,
      },
      tokenizer
    );

    const cl100kTotal = tools.reduce((s, t) => s + t.tokens.cl100k, 0) + aux.totalCl100k;
    const o200kTotal = tools.reduce((s, t) => s + t.tokens.o200k, 0) + aux.totalO200k;
    const primaryTotal = tokenizer === 'o200k_base' ? o200kTotal : cl100kTotal;
    const serverCalls = lookupServerCallCount(
      sessionIndex,
      srv.name,
      tools.map((t) => t.callCount)
    );

    return {
      name: srv.name,
      client: srv.client,
      sourceLabel: 'static',
      configPath: srv.configPath,
      format: 'static',
      jsonPointer: srv.jsonPointer,
      keyPath: srv.keyPath,
      transport: 'static',
      status: 'static',
      toolCount: tools.length,
      resourceCount: srv.resources.length,
      resourceTemplateCount: srv.resourceTemplates.length,
      promptCount: srv.prompts.length,
      instructionsTokens: aux.instructionsTokens,
      resourcesTokens: aux.resourcesTokens,
      promptsTokens: aux.promptsTokens,
      totalTokens: {
        cl100k: cl100kTotal,
        o200k: o200kTotal,
        primary: primaryTotal,
      },
      callCount: serverCalls,
      tools,
    };
  });

  return finalizeReport({
    mode: 'static',
    tokenizer,
    configs: [
      {
        path: sourcePath,
        client: 'custom',
        scope: 'custom',
        format: 'json',
        exists: true,
        serverCount: servers.length,
      },
    ],
    servers,
    initialDiagnostics: [],
    sessionIndex,
    maxTokens: options.maxTokens,
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;

  async function next(): Promise<void> {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await worker(items[current]);
    }
  }

  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => next());
  await Promise.all(runners);
  return results;
}

export async function analyzeFootprint(options: AnalyzeOptions = {}): Promise<FootprintReport> {
  const tokenizer: TokenizerName = options.tokenizer ?? 'cl100k_base';
  const discovery = await discoverConfigsWithRuntime(options);
  const { result: discovered, runtimeByKey } = discovery;

  const sessionIndex = await scanSessionToolUsage({
    enabled: options.includeGlobal !== false || Boolean(options.sessionLogDirs),
    homeDir: options.homeDir,
    days: options.days,
    claudeProjectsDir: options.sessionLogDirs?.claudeProjectsDir,
    codexSessionsDir: options.sessionLogDirs?.codexSessionsDir,
    claudeConfigPath: options.sessionLogDirs?.claudeConfigPath,
  });

  const initialDiagnostics: DiagnosticItem[] = [...discovered.diagnostics];

  const servers = await mapWithConcurrency(discovered.servers, 4, async (srv): Promise<ServerAnalysis> => {
    if (!srv.enabled) {
      return {
        name: srv.name,
        client: srv.client,
        sourceLabel: srv.sourceLabel,
        configPath: srv.configPath,
        format: srv.format,
        jsonPointer: srv.jsonPointer,
        keyPath: srv.keyPath,
        transport: srv.transport === 'unknown' ? 'stdio' : srv.transport,
        status: 'disabled',
        toolCount: 0,
        resourceCount: 0,
        resourceTemplateCount: 0,
        promptCount: 0,
        instructionsTokens: 0,
        resourcesTokens: 0,
        promptsTokens: 0,
        totalTokens: { cl100k: 0, o200k: 0, primary: 0 },
        callCount: lookupServerCallCount(sessionIndex, srv.name, []),
        tools: [],
        error: srv.disabledReason,
        unexpandedVars: srv.unexpandedVars.length > 0 ? srv.unexpandedVars : undefined,
      };
    }

    if (options.noProbe) {
      if (srv.unexpandedVars.length > 0) {
        initialDiagnostics.push({
          severity: 'info',
          ruleId: 'ENV_VAR_UNRESOLVED',
          message: `Server "${srv.name}" references unresolved placeholder(s): ${srv.unexpandedVars.join(', ')}.`,
          serverName: srv.name,
          tokenImpact: 0,
          configPath: srv.configPath,
          jsonPointer: srv.jsonPointer,
          keyPath: srv.keyPath,
        });
      }
      return {
        name: srv.name,
        client: srv.client,
        sourceLabel: srv.sourceLabel,
        configPath: srv.configPath,
        format: srv.format,
        jsonPointer: srv.jsonPointer,
        keyPath: srv.keyPath,
        transport: srv.transport === 'unknown' ? 'stdio' : srv.transport,
        status: 'skipped',
        toolCount: 0,
        resourceCount: 0,
        resourceTemplateCount: 0,
        promptCount: 0,
        instructionsTokens: 0,
        resourcesTokens: 0,
        promptsTokens: 0,
        totalTokens: { cl100k: 0, o200k: 0, primary: 0 },
        callCount: lookupServerCallCount(sessionIndex, srv.name, []),
        tools: [],
        unexpandedVars: srv.unexpandedVars.length > 0 ? srv.unexpandedVars : undefined,
      };
    }

    const key = makeServerInstanceKey(srv);
    const runtimeSpec = runtimeByKey.get(key);
    if (!runtimeSpec) {
      return {
        name: srv.name,
        client: srv.client,
        sourceLabel: srv.sourceLabel,
        configPath: srv.configPath,
        format: srv.format,
        jsonPointer: srv.jsonPointer,
        keyPath: srv.keyPath,
        transport: srv.transport === 'unknown' ? 'stdio' : srv.transport,
        status: 'failed',
        toolCount: 0,
        resourceCount: 0,
        resourceTemplateCount: 0,
        promptCount: 0,
        instructionsTokens: 0,
        resourcesTokens: 0,
        promptsTokens: 0,
        totalTokens: { cl100k: 0, o200k: 0, primary: 0 },
        callCount: lookupServerCallCount(sessionIndex, srv.name, []),
        tools: [],
        error: 'Internal runtime configuration missing',
      };
    }

    const probe = await probeServer(runtimeSpec, {
      timeoutMs: options.timeoutMs,
      env: options.env,
      clientVersion: PACKAGE_VERSION,
    });

    if (!probe.ok) {
      const ruleId = probe.errorCode ?? 'PROBE_FAILED';
      initialDiagnostics.push({
        severity: ruleId === 'ENV_VAR_UNRESOLVED' || ruleId === 'AUTH_REQUIRED' ? 'warning' : 'error',
        ruleId,
        message: `Failed to probe "${srv.name}": ${probe.error ?? 'Unknown error'}`,
        serverName: srv.name,
        tokenImpact: 0,
        configPath: srv.configPath,
        jsonPointer: srv.jsonPointer,
        keyPath: srv.keyPath,
        suggestedFix:
          ruleId === 'AUTH_REQUIRED'
            ? `Export required auth env var(s) before live probing "${srv.name}".`
            : ruleId === 'ENV_VAR_UNRESOLVED'
              ? `Provide ${probe.unresolvedVars?.join(', ') ?? 'missing env vars'} or run with --no-probe.`
              : `Check command/URL and timeout (--timeout) for "${srv.name}".`,
      });

      return {
        name: srv.name,
        client: srv.client,
        sourceLabel: srv.sourceLabel,
        configPath: srv.configPath,
        format: srv.format,
        jsonPointer: srv.jsonPointer,
        keyPath: srv.keyPath,
        transport: probe.transport,
        status: 'failed',
        toolCount: 0,
        resourceCount: 0,
        resourceTemplateCount: 0,
        promptCount: 0,
        instructionsTokens: 0,
        resourcesTokens: 0,
        promptsTokens: 0,
        totalTokens: { cl100k: 0, o200k: 0, primary: 0 },
        callCount: lookupServerCallCount(sessionIndex, srv.name, []),
        stdoutPollutionCount: probe.stdoutPollutionCount || undefined,
        tools: [],
        error: probe.error,
        unexpandedVars: srv.unexpandedVars.length > 0 ? srv.unexpandedVars : undefined,
      };
    }

    const tools = buildToolAnalyses(probe.tools, srv.name, tokenizer, sessionIndex);
    const aux = countServerAuxiliaryTokens(
      {
        instructions: probe.instructions,
        resources: probe.resources,
        resourceTemplates: probe.resourceTemplates,
        prompts: probe.prompts,
      },
      tokenizer
    );

    const cl100kTotal = tools.reduce((s, t) => s + t.tokens.cl100k, 0) + aux.totalCl100k;
    const o200kTotal = tools.reduce((s, t) => s + t.tokens.o200k, 0) + aux.totalO200k;
    const primaryTotal = tokenizer === 'o200k_base' ? o200kTotal : cl100kTotal;
    const serverCalls = lookupServerCallCount(
      sessionIndex,
      srv.name,
      tools.map((t) => t.callCount)
    );

    return {
      name: srv.name,
      client: srv.client,
      sourceLabel: srv.sourceLabel,
      configPath: srv.configPath,
      format: srv.format,
      jsonPointer: srv.jsonPointer,
      keyPath: srv.keyPath,
      transport: probe.transport,
      status: 'probed',
      protocolVersion: probe.protocolVersion,
      serverInfo: probe.serverInfo,
      toolCount: tools.length,
      resourceCount: probe.resources.length,
      resourceTemplateCount: probe.resourceTemplates.length,
      promptCount: probe.prompts.length,
      instructionsTokens: aux.instructionsTokens,
      resourcesTokens: aux.resourcesTokens,
      promptsTokens: aux.promptsTokens,
      totalTokens: {
        cl100k: cl100kTotal,
        o200k: o200kTotal,
        primary: primaryTotal,
      },
      callCount: serverCalls,
      stdoutPollutionCount: probe.stdoutPollutionCount || undefined,
      tools,
      unexpandedVars: srv.unexpandedVars.length > 0 ? srv.unexpandedVars : undefined,
    };
  });

  return finalizeReport({
    mode: options.noProbe ? 'dry-run' : 'live',
    tokenizer,
    configs: discovered.configs,
    servers,
    initialDiagnostics,
    sessionIndex,
    maxTokens: options.maxTokens,
  });
}

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import {
  buildJsonPointer,
  findUnexpandedPlaceholders,
  sanitizeArgs,
  sanitizeUrl,
} from './redaction.js';
import type {
  ClientType,
  DiagnosticItem,
  DiscoveredConfigFile,
  DiscoveredConfigResult,
  DiscoveredServer,
  DiscoverOptions,
} from './types.js';

export interface RuntimeProbeSpec {
  key: string;
  serverName: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  explicitTransport?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  envVarsAllowlist?: string[];
  url?: string;
  headers?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  bearerTokenEnvVar?: string;
  enabledTools?: string[];
  disabledTools?: string[];
  startupTimeoutSec?: number;
}

interface CandidateFile {
  path: string;
  client: ClientType;
  scope: 'user' | 'project' | 'custom';
  format: 'json' | 'jsonc' | 'toml';
  sourceLabel: string;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function toStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val.map((v) => String(v));
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!isPlainObject(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

function inferExplicitTransport(entry: Record<string, unknown>): 'stdio' | 'http' | 'sse' | undefined {
  const raw = typeof entry.type === 'string'
    ? entry.type.toLowerCase().trim()
    : typeof entry.transport === 'string'
      ? entry.transport.toLowerCase().trim()
      : undefined;

  if (!raw) return undefined;
  if (raw === 'stdio') return 'stdio';
  if (raw === 'sse') return 'sse';
  if (raw === 'http' || raw === 'streamable-http' || raw === 'streamablehttp') return 'http';
  return undefined;
}

function inferClientFromPath(filePath: string): ClientType {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (normalized.endsWith('/.claude.json') || normalized.endsWith('/.mcp.json')) return 'claude-code';
  if (normalized.includes('/cursor/')) return 'cursor';
  if (normalized.includes('/.cursor/')) return 'cursor';
  if (normalized.includes('/code/') || normalized.includes('/.vscode/')) return 'vscode';
  if (normalized.includes('claude_desktop_config.json')) return 'claude-desktop';
  if (normalized.includes('windsurf')) return 'windsurf';
  if (normalized.includes('.codex/')) return 'codex';
  return 'custom';
}

function buildCandidateFiles(options: DiscoverOptions): CandidateFile[] {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const includeGlobal = options.includeGlobal !== false;

  const candidates: CandidateFile[] = [];

  if (options.configPaths && options.configPaths.length > 0) {
    for (const raw of options.configPaths) {
      for (const piece of raw.split(',')) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        const resolved = path.resolve(cwd, trimmed);
        const ext = path.extname(resolved).toLowerCase();
        const format: 'json' | 'jsonc' | 'toml' =
          ext === '.toml' ? 'toml' : ext === '.jsonc' ? 'jsonc' : 'jsonc';
        candidates.push({
          path: resolved,
          client: inferClientFromPath(resolved),
          scope: 'custom',
          format,
          sourceLabel: `custom:${path.basename(resolved)}`,
        });
      }
    }
    return deduplicateCandidates(candidates);
  }

  if (includeGlobal) {
    const appData =
      platform === 'win32'
        ? env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
        : platform === 'darwin'
          ? path.join(homeDir, 'Library', 'Application Support')
          : env.XDG_CONFIG_HOME || path.join(homeDir, '.config');

    const userProfile = platform === 'win32' ? env.USERPROFILE || homeDir : homeDir;

    // 1. Claude Code
    candidates.push({
      path: path.join(homeDir, '.claude.json'),
      client: 'claude-code',
      scope: 'user',
      format: 'json',
      sourceLabel: 'claude-code:user',
    });

    // 2. Cursor
    candidates.push({
      path: path.join(homeDir, '.cursor', 'mcp.json'),
      client: 'cursor',
      scope: 'user',
      format: 'jsonc',
      sourceLabel: 'cursor:user',
    });
    candidates.push({
      path: path.join(appData, 'Cursor', 'mcp.json'),
      client: 'cursor',
      scope: 'user',
      format: 'jsonc',
      sourceLabel: 'cursor:app-data',
    });

    // 3. VS Code
    candidates.push({
      path: path.join(appData, 'Code', 'User', 'mcp.json'),
      client: 'vscode',
      scope: 'user',
      format: 'jsonc',
      sourceLabel: 'vscode:user-mcp',
    });
    candidates.push({
      path: path.join(appData, 'Code', 'User', 'settings.json'),
      client: 'vscode',
      scope: 'user',
      format: 'jsonc',
      sourceLabel: 'vscode:user-settings',
    });

    // 4. Claude Desktop
    candidates.push({
      path: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      client: 'claude-desktop',
      scope: 'user',
      format: 'json',
      sourceLabel: 'claude-desktop:user',
    });

    // 5. Windsurf
    candidates.push({
      path: path.join(userProfile, '.codeium', 'windsurf', 'mcp_config.json'),
      client: 'windsurf',
      scope: 'user',
      format: 'jsonc',
      sourceLabel: 'windsurf:user',
    });

    // 6. Codex
    candidates.push({
      path: path.join(homeDir, '.codex', 'config.toml'),
      client: 'codex',
      scope: 'user',
      format: 'toml',
      sourceLabel: 'codex:user-toml',
    });
    candidates.push({
      path: path.join(homeDir, '.codex', 'config.json'),
      client: 'codex',
      scope: 'user',
      format: 'json',
      sourceLabel: 'codex:user-json',
    });
  }

  // Workspace configs
  candidates.push(
    {
      path: path.join(cwd, '.mcp.json'),
      client: 'claude-code',
      scope: 'project',
      format: 'json',
      sourceLabel: 'claude-code:workspace',
    },
    {
      path: path.join(cwd, '.cursor', 'mcp.json'),
      client: 'cursor',
      scope: 'project',
      format: 'jsonc',
      sourceLabel: 'cursor:workspace',
    },
    {
      path: path.join(cwd, '.vscode', 'mcp.json'),
      client: 'vscode',
      scope: 'project',
      format: 'jsonc',
      sourceLabel: 'vscode:workspace-mcp',
    },
    {
      path: path.join(cwd, '.vscode', 'settings.json'),
      client: 'vscode',
      scope: 'project',
      format: 'jsonc',
      sourceLabel: 'vscode:workspace-settings',
    },
    {
      path: path.join(cwd, '.windsurf', 'mcp_config.json'),
      client: 'windsurf',
      scope: 'project',
      format: 'jsonc',
      sourceLabel: 'windsurf:workspace',
    },
    {
      path: path.join(cwd, '.codex', 'config.toml'),
      client: 'codex',
      scope: 'project',
      format: 'toml',
      sourceLabel: 'codex:workspace-toml',
    },
    {
      path: path.join(cwd, '.codex', 'config.json'),
      client: 'codex',
      scope: 'project',
      format: 'json',
      sourceLabel: 'codex:workspace-json',
    }
  );

  return deduplicateCandidates(candidates);
}

function deduplicateCandidates(candidates: CandidateFile[]): CandidateFile[] {
  const seen = new Set<string>();
  const out: CandidateFile[] = [];
  for (const c of candidates) {
    const resolved = path.resolve(c.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push({ ...c, path: resolved });
  }
  return out;
}

export function makeServerInstanceKey(server: Pick<DiscoveredServer, 'configPath' | 'jsonPointer' | 'name'>): string {
  return `${server.configPath}#${server.jsonPointer || server.name}`;
}

function extractServerEntry(params: {
  serverName: string;
  entry: Record<string, unknown>;
  candidate: CandidateFile;
  pointerSegments: string[];
  keyPath: string;
  env: NodeJS.ProcessEnv;
  disabledSet?: Set<string>;
  projectPath?: string;
}): { server: DiscoveredServer; runtime: RuntimeProbeSpec } {
  const { serverName, entry, candidate, pointerSegments, keyPath, env, disabledSet, projectPath } = params;

  const command = typeof entry.command === 'string' ? entry.command : undefined;
  const rawArgs = toStringArray(entry.args);
  const rawUrl =
    typeof entry.url === 'string'
      ? entry.url
      : typeof entry.serverUrl === 'string'
        ? entry.serverUrl
        : undefined;

  const explicitTransport = inferExplicitTransport(entry);
  let transport: 'stdio' | 'http' | 'sse' | 'unknown' = explicitTransport ?? 'unknown';
  if (transport === 'unknown') {
    if (command) transport = 'stdio';
    else if (rawUrl) {
      transport = /\/sse(?:[/?#]|$)/i.test(rawUrl) ? 'sse' : 'http';
    }
  }

  const rawEnv = toStringRecord(entry.env);
  const rawHeaders = toStringRecord(entry.headers);
  const rawHttpHeaders = toStringRecord(entry.http_headers);
  const rawEnvHttpHeaders = toStringRecord(entry.env_http_headers);
  const mergedHeaders: Record<string, string> | undefined =
    rawHeaders || rawHttpHeaders ? { ...(rawHeaders ?? {}), ...(rawHttpHeaders ?? {}) } : undefined;

  const envVarsAllowlist = toStringArray(entry.env_vars);
  const bearerTokenEnvVar =
    typeof entry.bearer_token_env_var === 'string' ? entry.bearer_token_env_var : undefined;

  const enabledTools = toStringArray(entry.enabled_tools ?? entry.enabledTools);
  const disabledTools = toStringArray(entry.disabled_tools ?? entry.disabledTools);
  const startupTimeoutSec =
    typeof entry.startup_timeout_sec === 'number' && Number.isFinite(entry.startup_timeout_sec)
      ? entry.startup_timeout_sec
      : undefined;

  let enabled = true;
  let disabledReason: string | undefined;
  if (entry.disabled === true || entry.enabled === false) {
    enabled = false;
    disabledReason = entry.enabled === false ? 'enabled = false' : 'disabled = true';
  } else if (disabledSet && disabledSet.has(serverName)) {
    enabled = false;
    disabledReason = 'listed in disabledMcpServers';
  }

  const valuesToCheckForPlaceholders: Array<string | undefined> = [
    command,
    ...(rawArgs ?? []),
    rawUrl,
    ...(rawEnv ? Object.values(rawEnv) : []),
    ...(mergedHeaders ? Object.values(mergedHeaders) : []),
  ];
  const unexpandedVars = findUnexpandedPlaceholders(valuesToCheckForPlaceholders, env);

  if (bearerTokenEnvVar && (env[bearerTokenEnvVar] === undefined || env[bearerTokenEnvVar] === '')) {
    if (!unexpandedVars.includes(bearerTokenEnvVar)) {
      unexpandedVars.push(bearerTokenEnvVar);
    }
  }
  if (rawEnvHttpHeaders) {
    for (const envName of Object.values(rawEnvHttpHeaders)) {
      if ((env[envName] === undefined || env[envName] === '') && !unexpandedVars.includes(envName)) {
        unexpandedVars.push(envName);
      }
    }
  }

  const jsonPointer = buildJsonPointer(pointerSegments);

  const server: DiscoveredServer = {
    name: serverName,
    client: candidate.client,
    scope: candidate.scope,
    sourceLabel: projectPath ? `${candidate.sourceLabel} (${path.basename(projectPath)})` : candidate.sourceLabel,
    configPath: candidate.path,
    format: candidate.format,
    jsonPointer,
    keyPath,
    transport,
    explicitTransport,
    enabled,
    disabledReason,
    command,
    sanitizedArgs: rawArgs ? sanitizeArgs(rawArgs) : undefined,
    sanitizedUrl: rawUrl ? sanitizeUrl(rawUrl) : undefined,
    envKeys: rawEnv ? Object.keys(rawEnv) : [],
    headerKeys: [
      ...(mergedHeaders ? Object.keys(mergedHeaders) : []),
      ...(rawEnvHttpHeaders ? Object.keys(rawEnvHttpHeaders) : []),
    ],
    bearerTokenEnvVar,
    unexpandedVars,
    enabledTools,
    disabledTools,
    startupTimeoutSec,
    cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined,
    projectPath,
  };

  const runtime: RuntimeProbeSpec = {
    key: makeServerInstanceKey(server),
    serverName,
    transport,
    explicitTransport,
    command,
    args: rawArgs,
    cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined,
    env: rawEnv,
    envVarsAllowlist,
    url: rawUrl,
    headers: mergedHeaders,
    envHttpHeaders: rawEnvHttpHeaders,
    bearerTokenEnvVar,
    enabledTools,
    disabledTools,
    startupTimeoutSec,
  };

  return { server, runtime };
}

export async function discoverConfigsWithRuntime(
  options: DiscoverOptions = {}
): Promise<{
  result: DiscoveredConfigResult;
  runtimeByKey: Map<string, RuntimeProbeSpec>;
}> {
  const env = options.env ?? process.env;
  const includeClaudeProjects = options.includeClaudeProjects !== false;
  const candidates = buildCandidateFiles(options);

  const configs: DiscoveredConfigFile[] = [];
  const servers: DiscoveredServer[] = [];
  const diagnostics: DiagnosticItem[] = [];
  const runtimeByKey = new Map<string, RuntimeProbeSpec>();

  for (const candidate of candidates) {
    let rawContent: string;
    try {
      rawContent = await fs.readFile(candidate.path, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        continue;
      }
      const msg = `Failed to read config file: ${(err as Error).message}`;
      configs.push({
        path: candidate.path,
        client: candidate.client,
        scope: candidate.scope,
        format: candidate.format,
        exists: true,
        serverCount: 0,
        parseError: msg,
      });
      diagnostics.push({
        severity: 'error',
        ruleId: 'CONFIG_PARSE_ERROR',
        message: msg,
        serverName: path.basename(candidate.path),
        tokenImpact: 0,
        configPath: candidate.path,
        jsonPointer: '',
        keyPath: '',
      });
      continue;
    }

    let parsed: unknown;
    let parseError: string | undefined;

    if (candidate.format === 'toml') {
      try {
        parsed = parseToml(rawContent);
      } catch (err) {
        parseError = `TOML parse error: ${(err as Error).message}`;
      }
    } else {
      const errors: ParseError[] = [];
      parsed = parseJsonc(rawContent, errors, {
        allowTrailingComma: true,
        disallowComments: false,
      });
      if (errors.length > 0 || !isPlainObject(parsed)) {
        const first = errors[0];
        parseError = first
          ? `JSON/JSONC parse error (${printParseErrorCode(first.error)} at offset ${first.offset})`
          : 'Config root must be a JSON object';
      }
    }

    if (parseError || !isPlainObject(parsed)) {
      const msg = parseError ?? 'Invalid configuration format';
      configs.push({
        path: candidate.path,
        client: candidate.client,
        scope: candidate.scope,
        format: candidate.format,
        exists: true,
        serverCount: 0,
        parseError: msg,
      });
      diagnostics.push({
        severity: 'error',
        ruleId: 'CONFIG_PARSE_ERROR',
        message: msg,
        serverName: path.basename(candidate.path),
        tokenImpact: 0,
        configPath: candidate.path,
        jsonPointer: '',
        keyPath: '',
      });
      continue;
    }

    let fileServerCount = 0;

    const topDisabled = new Set<string>([
      ...(toStringArray(parsed.disabledMcpServers) ?? []),
      ...(toStringArray(parsed.disabledMcpjsonServers) ?? []),
    ]);

    const addMap = (
      mapVal: unknown,
      pointerPrefix: string[],
      keyPrefix: string,
      disabledSet?: Set<string>,
      projectPath?: string
    ) => {
      if (!isPlainObject(mapVal)) return;
      for (const [name, entry] of Object.entries(mapVal)) {
        if (!isPlainObject(entry)) continue;
        const { server, runtime } = extractServerEntry({
          serverName: name,
          entry,
          candidate,
          pointerSegments: [...pointerPrefix, name],
          keyPath: `${keyPrefix}.${name}`,
          env,
          disabledSet,
          projectPath,
        });
        servers.push(server);
        runtimeByKey.set(runtime.key, runtime);
        fileServerCount += 1;
      }
    };

    // Standard mcpServers (Claude Code, Cursor, Claude Desktop, Windsurf, Codex JSON)
    addMap(parsed.mcpServers, ['mcpServers'], 'mcpServers', topDisabled);

    // VS Code mcp.json ("servers")
    addMap(parsed.servers, ['servers'], 'servers', topDisabled);

    // VS Code settings.json ("mcp": { "servers": ... })
    if (isPlainObject(parsed.mcp) && isPlainObject(parsed.mcp.servers)) {
      addMap(parsed.mcp.servers, ['mcp', 'servers'], 'mcp.servers', topDisabled);
    }

    // VS Code settings.json dotted ("mcp.servers": { ... })
    if (isPlainObject(parsed['mcp.servers'])) {
      addMap(parsed['mcp.servers'], ['mcp.servers'], 'mcp.servers', topDisabled);
    }

    // Codex TOML / JSON ("mcp_servers")
    addMap(parsed.mcp_servers, ['mcp_servers'], 'mcp_servers', topDisabled);

    // Claude Code ~/.claude.json projects[*].mcpServers
    if (includeClaudeProjects && isPlainObject(parsed.projects)) {
      for (const [projPath, projObj] of Object.entries(parsed.projects)) {
        if (!isPlainObject(projObj)) continue;
        const projDisabled = new Set<string>([
          ...topDisabled,
          ...(toStringArray(projObj.disabledMcpServers) ?? []),
          ...(toStringArray(projObj.disabledMcpjsonServers) ?? []),
        ]);
        addMap(
          projObj.mcpServers,
          ['projects', projPath, 'mcpServers'],
          `projects.${projPath}.mcpServers`,
          projDisabled,
          projPath
        );
      }
    }

    configs.push({
      path: candidate.path,
      client: candidate.client,
      scope: candidate.scope,
      format: candidate.format,
      exists: true,
      serverCount: fileServerCount,
    });
  }

  return {
    result: {
      configs,
      servers,
      diagnostics,
    },
    runtimeByKey,
  };
}

export async function discoverConfigs(options: DiscoverOptions = {}): Promise<DiscoveredConfigResult> {
  const { result } = await discoverConfigsWithRuntime(options);
  return result;
}

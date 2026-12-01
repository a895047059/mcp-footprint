import { findRedundantDuplicateToolKeys } from './diagnostics.js';
import { makeServerInstanceKey } from './discovery.js';
import type { FootprintReport, PruneOptions, PruningDiff, ServerAnalysis } from './types.js';

function formatTomlKey(key: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(key)) {
    return key;
  }
  const escaped = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function extractClaudeProjectPath(jsonPointer: string): string | undefined {
  if (!jsonPointer.startsWith('/projects/')) return undefined;
  const parts = jsonPointer.slice(1).split('/');
  if (parts.length < 4 || parts[0] !== 'projects') return undefined;
  return parts[1].replace(/~1/g, '/').replace(/~0/g, '~');
}

export function generatePruningDiff(
  report: FootprintReport,
  options: PruneOptions = {}
): PruningDiff {
  const includeBloated = options.includeBloated ?? true;
  const includeDuplicates = options.includeDuplicates ?? true;
  const descThreshold = options.descriptionTokenThreshold ?? 150;

  const serversToDisable: PruningDiff['serversToDisable'] = [];
  const toolsToDisableByServer: PruningDiff['toolsToDisableByServer'] = {};
  const patchConfigByPath: Record<string, unknown> = {};

  const zombieServerKeys = new Set<string>();
  const diagByServerTool = new Map<string, string[]>();
  const redundantDupKeys = findRedundantDuplicateToolKeys(report.servers, report.diagnostics);

  for (const d of report.diagnostics) {
    const srvKey = makeServerInstanceKey({
      configPath: d.configPath,
      jsonPointer: d.jsonPointer,
      name: d.serverName,
    });
    if (d.ruleId === 'ZOMBIE_SERVER') {
      zombieServerKeys.add(srvKey);
    }
    if (d.toolName) {
      const k = `${srvKey}::${d.toolName}`;
      const list = diagByServerTool.get(k) ?? [];
      list.push(d.ruleId);
      diagByServerTool.set(k, list);
    }
  }

  let estimatedTokensSaved = 0;

  for (const srv of report.servers) {
    if (srv.status !== 'probed' && srv.status !== 'static') continue;
    const srvKey = makeServerInstanceKey(srv);

    if (zombieServerKeys.has(srvKey)) {
      serversToDisable.push({
        name: srv.name,
        client: srv.client,
        configPath: srv.configPath,
        reason: `0 observed calls across ${report.usageStats.filesScanned} session logs`,
        tokensSaved: srv.totalTokens.primary,
      });
      estimatedTokensSaved += srv.totalTokens.primary;
      applyServerDisablePatch(patchConfigByPath, srv);
      continue;
    }

    const toolsToPrune: string[] = [];
    let toolTokensSaved = 0;

    for (const tool of srv.tools) {
      const toolKey = `${srvKey}::${tool.name}`;
      const reasons = diagByServerTool.get(toolKey) ?? [];
      const isZombie = reasons.includes('ZOMBIE_TOOL');
      const isDuplicate =
        includeDuplicates && reasons.includes('DUPLICATE_TOOL') && redundantDupKeys.has(toolKey);
      const isBloated =
        includeBloated &&
        (tool.tokens.description > descThreshold || tool.schemaDepth >= 6 || tool.unionCount >= 8);

      if (isZombie || isDuplicate || isBloated) {
        toolsToPrune.push(tool.name);
        toolTokensSaved += tool.tokens.primary;
      }
    }

    if (toolsToPrune.length > 0) {
      toolsToDisableByServer[srvKey] = {
        serverName: srv.name,
        client: srv.client,
        configPath: srv.configPath,
        tools: toolsToPrune,
        tokensSaved: toolTokensSaved,
      };
      estimatedTokensSaved += toolTokensSaved;
      applyToolPrunePatch(patchConfigByPath, srv, toolsToPrune);
    }
  }

  const unifiedDiff = buildUnifiedDiffText(serversToDisable, toolsToDisableByServer);

  return {
    serversToDisable,
    toolsToDisableByServer,
    estimatedTokensSaved,
    unifiedDiff,
    patchConfigByPath,
  };
}

function applyVscodePatch(
  existing: Record<string, unknown>,
  srv: ServerAnalysis,
  patch: Record<string, unknown>
): void {
  const ptr = srv.jsonPointer || '';
  if (ptr.startsWith('/mcp.servers/')) {
    const map = (existing['mcp.servers'] as Record<string, unknown>) ?? {};
    map[srv.name] = { ...(map[srv.name] as object), ...patch };
    existing['mcp.servers'] = map;
  } else if (ptr.startsWith('/mcp/servers/')) {
    const mcp = (existing.mcp as Record<string, unknown>) ?? {};
    const map = (mcp.servers as Record<string, unknown>) ?? {};
    map[srv.name] = { ...(map[srv.name] as object), ...patch };
    mcp.servers = map;
    existing.mcp = mcp;
  } else if (ptr.startsWith('/mcpServers/')) {
    const map = (existing.mcpServers as Record<string, unknown>) ?? {};
    map[srv.name] = { ...(map[srv.name] as object), ...patch };
    existing.mcpServers = map;
  } else {
    const map = (existing.servers as Record<string, unknown>) ?? {};
    map[srv.name] = { ...(map[srv.name] as object), ...patch };
    existing.servers = map;
  }
}

function applyServerDisablePatch(
  patchByPath: Record<string, unknown>,
  srv: ServerAnalysis
): void {
  const existing = (patchByPath[srv.configPath] as Record<string, unknown>) ?? {};

  if (srv.client === 'codex' || srv.format === 'toml') {
    const mcpServers = (existing.mcp_servers as Record<string, unknown>) ?? {};
    mcpServers[srv.name] = { ...(mcpServers[srv.name] as object), enabled: false };
    existing.mcp_servers = mcpServers;
  } else if (srv.client === 'claude-code') {
    const projPath = extractClaudeProjectPath(srv.jsonPointer);
    if (projPath) {
      const projects = (existing.projects as Record<string, unknown>) ?? {};
      const projEntry = (projects[projPath] as Record<string, unknown>) ?? {};
      const list = Array.isArray(projEntry.disabledMcpServers)
        ? (projEntry.disabledMcpServers as string[])
        : [];
      if (!list.includes(srv.name)) list.push(srv.name);
      projEntry.disabledMcpServers = list;
      projects[projPath] = projEntry;
      existing.projects = projects;
    } else {
      const list = Array.isArray(existing.disabledMcpServers)
        ? (existing.disabledMcpServers as string[])
        : [];
      if (!list.includes(srv.name)) list.push(srv.name);
      existing.disabledMcpServers = list;
    }
  } else if (srv.client === 'vscode') {
    applyVscodePatch(existing, srv, { disabled: true });
  } else {
    const mcpServers = (existing.mcpServers as Record<string, unknown>) ?? {};
    mcpServers[srv.name] = { ...(mcpServers[srv.name] as object), disabled: true };
    existing.mcpServers = mcpServers;
  }

  patchByPath[srv.configPath] = existing;
}

function applyToolPrunePatch(
  patchByPath: Record<string, unknown>,
  srv: ServerAnalysis,
  toolsToPrune: string[]
): void {
  const existing = (patchByPath[srv.configPath] as Record<string, unknown>) ?? {};
  const enabledKeep = srv.tools
    .map((t) => t.name)
    .filter((name) => !toolsToPrune.includes(name));

  if (srv.client === 'codex' || srv.format === 'toml') {
    const mcpServers = (existing.mcp_servers as Record<string, unknown>) ?? {};
    mcpServers[srv.name] = {
      ...(mcpServers[srv.name] as object),
      disabled_tools: toolsToPrune,
      ...(enabledKeep.length > 0 ? { enabled_tools: enabledKeep } : {}),
    };
    existing.mcp_servers = mcpServers;
  } else if (srv.client === 'vscode') {
    applyVscodePatch(existing, srv, { disabledTools: toolsToPrune });
  } else {
    const projPath = srv.client === 'claude-code' ? extractClaudeProjectPath(srv.jsonPointer) : undefined;
    if (projPath) {
      const projects = (existing.projects as Record<string, unknown>) ?? {};
      const projEntry = (projects[projPath] as Record<string, unknown>) ?? {};
      const mcpServers = (projEntry.mcpServers as Record<string, unknown>) ?? {};
      mcpServers[srv.name] = {
        ...(mcpServers[srv.name] as object),
        disabledTools: toolsToPrune,
      };
      projEntry.mcpServers = mcpServers;
      projects[projPath] = projEntry;
      existing.projects = projects;
    } else {
      const mcpServers = (existing.mcpServers as Record<string, unknown>) ?? {};
      mcpServers[srv.name] = {
        ...(mcpServers[srv.name] as object),
        disabledTools: toolsToPrune,
      };
      existing.mcpServers = mcpServers;
    }
  }

  patchByPath[srv.configPath] = existing;
}

function buildUnifiedDiffText(
  serversToDisable: PruningDiff['serversToDisable'],
  toolsToDisableByServer: PruningDiff['toolsToDisableByServer']
): string {
  const hunksByFile = new Map<string, string[]>();

  for (const srv of serversToDisable) {
    const lines = hunksByFile.get(srv.configPath) ?? [];
    if (srv.client === 'codex' || srv.configPath.endsWith('.toml')) {
      lines.push(` [mcp_servers.${formatTomlKey(srv.name)}]`);
      lines.push(`+enabled = false # saves ~${srv.tokensSaved} tokens (${srv.reason})`);
    } else if (srv.client === 'claude-code') {
      lines.push(`   "disabledMcpServers": [`);
      lines.push(`+    "${srv.name}" // saves ~${srv.tokensSaved} tokens (${srv.reason})`);
      lines.push(`   ]`);
    } else {
      lines.push(`   "${srv.name}": {`);
      lines.push(`+    "disabled": true // saves ~${srv.tokensSaved} tokens (${srv.reason})`);
      lines.push(`   }`);
    }
    hunksByFile.set(srv.configPath, lines);
  }

  for (const entry of Object.values(toolsToDisableByServer)) {
    const lines = hunksByFile.get(entry.configPath) ?? [];
    const quoted = entry.tools.map((t) => `"${t}"`).join(', ');
    if (entry.client === 'codex' || entry.configPath.endsWith('.toml')) {
      lines.push(` [mcp_servers.${formatTomlKey(entry.serverName)}]`);
      lines.push(`+disabled_tools = [${quoted}] # saves ~${entry.tokensSaved} tokens`);
    } else {
      lines.push(`   "${entry.serverName}": {`);
      lines.push(`+    "disabledTools": [${quoted}] // saves ~${entry.tokensSaved} tokens`);
      lines.push(`   }`);
    }
    hunksByFile.set(entry.configPath, lines);
  }

  if (hunksByFile.size === 0) {
    return '# No pruning changes recommended.\n';
  }

  const out: string[] = [];
  for (const [filePath, lines] of hunksByFile.entries()) {
    out.push(`--- a/${filePath}`);
    out.push(`+++ b/${filePath}`);
    out.push(`@@ -1,1 +1,${lines.length} @@`);
    out.push(...lines);
  }
  return out.join('\n') + '\n';
}

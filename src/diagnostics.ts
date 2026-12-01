import { makeServerInstanceKey } from './discovery.js';
import type {
  DiagnosticItem,
  ServerAnalysis,
  SessionUsageStats,
  ToolAnalysis,
} from './types.js';

export interface SchemaComplexityMetrics {
  maxDepth: number;
  unionCount: number;
  redundantNullableCount: number;
  propertyCount: number;
}

const MAX_SCHEMA_RECURSION_DEPTH = 32;

export function inspectSchemaComplexity(schema: unknown): SchemaComplexityMetrics {
  const visited = new WeakSet<object>();
  let maxDepth = 0;
  let unionCount = 0;
  let redundantNullableCount = 0;
  let propertyCount = 0;

  function walk(node: unknown, depth: number, countPropKey: boolean): void {
    if (depth > MAX_SCHEMA_RECURSION_DEPTH) return;
    if (node === null || typeof node !== 'object') return;

    if (visited.has(node)) return;
    visited.add(node);

    if (depth > maxDepth) {
      maxDepth = depth;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth, false);
      }
      return;
    }

    const obj = node as Record<string, unknown>;

    for (const comb of ['anyOf', 'oneOf', 'allOf'] as const) {
      const branches = obj[comb];
      if (Array.isArray(branches)) {
        unionCount += branches.length;
        if (
          (comb === 'anyOf' || comb === 'oneOf') &&
          branches.length === 2 &&
          branches.some(
            (b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'null'
          )
        ) {
          redundantNullableCount += 1;
        }
        for (const branch of branches) {
          walk(branch, depth + 1, false);
        }
      }
    }

    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      const entries = Object.entries(obj.properties as Record<string, unknown>);
      if (countPropKey || depth <= 2) {
        propertyCount += entries.length;
      }
      for (const [, propSchema] of entries) {
        walk(propSchema, depth + 1, true);
      }
    }

    if (obj.items !== undefined) {
      walk(obj.items, depth + 1, false);
    }

    if (obj.additionalProperties && typeof obj.additionalProperties === 'object') {
      walk(obj.additionalProperties, depth + 1, false);
    }

    for (const defsKey of ['$defs', 'definitions'] as const) {
      const defs = obj[defsKey];
      if (defs && typeof defs === 'object' && !Array.isArray(defs)) {
        for (const [, defVal] of Object.entries(defs as Record<string, unknown>)) {
          walk(defVal, depth + 1, false);
        }
      }
    }
  }

  walk(schema, 1, true);
  return {
    maxDepth,
    unionCount,
    redundantNullableCount,
    propertyCount,
  };
}

export function normalizeToolName(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, '');
}

export function findRedundantDuplicateToolKeys(
  servers: ServerAnalysis[],
  diagnostics: DiagnosticItem[]
): Set<string> {
  const zombieServerKeys = new Set<string>();
  const diagDuplicateToolKeys = new Set<string>();

  for (const d of diagnostics) {
    const srvKey = makeServerInstanceKey({
      configPath: d.configPath,
      jsonPointer: d.jsonPointer,
      name: d.serverName,
    });
    if (d.ruleId === 'ZOMBIE_SERVER') {
      zombieServerKeys.add(srvKey);
    } else if (d.ruleId === 'DUPLICATE_TOOL' && d.toolName) {
      diagDuplicateToolKeys.add(`${srvKey}::${d.toolName}`);
    }
  }

  const groups = new Map<
    string,
    Array<{ srvKey: string; serverOrder: number; tool: ToolAnalysis }>
  >();

  servers.forEach((srv, serverOrder) => {
    if (srv.status !== 'probed' && srv.status !== 'static') return;
    const srvKey = makeServerInstanceKey(srv);
    if (zombieServerKeys.has(srvKey)) return;

    for (const tool of srv.tools) {
      const norm = normalizeToolName(tool.name);
      const list = groups.get(norm) ?? [];
      list.push({ srvKey, serverOrder, tool });
      groups.set(norm, list);
    }
  });

  const redundant = new Set<string>();

  for (const entries of groups.values()) {
    if (entries.length < 2) continue;
    const distinctServers = new Set(entries.map((e) => e.srvKey));
    const hasDiag = entries.some((e) => diagDuplicateToolKeys.has(`${e.srvKey}::${e.tool.name}`));
    if (!hasDiag && distinctServers.size < 2) continue;

    // Retain 1 canonical copy: highest observed callCount, breaking ties by first active server in config order
    let canonical = entries[0];
    for (let i = 1; i < entries.length; i++) {
      const cand = entries[i];
      const candCalls = cand.tool.callCount ?? -1;
      const bestCalls = canonical.tool.callCount ?? -1;
      if (candCalls > bestCalls) {
        canonical = cand;
      } else if (candCalls === bestCalls && cand.serverOrder < canonical.serverOrder) {
        canonical = cand;
      }
    }

    for (const entry of entries) {
      if (entry === canonical) continue;
      if (entry.srvKey === canonical.srvKey && entry.tool.name === canonical.tool.name) {
        continue;
      }
      redundant.add(`${entry.srvKey}::${entry.tool.name}`);
    }
  }

  return redundant;
}

export function evaluateDiagnostics(params: {
  initialDiagnostics: DiagnosticItem[];
  servers: ServerAnalysis[];
  usageStats: SessionUsageStats;
  totalTokens: number;
  maxTokens?: number;
}): {
  diagnostics: DiagnosticItem[];
  duplicateToolCount: number;
  zombieServerCount: number;
  zombieToolCount: number;
  budgetExceeded: boolean;
} {
  const diagnostics: DiagnosticItem[] = [...params.initialDiagnostics];
  const activeServers = params.servers.filter(
    (s) => s.status === 'probed' || s.status === 'static'
  );

  let zombieServerCount = 0;
  let zombieToolCount = 0;

  // Track tool names across active servers for duplicate detection
  const exactMap = new Map<string, Array<{ server: ServerAnalysis; tool: ToolAnalysis }>>();
  const normMap = new Map<string, Array<{ server: ServerAnalysis; tool: ToolAnalysis }>>();

  for (const server of activeServers) {
    for (const tool of server.tools) {
      // 1. DESC_BLOAT
      if (tool.tokens.description > 400 || tool.descriptionChars > 1600) {
        diagnostics.push({
          severity: 'error',
          ruleId: 'DESC_BLOAT',
          message: `Tool "${tool.name}" on "${server.name}" has severely bloated description (${tool.tokens.description} tokens, ${tool.descriptionChars} chars).`,
          serverName: server.name,
          toolName: tool.name,
          tokenImpact: Math.max(0, tool.tokens.description - 80),
          configPath: server.configPath,
          jsonPointer: server.jsonPointer,
          keyPath: server.keyPath,
          suggestedFix: `Trim tool "${tool.name}" description below 80 tokens or disable unused tool.`,
        });
      } else if (tool.tokens.description > 150 || tool.descriptionChars > 600) {
        diagnostics.push({
          severity: 'warning',
          ruleId: 'DESC_BLOAT',
          message: `Tool "${tool.name}" on "${server.name}" has oversized description (${tool.tokens.description} tokens, ${tool.descriptionChars} chars).`,
          serverName: server.name,
          toolName: tool.name,
          tokenImpact: Math.max(0, tool.tokens.description - 80),
          configPath: server.configPath,
          jsonPointer: server.jsonPointer,
          keyPath: server.keyPath,
          suggestedFix: `Shorten "${tool.name}" description to concise imperative summary.`,
        });
      }

      // 2. SCHEMA_COMPLEXITY
      if (tool.schemaDepth >= 6 || tool.unionCount >= 8) {
        diagnostics.push({
          severity: 'error',
          ruleId: 'SCHEMA_COMPLEXITY',
          message: `Tool "${tool.name}" on "${server.name}" has extreme JSON schema complexity (depth=${tool.schemaDepth}, unions=${tool.unionCount}, props=${tool.propertyCount}).`,
          serverName: server.name,
          toolName: tool.name,
          tokenImpact: Math.round(tool.tokens.schema * 0.5),
          configPath: server.configPath,
          jsonPointer: server.jsonPointer,
          keyPath: server.keyPath,
          suggestedFix: `Flatten nested schema or replace redundant anyOf/oneOf branches on "${tool.name}".`,
        });
      } else if (tool.schemaDepth >= 4 || tool.unionCount >= 4 || tool.propertyCount >= 15) {
        diagnostics.push({
          severity: 'warning',
          ruleId: 'SCHEMA_COMPLEXITY',
          message: `Tool "${tool.name}" on "${server.name}" has complex inputSchema (depth=${tool.schemaDepth}, unions=${tool.unionCount}, props=${tool.propertyCount}).`,
          serverName: server.name,
          toolName: tool.name,
          tokenImpact: Math.round(tool.tokens.schema * 0.35),
          configPath: server.configPath,
          jsonPointer: server.jsonPointer,
          keyPath: server.keyPath,
          suggestedFix: `Simplify inputSchema parameters for "${tool.name}".`,
        });
      }

      // Index for duplicate checks
      const exactArr = exactMap.get(tool.name) ?? [];
      exactArr.push({ server, tool });
      exactMap.set(tool.name, exactArr);

      const norm = normalizeToolName(tool.name);
      const normArr = normMap.get(norm) ?? [];
      normArr.push({ server, tool });
      normMap.set(norm, normArr);
    }

    // 3. ZOMBIE_SERVER & ZOMBIE_TOOL (ONLY when logsDetected === true)
    if (params.usageStats.logsDetected && server.toolCount > 0) {
      if (server.callCount === 0) {
        zombieServerCount += 1;
        diagnostics.push({
          severity: 'warning',
          ruleId: 'ZOMBIE_SERVER',
          message: `Server "${server.name}" had 0 observed tool calls in the last ${params.usageStats.lookbackDays} days across ${params.usageStats.filesScanned} session logs (${server.totalTokens.primary} tokens/turn).`,
          serverName: server.name,
          tokenImpact: server.totalTokens.primary,
          configPath: server.configPath,
          jsonPointer: server.jsonPointer,
          keyPath: server.keyPath,
          suggestedFix: `Disable server "${server.name}" when not needed.`,
        });
      } else {
        for (const tool of server.tools) {
          if (tool.callCount === 0) {
            zombieToolCount += 1;
            diagnostics.push({
              severity: 'info',
              ruleId: 'ZOMBIE_TOOL',
              message: `Tool "${tool.name}" on active server "${server.name}" had 0 observed calls in the last ${params.usageStats.lookbackDays} days (${tool.tokens.primary} tokens/turn).`,
              serverName: server.name,
              toolName: tool.name,
              tokenImpact: tool.tokens.primary,
              configPath: server.configPath,
              jsonPointer: server.jsonPointer,
              keyPath: server.keyPath,
              suggestedFix: `Add "${tool.name}" to disabled_tools / disabledTools for "${server.name}".`,
            });
          }
        }
      }
    }
  }

  // 4. DUPLICATE_TOOL (exact & normalized collisions)
  const duplicatePairsReported = new Set<string>();
  const exactDuplicatePairs = new Set<string>();
  let duplicateToolCount = 0;

  for (const [toolName, entries] of exactMap.entries()) {
    if (entries.length < 2) continue;
    const serverNames = Array.from(new Set(entries.map((e) => e.server.name)));
    const distinctInstances = new Set(entries.map((e) => makeServerInstanceKey(e.server)));
    duplicateToolCount += entries.length - 1;

    for (const { server, tool } of entries) {
      const selfKey = makeServerInstanceKey(server);
      const others = Array.from(
        new Set(
          entries
            .filter((e) => makeServerInstanceKey(e.server) !== selfKey)
            .map((e) => (e.server.name !== server.name ? e.server.name : `${e.server.name} (${e.server.jsonPointer || e.server.sourceLabel})`))
        )
      );
      tool.duplicateOf = Array.from(new Set([...(tool.duplicateOf ?? []), ...others]));
      const dedupKey = `exact:${selfKey}:${toolName}`;
      if (duplicatePairsReported.has(dedupKey)) continue;
      duplicatePairsReported.add(dedupKey);
      exactDuplicatePairs.add(`${selfKey}::${toolName}`);

      const isCrossServer = distinctInstances.size >= 2;
      diagnostics.push({
        severity: isCrossServer ? 'error' : 'warning',
        ruleId: 'DUPLICATE_TOOL',
        message: isCrossServer
          ? `Duplicate tool "${toolName}" exposed on multiple servers (${serverNames.join(', ')}).`
          : `Duplicate tool "${toolName}" declared multiple times on "${server.name}".`,
        serverName: server.name,
        toolName,
        tokenImpact: tool.tokens.primary,
        configPath: server.configPath,
        jsonPointer: server.jsonPointer,
        keyPath: server.keyPath,
        collidingServers: others,
        suggestedFix: `Disable "${toolName}" on redundant server(s) to save ${tool.tokens.primary} tokens/turn.`,
      });
    }
  }

  for (const [, entries] of normMap.entries()) {
    if (entries.length < 2) continue;
    const distinctExactNames = new Set(entries.map((e) => e.tool.name));
    const distinctInstances = new Set(entries.map((e) => makeServerInstanceKey(e.server)));
    if (distinctExactNames.size < 2 || distinctInstances.size < 2) continue;

    // Each exact-name subgroup's (n_i - 1) duplicates were counted in exactMap;
    // normMap adds only the (m - 1) collisions across distinct exact spellings.
    duplicateToolCount += distinctExactNames.size - 1;

    for (const { server, tool } of entries) {
      const selfKey = makeServerInstanceKey(server);
      const others = entries
        .filter((e) => makeServerInstanceKey(e.server) !== selfKey)
        .map((e) => `${e.server.name}:${e.tool.name}`);
      tool.duplicateOf = Array.from(new Set([...(tool.duplicateOf ?? []), ...others]));
      if (exactDuplicatePairs.has(`${selfKey}::${tool.name}`)) continue;
      const dedupKey = `norm:${selfKey}:${tool.name}`;
      if (duplicatePairsReported.has(dedupKey)) continue;
      duplicatePairsReported.add(dedupKey);

      diagnostics.push({
        severity: 'warning',
        ruleId: 'DUPLICATE_TOOL',
        message: `Normalized tool collision: "${tool.name}" on "${server.name}" collides with ${others.join(', ')}.`,
        serverName: server.name,
        toolName: tool.name,
        tokenImpact: tool.tokens.primary,
        configPath: server.configPath,
        jsonPointer: server.jsonPointer,
        keyPath: server.keyPath,
        collidingServers: entries
          .filter((e) => makeServerInstanceKey(e.server) !== selfKey)
          .map((e) => e.server.name),
        suggestedFix: `Review overlapping tool "${tool.name}" and keep only one canonical implementation.`,
      });
    }
  }

  // 5. BUDGET_EXCEEDED
  let budgetExceeded = false;
  const primaryServer = activeServers[0] ?? params.servers[0];
  const budgetRefPath = primaryServer?.configPath ?? '<none>';
  const budgetRefPointer = primaryServer?.jsonPointer ?? '';
  const budgetRefKeyPath = primaryServer?.keyPath ?? '';

  if (typeof params.maxTokens === 'number' && params.maxTokens > 0) {
    if (params.totalTokens > params.maxTokens) {
      budgetExceeded = true;
      diagnostics.push({
        severity: 'error',
        ruleId: 'BUDGET_EXCEEDED',
        message: `Total MCP context footprint (${params.totalTokens} tokens) exceeds --max-tokens budget (${params.maxTokens}).`,
        serverName: primaryServer?.name ?? 'workspace',
        tokenImpact: params.totalTokens - params.maxTokens,
        configPath: budgetRefPath,
        jsonPointer: budgetRefPointer,
        keyPath: budgetRefKeyPath,
        suggestedFix: 'Run `mcp-footprint --diff` to prune zombie or bloated tools below budget.',
      });
    }
  } else if (params.totalTokens >= 20000) {
    diagnostics.push({
      severity: 'error',
      ruleId: 'BUDGET_EXCEEDED',
      message: `Total MCP context footprint (${params.totalTokens} tokens) exceeds recommended 20,000-token ceiling.`,
      serverName: primaryServer?.name ?? 'workspace',
      tokenImpact: params.totalTokens - 20000,
      configPath: budgetRefPath,
      jsonPointer: budgetRefPointer,
      keyPath: budgetRefKeyPath,
      suggestedFix: 'Disable unused MCP servers or prune oversized tool schemas.',
    });
  } else if (params.totalTokens >= 10000) {
    diagnostics.push({
      severity: 'warning',
      ruleId: 'BUDGET_EXCEEDED',
      message: `Total MCP context footprint (${params.totalTokens} tokens) exceeds 10,000-token warning threshold.`,
      serverName: primaryServer?.name ?? 'workspace',
      tokenImpact: params.totalTokens - 10000,
      configPath: budgetRefPath,
      jsonPointer: budgetRefPointer,
      keyPath: budgetRefKeyPath,
      suggestedFix: 'Consider pruning rarely used tools via `mcp-footprint --diff`.',
    });
  }

  return {
    diagnostics,
    duplicateToolCount,
    zombieServerCount,
    zombieToolCount,
    budgetExceeded,
  };
}

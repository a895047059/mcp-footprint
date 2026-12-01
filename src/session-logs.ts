import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { SessionUsageStats } from './types.js';

export interface SessionCallIndex {
  stats: SessionUsageStats;
  rawToolCounts: Map<string, number>;
}

function normalizeSegment(value: string): string {
  return value.toLowerCase().replace(/[.\s]+/g, '_');
}

function normalizeLoose(value: string): string {
  return value.toLowerCase().replace(/[-.\s_]+/g, '_');
}

async function collectJsonlFiles(
  rootDir: string,
  cutoffMs: number,
  maxDepth = 5
): Promise<string[]> {
  const out: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = await fs.stat(fullPath);
          if (st.mtimeMs >= cutoffMs) {
            out.push(fullPath);
          }
        } catch {
          // ignore unreadable stat
        }
      }
    }
  }

  await walk(rootDir, 0);
  return out;
}

function incrementCount(map: Map<string, number>, key: string, delta = 1): void {
  if (!key) return;
  map.set(key, (map.get(key) ?? 0) + delta);
}

async function scanJsonlFileNumericOnly(
  filePath: string,
  cutoffMs: number,
  counts: Map<string, number>
): Promise<number> {
  let observedInFile = 0;
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (typeof parsed.timestamp === 'string') {
        const ts = Date.parse(parsed.timestamp);
        if (!Number.isNaN(ts) && ts < cutoffMs) {
          continue;
        }
      }

      // Claude Code: assistant message tool_use blocks (NEVER read block.input or text)
      if (parsed.type === 'assistant' && parsed.message && typeof parsed.message === 'object') {
        const msg = parsed.message as Record<string, unknown>;
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (
              block &&
              typeof block === 'object' &&
              (block as Record<string, unknown>).type === 'tool_use' &&
              typeof (block as Record<string, unknown>).name === 'string'
            ) {
              const name = (block as Record<string, unknown>).name as string;
              incrementCount(counts, name, 1);
              observedInFile += 1;
            }
          }
        }
      } else if (parsed.type === 'tools-used' && Array.isArray(parsed.tools)) {
        for (const t of parsed.tools) {
          if (typeof t === 'string' && t) {
            incrementCount(counts, t, 1);
            observedInFile += 1;
          }
        }
      } else if (
        parsed.type === 'response_item' &&
        parsed.payload &&
        typeof parsed.payload === 'object'
      ) {
        // Codex: response_item (NEVER read payload.input / payload.arguments)
        const payload = parsed.payload as Record<string, unknown>;
        const pType = payload.type;
        if (pType === 'mcp_tool_call') {
          if (typeof payload.server === 'string' && typeof payload.tool === 'string') {
            incrementCount(counts, `mcp__${payload.server}__${payload.tool}`, 1);
            observedInFile += 1;
          } else if (typeof payload.name === 'string') {
            incrementCount(counts, payload.name, 1);
            observedInFile += 1;
          }
        } else if (
          (pType === 'custom_tool_call' || pType === 'function_call') &&
          typeof payload.name === 'string'
        ) {
          incrementCount(counts, payload.name, 1);
          observedInFile += 1;
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return observedInFile;
}

export async function scanSessionToolUsage(options: {
  homeDir?: string;
  days?: number;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  claudeConfigPath?: string;
  enabled?: boolean;
}): Promise<SessionCallIndex> {
  const lookbackDays = options.days ?? 30;
  if (options.enabled === false) {
    return {
      stats: {
        logsDetected: false,
        zombieCheckSkipped: true,
        filesScanned: 0,
        lookbackDays,
        totalCallsObserved: 0,
      },
      rawToolCounts: new Map(),
    };
  }

  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const cutoffMs = Date.now() - lookbackDays * 86400 * 1000;

  const claudeDir = options.claudeProjectsDir ?? path.join(homeDir, '.claude', 'projects');
  const codexDir = options.codexSessionsDir ?? path.join(homeDir, '.codex', 'sessions');
  const claudeConfigPath = options.claudeConfigPath ?? path.join(homeDir, '.claude.json');

  const [claudeFiles, codexFiles] = await Promise.all([
    collectJsonlFiles(claudeDir, cutoffMs),
    collectJsonlFiles(codexDir, cutoffMs),
  ]);

  const allFiles = [...claudeFiles, ...codexFiles];
  const rawToolCounts = new Map<string, number>();
  let totalCallsObserved = 0;

  for (const file of allFiles) {
    totalCallsObserved += await scanJsonlFileNumericOnly(file, cutoffMs, rawToolCounts);
  }

  // Optional numeric-only aggregate from ~/.claude.json toolUsage map (only mcp__ keys)
  try {
    const rawClaude = await fs.readFile(claudeConfigPath, 'utf8');
    const parsed = JSON.parse(rawClaude) as Record<string, unknown>;
    if (parsed.toolUsage && typeof parsed.toolUsage === 'object') {
      for (const [toolKey, val] of Object.entries(parsed.toolUsage as Record<string, unknown>)) {
        if (!toolKey.startsWith('mcp__')) continue;
        if (val && typeof val === 'object') {
          const entry = val as Record<string, unknown>;
          const count = typeof entry.usageCount === 'number' ? entry.usageCount : 0;
          const lastUsed =
            typeof entry.lastUsedAt === 'string'
              ? Date.parse(entry.lastUsedAt)
              : typeof entry.lastUsedAt === 'number'
                ? entry.lastUsedAt
                : Date.now();
          if (count > 0 && (Number.isNaN(lastUsed) || lastUsed >= cutoffMs) && !rawToolCounts.has(toolKey)) {
            incrementCount(rawToolCounts, toolKey, count);
            totalCallsObserved += count;
          }
        }
      }
    }
  } catch {
    // ignore missing/invalid ~/.claude.json
  }

  const logsDetected = allFiles.length > 0;
  return {
    stats: {
      logsDetected,
      zombieCheckSkipped: !logsDetected,
      filesScanned: allFiles.length,
      lookbackDays,
      totalCallsObserved,
    },
    rawToolCounts,
  };
}

export function lookupToolCallCount(
  index: SessionCallIndex,
  serverName: string,
  toolName: string
): number | null {
  if (!index.stats.logsDetected) return null;

  const exactKey = `mcp__${serverName}__${toolName}`;
  const normKey = `mcp__${normalizeSegment(serverName)}__${normalizeSegment(toolName)}`;
  const looseServer = normalizeLoose(serverName);
  const looseTool = normalizeLoose(toolName);

  let sum = 0;
  for (const [k, count] of index.rawToolCounts.entries()) {
    if (k === exactKey || k === normKey) {
      sum += count;
      continue;
    }
    if (k.startsWith('mcp__')) {
      const rest = k.slice(5);
      const sep = rest.indexOf('__');
      if (sep !== -1) {
        const kServer = rest.slice(0, sep);
        const kTool = rest.slice(sep + 2);
        if (normalizeLoose(kServer) === looseServer && normalizeLoose(kTool) === looseTool) {
          sum += count;
        }
      }
    } else if (normalizeLoose(k) === looseTool) {
      // Codex bare tool name fallback when matching discovered tool
      sum += count;
    }
  }

  return sum;
}

export function lookupServerCallCount(
  index: SessionCallIndex,
  serverName: string,
  toolCallCounts: Array<number | null>
): number | null {
  if (!index.stats.logsDetected) return null;

  let total = 0;
  for (const c of toolCallCounts) {
    if (typeof c === 'number') total += c;
  }

  // Also count historical mcp__<server>__* invocations even if tools changed
  const looseServer = normalizeLoose(serverName);
  let prefixSum = 0;
  for (const [k, count] of index.rawToolCounts.entries()) {
    if (!k.startsWith('mcp__')) continue;
    const rest = k.slice(5);
    const sep = rest.indexOf('__');
    if (sep !== -1 && normalizeLoose(rest.slice(0, sep)) === looseServer) {
      prefixSum += count;
    }
  }

  return Math.max(total, prefixSum);
}

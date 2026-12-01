#!/usr/bin/env node
import fs from 'node:fs/promises';
import {
  analyzeFootprint,
  formatJson,
  formatMarkdown,
  formatTerminal,
  generatePruningDiff,
  generateSvgBadge,
  inspectStaticSnapshot,
  PACKAGE_VERSION,
  serveMcpStdio,
  type TokenizerName,
} from '../src/index.js';

interface CliFlags {
  configPaths: string[];
  staticPath?: string;
  noProbe: boolean;
  noGlobal: boolean;
  tokenizer: TokenizerName;
  days: number;
  timeoutMs?: number;
  maxTokens?: number;
  json: boolean;
  markdown: boolean;
  diff: boolean;
  svgBadge: boolean;
  outputPath?: string;
  mcp: boolean;
  help: boolean;
  version: boolean;
}

function printHelp(): void {
  process.stdout.write(`mcp-footprint v${PACKAGE_VERSION}
Protocol-level MCP server context footprint analyzer.

Usage:
  mcp-footprint [options]

Options:
  --config <path>          Config file path(s) (repeatable or comma-separated)
  --static <path>          Inspect static JSON snapshot file (or '-' for stdin)
  --no-probe, --dry-run    Discover & validate configs without spawning/network probing
  --no-global              Skip global user configs; scan current workspace only
  --tokenizer <name>       BPE encoding: cl100k_base (default) or o200k_base
  --days <n>               Session log lookback window in days (default: 30)
  --timeout <ms>           Per-server live probe timeout in ms (default: 8000)
  --max-tokens <n>         CI budget gate: exit 1 if total tokens exceed <n>
  --json                   Output machine-readable JSON report
  --markdown               Output GitHub-flavored Markdown report
  --diff                   Output concrete pruning config patch / unified diff
  --svg-badge              Output standalone SVG footprint badge
  --output <path>          Write output to file instead of stdout
  --mcp                    Run as a read-only stdio MCP server
  -v, --version            Show version
  -h, --help               Show this help message
`);
}

function parseArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {
    configPaths: [],
    noProbe: false,
    noGlobal: false,
    tokenizer: 'cl100k_base',
    days: 30,
    json: false,
    markdown: false,
    diff: false,
    svgBadge: false,
    mcp: false,
    help: false,
    version: false,
  };

  const needValue = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg === '--no-probe' || arg === '--dry-run' || arg === '--offline') {
      flags.noProbe = true;
    } else if (arg === '--no-global') {
      flags.noGlobal = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--markdown') {
      flags.markdown = true;
    } else if (arg === '--diff') {
      flags.diff = true;
    } else if (arg === '--svg-badge') {
      flags.svgBadge = true;
    } else if (arg === '--mcp') {
      flags.mcp = true;
    } else if (arg === '--config') {
      flags.configPaths.push(needValue('--config', i));
      i += 1;
    } else if (arg.startsWith('--config=')) {
      flags.configPaths.push(arg.slice('--config='.length));
    } else if (arg === '--static') {
      flags.staticPath = needValue('--static', i);
      i += 1;
    } else if (arg.startsWith('--static=')) {
      flags.staticPath = arg.slice('--static='.length);
    } else if (arg === '--tokenizer') {
      const val = needValue('--tokenizer', i);
      if (val !== 'cl100k_base' && val !== 'o200k_base') {
        throw new Error(`Unsupported tokenizer "${val}". Use cl100k_base or o200k_base.`);
      }
      flags.tokenizer = val;
      i += 1;
    } else if (arg.startsWith('--tokenizer=')) {
      const val = arg.slice('--tokenizer='.length);
      if (val !== 'cl100k_base' && val !== 'o200k_base') {
        throw new Error(`Unsupported tokenizer "${val}". Use cl100k_base or o200k_base.`);
      }
      flags.tokenizer = val;
    } else if (arg === '--days') {
      const n = Number(needValue('--days', i));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--days must be a positive number');
      flags.days = n;
      i += 1;
    } else if (arg.startsWith('--days=')) {
      const n = Number(arg.slice('--days='.length));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--days must be a positive number');
      flags.days = n;
    } else if (arg === '--timeout') {
      const n = Number(needValue('--timeout', i));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--timeout must be a positive number');
      flags.timeoutMs = n;
      i += 1;
    } else if (arg.startsWith('--timeout=')) {
      const n = Number(arg.slice('--timeout='.length));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--timeout must be a positive number');
      flags.timeoutMs = n;
    } else if (arg === '--max-tokens') {
      const n = Number(needValue('--max-tokens', i));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--max-tokens must be a positive number');
      flags.maxTokens = n;
      i += 1;
    } else if (arg.startsWith('--max-tokens=')) {
      const n = Number(arg.slice('--max-tokens='.length));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--max-tokens must be a positive number');
      flags.maxTokens = n;
    } else if (arg === '--output') {
      flags.outputPath = needValue('--output', i);
      i += 1;
    } else if (arg.startsWith('--output=')) {
      flags.outputPath = arg.slice('--output='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return flags;
}

async function main(): Promise<void> {
  let flags: CliFlags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    process.exitCode = 2;
    return;
  }

  if (flags.help) {
    printHelp();
    return;
  }

  if (flags.version) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }

  if (flags.mcp) {
    await serveMcpStdio();
    return;
  }

  try {
    const report = flags.staticPath
      ? await inspectStaticSnapshot(flags.staticPath, {
          tokenizer: flags.tokenizer,
          maxTokens: flags.maxTokens,
          days: flags.days,
        })
      : await analyzeFootprint({
          configPaths: flags.configPaths.length > 0 ? flags.configPaths : undefined,
          includeGlobal: !flags.noGlobal,
          noProbe: flags.noProbe,
          tokenizer: flags.tokenizer,
          days: flags.days,
          timeoutMs: flags.timeoutMs,
          maxTokens: flags.maxTokens,
        });

    const diff = flags.diff ? generatePruningDiff(report) : undefined;

    let output: string;
    if (flags.svgBadge) {
      output = generateSvgBadge(report) + '\n';
    } else if (flags.json) {
      output = formatJson(report, diff) + '\n';
    } else if (flags.markdown) {
      output = formatMarkdown(report, diff);
    } else if (flags.diff && !flags.json && !flags.markdown) {
      output = diff!.unifiedDiff;
    } else {
      output = formatTerminal(report, { showDiff: flags.diff });
    }

    if (flags.outputPath) {
      await fs.writeFile(flags.outputPath, output, 'utf8');
    } else {
      process.stdout.write(output);
    }

    if (report.summary.budgetExceeded) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}

main();

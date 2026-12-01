import { generatePruningDiff } from './diff.js';
import type { FootprintReport, PruningDiff } from './types.js';

export function formatJson(report: FootprintReport, diff?: PruningDiff): string {
  const payload = diff ? { ...report, pruningDiff: diff } : report;
  return JSON.stringify(payload, null, 2);
}

export function formatMarkdown(report: FootprintReport, diff?: PruningDiff): string {
  const lines: string[] = [];
  const s = report.summary;
  const statusIcon = s.budgetExceeded
    ? 'FAIL (Budget Exceeded)'
    : report.diagnostics.some((d) => d.severity === 'error')
      ? 'WARN / ERRORS'
      : 'PASS';

  lines.push(`## MCP Footprint Report (${statusIcon})`);
  lines.push('');
  lines.push(
    `- **Mode**: \`${report.mode}\` | **Tokenizer**: \`${report.tokenizer}\` | **Configs**: ${s.configFileCount} | **Servers**: ${s.activeServerCount} active / ${s.disabledServerCount} disabled / ${s.failedServerCount} failed`
  );
  lines.push(
    `- **Total Context Tax**: **${s.totalTokens.toLocaleString('en-US')} tokens/turn** (\`cl100k_base\`: ${s.totalTokensCl100k.toLocaleString('en-US')}, \`o200k_base\`: ${s.totalTokensO200k.toLocaleString('en-US')}) — ~${s.estimatedTokensPer10Turns.toLocaleString('en-US')} tokens across 10 turns`
  );
  if (s.maxTokensBudget !== undefined) {
    lines.push(
      `- **Budget Gate**: ${s.totalTokens.toLocaleString('en-US')} / ${s.maxTokensBudget.toLocaleString('en-US')} tokens (${s.budgetExceeded ? 'EXCEEDED' : 'WITHIN BUDGET'})`
    );
  }
  if (s.potentialSavingsTokens > 0) {
    lines.push(
      `- **Potential Savings**: ~${s.potentialSavingsTokens.toLocaleString('en-US')} tokens/turn`
    );
  }
  lines.push('');

  if (report.servers.length > 0) {
    lines.push('### Servers');
    lines.push('');
    lines.push('| Server | Client | Transport | Status | Tools | Tokens | Calls |');
    lines.push('|---|---|---|---|---:|---:|---:|');
    for (const srv of report.servers) {
      const calls = srv.callCount === null ? 'n/a' : String(srv.callCount);
      lines.push(
        `| \`${srv.name}\` | ${srv.client} | ${srv.transport} | ${srv.status} | ${srv.toolCount} | ${srv.totalTokens.primary.toLocaleString('en-US')} | ${calls} |`
      );
    }
    lines.push('');
  }

  const allTools = report.servers
    .flatMap((srv) => srv.tools.map((t) => ({ server: srv.name, tool: t })))
    .sort((a, b) => b.tool.tokens.primary - a.tool.tokens.primary)
    .slice(0, 10);

  if (allTools.length > 0) {
    lines.push('### Top Tools by Token Footprint');
    lines.push('');
    lines.push('| Tool | Server | Tokens | Desc Chars | Depth | Unions | Calls |');
    lines.push('|---|---|---:|---:|---:|---:|---:|');
    for (const { server, tool } of allTools) {
      const calls = tool.callCount === null ? 'n/a' : String(tool.callCount);
      lines.push(
        `| \`${tool.name}\` | \`${server}\` | ${tool.tokens.primary.toLocaleString('en-US')} | ${tool.descriptionChars} | ${tool.schemaDepth} | ${tool.unionCount} | ${calls} |`
      );
    }
    lines.push('');
  }

  if (report.diagnostics.length > 0) {
    lines.push('### Diagnostics');
    lines.push('');
    for (const d of report.diagnostics.slice(0, 25)) {
      lines.push(`- **[${d.severity.toUpperCase()}][${d.ruleId}]** ${d.message}`);
    }
    if (report.diagnostics.length > 25) {
      lines.push(`- ... and ${report.diagnostics.length - 25} more diagnostic(s).`);
    }
    lines.push('');
  }

  if (diff && diff.estimatedTokensSaved > 0) {
    lines.push(`### Suggested Pruning Diff (~${diff.estimatedTokensSaved.toLocaleString('en-US')} tokens saved)`);
    lines.push('');
    lines.push('```diff');
    lines.push(diff.unifiedDiff.trimEnd());
    lines.push('```');
    lines.push('');
  }

  return lines.join('\n');
}

export function formatTerminal(
  report: FootprintReport,
  options: { color?: boolean; showDiff?: boolean } = {}
): string {
  const useColor = options.color ?? Boolean(process.stdout.isTTY);
  const bold = (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
  const red = (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s);
  const yellow = (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s);
  const green = (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s);

  const lines: string[] = [];
  const s = report.summary;

  lines.push(bold(`mcp-footprint v${report.version}`) + dim(` (${report.mode}, ${report.tokenizer})`));
  lines.push(
    `Configs: ${s.configFileCount}  Servers: ${s.serverCount} (${s.activeServerCount} active, ${s.disabledServerCount} disabled, ${s.failedServerCount} failed)  Tools: ${s.totalTools}`
  );

  const tokStr = `${s.totalTokens.toLocaleString('en-US')} tokens/turn`;
  const coloredTok = s.budgetExceeded || s.totalTokens >= 20000
    ? red(tokStr)
    : s.totalTokens >= 10000
      ? yellow(tokStr)
      : green(tokStr);

  lines.push(
    `Context Tax: ${coloredTok}  ${dim(`(cl100k=${s.totalTokensCl100k.toLocaleString('en-US')}, o200k=${s.totalTokensO200k.toLocaleString('en-US')})`)}`
  );

  if (s.maxTokensBudget !== undefined) {
    const gate = s.budgetExceeded
      ? red(`EXCEEDED (budget=${s.maxTokensBudget.toLocaleString('en-US')})`)
      : green(`PASS (budget=${s.maxTokensBudget.toLocaleString('en-US')})`);
    lines.push(`Budget Gate: ${gate}`);
  }

  if (report.usageStats.logsDetected) {
    lines.push(
      dim(
        `Session logs: ${report.usageStats.filesScanned} file(s) scanned (${report.usageStats.lookbackDays}d window, ${report.usageStats.totalCallsObserved} tool calls observed)`
      )
    );
  } else {
    lines.push(dim('Session logs: none detected (zombie checks skipped)'));
  }

  lines.push('');

  if (report.servers.length === 0) {
    lines.push('No MCP servers discovered.');
  } else {
    lines.push(bold('Servers:'));
    for (const srv of report.servers) {
      const statusTag =
        srv.status === 'failed'
          ? red(`[${srv.status}]`)
          : srv.status === 'disabled' || srv.status === 'skipped'
            ? dim(`[${srv.status}]`)
            : green(`[${srv.status}]`);
      const calls = srv.callCount === null ? '' : ` calls=${srv.callCount}`;
      lines.push(
        `  - ${bold(srv.name)} ${statusTag} (${srv.client}, ${srv.transport}) — ${srv.toolCount} tools, ${srv.totalTokens.primary.toLocaleString('en-US')} tok${calls}`
      );
      if (srv.error) {
        lines.push(`    ${dim(srv.error)}`);
      }
      if (srv.tools.length > 0) {
        const top = [...srv.tools]
          .sort((a, b) => b.tokens.primary - a.tokens.primary)
          .slice(0, 5);
        for (const t of top) {
          const dup = t.duplicateOf?.length ? yellow(` dup(${t.duplicateOf.join(',')})`) : '';
          lines.push(
            `      • ${t.name}: ${t.tokens.primary} tok (desc=${t.tokens.description}, schema=${t.tokens.schema}, depth=${t.schemaDepth})${dup}`
          );
        }
        if (srv.tools.length > 5) {
          lines.push(dim(`      • ... +${srv.tools.length - 5} more tool(s)`));
        }
      }
    }
  }

  if (report.diagnostics.length > 0) {
    lines.push('');
    lines.push(bold(`Diagnostics (${report.diagnostics.length}):`));
    for (const d of report.diagnostics) {
      const tag =
        d.severity === 'error'
          ? red(`[ERROR:${d.ruleId}]`)
          : d.severity === 'warning'
            ? yellow(`[WARN:${d.ruleId}]`)
            : dim(`[INFO:${d.ruleId}]`);
      lines.push(`  ${tag} ${d.message}`);
    }
  }

  if (options.showDiff) {
    const diff = generatePruningDiff(report);
    lines.push('');
    lines.push(bold(`Pruning Diff (est. savings: ${diff.estimatedTokensSaved.toLocaleString('en-US')} tokens):`));
    lines.push(diff.unifiedDiff.trimEnd());
  }

  return lines.join('\n') + '\n';
}

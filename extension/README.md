# MCP Footprint

Protocol-level **MCP (Model Context Protocol)** context footprint analyzer for VS Code, Cursor, and Windsurf.

Inspect your local MCP server configurations (`Claude Code`, `Cursor`, `VS Code`, `Claude Desktop`, `Windsurf`, `OpenAI Codex`) or offline tool snapshots, measure exact BPE token consumption (`cl100k_base` and `o200k_base`), flag bloated descriptions, complex JSON schemas, duplicate tools, and zombie servers/tools, and apply comment-preserving 1-click config pruning diffs.

## Privacy & Security Guarantees

- **Zero telemetry** — runs 100% locally; makes zero third-party network calls.
- **Secret-safe by design** — redacts `env`, `headers`, `bearer_token_env_var`, URL credentials, and secret CLI flags in all reports.
- **Workspace Trust aware** — defaults to safe `config-only` dry-run mode on startup and blocks live child-process probing in Restricted Mode.
- **Zero prompt retention** — session log correlation reads only numeric tool-call counts (`mcp__<server>__<tool>`), never prompt text or tool arguments.

## Features

- **Status Bar Token Budget**: Displays discovered server count in `config-only` mode (click to probe) or exact token footprint (`tok`) in `live` / `static` mode with warning (`>= 10,000`) and error (`>= 20,000` or budget exceeded) highlights.
- **Context Footprint TreeView**: Browse Summary metrics, Clients, Servers, and Tools sorted descending by token impact with `[ZOMBIE]`, `[DUP]`, `[BLOAT]`, `[COMPLEX]`, `[DISABLED]`, and `[FAILED]` badges.
- **Config Diagnostics & Quick Fixes**: Maps `DESC_BLOAT`, `SCHEMA_COMPLEXITY`, `DUPLICATE_TOOL`, `ZOMBIE_SERVER`, `ZOMBIE_TOOL`, `BUDGET_EXCEEDED`, and `CONFIG_PARSE_ERROR` directly to exact JSON, JSONC, and TOML line/column spans with lightbulb Quick Fixes.
- **Comment-Preserving Surgical Pruning**: Disables redundant tools (`disabledTools` / `disabled_tools`) or unused servers (`disabled`, `enabled = false`, `disabledMcpServers`) via undoable `WorkspaceEdit`s without stripping your JSONC comments or TOML formatting.
- **Static Snapshots & Exports**: Inspect offline `tools/list` or multi-server JSON snapshots and export Markdown, JSON, unified pruning diffs, or standalone SVG badges.

## Commands

- `MCP Footprint: Refresh Configs` (`mcpFootprint.refresh`)
- `MCP Footprint: Probe Live Servers` (`mcpFootprint.probeLive`)
- `MCP Footprint: Toggle Live Probe Mode` (`mcpFootprint.toggleLiveProbe`)
- `MCP Footprint: Inspect Static Snapshot` (`mcpFootprint.inspectSnapshot`)
- `MCP Footprint: Apply Recommended Pruning` (`mcpFootprint.applyPruningDiff`)
- `MCP Footprint: Preview Pruning Diff` (`mcpFootprint.previewPruningDiff`)
- `MCP Footprint: Copy Pruning Diff` (`mcpFootprint.copyPruningDiff`)
- `MCP Footprint: Export Markdown Report` (`mcpFootprint.exportMarkdown`)
- `MCP Footprint: Export JSON Report` (`mcpFootprint.exportJson`)
- `MCP Footprint: Export SVG Badge` (`mcpFootprint.exportSvgBadge`)

## Settings

- `mcpFootprint.probeMode`: `"config-only"` (default) or `"live"`.
- `mcpFootprint.autoProbeOnStartup`: `false` (default).
- `mcpFootprint.tokenizer`: `"cl100k_base"` (default) or `"o200k_base"`.
- `mcpFootprint.warningThreshold`: `10000` (default).
- `mcpFootprint.errorThreshold`: `20000` (default).
- `mcpFootprint.maxTokensBudget`: `0` (default; disabled).
- `mcpFootprint.includeGlobalConfigs`: `true` (default).
- `mcpFootprint.probeTimeoutMs`: `8000` (default).
- `mcpFootprint.lookbackDays`: `30` (default).
- `mcpFootprint.staticSnapshotPath`: `""` (optional static snapshot path).

## Links

- Source & CLI (`npx mcp-footprint`): https://github.com/nodebudget/mcp-footprint
- npm Package: https://www.npmjs.com/package/mcp-footprint

## License

MIT

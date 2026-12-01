# Changelog

## 0.1.3 (2026-12-02)

- Bundles `mcp-footprint@0.1.3` with M5 Tier-5 hardening fixes (redaction of secret paths/values, streaming framed `--mcp` stdio parsing, deterministic diff sorting, and `PROBE_TIMEOUT` / `AUTH_REQUIRED` diagnostic improvements).

## 0.1.2 (2026-12-01)

- Initial release of **MCP Footprint** for VS Code, Cursor, and Windsurf (OpenVSX).
- Bundles `mcp-footprint@0.1.2` protocol-level analyzer core (`cl100k_base` / `o200k_base` BPE token accounting).
- Safe non-blocking activation (`config-only` dry-run default), Workspace Trust gating, static snapshot inspection, and explicit live JSON-RPC 2.0 probing (`stdio`, Streamable HTTP, Legacy HTTP+SSE).
- Status Bar live token budget indicator with warning/error thresholds and rich Markdown tooltip.
- Activity Bar TreeView (`Context Footprint`) grouped by client, server, and tool sorted by token footprint with `[ZOMBIE]`, `[DUP]`, `[BLOAT]`, `[COMPLEX]`, `[DISABLED]`, `[FAILED]`, `[DRY-RUN]` badges.
- JSON/JSONC/TOML RFC 6901 `jsonPointer` range mapper, Problems-panel diagnostics, QuickFix CodeActions, and comment-preserving surgical config pruning (`WorkspaceEdit`).
- Export commands for Markdown reports, JSON reports, Pruning Diff previews, and standalone SVG badges.

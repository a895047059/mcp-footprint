import {
  buildLineIndex,
  listJsoncArrayItems,
  listJsoncObjectProperties,
  listTomlArrayItems,
  locateJsoncSpan,
  locateTomlSpan,
  offsetToPosition,
  parseJsonPointer,
  parseTomlSections,
} from './range-mapper.js';
import type { ClientType, FootprintReport, PruningDiff, ServerAnalysis } from '../../dist/src/index.js';

export interface TextEditOp {
  filePath: string;
  startOffset: number;
  endOffset: number;
  newText: string;
}

export interface ServerEditTarget {
  name: string;
  client: ClientType;
  configPath: string;
  jsonPointer: string;
}

function formatTomlKey(key: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(key)) {
    return key;
  }
  const escaped = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function detectEol(text: string): string {
  const idx = text.indexOf('\n');
  if (idx > 0 && text[idx - 1] === '\r') return '\r\n';
  return '\n';
}

function detectLineIndent(text: string, offset: number): string {
  let lineStart = offset;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') {
    lineStart -= 1;
  }
  let wsEnd = lineStart;
  while (wsEnd < text.length && (text[wsEnd] === ' ' || text[wsEnd] === '\t')) {
    wsEnd += 1;
  }
  return text.slice(lineStart, wsEnd);
}

function inferChildIndent(text: string, objStart: number, objEnd: number, fallbackParentIndent: string): string {
  const props = listJsoncObjectProperties(text, objStart, objEnd);
  if (props.length > 0) {
    const indent = detectLineIndent(text, props[0].keyStart);
    if (indent.length > fallbackParentIndent.length) {
      return indent;
    }
  }
  return `${fallbackParentIndent}  `;
}

function buildInsertIntoJsonObjectEdit(
  filePath: string,
  text: string,
  objStart: number,
  objEnd: number,
  propName: string,
  serializedValue: string
): TextEditOp | null {
  if (text[objStart] !== '{') return null;
  const eol = detectEol(text);
  const parentIndent = detectLineIndent(text, objStart);
  const childIndent = inferChildIndent(text, objStart, objEnd, parentIndent);
  const props = listJsoncObjectProperties(text, objStart, objEnd);
  const keyLiteral = JSON.stringify(propName);

  const isSingleLine = !text.slice(objStart, objEnd).includes('\n');
  if (isSingleLine) {
    if (props.length === 0) {
      return {
        filePath,
        startOffset: objStart + 1,
        endOffset: objStart + 1,
        newText: ` ${keyLiteral}: ${serializedValue} `,
      };
    }
    return {
      filePath,
      startOffset: objStart + 1,
      endOffset: objStart + 1,
      newText: ` ${keyLiteral}: ${serializedValue},`,
    };
  }

  // Multi-line object: insert right after '{' so existing comments/trailing commas remain untouched
  const comma = props.length > 0 ? ',' : '';
  return {
    filePath,
    startOffset: objStart + 1,
    endOffset: objStart + 1,
    newText: `${eol}${childIndent}${keyLiteral}: ${serializedValue}${comma}`,
  };
}

function buildStringArrayMergeEdit(
  filePath: string,
  text: string,
  arrStart: number,
  arrEnd: number,
  valuesToAdd: string[],
  format: 'json' | 'jsonc' | 'toml'
): TextEditOp | null {
  const existingItems =
    format === 'toml'
      ? listTomlArrayItems(text, arrStart, arrEnd)
      : listJsoncArrayItems(text, arrStart, arrEnd);

  const existingValues = existingItems
    .map((item) => item.stringValue)
    .filter((v): v is string => typeof v === 'string');

  const merged = [...existingValues];
  let changed = false;
  for (const v of valuesToAdd) {
    if (!merged.includes(v)) {
      merged.push(v);
      changed = true;
    }
  }
  if (!changed) return null;

  const isMultiLine = text.slice(arrStart, arrEnd).includes('\n');
  const eol = detectEol(text);
  if (isMultiLine && existingItems.length > 0) {
    const arrIndent = detectLineIndent(text, arrStart);
    const itemIndent = detectLineIndent(text, existingItems[0].start) || `${arrIndent}  `;
    const body = merged.map((v) => `${itemIndent}${JSON.stringify(v)}`).join(`,${eol}`);
    return {
      filePath,
      startOffset: arrStart,
      endOffset: arrEnd,
      newText: `[${eol}${body}${eol}${arrIndent}]`,
    };
  }

  return {
    filePath,
    startOffset: arrStart,
    endOffset: arrEnd,
    newText: `[${merged.map((v) => JSON.stringify(v)).join(', ')}]`,
  };
}

function buildTomlRemoveFromArrayEdit(
  filePath: string,
  text: string,
  arrStart: number,
  arrEnd: number,
  valuesToRemove: string[]
): TextEditOp | null {
  const existingItems = listTomlArrayItems(text, arrStart, arrEnd);
  const existingValues = existingItems
    .map((item) => item.stringValue)
    .filter((v): v is string => typeof v === 'string');

  const remaining = existingValues.filter((v) => !valuesToRemove.includes(v));
  if (remaining.length === existingValues.length) return null;

  const isMultiLine = text.slice(arrStart, arrEnd).includes('\n');
  const eol = detectEol(text);
  if (isMultiLine && existingItems.length > 0 && remaining.length > 0) {
    const arrIndent = detectLineIndent(text, arrStart);
    const itemIndent = detectLineIndent(text, existingItems[0].start) || `${arrIndent}  `;
    const body = remaining.map((v) => `${itemIndent}${JSON.stringify(v)}`).join(`,${eol}`);
    return {
      filePath,
      startOffset: arrStart,
      endOffset: arrEnd,
      newText: `[${eol}${body}${eol}${arrIndent}]`,
    };
  }

  return {
    filePath,
    startOffset: arrStart,
    endOffset: arrEnd,
    newText: `[${remaining.map((v) => JSON.stringify(v)).join(', ')}]`,
  };
}

function extractClaudeProjectPath(jsonPointer: string): string | undefined {
  const segs = parseJsonPointer(jsonPointer);
  if (segs.length >= 4 && segs[0] === 'projects') {
    return segs[1];
  }
  return undefined;
}

export function planDisableToolEdits(
  text: string,
  format: 'json' | 'jsonc' | 'toml',
  server: ServerEditTarget,
  toolNames: string[]
): TextEditOp[] {
  const cleanTools = Array.from(new Set(toolNames.filter(Boolean)));
  if (cleanTools.length === 0) return [];

  if (format === 'toml' || server.client === 'codex') {
    if (format === 'toml') {
      return planTomlDisableToolEdits(text, server, cleanTools);
    }
  }

  const pointerSegments = parseJsonPointer(server.jsonPointer);
  const serverSpan = locateJsoncSpan(text, pointerSegments);
  if (!serverSpan.found || serverSpan.valueStart === undefined || serverSpan.valueEnd === undefined) {
    return [];
  }

  const props = listJsoncObjectProperties(text, serverSpan.valueStart, serverSpan.valueEnd);
  const existingProp = props.find((p) => p.key === 'disabledTools' || p.key === 'disabled_tools');

  const edits: TextEditOp[] = [];
  if (existingProp && text[existingProp.valueStart] === '[') {
    const mergeEdit = buildStringArrayMergeEdit(
      server.configPath,
      text,
      existingProp.valueStart,
      existingProp.valueEnd,
      cleanTools,
      format
    );
    if (mergeEdit) edits.push(mergeEdit);
  } else {
    const insertEdit = buildInsertIntoJsonObjectEdit(
      server.configPath,
      text,
      serverSpan.valueStart,
      serverSpan.valueEnd,
      server.client === 'codex' ? 'disabled_tools' : 'disabledTools',
      `[${cleanTools.map((t) => JSON.stringify(t)).join(', ')}]`
    );
    if (insertEdit) edits.push(insertEdit);
  }

  return edits;
}

function planTomlDisableToolEdits(
  text: string,
  server: ServerEditTarget,
  cleanTools: string[]
): TextEditOp[] {
  const pointerSegments = parseJsonPointer(server.jsonPointer);
  const targetSegments = pointerSegments.length > 0 ? pointerSegments : ['mcp_servers', server.name];
  const sections = parseTomlSections(text);
  const section = sections.find(
    (s) =>
      s.path.length === targetSegments.length &&
      s.path.every((seg, idx) => seg === targetSegments[idx])
  );

  const edits: TextEditOp[] = [];
  if (section) {
    const disabledEntry = section.entries.find(
      (e) =>
        e.path.length === targetSegments.length + 1 &&
        (e.path[e.path.length - 1] === 'disabled_tools' ||
          e.path[e.path.length - 1] === 'disabledTools')
    );
    if (disabledEntry && text[disabledEntry.valueStart] === '[') {
      const mergeEdit = buildStringArrayMergeEdit(
        server.configPath,
        text,
        disabledEntry.valueStart,
        disabledEntry.valueEnd,
        cleanTools,
        'toml'
      );
      if (mergeEdit) edits.push(mergeEdit);
    } else {
      const eol = detectEol(text);
      edits.push({
        filePath: server.configPath,
        startOffset: section.headerLineEnd,
        endOffset: section.headerLineEnd,
        newText: `${eol}disabled_tools = [${cleanTools.map((t) => JSON.stringify(t)).join(', ')}]`,
      });
    }

    const enabledEntry = section.entries.find(
      (e) =>
        e.path.length === targetSegments.length + 1 &&
        (e.path[e.path.length - 1] === 'enabled_tools' ||
          e.path[e.path.length - 1] === 'enabledTools')
    );
    if (enabledEntry && text[enabledEntry.valueStart] === '[') {
      const removeEdit = buildTomlRemoveFromArrayEdit(
        server.configPath,
        text,
        enabledEntry.valueStart,
        enabledEntry.valueEnd,
        cleanTools
      );
      if (removeEdit) edits.push(removeEdit);
    }

    return edits;
  }

  // Fallback: dotted key or append section
  const span = locateTomlSpan(text, [...targetSegments, 'disabled_tools']);
  if (span.found && span.valueStart !== undefined && span.valueEnd !== undefined && text[span.valueStart] === '[') {
    const mergeEdit = buildStringArrayMergeEdit(
      server.configPath,
      text,
      span.valueStart,
      span.valueEnd,
      cleanTools,
      'toml'
    );
    if (mergeEdit) edits.push(mergeEdit);
    return edits;
  }

  const eol = detectEol(text);
  const needsLeadingEol = text.length > 0 && !text.endsWith('\n') && !text.endsWith('\r') ? eol : '';
  return [
    {
      filePath: server.configPath,
      startOffset: text.length,
      endOffset: text.length,
      newText: `${needsLeadingEol}${eol}[mcp_servers.${formatTomlKey(server.name)}]${eol}disabled_tools = [${cleanTools.map((t) => JSON.stringify(t)).join(', ')}]${eol}`,
    },
  ];
}

export function planDisableClaudeServersInContainer(
  text: string,
  configPath: string,
  projectPath: string | undefined,
  serverNames: string[]
): TextEditOp[] {
  const cleanNames = Array.from(new Set(serverNames.filter(Boolean)));
  if (cleanNames.length === 0) return [];

  const containerSegments = projectPath ? ['projects', projectPath] : [];
  const containerSpan = locateJsoncSpan(text, containerSegments);
  if (
    !containerSpan.found ||
    containerSpan.valueStart === undefined ||
    containerSpan.valueEnd === undefined
  ) {
    return [];
  }

  const props = listJsoncObjectProperties(text, containerSpan.valueStart, containerSpan.valueEnd);
  const existingProp = props.find((p) => p.key === 'disabledMcpServers');
  if (existingProp && text[existingProp.valueStart] === '[') {
    const mergeEdit = buildStringArrayMergeEdit(
      configPath,
      text,
      existingProp.valueStart,
      existingProp.valueEnd,
      cleanNames,
      'json'
    );
    return mergeEdit ? [mergeEdit] : [];
  }

  const insertEdit = buildInsertIntoJsonObjectEdit(
    configPath,
    text,
    containerSpan.valueStart,
    containerSpan.valueEnd,
    'disabledMcpServers',
    `[${cleanNames.map((n) => JSON.stringify(n)).join(', ')}]`
  );
  return insertEdit ? [insertEdit] : [];
}

export function planDisableServerEdits(
  text: string,
  format: 'json' | 'jsonc' | 'toml',
  server: ServerEditTarget
): TextEditOp[] {
  if (format === 'toml') {
    const pointerSegments = parseJsonPointer(server.jsonPointer);
    const targetSegments = pointerSegments.length > 0 ? pointerSegments : ['mcp_servers', server.name];
    const sections = parseTomlSections(text);
    const section = sections.find(
      (s) =>
        s.path.length === targetSegments.length &&
        s.path.every((seg, idx) => seg === targetSegments[idx])
    );

    if (section) {
      const enabledEntry = section.entries.find(
        (e) => e.path.length === targetSegments.length + 1 && e.path[e.path.length - 1] === 'enabled'
      );
      if (enabledEntry) {
        const currentVal = text.slice(enabledEntry.valueStart, enabledEntry.valueEnd).trim();
        if (currentVal === 'false') return [];
        return [
          {
            filePath: server.configPath,
            startOffset: enabledEntry.valueStart,
            endOffset: enabledEntry.valueEnd,
            newText: 'false',
          },
        ];
      }
      const eol = detectEol(text);
      return [
        {
          filePath: server.configPath,
          startOffset: section.headerLineEnd,
          endOffset: section.headerLineEnd,
          newText: `${eol}enabled = false`,
        },
      ];
    }

    const dottedEnabled = locateTomlSpan(text, [...targetSegments, 'enabled']);
    if (
      dottedEnabled.found &&
      dottedEnabled.valueStart !== undefined &&
      dottedEnabled.valueEnd !== undefined
    ) {
      return [
        {
          filePath: server.configPath,
          startOffset: dottedEnabled.valueStart,
          endOffset: dottedEnabled.valueEnd,
          newText: 'false',
        },
      ];
    }

    const eol = detectEol(text);
    const needsLeadingEol = text.length > 0 && !text.endsWith('\n') && !text.endsWith('\r') ? eol : '';
    return [
      {
        filePath: server.configPath,
        startOffset: text.length,
        endOffset: text.length,
        newText: `${needsLeadingEol}${eol}[mcp_servers.${formatTomlKey(server.name)}]${eol}enabled = false${eol}`,
      },
    ];
  }

  if (server.client === 'claude-code') {
    const projPath = extractClaudeProjectPath(server.jsonPointer);
    return planDisableClaudeServersInContainer(text, server.configPath, projPath, [server.name]);
  }

  // VS Code, Cursor, Claude Desktop, Windsurf, Codex JSON, Custom
  const pointerSegments = parseJsonPointer(server.jsonPointer);
  const serverSpan = locateJsoncSpan(text, pointerSegments);
  if (!serverSpan.found || serverSpan.valueStart === undefined || serverSpan.valueEnd === undefined) {
    return [];
  }

  const props = listJsoncObjectProperties(text, serverSpan.valueStart, serverSpan.valueEnd);
  const disabledProp = props.find((p) => p.key === 'disabled');
  if (disabledProp) {
    const current = text.slice(disabledProp.valueStart, disabledProp.valueEnd).trim();
    if (current === 'true') return [];
    return [
      {
        filePath: server.configPath,
        startOffset: disabledProp.valueStart,
        endOffset: disabledProp.valueEnd,
        newText: 'true',
      },
    ];
  }

  const insertEdit = buildInsertIntoJsonObjectEdit(
    server.configPath,
    text,
    serverSpan.valueStart,
    serverSpan.valueEnd,
    'disabled',
    'true'
  );
  return insertEdit ? [insertEdit] : [];
}

function makeSrvKey(srv: Pick<ServerAnalysis, 'configPath' | 'jsonPointer' | 'name'>): string {
  return `${srv.configPath}#${srv.jsonPointer || srv.name}`;
}

export function planPruningDiffEdits(
  fileContentsByPath: Map<string, { text: string; format: 'json' | 'jsonc' | 'toml' }>,
  report: FootprintReport,
  diff: PruningDiff
): TextEditOp[] {
  const edits: TextEditOp[] = [];
  const serverByKey = new Map<string, ServerAnalysis>();
  const serversByPathAndName = new Map<string, ServerAnalysis>();

  for (const srv of report.servers) {
    serverByKey.set(makeSrvKey(srv), srv);
    serversByPathAndName.set(`${srv.configPath}::${srv.name}`, srv);
  }

  // Group claude-code disabledMcpServers additions per (configPath, projPath) to prevent overlapping array edits
  const claudeBatchMap = new Map<
    string,
    { configPath: string; projPath: string | undefined; names: string[] }
  >();

  for (const srvDisable of diff.serversToDisable) {
    const fileEntry = fileContentsByPath.get(srvDisable.configPath);
    if (!fileEntry) continue;

    const matched = serversByPathAndName.get(`${srvDisable.configPath}::${srvDisable.name}`);
    const target: ServerEditTarget = {
      name: srvDisable.name,
      client: srvDisable.client,
      configPath: srvDisable.configPath,
      jsonPointer: matched?.jsonPointer ?? '',
    };

    if (target.client === 'claude-code' && fileEntry.format !== 'toml') {
      const projPath = extractClaudeProjectPath(target.jsonPointer);
      const batchKey = `${target.configPath}::${projPath ?? ''}`;
      const existing = claudeBatchMap.get(batchKey) ?? {
        configPath: target.configPath,
        projPath,
        names: [],
      };
      existing.names.push(target.name);
      claudeBatchMap.set(batchKey, existing);
      continue;
    }

    edits.push(...planDisableServerEdits(fileEntry.text, fileEntry.format, target));
  }

  for (const batch of claudeBatchMap.values()) {
    const fileEntry = fileContentsByPath.get(batch.configPath);
    if (!fileEntry) continue;
    edits.push(
      ...planDisableClaudeServersInContainer(
        fileEntry.text,
        batch.configPath,
        batch.projPath,
        batch.names
      )
    );
  }

  for (const [srvKey, toolEntry] of Object.entries(diff.toolsToDisableByServer)) {
    const fileEntry = fileContentsByPath.get(toolEntry.configPath);
    if (!fileEntry) continue;
    const matched =
      serverByKey.get(srvKey) ??
      serversByPathAndName.get(`${toolEntry.configPath}::${toolEntry.serverName}`);

    const target: ServerEditTarget = {
      name: toolEntry.serverName,
      client: toolEntry.client,
      configPath: toolEntry.configPath,
      jsonPointer: matched?.jsonPointer ?? '',
    };
    edits.push(...planDisableToolEdits(fileEntry.text, fileEntry.format, target, toolEntry.tools));
  }

  return edits;
}

export function applyTextEditOps(text: string, ops: TextEditOp[]): string {
  const sorted = [...ops].sort((a, b) => b.startOffset - a.startOffset || b.endOffset - a.endOffset);
  let result = text;
  let lastStart = Infinity;
  for (const op of sorted) {
    if (op.endOffset > lastStart) {
      throw new Error(`Overlapping TextEditOp detected at [${op.startOffset}, ${op.endOffset}]`);
    }
    result = result.slice(0, op.startOffset) + op.newText + result.slice(op.endOffset);
    lastStart = op.startOffset;
  }
  return result;
}

export function editOpsToVscodeRangeOps(
  text: string,
  ops: TextEditOp[]
): Array<{
  filePath: string;
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  newText: string;
}> {
  const lineStarts = buildLineIndex(text);
  return ops.map((op) => {
    const start = offsetToPosition(lineStarts, op.startOffset, text.length);
    const end = offsetToPosition(lineStarts, op.endOffset, text.length);
    return {
      filePath: op.filePath,
      startLine: start.line,
      startChar: start.character,
      endLine: end.line,
      endChar: end.character,
      newText: op.newText,
    };
  });
}

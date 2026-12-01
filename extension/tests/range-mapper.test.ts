import assert from 'node:assert/strict';
import test from 'node:test';
import {
  locateJsoncSpan,
  locateTomlSpan,
  parseJsonPointer,
  resolveDiagnosticRange,
} from '../src/range-mapper.js';

test('parseJsonPointer decodes RFC 6901 ~1 and ~0 escapes in exact order', () => {
  assert.deepEqual(parseJsonPointer(''), []);
  assert.deepEqual(
    parseJsonPointer('/projects/~1Users~1dev~1my.app/mcpServers/git~0hub'),
    ['projects', '/Users/dev/my.app', 'mcpServers', 'git~hub']
  );
  // ~01 must become ~1, not /
  assert.deepEqual(parseJsonPointer('/servers/a~01b'), ['servers', 'a~1b']);
});

test('locateJsoncSpan handles BOM, line/block comments, trailing commas, and dotted/escaped keys', () => {
  const jsonc =
    '\uFEFF{\n' +
    '  // Top comment\n' +
    '  "mcp.servers": {\n' +
    '    /* Block comment */\n' +
    '    "my.server/v1": {\n' +
    '      "command": "npx",\n' +
    '    },\n' +
    '  },\n' +
    '}\n';

  const span = locateJsoncSpan(jsonc, ['mcp.servers', 'my.server/v1']);
  assert.equal(span.found, true);
  assert.equal(jsonc.slice(span.keyStart, span.keyEnd), '"my.server/v1"');

  const coords = resolveDiagnosticRange(jsonc, 'jsonc', {
    ruleId: 'DESC_BLOAT',
    message: 'bloated',
    jsonPointer: '/mcp.servers/my.server~1v1',
  });
  assert.equal(coords.startLine, 4);
  assert.equal(coords.startChar, 4);
});

test('locateJsoncSpan resolves Claude ~/.claude.json projects[*].mcpServers pointers', () => {
  const text = JSON.stringify(
    {
      projects: {
        '/Users/alice/repo.v2': {
          mcpServers: {
            context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
          },
        },
      },
    },
    null,
    2
  );

  const coords = resolveDiagnosticRange(text, 'json', {
    ruleId: 'ZOMBIE_SERVER',
    message: '0 calls',
    jsonPointer: '/projects/~1Users~1alice~1repo.v2/mcpServers/context7',
  });
  const lineText = text.split('\n')[coords.startLine];
  assert.ok(lineText.includes('"context7"'), `Unexpected line: ${lineText}`);
});

test('locateTomlSpan handles bare keys, quoted/literal keys, subtables, and dotted keys', () => {
  const toml = [
    '# Codex config',
    '[mcp_servers.alpha]',
    'command = "npx"',
    'disabled_tools = ["noisy"]',
    '',
    '[mcp_servers.alpha.env]',
    'LOG_LEVEL = "info"',
    '',
    '[mcp_servers."my.quoted/srv"]',
    'command = "node"',
    '',
    "[mcp_servers.'lit.srv']",
    'command = "python3"',
    '',
    '[mcp_servers]',
    'inline_srv = { command = "uvx", args = ["pkg"] }',
  ].join('\n');

  const alpha = locateTomlSpan(toml, ['mcp_servers', 'alpha']);
  assert.equal(alpha.found, true);
  assert.equal(toml.slice(alpha.keyStart, alpha.keyEnd), 'mcp_servers.alpha');
  // ownSectionEnd stops right before [mcp_servers.alpha.env]
  const alphaBody = toml.slice(alpha.valueStart, alpha.ownSectionEnd);
  assert.ok(!alphaBody.includes('LOG_LEVEL'), 'ownSectionEnd must not leak into subtable');

  const quoted = locateTomlSpan(toml, ['mcp_servers', 'my.quoted/srv']);
  assert.equal(quoted.found, true);
  assert.ok(toml.slice(quoted.keyStart, quoted.keyEnd).includes('"my.quoted/srv"'));

  const literal = locateTomlSpan(toml, ['mcp_servers', 'lit.srv']);
  assert.equal(literal.found, true);
  assert.ok(toml.slice(literal.keyStart, literal.keyEnd).includes("'lit.srv'"));

  const inline = locateTomlSpan(toml, ['mcp_servers', 'inline_srv']);
  assert.equal(inline.found, true);
  assert.equal(toml.slice(inline.keyStart, inline.keyEnd), 'inline_srv');
});

test('resolveDiagnosticRange pinpoints CONFIG_PARSE_ERROR in JSONC and TOML', () => {
  const badJsonc = [
    '{',
    '  // a long comment that would shift stripped offsets',
    '  "mcpServers": {',
    '    "broken": "missing_brace"',
    '  // oops',
  ].join('\n');
  const jsonCoords = resolveDiagnosticRange(badJsonc, 'jsonc', {
    ruleId: 'CONFIG_PARSE_ERROR',
    message: 'JSON/JSONC parse error (Unexpected end of JSON input)',
    jsonPointer: '',
  });
  assert.ok(jsonCoords.startLine >= 0);

  const badJsoncComment = '{\n  // valid\n  /* unclosed comment\n  "a": 1\n}';
  const commentCoords = resolveDiagnosticRange(badJsoncComment, 'jsonc', {
    ruleId: 'CONFIG_PARSE_ERROR',
    message: 'JSON/JSONC parse error (UnexpectedEndOfComment at offset 15)',
    jsonPointer: '',
  });
  assert.equal(commentCoords.startLine, 2);

  const badToml = 'title = "ok"\n[mcp_servers.\nbad = 1\n';
  const tomlCoords = resolveDiagnosticRange(badToml, 'toml', {
    ruleId: 'CONFIG_PARSE_ERROR',
    message: 'TOML parse error: 2:13: Invalid key',
    jsonPointer: '',
  });
  assert.equal(tomlCoords.startLine, 1);
  assert.equal(tomlCoords.startChar, 12);
});

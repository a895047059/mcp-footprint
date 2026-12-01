import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverConfigs } from '../src/index.js';
import { redactSecretPatterns, sanitizeArgs } from '../src/redaction.js';

async function withTempWorkspace(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-disc-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('discovers all 6 clients, JSONC, TOML, RFC6901 pointers, and redacts all secrets', async () => {
  await withTempWorkspace(async (root) => {
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'workspace');
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });

    // 1. Claude Code ~/.claude.json (top-level + projects + disabledMcpServers)
    await fs.writeFile(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          '@scope/global-srv': {
            command: 'npx',
            args: ['-y', '@scope/global-srv', '--token', 'ghp_superSecretToken123456', '--api-key=sk-proj-secretValue999'],
            env: { GITHUB_TOKEN: 'ghp_anotherSecret123456', OPENAI_API_KEY: 'sk-live-abc123456' },
          },
        },
        projects: {
          '/Users/dev/my~project': {
            mcpServers: {
              'proj/srv': {
                type: 'http',
                url: 'https://alice:hunter2@mcp.example.com/v1/mcp?api_key=secretQ123&env=prod',
                headers: { Authorization: 'Bearer superSecretBearerToken123' },
              },
              disabledProjSrv: {
                command: 'node',
                args: ['server.js'],
              },
            },
            disabledMcpServers: ['disabledProjSrv'],
          },
        },
      }),
      'utf8'
    );

    // 2. Workspace ./.mcp.json
    await fs.writeFile(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          workspaceClaude: {
            command: 'node',
            args: ['local.js', '${WORKSPACE_ARG}'],
          },
        },
      }),
      'utf8'
    );

    // 3. Cursor ~/.cursor/mcp.json + ./.cursor/mcp.json
    await fs.mkdir(path.join(homeDir, '.cursor'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          cursorGlobal: { command: 'uvx', args: ['mcp-server-git'], disabled: true },
        },
      }),
      'utf8'
    );

    // 4. VS Code User mcp.json + workspace .vscode/settings.json (JSONC with comments & trailing commas)
    const vscodeUserDir = path.join(homeDir, 'Library', 'Application Support', 'Code', 'User');
    await fs.mkdir(vscodeUserDir, { recursive: true });
    await fs.writeFile(
      path.join(vscodeUserDir, 'mcp.json'),
      `{
        // VS Code user MCP servers
        "inputs": [{ "id": "apiKey", "type": "promptString", "password": true }],
        "servers": {
          "vscode/linear": {
            "type": "http",
            "url": "https://mcp.linear.app/mcp",
            "headers": { "Authorization": "Bearer \${input:apiKey}" },
          },
        },
      }`,
      'utf8'
    );

    await fs.mkdir(path.join(cwd, '.vscode'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.vscode', 'settings.json'),
      `{
        // Dotted and nested settings
        "mcp.servers": {
          "dottedServer": { "command": "node", "args": ["a.js"], },
        },
        "mcp": {
          "servers": {
            "nestedServer": { "command": "node", "args": ["b.js"], },
          },
        },
      }`,
      'utf8'
    );

    // 5. Claude Desktop
    const claudeDeskDir = path.join(homeDir, 'Library', 'Application Support', 'Claude');
    await fs.mkdir(claudeDeskDir, { recursive: true });
    await fs.writeFile(
      path.join(claudeDeskDir, 'claude_desktop_config.json'),
      JSON.stringify({
        mcpServers: {
          desktopFs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
        },
      }),
      'utf8'
    );

    // 6. Windsurf
    await fs.mkdir(path.join(homeDir, '.codeium', 'windsurf'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          windsurfRemote: { serverUrl: 'https://windsurf.example.com/sse' },
        },
      }),
      'utf8'
    );

    // 7. Codex TOML
    await fs.mkdir(path.join(homeDir, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.codex', 'config.toml'),
      `
[mcp_servers.codex_docs]
command = "npx"
args = ["-y", "docs-mcp"]
enabled = true
enabled_tools = ["search"]
disabled_tools = ["delete_all"]
startup_timeout_sec = 12

[mcp_servers.codex_docs.env]
CODEX_SECRET = "AKIAIOSFODNN7EXAMPLE"

[mcp_servers.codex_remote]
url = "https://codex-mcp.example.com/mcp"
bearer_token_env_var = "MISSING_BEARER_VAR"
enabled = false
`,
      'utf8'
    );

    const res = await discoverConfigs({
      cwd,
      homeDir,
      platform: 'darwin',
      env: {},
      includeGlobal: true,
    });

    assert.equal(res.diagnostics.length, 0);
    assert.ok(res.servers.length >= 10, `expected >=10 servers, got ${res.servers.length}`);

    // Verify RFC 6901 jsonPointer escaping for / and ~
    const globalScoped = res.servers.find((s) => s.name === '@scope/global-srv');
    assert.ok(globalScoped);
    assert.equal(globalScoped.jsonPointer, '/mcpServers/@scope~1global-srv');

    const projSrv = res.servers.find((s) => s.name === 'proj/srv');
    assert.ok(projSrv);
    assert.equal(projSrv.jsonPointer, '/projects/~1Users~1dev~1my~0project/mcpServers/proj~1srv');
    assert.equal(projSrv.sanitizedUrl, 'https://[REDACTED]:[REDACTED]@mcp.example.com/v1/mcp?api_key=[REDACTED]&env=[REDACTED]');

    const disabledProj = res.servers.find((s) => s.name === 'disabledProjSrv');
    assert.ok(disabledProj);
    assert.equal(disabledProj.enabled, false);

    const vscodeLinear = res.servers.find((s) => s.name === 'vscode/linear');
    assert.ok(vscodeLinear);
    assert.equal(vscodeLinear.jsonPointer, '/servers/vscode~1linear');
    assert.ok(vscodeLinear.unexpandedVars.includes('input:apiKey'));

    const dotted = res.servers.find((s) => s.name === 'dottedServer');
    assert.ok(dotted);
    assert.equal(dotted.jsonPointer, '/mcp.servers/dottedServer');

    const nested = res.servers.find((s) => s.name === 'nestedServer');
    assert.ok(nested);
    assert.equal(nested.jsonPointer, '/mcp/servers/nestedServer');

    const codexDocs = res.servers.find((s) => s.name === 'codex_docs');
    assert.ok(codexDocs);
    assert.equal(codexDocs.client, 'codex');
    assert.equal(codexDocs.format, 'toml');
    assert.deepEqual(codexDocs.enabledTools, ['search']);
    assert.deepEqual(codexDocs.disabledTools, ['delete_all']);
    assert.deepEqual(codexDocs.envKeys, ['CODEX_SECRET']);

    const codexRemote = res.servers.find((s) => s.name === 'codex_remote');
    assert.ok(codexRemote);
    assert.equal(codexRemote.enabled, false);
    assert.ok(codexRemote.unexpandedVars.includes('MISSING_BEARER_VAR'));

    // CRITICAL: verify ZERO raw secret strings survive anywhere in serialized result
    const serialized = JSON.stringify(res);
    for (const secret of [
      'ghp_superSecretToken123456',
      'ghp_anotherSecret123456',
      'sk-proj-secretValue999',
      'sk-live-abc123456',
      'hunter2',
      'secretQ123',
      'superSecretBearerToken123',
      'AKIAIOSFODNN7EXAMPLE',
    ]) {
      assert.equal(serialized.includes(secret), false, `Secret leaked in discovery result: ${secret}`);
    }
  });
});

test('emits CONFIG_PARSE_ERROR for malformed JSON/TOML without crashing', async () => {
  await withTempWorkspace(async (root) => {
    const badJson = path.join(root, 'bad.json');
    const badToml = path.join(root, 'bad.toml');
    const badComment = path.join(root, 'bad-comment.jsonc');
    await fs.writeFile(badJson, '{ "mcpServers": ', 'utf8');
    await fs.writeFile(badToml, '[mcp_servers.broken\ncommand = ', 'utf8');
    await fs.writeFile(badComment, '{ "mcpServers": {}, /* unterminated', 'utf8');

    const res = await discoverConfigs({
      cwd: root,
      configPaths: [badJson, badToml, badComment],
      env: {},
    });

    assert.equal(res.diagnostics.length, 3);
    assert.ok(res.diagnostics.every((d) => d.ruleId === 'CONFIG_PARSE_ERROR'));
  });
});

test('emits CONFIG_PARSE_ERROR when explicit --config path does not exist', async () => {
  await withTempWorkspace(async (root) => {
    const missingPath = path.join(root, 'does-not-exist.json');
    const res = await discoverConfigs({
      cwd: root,
      configPaths: [missingPath],
      includeGlobal: false,
      env: {},
    });

    assert.equal(res.configs.length, 1);
    assert.equal(res.configs[0].exists, false);
    assert.equal(res.diagnostics.length, 1);
    assert.equal(res.diagnostics[0].ruleId, 'CONFIG_PARSE_ERROR');
    assert.equal(res.diagnostics[0].configPath, missingPath);
    assert.ok(res.diagnostics[0].message.includes('not found'));
  });
});

test('redacts -H and -h header flags (space-separated and =) in sanitizedArgs', async () => {
  await withTempWorkspace(async (root) => {
    const cfgPath = path.join(root, 'mcp-remote.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          remoteSpaceEq: {
            command: 'npx',
            args: [
              '-y',
              'mcp-remote',
              'https://example.com/mcp',
              '-H',
              'X-Api-Key: leakMe999',
              '-h=X-Lower: leakLower888',
            ],
          },
          remoteMixed: {
            command: 'npx',
            args: [
              '-y',
              'mcp-remote',
              'https://example.com/mcp2',
              '-H=X-Eq-Key: leakEq777',
              '-h',
              'X-Space-Lower: leakSpace666',
              '-H',
              '${MY_DYNAMIC_HEADER}',
            ],
          },
        },
      }),
      'utf8'
    );

    const res = await discoverConfigs({
      cwd: root,
      configPaths: [cfgPath],
      includeGlobal: false,
      env: {},
    });

    assert.equal(res.diagnostics.length, 0);
    assert.equal(res.servers.length, 2);

    const s1 = res.servers.find((s) => s.name === 'remoteSpaceEq')!;
    assert.deepEqual(s1.sanitizedArgs, [
      '-y',
      'mcp-remote',
      'https://example.com/mcp',
      '-H',
      '[REDACTED]',
      '-h=[REDACTED]',
    ]);

    const s2 = res.servers.find((s) => s.name === 'remoteMixed')!;
    assert.deepEqual(s2.sanitizedArgs, [
      '-y',
      'mcp-remote',
      'https://example.com/mcp2',
      '-H=[REDACTED]',
      '-h',
      '[REDACTED]',
      '-H',
      '${MY_DYNAMIC_HEADER}',
    ]);

    const serialized = JSON.stringify(res);
    for (const secret of ['leakMe999', 'leakLower888', 'leakEq777', 'leakSpace666']) {
      assert.equal(serialized.includes(secret), false, `Header secret leaked: ${secret}`);
    }
  });
});

test('T5-08: sanitizeArgs redacts space-separated --*-token / --*-password / --*-api-key flags while preserving --max-tokens / --token-limit', () => {
  const input = [
    '--github-token',
    'ghp_secret_123',
    '--db-password',
    'hunter2',
    '--custom-api-key',
    'secret_key_val',
    '--custom-secret=inline_sec',
    '--max-tokens',
    '4096',
    '--token-limit=8192',
    '--token-budget',
    '2000',
  ];
  assert.deepEqual(sanitizeArgs(input), [
    '--github-token',
    '[REDACTED]',
    '--db-password',
    '[REDACTED]',
    '--custom-api-key',
    '[REDACTED]',
    '--custom-secret=[REDACTED]',
    '--max-tokens',
    '4096',
    '--token-limit=8192',
    '--token-budget',
    '2000',
  ]);
});

test('T5-R2-02: redactSecretPatterns redacts --*-credential, --*-passphrase, and mid-flag secret names while preserving --max-tokens', () => {
  const raw =
    'cmd --token=x --auth-token secret1 --api-key=secret2 --custom-credential secret3 --vault-passphrase secret4 --token-value=secret5 --max-tokens 4096 --token-limit=8192';
  const redacted = redactSecretPatterns(raw);
  assert.equal(
    redacted,
    'cmd --token=[REDACTED] --auth-token [REDACTED] --api-key=[REDACTED] --custom-credential [REDACTED] --vault-passphrase [REDACTED] --token-value=[REDACTED] --max-tokens 4096 --token-limit=8192'
  );
  for (const leaked of ['secret1', 'secret2', 'secret3', 'secret4', 'secret5']) {
    assert.equal(redacted.includes(leaked), false, `Secret leaked: ${leaked}`);
  }
});

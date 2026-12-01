import { analyzeFootprint, inspectStaticSnapshot, PACKAGE_VERSION } from './analyzer.js';
import { generatePruningDiff } from './diff.js';
import { DEFAULT_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from './probe.js';

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const MCP_SERVER_TOOLS = [
  {
    name: 'inspect_mcp_snapshot',
    description:
      'Count BPE tokens and detect bloat in a static MCP tools/list or servers JSON snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        snapshot_json: { type: 'string' },
        max_tokens: { type: 'number' },
      },
      required: ['snapshot_json'],
    },
  },
  {
    name: 'analyze_mcp_config',
    description:
      'Inspect local MCP configs and report per-server token footprint and diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        config_path: { type: 'string' },
        probe: { type: 'boolean' },
      },
    },
  },
  {
    name: 'diff_mcp_budget',
    description: 'Generate a pruning diff to cut unused or bloated MCP tools.',
    inputSchema: {
      type: 'object',
      properties: {
        snapshot_json: { type: 'string' },
        config_path: { type: 'string' },
      },
    },
  },
] as const;

export async function handleMcpRequest(req: RpcRequest): Promise<Record<string, unknown> | null> {
  const method = req.method;
  const id = req.id;

  if (!method || typeof method !== 'string') {
    if (id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  if (method.startsWith('notifications/') || id === undefined) {
    return null;
  }

  if (method === 'initialize') {
    const clientProto =
      req.params && typeof req.params.protocolVersion === 'string'
        ? req.params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientProto)
      ? clientProto
      : DEFAULT_PROTOCOL_VERSION;

    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: 'mcp-footprint',
          version: PACKAGE_VERSION,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_SERVER_TOOLS },
    };
  }

  if (method === 'tools/call') {
    const params = req.params ?? {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      if (toolName === 'inspect_mcp_snapshot') {
        const snapshotJson = args.snapshot_json;
        if (typeof snapshotJson !== 'string' || !snapshotJson.trim()) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'snapshot_json string is required' },
          };
        }
        const maxTokens = typeof args.max_tokens === 'number' ? args.max_tokens : undefined;
        const report = await inspectStaticSnapshot(snapshotJson, { maxTokens });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
          },
        };
      }

      if (toolName === 'analyze_mcp_config') {
        const configPath = typeof args.config_path === 'string' ? args.config_path : undefined;
        const shouldProbe = args.probe === true;
        const report = await analyzeFootprint({
          configPaths: configPath ? [configPath] : undefined,
          noProbe: !shouldProbe,
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
          },
        };
      }

      if (toolName === 'diff_mcp_budget') {
        const snapshotJson = typeof args.snapshot_json === 'string' ? args.snapshot_json : undefined;
        const configPath = typeof args.config_path === 'string' ? args.config_path : undefined;
        const report = snapshotJson
          ? await inspectStaticSnapshot(snapshotJson)
          : await analyzeFootprint({
              configPaths: configPath ? [configPath] : undefined,
              noProbe: !configPath,
            });
        const diff = generatePruningDiff(report);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }],
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${toolName}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: (err as Error).message }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export async function serveMcpStdio(): Promise<void> {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  const writeResponse = (resp: Record<string, unknown>) => {
    const json = JSON.stringify(resp);
    if (useContentLength) {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const processMessage = async (rawJson: string) => {
    let parsed: RpcRequest;
    try {
      parsed = JSON.parse(rawJson) as RpcRequest;
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    const reply = await handleMcpRequest(parsed);
    if (reply) {
      writeResponse(reply);
    }
  };

  let chain = Promise.resolve();

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const asStr = buffer.toString('utf8');
      if (asStr.startsWith('Content-Length:')) {
        useContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const sepLen = headerEnd !== -1 ? 4 : 2;
        const altEnd = headerEnd !== -1 ? headerEnd : buffer.indexOf('\n\n');
        if (altEnd === -1) return;

        const headerStr = buffer.slice(0, altEnd).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.slice(altEnd + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(match[1], 10);
        const bodyStart = altEnd + sepLen;
        if (buffer.length < bodyStart + contentLen) return;

        const body = buffer.slice(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.slice(bodyStart + contentLen);
        chain = chain.then(() => processMessage(body));
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).toString('utf8').replace(/\r$/, '').trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      chain = chain.then(() => processMessage(line));
    }
  };

  await new Promise<void>((resolve) => {
    process.stdin.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      drainBuffer();
    });
    process.stdin.on('end', () => {
      chain.finally(() => resolve());
    });
    process.stdin.resume();
  });
}

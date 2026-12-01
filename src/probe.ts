import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redactSecretPatterns, resolveTemplateValue } from './redaction.js';
import type { RuntimeProbeSpec } from './discovery.js';
import type {
  PromptDefinition,
  ResourceDefinition,
  ResourceTemplateDefinition,
  ToolDefinition,
} from './types.js';

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

const MAX_PAGINATION_PAGES = 50;
const STDERR_LIMIT_BYTES = 4096;

export interface ProbeResult {
  ok: boolean;
  transport: 'stdio' | 'http' | 'sse';
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  tools: ToolDefinition[];
  resources: ResourceDefinition[];
  resourceTemplates: ResourceTemplateDefinition[];
  prompts: PromptDefinition[];
  stdoutPollutionCount: number;
  error?: string;
  errorCode?: 'PROBE_TIMEOUT' | 'PROBE_FAILED' | 'AUTH_REQUIRED' | 'ENV_VAR_UNRESOLVED';
  unresolvedVars?: string[];
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

class JsonRpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

class AuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
  }
}

class ProbeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
  }
}

class FallbackToLegacySseError extends Error {
  constructor(message: string) {
    super(message);
  }
}

type RpcCaller = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function resolveRuntimeSpec(
  spec: RuntimeProbeSpec,
  baseEnv: NodeJS.ProcessEnv
): {
  command?: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  url?: string;
  headers: Record<string, string>;
  unresolvedVars: string[];
  authUnresolved: boolean;
} {
  const unresolvedSet = new Set<string>();
  let authUnresolved = false;

  const resolvedEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      const r = resolveTemplateValue(v, baseEnv);
      r.unresolved.forEach((u) => unresolvedSet.add(u));
      resolvedEnv[k] = r.resolved;
    }
  }

  let command = spec.command;
  if (command) {
    const r = resolveTemplateValue(command, resolvedEnv);
    r.unresolved.forEach((u) => unresolvedSet.add(u));
    command = r.resolved;
  }

  const args: string[] = [];
  for (const a of spec.args ?? []) {
    const r = resolveTemplateValue(a, resolvedEnv);
    r.unresolved.forEach((u) => unresolvedSet.add(u));
    args.push(r.resolved);
  }

  let url = spec.url;
  if (url) {
    const r = resolveTemplateValue(url, resolvedEnv);
    r.unresolved.forEach((u) => unresolvedSet.add(u));
    url = r.resolved;
  }

  const headers: Record<string, string> = {};
  if (spec.headers) {
    for (const [k, v] of Object.entries(spec.headers)) {
      const r = resolveTemplateValue(v, resolvedEnv);
      if (r.unresolved.length > 0) {
        r.unresolved.forEach((u) => unresolvedSet.add(u));
        if (/auth|token|key|secret/i.test(k)) {
          authUnresolved = true;
        }
      }
      headers[k] = r.resolved;
    }
  }

  if (spec.envHttpHeaders) {
    for (const [headerName, envVarName] of Object.entries(spec.envHttpHeaders)) {
      const val = resolvedEnv[envVarName];
      if (!val) {
        unresolvedSet.add(envVarName);
        authUnresolved = true;
      } else {
        headers[headerName] = val;
      }
    }
  }

  if (spec.bearerTokenEnvVar) {
    const val = resolvedEnv[spec.bearerTokenEnvVar];
    if (!val) {
      unresolvedSet.add(spec.bearerTokenEnvVar);
      authUnresolved = true;
    } else if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${val}`;
    }
  }

  return {
    command,
    args,
    env: resolvedEnv,
    url,
    headers,
    unresolvedVars: Array.from(unresolvedSet),
    authUnresolved,
  };
}

async function paginateList<T>(
  rpc: RpcCaller,
  method: string,
  resultKey: string
): Promise<T[]> {
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined = undefined;

  for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
    let res: Record<string, unknown>;
    try {
      res = await rpc(method, cursor ? { cursor } : {});
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return items;
      }
      throw err;
    }

    const batch = res[resultKey];
    if (Array.isArray(batch)) {
      for (const entry of batch) {
        if (isPlainObject(entry)) {
          items.push(entry as T);
        }
      }
    }

    const nextCursor = typeof res.nextCursor === 'string' ? res.nextCursor : '';
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return items;
}

function applyClientToolFilters(
  tools: ToolDefinition[],
  spec: RuntimeProbeSpec
): ToolDefinition[] {
  let out = tools;
  if (spec.enabledTools && spec.enabledTools.length > 0) {
    const allow = new Set(spec.enabledTools);
    out = out.filter((t) => allow.has(t.name));
  }
  if (spec.disabledTools && spec.disabledTools.length > 0) {
    const deny = new Set(spec.disabledTools);
    out = out.filter((t) => !deny.has(t.name));
  }
  return out;
}

async function collectMcpCapabilities(
  rpc: RpcCaller,
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>,
  clientVersion: string,
  spec: RuntimeProbeSpec
): Promise<Omit<ProbeResult, 'ok' | 'transport' | 'stdoutPollutionCount'>> {
  const initRes = await rpc('initialize', {
    protocolVersion: DEFAULT_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: {
      name: 'mcp-footprint',
      version: clientVersion,
    },
  });

  const protocolVersion =
    typeof initRes.protocolVersion === 'string' ? initRes.protocolVersion : DEFAULT_PROTOCOL_VERSION;
  const serverInfo = isPlainObject(initRes.serverInfo)
    ? {
        name: typeof initRes.serverInfo.name === 'string' ? initRes.serverInfo.name : undefined,
        version:
          typeof initRes.serverInfo.version === 'string' ? initRes.serverInfo.version : undefined,
      }
    : undefined;
  const instructions = typeof initRes.instructions === 'string' ? initRes.instructions : undefined;

  await notify('notifications/initialized', {});

  const rawTools = await paginateList<ToolDefinition>(rpc, 'tools/list', 'tools');
  const tools = applyClientToolFilters(rawTools, spec);
  const resources = await paginateList<ResourceDefinition>(rpc, 'resources/list', 'resources');
  const resourceTemplates = await paginateList<ResourceTemplateDefinition>(
    rpc,
    'resources/templates/list',
    'resourceTemplates'
  );
  const prompts = await paginateList<PromptDefinition>(rpc, 'prompts/list', 'prompts');

  return {
    protocolVersion,
    serverInfo,
    instructions,
    tools,
    resources,
    resourceTemplates,
    prompts,
  };
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;

  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  const killTimer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 400);
  killTimer.unref();
}

async function probeStdio(
  spec: RuntimeProbeSpec,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  clientVersion: string
): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let stdoutPollutionCount = 0;
    let stderrBuf = '';
    let stdoutBuffer = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let nextId = 1;
    let cleanedUp = false;

    const pending = new Map<
      number,
      { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: spec.cwd || undefined,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        transport: 'stdio',
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [],
        stdoutPollutionCount: 0,
        error: redactSecretPatterns((err as Error).message),
        errorCode: 'PROBE_FAILED',
      });
      return;
    }

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(timeoutHandle);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      killProcessTree(child);
    };

    const failAll = (err: Error, code: 'PROBE_TIMEOUT' | 'PROBE_FAILED') => {
      if (settled) return;
      settled = true;
      cleanup();
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
      const stderrRedacted = stderrBuf.trim() ? redactSecretPatterns(stderrBuf.trim()) : '';
      const stderrNote = stderrRedacted
        ? ` | stderr: ${stderrRedacted.slice(0, 300)}`
        : '';
      resolve({
        ok: false,
        transport: 'stdio',
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [],
        stdoutPollutionCount,
        error: `${redactSecretPatterns(err.message)}${stderrNote}`,
        errorCode: code,
      });
    };

    const timeoutHandle = setTimeout(() => {
      failAll(new ProbeTimeoutError(`stdio probe timed out after ${timeoutMs}ms`), 'PROBE_TIMEOUT');
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < STDERR_LIMIT_BYTES) {
        stderrBuf += stderrDecoder.write(chunk).slice(0, STDERR_LIMIT_BYTES - stderrBuf.length);
      }
    });

    child.on('error', (err: Error) => {
      failAll(err, 'PROBE_FAILED');
    });

    child.on('exit', (code, signal) => {
      if (!settled) {
        failAll(
          new Error(`stdio server exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'null'})`),
          'PROBE_FAILED'
        );
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += stdoutDecoder.write(chunk);
      let nlIdx: number;
      while ((nlIdx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, nlIdx).replace(/\r$/, '').trim();
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
        if (!line) continue;

        let msg: JsonRpcResponse;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (!isPlainObject(parsed)) {
            stdoutPollutionCount += 1;
            continue;
          }
          msg = parsed as JsonRpcResponse;
        } catch {
          stdoutPollutionCount += 1;
          continue;
        }

        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(
              new JsonRpcError(msg.error.code ?? -32000, msg.error.message ?? 'JSON-RPC error')
            );
          } else {
            waiter.resolve(isPlainObject(msg.result) ? msg.result : {});
          }
        }
      }
    });

    const rpc: RpcCaller = (method, params) => {
      return new Promise((res, rej) => {
        if (settled || !child.stdin || child.stdin.destroyed) {
          rej(new Error('stdio stream closed'));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} });
        child.stdin.write(`${payload}\n`, (err) => {
          if (err && pending.has(id)) {
            pending.delete(id);
            rej(err);
          }
        });
      });
    };

    const notify = async (method: string, params?: Record<string, unknown>): Promise<void> => {
      if (settled || !child.stdin || child.stdin.destroyed) return;
      const payload = JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} });
      child.stdin.write(`${payload}\n`);
    };

    collectMcpCapabilities(rpc, notify, clientVersion, spec)
      .then((collected) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          ok: true,
          transport: 'stdio',
          ...collected,
          stdoutPollutionCount,
        });
      })
      .catch((err: Error) => {
        const code = err instanceof ProbeTimeoutError ? 'PROBE_TIMEOUT' : 'PROBE_FAILED';
        failAll(err, code);
      });
  });
}

interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: SseEvent) => boolean | void,
  signal: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let eventName = 'message';
  let dataLines: string[] = [];
  let eventId: string | undefined;

  const dispatch = (): boolean => {
    if (dataLines.length === 0) {
      eventName = 'message';
      eventId = undefined;
      return false;
    }
    const ev: SseEvent = {
      event: eventName || 'message',
      data: dataLines.join('\n'),
      id: eventId,
    };
    eventName = 'message';
    dataLines = [];
    eventId = undefined;
    return onEvent(ev) === true;
  };

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);

        if (rawLine === '') {
          if (dispatch()) {
            await reader.cancel().catch(() => {});
            return;
          }
          continue;
        }
        if (rawLine.startsWith(':')) {
          continue;
        }
        const colonIdx = rawLine.indexOf(':');
        const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
        let val = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
        if (val.startsWith(' ')) val = val.slice(1);

        if (field === 'event') {
          eventName = val;
        } else if (field === 'data') {
          dataLines.push(val);
        } else if (field === 'id' && !val.includes('\0')) {
          eventId = val;
        }
      }
    }
    dispatch();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

async function probeStreamableHttp(
  spec: RuntimeProbeSpec,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  clientVersion: string,
  allowLegacyFallback: boolean
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ProbeTimeoutError(`HTTP probe timed out after ${timeoutMs}ms`)), timeoutMs);
  let sessionId: string | undefined;
  let negotiatedProtocol: string | undefined;
  let nextId = 1;
  let retriedSession = false;

  const postMessage = async (
    payload: Record<string, unknown>,
    expectResponse: boolean
  ): Promise<Record<string, unknown>> => {
    const reqHeaders: Record<string, string> = {
      ...headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (sessionId) {
      reqHeaders['Mcp-Session-Id'] = sessionId;
    }
    if (negotiatedProtocol && payload.method !== 'initialize') {
      reqHeaders['MCP-Protocol-Version'] = negotiatedProtocol;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      throw new AuthRequiredError(`HTTP ${res.status} Unauthorized/Forbidden`);
    }

    if (res.status === 404 && sessionId && !retriedSession && payload.method !== 'initialize') {
      retriedSession = true;
      sessionId = undefined;
      await postMessage(
        {
          jsonrpc: '2.0',
          id: nextId++,
          method: 'initialize',
          params: {
            protocolVersion: DEFAULT_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'mcp-footprint', version: clientVersion },
          },
        },
        true
      );
      await postMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, false);
      return postMessage(payload, expectResponse);
    }

    if (
      allowLegacyFallback &&
      payload.method === 'initialize' &&
      (res.status === 404 || res.status === 405 || res.status === 406)
    ) {
      throw new FallbackToLegacySseError(`HTTP ${res.status} on Streamable HTTP initialize`);
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    const newSession = res.headers.get('mcp-session-id');
    if (newSession && /^[\x21-\x7e]+$/.test(newSession)) {
      sessionId = newSession;
    }

    if (!expectResponse || res.status === 202 || res.status === 204) {
      return {};
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const reqId = payload.id;

    if (contentType === 'text/event-stream' && res.body) {
      let matched: JsonRpcResponse | undefined;
      await consumeSseStream(
        res.body,
        (ev) => {
          if (!ev.data) return false;
          try {
            const parsed = JSON.parse(ev.data) as JsonRpcResponse;
            if (parsed.id !== undefined && parsed.id === reqId) {
              matched = parsed;
              return true;
            }
          } catch {
            // ignore non-JSON event
          }
          return false;
        },
        controller.signal
      );
      if (!matched) {
        throw new Error('SSE response stream ended without matching JSON-RPC id');
      }
      if (matched.error) {
        throw new JsonRpcError(matched.error.code ?? -32000, matched.error.message ?? 'JSON-RPC error');
      }
      return isPlainObject(matched.result) ? matched.result : {};
    }

    const text = await res.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text) as JsonRpcResponse | JsonRpcResponse[];
    const msg = Array.isArray(parsed)
      ? parsed.find((m) => m.id === reqId) ?? parsed[0]
      : parsed;
    if (!msg) return {};
    if (msg.error) {
      throw new JsonRpcError(msg.error.code ?? -32000, msg.error.message ?? 'JSON-RPC error');
    }
    return isPlainObject(msg.result) ? msg.result : {};
  };

  try {
    const rpc: RpcCaller = async (method, params) => {
      const id = nextId++;
      const res = await postMessage({ jsonrpc: '2.0', id, method, params: params ?? {} }, true);
      if (method === 'initialize' && typeof res.protocolVersion === 'string') {
        negotiatedProtocol = res.protocolVersion;
      }
      return res;
    };
    const notify = async (method: string, params?: Record<string, unknown>) => {
      await postMessage({ jsonrpc: '2.0', method, params: params ?? {} }, false);
    };

    const collected = await collectMcpCapabilities(rpc, notify, clientVersion, spec);
    return {
      ok: true,
      transport: 'http',
      ...collected,
      stdoutPollutionCount: 0,
    };
  } catch (err) {
    if (err instanceof FallbackToLegacySseError) {
      throw err;
    }
    const isAbort = controller.signal.aborted;
    const errorCode =
      err instanceof AuthRequiredError
        ? 'AUTH_REQUIRED'
        : isAbort || err instanceof ProbeTimeoutError
          ? 'PROBE_TIMEOUT'
          : 'PROBE_FAILED';
    const message =
      err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      transport: 'http',
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      stdoutPollutionCount: 0,
      error: redactSecretPatterns(message),
      errorCode,
    };
  } finally {
    clearTimeout(timer);
    if (sessionId) {
      const delCtrl = new AbortController();
      const delTimer = setTimeout(() => delCtrl.abort(), 500);
      delTimer.unref();
      fetch(url, {
        method: 'DELETE',
        headers: { ...headers, 'Mcp-Session-Id': sessionId },
        signal: delCtrl.signal,
      }).catch(() => {}).finally(() => clearTimeout(delTimer));
    }
  }
}

async function probeLegacySse(
  spec: RuntimeProbeSpec,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  clientVersion: string
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new ProbeTimeoutError(`SSE probe timed out after ${timeoutMs}ms`)),
    timeoutMs
  );

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  let resolveEndpoint!: (ep: string) => void;
  let rejectEndpoint!: (err: Error) => void;
  const endpointPromise = new Promise<string>((res, rej) => {
    resolveEndpoint = res;
    rejectEndpoint = rej;
  });

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        ...headers,
        Accept: 'text/event-stream',
      },
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      throw new AuthRequiredError(`HTTP ${res.status} Unauthorized/Forbidden`);
    }
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} opening SSE stream`);
    }

    let endpointResolved = false;
    const streamTask = consumeSseStream(
      res.body,
      (ev) => {
        if (ev.event === 'endpoint' && !endpointResolved) {
          endpointResolved = true;
          try {
            const resolved = new URL(ev.data.trim(), url);
            if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
              rejectEndpoint(new Error(`Invalid SSE endpoint scheme: ${resolved.protocol}`));
              return true;
            }
            resolveEndpoint(resolved.toString());
          } catch (err) {
            rejectEndpoint(err as Error);
            return true;
          }
          return false;
        }
        if (ev.event === 'message' && ev.data) {
          try {
            const parsed = JSON.parse(ev.data) as JsonRpcResponse;
            if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
              const waiter = pending.get(parsed.id)!;
              pending.delete(parsed.id);
              if (parsed.error) {
                waiter.reject(
                  new JsonRpcError(parsed.error.code ?? -32000, parsed.error.message ?? 'JSON-RPC error')
                );
              } else {
                waiter.resolve(isPlainObject(parsed.result) ? parsed.result : {});
              }
            }
          } catch {
            // ignore
          }
        }
        return false;
      },
      controller.signal
    ).catch((err: Error) => {
      if (!endpointResolved) rejectEndpoint(err);
      for (const w of pending.values()) {
        w.reject(err);
      }
      pending.clear();
    });

    const endpointUrl = await endpointPromise;

    const rpc: RpcCaller = async (method, params) => {
      const id = nextId++;
      return new Promise<Record<string, unknown>>((resFn, rejFn) => {
        pending.set(id, { resolve: resFn, reject: rejFn });
        fetch(endpointUrl, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }),
          signal: controller.signal,
        })
          .then(async (postRes) => {
            if (postRes.status === 401 || postRes.status === 403) {
              throw new AuthRequiredError(`HTTP ${postRes.status} Unauthorized/Forbidden`);
            }
            if (!postRes.ok) {
              throw new Error(`HTTP ${postRes.status} on SSE POST`);
            }
            const ct = (postRes.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
            if (ct === 'application/json') {
              const bodyText = await postRes.text();
              if (bodyText.trim()) {
                const parsed = JSON.parse(bodyText) as JsonRpcResponse;
                if (pending.has(id)) {
                  pending.delete(id);
                  if (parsed.error) {
                    rejFn(new JsonRpcError(parsed.error.code ?? -32000, parsed.error.message ?? 'JSON-RPC error'));
                  } else {
                    resFn(isPlainObject(parsed.result) ? parsed.result : {});
                  }
                }
              }
            }
          })
          .catch((err: Error) => {
            if (pending.has(id)) {
              pending.delete(id);
              rejFn(err);
            }
          });
      });
    };

    const notify = async (method: string, params?: Record<string, unknown>) => {
      await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} }),
        signal: controller.signal,
      }).catch(() => {});
    };

    const collected = await collectMcpCapabilities(rpc, notify, clientVersion, spec);
    controller.abort();
    await streamTask.catch(() => {});

    return {
      ok: true,
      transport: 'sse',
      ...collected,
      stdoutPollutionCount: 0,
    };
  } catch (err) {
    const isAbort = controller.signal.aborted;
    const errorCode =
      err instanceof AuthRequiredError
        ? 'AUTH_REQUIRED'
        : isAbort || err instanceof ProbeTimeoutError
          ? 'PROBE_TIMEOUT'
          : 'PROBE_FAILED';
    return {
      ok: false,
      transport: 'sse',
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      stdoutPollutionCount: 0,
      error: redactSecretPatterns(err instanceof Error ? err.message : String(err)),
      errorCode,
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function probeServer(
  spec: RuntimeProbeSpec,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; clientVersion: string }
): Promise<ProbeResult> {
  const baseEnv = options.env ?? process.env;
  const timeoutMs =
    options.timeoutMs ?? (spec.startupTimeoutSec ? spec.startupTimeoutSec * 1000 : 8000);
  const resolved = resolveRuntimeSpec(spec, baseEnv);

  const missingCommandOrUrl =
    (spec.transport === 'stdio' && (!resolved.command || resolved.unresolvedVars.some((v) => spec.command?.includes(v)))) ||
    ((spec.transport === 'http' || spec.transport === 'sse') && (!resolved.url || resolved.unresolvedVars.some((v) => spec.url?.includes(v))));

  if (resolved.authUnresolved || missingCommandOrUrl) {
    return {
      ok: false,
      transport: spec.transport === 'sse' ? 'sse' : spec.transport === 'http' ? 'http' : 'stdio',
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      stdoutPollutionCount: 0,
      error: `Unresolved placeholder(s): ${resolved.unresolvedVars.join(', ')}`,
      errorCode: resolved.authUnresolved ? 'AUTH_REQUIRED' : 'ENV_VAR_UNRESOLVED',
      unresolvedVars: resolved.unresolvedVars,
    };
  }

  if (spec.transport === 'stdio' || (!resolved.url && resolved.command)) {
    if (!resolved.command) {
      return {
        ok: false,
        transport: 'stdio',
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [],
        stdoutPollutionCount: 0,
        error: 'Missing command for stdio server',
        errorCode: 'PROBE_FAILED',
      };
    }
    return probeStdio(spec, resolved.command, resolved.args, resolved.env, timeoutMs, options.clientVersion);
  }

  if (!resolved.url) {
    return {
      ok: false,
      transport: 'http',
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      stdoutPollutionCount: 0,
      error: 'Missing command or url for server',
      errorCode: 'PROBE_FAILED',
    };
  }

  if (spec.explicitTransport === 'sse') {
    return probeLegacySse(spec, resolved.url, resolved.headers, timeoutMs, options.clientVersion);
  }

  const allowLegacyFallback = !spec.explicitTransport;
  try {
    return await probeStreamableHttp(
      spec,
      resolved.url,
      resolved.headers,
      timeoutMs,
      options.clientVersion,
      allowLegacyFallback
    );
  } catch (err) {
    if (err instanceof FallbackToLegacySseError) {
      return probeLegacySse(spec, resolved.url, resolved.headers, timeoutMs, options.clientVersion);
    }
    throw err;
  }
}

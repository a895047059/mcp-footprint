import { Tiktoken } from 'js-tiktoken/lite';
import cl100kBase from 'js-tiktoken/ranks/cl100k_base';
import o200kBase from 'js-tiktoken/ranks/o200k_base';
import type {
  PromptDefinition,
  ResourceDefinition,
  ResourceTemplateDefinition,
  TokenizerName,
  ToolDefinition,
  ToolTokenBreakdown,
} from './types.js';

let cachedCl100k: Tiktoken | null = null;
let cachedO200k: Tiktoken | null = null;

function getEncoder(encoding: TokenizerName): Tiktoken {
  if (encoding === 'o200k_base') {
    if (!cachedO200k) {
      cachedO200k = new Tiktoken(o200kBase);
    }
    return cachedO200k;
  }
  if (!cachedCl100k) {
    cachedCl100k = new Tiktoken(cl100kBase);
  }
  return cachedCl100k;
}

export function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (_key, val: unknown) => {
        if (typeof val === 'bigint') {
          return val.toString();
        }
        if (val !== null && typeof val === 'object') {
          if (seen.has(val)) {
            return '[Circular]';
          }
          seen.add(val);
        }
        return val;
      }) ?? 'null'
    );
  } catch {
    return String(value);
  }
}

export function countTokens(text: string, encoding: TokenizerName = 'cl100k_base'): number {
  if (!text) return 0;
  return getEncoder(encoding).encode(text).length;
}

export function countToolTokens(
  tool: ToolDefinition,
  primaryEncoding: TokenizerName = 'cl100k_base'
): { breakdown: ToolTokenBreakdown; schemaBytes: number } {
  const canonicalPayload = safeJsonStringify({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? {},
  });

  const extraMetaObj: Record<string, unknown> = {};
  if (tool.title !== undefined) extraMetaObj.title = tool.title;
  if (tool.outputSchema !== undefined) extraMetaObj.outputSchema = tool.outputSchema;
  if (tool.annotations !== undefined) extraMetaObj.annotations = tool.annotations;
  const hasMeta = Object.keys(extraMetaObj).length > 0;
  const extraMetaStr = hasMeta ? safeJsonStringify(extraMetaObj) : '';

  const cl100kCore = countTokens(canonicalPayload, 'cl100k_base');
  const o200kCore = countTokens(canonicalPayload, 'o200k_base');
  const cl100kMeta = hasMeta ? countTokens(extraMetaStr, 'cl100k_base') : 0;
  const o200kMeta = hasMeta ? countTokens(extraMetaStr, 'o200k_base') : 0;

  const cl100k = cl100kCore + cl100kMeta;
  const o200k = o200kCore + o200kMeta;

  const schemaStr = safeJsonStringify(tool.inputSchema ?? {});
  const descriptionTokens = countTokens(tool.description ?? '', primaryEncoding);
  const schemaTokens = countTokens(schemaStr, primaryEncoding);
  const metadataTokens = primaryEncoding === 'o200k_base' ? o200kMeta : cl100kMeta;

  return {
    breakdown: {
      cl100k,
      o200k,
      primary: primaryEncoding === 'o200k_base' ? o200k : cl100k,
      description: descriptionTokens,
      schema: schemaTokens,
      metadata: metadataTokens,
    },
    schemaBytes: Buffer.byteLength(schemaStr, 'utf8'),
  };
}

export function countServerAuxiliaryTokens(
  opts: {
    instructions?: string;
    resources?: ResourceDefinition[];
    resourceTemplates?: ResourceTemplateDefinition[];
    prompts?: PromptDefinition[];
  },
  encoding: TokenizerName
): {
  instructionsTokens: number;
  resourcesTokens: number;
  promptsTokens: number;
  totalCl100k: number;
  totalO200k: number;
} {
  const instr = opts.instructions ?? '';
  const resArr = [...(opts.resources ?? []), ...(opts.resourceTemplates ?? [])];
  const resStr = resArr.length > 0 ? safeJsonStringify(resArr) : '';
  const promptArr = opts.prompts ?? [];
  const promptStr = promptArr.length > 0 ? safeJsonStringify(promptArr) : '';

  const instrCl = countTokens(instr, 'cl100k_base');
  const instrO2 = countTokens(instr, 'o200k_base');
  const resCl = countTokens(resStr, 'cl100k_base');
  const resO2 = countTokens(resStr, 'o200k_base');
  const prCl = countTokens(promptStr, 'cl100k_base');
  const prO2 = countTokens(promptStr, 'o200k_base');

  return {
    instructionsTokens: encoding === 'o200k_base' ? instrO2 : instrCl,
    resourcesTokens: encoding === 'o200k_base' ? resO2 : resCl,
    promptsTokens: encoding === 'o200k_base' ? prO2 : prCl,
    totalCl100k: instrCl + resCl + prCl,
    totalO200k: instrO2 + resO2 + prO2,
  };
}

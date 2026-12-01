const SECRET_FLAG_NAMES = new Set([
  '--token',
  '-t',
  '--api-key',
  '--apikey',
  '--secret',
  '--password',
  '--passwd',
  '--auth',
  '--bearer',
  '--key',
  '--header',
  '-H',
  '--access-token',
  '--client-secret',
]);

const SECRET_INLINE_REGEXES: RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{8,})\b/g,
  /\b(ghp_[A-Za-z0-9]{10,})\b/g,
  /\b(gho_[A-Za-z0-9]{10,})\b/g,
  /\b(github_pat_[A-Za-z0-9_]{10,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{10,})\b/g,
  /\b(AKIA[0-9A-Z]{12,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  /\b(npm_[A-Za-z0-9]{10,})\b/g,
  /\b(hf_[A-Za-z0-9]{10,})\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(Basic\s+)[A-Za-z0-9+/=]{6,}/gi,
];

const PLACEHOLDER_REGEX = /\$\{([^}]+)\}/g;

export function escapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function buildJsonPointer(segments: string[]): string {
  if (segments.length === 0) return '';
  return '/' + segments.map(escapeJsonPointerSegment).join('/');
}

export function redactSecretPatterns(input: string): string {
  let out = input;
  for (const rx of SECRET_INLINE_REGEXES) {
    out = out.replace(rx, (full, prefix?: string) => {
      if (prefix && /^(Bearer|Basic)\s+/i.test(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  // Redact embedded URL credentials in arbitrary text
  out = out.replace(/(https?:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, '$1[REDACTED]:[REDACTED]@');
  return out;
}

export function sanitizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '[REDACTED]';
      parsed.password = parsed.password ? '[REDACTED]' : '';
    }
    if (parsed.search) {
      const keys = Array.from(parsed.searchParams.keys());
      const redactedPairs = keys.map((k) => `${encodeURIComponent(k)}=[REDACTED]`);
      parsed.search = redactedPairs.length > 0 ? `?${redactedPairs.join('&')}` : '';
    }
    return redactSecretPatterns(parsed.toString());
  } catch {
    // Fallback when URL contains unexpanded ${VAR} placeholders
    let out = trimmed.replace(/(https?:\/\/)([^/@:\s]+)(?::([^/@\s]+))?@/gi, '$1[REDACTED]@');
    const qIdx = out.indexOf('?');
    if (qIdx >= 0) {
      const base = out.slice(0, qIdx);
      const query = out.slice(qIdx + 1);
      const masked = query
        .split('&')
        .filter(Boolean)
        .map((part) => {
          const eq = part.indexOf('=');
          return eq >= 0 ? `${part.slice(0, eq)}=[REDACTED]` : `${part}=[REDACTED]`;
        })
        .join('&');
      out = masked ? `${base}?${masked}` : base;
    }
    return redactSecretPatterns(out);
  }
}

export function sanitizeArgs(args: string[]): string[] {
  const out: string[] = [];
  let redactNext = false;

  for (const raw of args) {
    const arg = String(raw);
    if (redactNext) {
      out.push(isEnvPlaceholderOnly(arg) ? arg : '[REDACTED]');
      redactNext = false;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      const lowerFlag = flag.toLowerCase();
      if (
        SECRET_FLAG_NAMES.has(lowerFlag) ||
        lowerFlag.includes('token') ||
        lowerFlag.includes('secret') ||
        lowerFlag.includes('password') ||
        lowerFlag.includes('api-key') ||
        lowerFlag.includes('apikey')
      ) {
        out.push(`${flag}=${isEnvPlaceholderOnly(val) ? val : '[REDACTED]'}`);
        continue;
      }
    }

    if (SECRET_FLAG_NAMES.has(arg.toLowerCase())) {
      out.push(arg);
      redactNext = true;
      continue;
    }

    if (/^https?:\/\//i.test(arg)) {
      out.push(sanitizeUrl(arg));
      continue;
    }

    out.push(redactSecretPatterns(arg));
  }

  return out;
}

function isEnvPlaceholderOnly(value: string): boolean {
  return /^\$\{[^}]+\}$/.test(value.trim());
}

export function findUnexpandedPlaceholders(
  values: Array<string | undefined>,
  env: NodeJS.ProcessEnv
): string[] {
  const unresolved = new Set<string>();
  for (const val of values) {
    if (!val) continue;
    PLACEHOLDER_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_REGEX.exec(val)) !== null) {
      const expr = match[1].trim();
      if (expr.startsWith('input:')) {
        unresolved.add(expr);
        continue;
      }
      const sepIdx = expr.indexOf(':-');
      const varName = sepIdx >= 0 ? expr.slice(0, sepIdx).trim() : expr;
      const hasDefault = sepIdx >= 0;
      if (!hasDefault && (env[varName] === undefined || env[varName] === '')) {
        unresolved.add(varName);
      }
    }
  }
  return Array.from(unresolved);
}

export function resolveTemplateValue(
  value: string,
  env: NodeJS.ProcessEnv
): { resolved: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const resolved = value.replace(PLACEHOLDER_REGEX, (full, exprRaw: string) => {
    const expr = exprRaw.trim();
    if (expr.startsWith('input:')) {
      unresolved.push(expr);
      return full;
    }
    const sepIdx = expr.indexOf(':-');
    if (sepIdx >= 0) {
      const varName = expr.slice(0, sepIdx).trim();
      const fallback = expr.slice(sepIdx + 2);
      const envVal = env[varName];
      return envVal !== undefined && envVal !== '' ? envVal : fallback;
    }
    const envVal = env[expr];
    if (envVal === undefined || envVal === '') {
      unresolved.push(expr);
      return full;
    }
    return envVal;
  });
  return { resolved, unresolved };
}

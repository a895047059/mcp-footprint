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
  '-h',
  '--access-token',
  '--client-secret',
]);

const NON_SECRET_FLAG_NAMES = new Set([
  '--max-tokens',
  '--token-limit',
  '--token-budget',
  '--min-tokens',
  '--prompt-tokens',
  '--completion-tokens',
  '--context-tokens',
]);

export function isSecretFlagName(flagName: string): boolean {
  const lower = flagName.trim().toLowerCase();
  if (!lower.startsWith('-')) return false;
  if (NON_SECRET_FLAG_NAMES.has(lower)) return false;
  if (SECRET_FLAG_NAMES.has(lower)) return true;
  return /(?:token|secret|password|passwd|passphrase|api[-_]?key|apikey|auth|credential)/i.test(lower);
}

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

function redactUrlSubstrings(input: string): string {
  return input.replace(/https?:\/\/[^\s"'`<>(){}]+/gi, (match) => {
    let urlPart = match;

    // 1. Redact userinfo in authority (before first path/query/hash delimiter)
    urlPart = urlPart.replace(
      /^(https?:\/\/)([^/?#\s@]+)@/i,
      (_full, scheme: string, userInfo: string) => {
        if (userInfo.includes(':')) {
          return `${scheme}[REDACTED]:[REDACTED]@`;
        }
        return `${scheme}[REDACTED]@`;
      }
    );

    // 2. Redact all query parameter values (?k1=v1&k2=v2...)
    const qIdx = urlPart.indexOf('?');
    if (qIdx >= 0) {
      const hashIdx = urlPart.indexOf('#', qIdx);
      const base = urlPart.slice(0, qIdx);
      const query = hashIdx >= 0 ? urlPart.slice(qIdx + 1, hashIdx) : urlPart.slice(qIdx + 1);
      const hash = hashIdx >= 0 ? urlPart.slice(hashIdx) : '';
      const maskedQuery = query
        .split('&')
        .filter((part) => part.length > 0)
        .map((part) => {
          const eq = part.indexOf('=');
          return eq >= 0 ? `${part.slice(0, eq)}=[REDACTED]` : `${part}=[REDACTED]`;
        })
        .join('&');
      urlPart = maskedQuery ? `${base}?${maskedQuery}${hash}` : `${base}${hash}`;
    }

    return urlPart;
  });
}

export function redactSecretPatterns(input: string): string {
  let out = redactUrlSubstrings(input);

  // Redact -H / --header values (quoted or unquoted)
  out = out.replace(
    /((?:^|[\s(])(?:-H|--header)(?:=|\s+))(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"',;)\]}]+))/g,
    (_full, prefix: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? '';
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
      const colonIdx = val.indexOf(':');
      if (colonIdx >= 0) {
        const headerName = val.slice(0, colonIdx);
        const afterColon = val.slice(colonIdx + 1);
        const schemeMatch = afterColon.match(/^(\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?)/i);
        const headerPrefix = `${headerName}:${schemeMatch ? schemeMatch[1] : ' '}`;
        return `${prefix}${quote}${headerPrefix}[REDACTED]${quote}`;
      }
      return `${prefix}${quote}[REDACTED]${quote}`;
    }
  );

  // Redact Authorization: <scheme?> <credential>
  out = out.replace(
    /\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?)([^\s"',;)}]+)/gi,
    (full, prefix: string, val: string) => {
      if (val === '[REDACTED]') return full;
      if (val.endsWith(']') && !val.startsWith('[')) {
        return `${prefix}[REDACTED]]`;
      }
      return `${prefix}[REDACTED]`;
    }
  );

  // Redact inline CLI secret flags (--token=val, --token val, --api-key=val, --secret=val, --password=val, --auth=val, etc.)
  out = out.replace(
    /(--[a-z0-9_-]*?(?:token|api[-_]?key|apikey|secret|password|passwd|passphrase|auth|bearer|credential)[a-z0-9_-]*|--key)(=|\s+)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"',;)}]+))/gi,
    (full, flag: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      if (!isSecretFlagName(flag)) {
        return full;
      }
      const val = dq ?? sq ?? bare ?? '';
      if (val === '[REDACTED]' || /^\$\{[^}]+\}$/.test(val.trim())) {
        return full;
      }
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
      if (!quote && val.endsWith(']') && !val.startsWith('[')) {
        return `${flag}${sep}[REDACTED]]`;
      }
      return `${flag}${sep}${quote}[REDACTED]${quote}`;
    }
  );

  for (const rx of SECRET_INLINE_REGEXES) {
    out = out.replace(rx, (full, prefix?: string) => {
      if (prefix && /^(Bearer|Basic)\s+/i.test(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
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
      if (isSecretFlagName(flag)) {
        out.push(`${flag}=${isEnvPlaceholderOnly(val) ? val : '[REDACTED]'}`);
        continue;
      }
    } else if (isSecretFlagName(arg)) {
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

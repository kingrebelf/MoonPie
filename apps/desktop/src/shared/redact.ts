/** Redaction for the diagnostics export: nothing that looks like a credential may leave the machine. */

const SECRET_KEY = /(pass(word|phrase)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i;
const PATTERNS: [RegExp, string][] = [
  [/\bmp_[A-Za-z0-9]{4,12}_[A-Za-z0-9_-]{16,}\b/g, 'mp_***'],
  [/\b(sk|pk|ghp|gho|glpat|xox[abprs])[-_][A-Za-z0-9_-]{12,}\b/g, '$1_***'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key removed]'],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1***:***@'],
];

export function redactString(text: string, home?: string): string {
  let out = text;
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  if (home && home.length > 3) out = out.split(home).join('~');
  return out;
}

/** Deep copy with secret-looking keys blanked and secret-looking strings masked. */
export function redact<T>(value: T, home?: string): T {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') return key && SECRET_KEY.test(key) && v !== '' ? '***' : redactString(v, home);
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') {
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        // Booleans such as `hasKey` and names such as `envKeys` say nothing secret; only values are blanked.
        out[k] = typeof x === 'string' || typeof x === 'number' ? walk(x, k) : walk(x, /Keys?$/.test(k) && Array.isArray(x) ? undefined : k);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** `••••abcd`: what the UI shows for a stored secret. */
export function maskedTail(secret: string, keep = 4): string {
  if (!secret) return '';
  return `••••${secret.slice(-Math.min(keep, Math.max(0, secret.length - 4)))}`;
}

export function tailOf(secret: string, keep = 4): string {
  return secret.length > keep + 4 ? secret.slice(-keep) : '';
}

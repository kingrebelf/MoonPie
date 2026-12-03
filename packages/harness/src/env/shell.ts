/** Quote a string for a POSIX shell. */
export function shQuote(value: string): string {
  if (value === '') return "''";
  if (/^[A-Za-z0-9_\/.:=@%+,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quote a string as a PowerShell single-quoted literal. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function isValidEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/** `export A=1 B=2;` prefix for POSIX shells. Invalid names are skipped. */
export function posixEnvPrefix(env?: Record<string, string>): string {
  if (!env) return '';
  const parts = Object.entries(env)
    .filter(([k]) => isValidEnvName(k))
    .map(([k, v]) => `${k}=${shQuote(v)}`);
  return parts.length ? `export ${parts.join(' ')}; ` : '';
}

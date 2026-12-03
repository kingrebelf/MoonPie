/**
 * Reader for OpenSSH client config files (`~/.ssh/config`), enough to import hosts: Host blocks with HostName,
 * User, Port, IdentityFile, ProxyJump and ServerAliveInterval. `Host *` style defaults are applied to every
 * concrete host, first value wins (as in OpenSSH). `Match` blocks and `Include` are skipped and reported.
 */

export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  username: string | null;
  keyPath: string | null;
  /** First hop of ProxyJump, as written (an alias or `user@host:port`). */
  proxyJump: string | null;
  keepaliveSec: number | null;
}

export interface SshConfigParse {
  hosts: SshConfigHost[];
  warnings: string[];
}

interface Block {
  patterns: string[];
  options: Map<string, string>;
}

/** Split a config line into keyword and arguments, honouring quotes and `key=value`. */
export function splitConfigLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let started = false;
  let sepSeen = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"') quoted = false;
      else cur += c;
      continue;
    }
    if (c === '"') {
      quoted = true;
      started = true;
    } else if (c === '#' && !started && out.length === 0) return out;
    else if (/\s/.test(c) || (c === '=' && !sepSeen && (out.length === 0 || (out.length === 1 && !started)))) {
      // One `=` may separate the keyword from its value, with or without spaces around it (`Key=v`, `Key = v`).
      if (c === '=') sepSeen = true;
      if (started) {
        out.push(cur);
        cur = '';
        started = false;
      }
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

function patternMatches(pattern: string, alias: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return re.test(alias);
}

function blockApplies(block: Block, alias: string): boolean {
  let hit = false;
  for (const p of block.patterns) {
    if (p.startsWith('!')) {
      if (patternMatches(p.slice(1), alias)) return false;
    } else if (patternMatches(p, alias)) hit = true;
  }
  return hit;
}

export function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return `${home.replace(/[\\/]+$/, '')}/${p.slice(2)}`;
  return p;
}

export function parseSshConfig(text: string, opts: { home: string; defaultUser?: string | null } = { home: '~' }): SshConfigParse {
  const warnings: string[] = [];
  const blocks: Block[] = [];
  let current: Block = { patterns: ['*'], options: new Map() };
  blocks.push(current);
  let skipping = false;

  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = splitConfigLine(line);
    const keyword = parts[0]?.toLowerCase();
    if (!keyword) return;
    const args = parts.slice(1);
    if (keyword === 'host') {
      skipping = false;
      current = { patterns: args, options: new Map() };
      blocks.push(current);
      return;
    }
    if (keyword === 'match') {
      skipping = true;
      warnings.push(`Line ${i + 1}: Match blocks are not imported.`);
      return;
    }
    if (keyword === 'include') {
      warnings.push(`Line ${i + 1}: Include ${args.join(' ')} is not followed.`);
      return;
    }
    if (skipping) return;
    // First obtained value wins, per block.
    if (!current.options.has(keyword)) current.options.set(keyword, args.join(' '));
  });

  const aliases: string[] = [];
  for (const b of blocks) {
    for (const p of b.patterns) {
      if (p.startsWith('!') || /[*?]/.test(p)) continue;
      if (!aliases.includes(p)) aliases.push(p);
    }
  }

  const hosts = aliases.map((alias): SshConfigHost => {
    const get = (key: string): string | undefined => {
      for (const b of blocks) {
        if (!blockApplies(b, alias)) continue;
        const v = b.options.get(key);
        if (v !== undefined) return v;
      }
      return undefined;
    };
    const portRaw = Number(get('port'));
    const identity = get('identityfile');
    const jump = get('proxyjump');
    const keepalive = Number(get('serveraliveinterval'));
    const hostName = (get('hostname') ?? alias).replace(/%h/g, alias);
    return {
      alias,
      host: hostName,
      port: Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65536 ? portRaw : 22,
      username: get('user') ?? opts.defaultUser ?? null,
      keyPath: identity ? expandHome(identity.replace(/%d/g, opts.home).replace(/%h/g, hostName), opts.home) : null,
      proxyJump: jump && jump.toLowerCase() !== 'none' ? jump.split(',')[0]!.trim() : null,
      keepaliveSec: Number.isFinite(keepalive) && keepalive >= 0 && get('serveraliveinterval') !== undefined ? keepalive : null,
    };
  });
  return { hosts, warnings };
}

/** Parse the `user@host:port` form used by ProxyJump when it does not name an alias. */
export function parseJumpSpec(spec: string): { username: string | null; host: string; port: number } {
  let rest = spec.replace(/^ssh:\/\//, '');
  let username: string | null = null;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    username = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  let port = 22;
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (bracket) {
    rest = bracket[1]!;
    if (bracket[2]) port = Number(bracket[2]);
  } else {
    const m = /^([^:]+):(\d+)$/.exec(rest);
    if (m) {
      rest = m[1]!;
      port = Number(m[2]);
    }
  }
  return { username, host: rest, port };
}

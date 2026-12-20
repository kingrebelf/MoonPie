import { execFile } from 'node:child_process';
import { access, constants, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import type { FrontierProvider } from './types.js';

/** Program names to look for, in order. */
export const FRONTIER_BINARIES: Record<FrontierProvider, string[]> = {
  claude: ['claude'],
  codex: ['codex'],
  // Antigravity's CLI; `antigravity-acp` is the ACP-only build Google lists in the ACP registry.
  gemini: ['agy', 'antigravity-acp', 'antigravity'],
};

/** Where installers put these programs when they are not on the service's PATH. */
function extraDirs(home: string): string[] {
  return [join(home, '.local', 'bin'), join(home, '.claude', 'local'), join(home, '.npm-global', 'bin'), join(home, '.antigravity', 'bin'), join(home, '.agy', 'bin'), join(home, 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'];
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The full path of the first program found: a configured path, then PATH, then the usual install folders. */
export async function findFrontierBinary(provider: FrontierProvider, configured?: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const home = env.HOME || env.USERPROFILE || homedir();
  const names = configured ? [configured] : FRONTIER_BINARIES[provider];
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.ps1', ''] : [''];
  for (const name of names) {
    if (isAbsolute(name)) {
      if (await isExecutable(name)) return name;
      continue;
    }
    const dirs = [...(env.PATH ?? '').split(delimiter).filter(Boolean), ...extraDirs(home)];
    for (const dir of dirs) for (const ext of exts) if (await isExecutable(join(dir, name + ext))) return join(dir, name + ext);
  }
  return null;
}

function run(binary: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: timeoutMs, env: env ?? process.env, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((error as unknown as { code: number }).code) : error ? 1 : 0;
      resolve({ code, out: `${stdout}\n${stderr}`.trim() });
    });
  });
}

export async function frontierVersion(binary: string): Promise<string | null> {
  const result = await run(binary, ['--version'], 10_000);
  const match = /\d+\.\d+(?:\.\d+)?(?:[-.\w]*)?/.exec(result.out);
  return match ? match[0] : result.out ? result.out.split('\n')[0]!.slice(0, 60) : null;
}

export type FrontierSignIn = 'signed_in' | 'signed_out' | 'unknown';

/**
 * Whether the CLI has a sign-in, without reading any credential: Codex answers `codex login status`; Claude Code
 * answers `claude auth status --json` (older versions: the presence of its credentials file is the hint); Antigravity's `agy`
 * answers `agy login --status`, and its ACP-only build is unknown until a run says otherwise.
 */
export async function frontierSignIn(provider: FrontierProvider, binary: string, env: NodeJS.ProcessEnv = process.env): Promise<{ state: FrontierSignIn; detail: string }> {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (provider === 'codex') {
    const result = await run(binary, ['login', 'status'], 10_000, env);
    const line = result.out.split('\n').find((l) => l.trim()) ?? '';
    if (/logged in/i.test(line) && !/not logged in/i.test(line)) return { state: 'signed_in', detail: line.trim().slice(0, 120) };
    if (/not logged in/i.test(result.out)) return { state: 'signed_out', detail: 'Not signed in' };
    return { state: 'unknown', detail: line.slice(0, 120) };
  }
  if (provider === 'claude') {
    if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) return { state: 'signed_in', detail: 'Signed in through the service environment' };
    // `claude auth status --json` answers {"loggedIn": ..., "authMethod": ...} (it also sees the macOS keychain).
    const status = await run(binary, ['auth', 'status', '--json'], 15_000, env);
    try {
      const parsed = JSON.parse(status.out.slice(status.out.indexOf('{'), status.out.lastIndexOf('}') + 1)) as { loggedIn?: unknown; authMethod?: unknown };
      if (typeof parsed.loggedIn === 'boolean') {
        return parsed.loggedIn
          ? { state: 'signed_in', detail: typeof parsed.authMethod === 'string' && parsed.authMethod !== 'none' ? `Signed in (${parsed.authMethod})` : 'Signed in' }
          : { state: 'signed_out', detail: 'Not signed in' };
      }
    } catch {
      // An older Claude Code without `auth status`: fall back to its credentials file.
    }
    try {
      await stat(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), '.credentials.json'));
      return { state: 'signed_in', detail: 'Signed in' };
    } catch {
      return { state: process.platform === 'darwin' ? 'unknown' : 'signed_out', detail: process.platform === 'darwin' ? 'Signed in through the keychain, if at all' : 'Not signed in' };
    }
  }
  // `agy login --status` exits 0 when signed in (antigravity.google/docs/cli/install). The `antigravity-acp`
  // program has no such command: its answer is not known until it runs.
  if (!/agy(\.exe|\.cmd)?$/i.test(binary)) return { state: 'unknown', detail: 'Antigravity says whether it is signed in when it first runs' };
  const result = await run(binary, ['login', '--status'], 10_000, env);
  // Skip its log lines (`W1219 17:34:59.180857 1 composite_token_storage.go:905] Failed to load stored token from
  // keyring, ...` on a server with no keyring, which is harmless: it keeps the sign-in in a file instead).
  const line = result.out.split('\n').map((l) => l.trim()).find((l) => l && !/^[IWEF]\d{4} \d{2}:\d{2}:\d{2}/.test(l))?.slice(0, 120) ?? '';
  return result.code === 0 ? { state: 'signed_in', detail: line || 'Signed in' } : { state: 'signed_out', detail: 'Not signed in' };
}

/** One of a CLI's own models, as its model picker offers it. */
export interface FrontierModelChoice {
  /** What `--model` (or the session's model option) takes. */
  id: string;
  label: string;
  description?: string;
  /** Context window in tokens, when known. */
  context?: number;
}

/**
 * Claude Code's model aliases and what they run on a Claude subscription (code.claude.com/docs/en/model-config,
 * checked 20 Dec 2026): each alias follows the newest model of its line, and all four run with a 1M-token window.
 * The label names the version the alias means today; a run reports the exact model it used.
 */
export const CLAUDE_MODEL_CHOICES: readonly FrontierModelChoice[] = [
  { id: 'fable', label: 'Fable 5.2', description: 'claude-fable-5-2: for the hardest and longest-running work', context: 1_000_000 },
  { id: 'opus', label: 'Opus 5.5', description: 'claude-opus-5-5: the most capable Opus for complex work', context: 1_000_000 },
  { id: 'sonnet', label: 'Sonnet 5.5', description: 'claude-sonnet-5-5: fast and capable for everyday work', context: 1_000_000 },
  { id: 'haiku', label: 'Haiku 5.5', description: 'claude-haiku-5-5: the fastest, for quick tasks', context: 1_000_000 },
];

/**
 * The models a CLI offers the signed-in account, without reading any credential: Claude Code's aliases; Codex's own
 * list cache (`$CODEX_HOME/models_cache.json`, the models its picker shows, written once it has run); Antigravity's
 * `agy models` (needs a sign-in). An empty list when the CLI does not say.
 */
export async function frontierModels(provider: FrontierProvider, binary: string, env: NodeJS.ProcessEnv = process.env): Promise<FrontierModelChoice[]> {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (provider === 'claude') return [...CLAUDE_MODEL_CHOICES];
  if (provider === 'codex') {
    try {
      const raw = JSON.parse(await readFile(join(env.CODEX_HOME || join(home, '.codex'), 'models_cache.json'), 'utf8')) as { models?: unknown };
      const list = Array.isArray(raw.models) ? raw.models : [];
      return list
        .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
        .filter((m) => typeof m.slug === 'string' && m.visibility !== 'hide')
        .sort((a, b) => (Number(a.priority) || 99) - (Number(b.priority) || 99))
        .slice(0, 12)
        .map((m) => ({
          id: m.slug as string,
          label: typeof m.display_name === 'string' && m.display_name ? m.display_name : (m.slug as string),
          ...(typeof m.description === 'string' ? { description: m.description.slice(0, 120) } : {}),
          ...(typeof m.context_window === 'number' && m.context_window > 0 ? { context: m.context_window } : {}),
        }));
    } catch {
      return [];
    }
  }
  if (!/agy(\.exe|\.cmd)?$/i.test(binary)) return [];
  const result = await run(binary, ['models'], 20_000, env);
  if (result.code !== 0) return [];
  return parseAgyModels(result.out);
}

/** The model ids in `agy models` output: one per line, maybe after a bullet, before any description. */
export function parseAgyModels(out: string): FrontierModelChoice[] {
  const seen = new Set<string>();
  const models: FrontierModelChoice[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (!line || /^[IWEF]\d{4} /.test(line) || /^(fetching|available|error)/i.test(line)) continue;
    const match = /^(?:[-*•>]\s*)?(?:\*\s*)?([a-z][a-z0-9._/-]*\d[a-z0-9._/-]*)(?:\s+[-–(:|]\s*(.*))?/i.exec(line);
    if (!match || seen.has(match[1]!)) continue;
    seen.add(match[1]!);
    const rest = match[2]?.replace(/\)$/, '').trim();
    const context = contextOf(line.slice(match[1]!.length));
    models.push({ id: match[1]!, label: prettyGemini(match[1]!), ...(rest ? { description: rest.slice(0, 120) } : {}), ...(context ? { context } : {}) });
  }
  return models.slice(0, 12);
}

/** "gemini-3.5-pro" -> "Gemini 3.5 Pro"; other ids as they are. */
function prettyGemini(id: string): string {
  if (!/^gemini-/i.test(id)) return id;
  return id.split('-').map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1))).join(' ');
}

/** A context size written in a line: "1M", "2M tokens", "1,048,576 tokens", "200k". */
function contextOf(text: string): number | null {
  const m = /(\d[\d,.]*)\s*([km])?\s*(?:tokens?|context|ctx)?/i.exec(text.match(/(\d[\d,.]*\s*[km]?)\s*(?:tokens?|token context|context)/i)?.[0] ?? '');
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2]?.toLowerCase();
  const value = unit === 'm' ? n * 1_000_000 : unit === 'k' ? n * 1_000 : n;
  return value >= 8_000 ? Math.round(value) : null;
}

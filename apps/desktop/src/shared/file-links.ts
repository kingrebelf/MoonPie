/**
 * File links in the transcript: which words of an assistant message may name a file, which files a turn created or
 * changed (the "Files" chip row), which file types must never be opened, and the IPC channels that resolve and open
 * them. Everything here is pure; resolving and opening happen in the main process (main/file-links*.ts), which
 * checks every path against the session's working folder and the files its tools touched.
 */
import { z } from 'zod';
import type { HarnessEvent } from './types.js';
import type { Transcript, ToolItem } from './transcript.js';

/* ------------------------------------------------------------------ types */

export interface ResolvedFile {
  /** Absolute path in the session's environment (this computer, the SSH host or the server project). */
  path: string;
  /** Path relative to the working folder, or the absolute path when the file lies outside it. */
  rel: string;
  name: string;
  kind: 'file' | 'dir';
  /** On another machine (SSH host or server project): it can only be downloaded, not opened in place. */
  remote: boolean;
  /** A program or script: "Open" reveals it in its folder instead of running it. */
  executable: boolean;
  /** HTML or SVG: offered "Open in browser". */
  browser: boolean;
  /** Local copy of a remote file after "Download and open". */
  localCopy: string | null;
}

export type FileOpenMode = 'open' | 'browser' | 'reveal' | 'download';
export type FileOpenOutcome = { action: 'opened' | 'revealed' | 'downloaded'; localPath: string | null };

/* ------------------------------------------------------------------ IPC */

const sessionId = z.string().min(1).max(200);
const pathArg = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.includes('\0'), 'not a valid path');

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

export const fileLinkApi = {
  /** Which of `candidates` name a file or folder the session may show. Unknown names are left out of the answer. */
  'files.resolve': ch<Record<string, ResolvedFile>>()(z.object({ sessionId, candidates: z.array(pathArg).max(200) })),
  /** Open, open in the browser, reveal, or (remote) download and open. Programs and scripts are only revealed. */
  'files.open': ch<FileOpenOutcome>()(z.object({ sessionId, path: pathArg, mode: z.enum(['open', 'browser', 'reveal', 'download']) })),
  /** Show the native right-click menu for a file. The chosen action runs in main; the answer is its id (or null). */
  'files.menu': ch<string | null>()(z.object({ sessionId, path: pathArg })),
} as const;

export type FileLinkChannel = keyof typeof fileLinkApi;

/* ------------------------------------------------------------------ executables */

/**
 * Extensions that run code when the system "opens" them. Opening one of these only reveals it in its folder.
 * Deliberately broad: a missed one would let a click in a chat run a program.
 */
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  // Windows programs, installers, shortcuts and script hosts
  'exe', 'com', 'scr', 'pif', 'cpl', 'msc', 'msi', 'msp', 'mst', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'ps1xml', 'vbs', 'vbe', 'js', 'jse', 'mjs', 'cjs',
  'wsf', 'wsh', 'wsc', 'hta', 'lnk', 'url', 'website', 'scf', 'reg', 'inf', 'ins', 'isp', 'sct', 'shb', 'shs', 'gadget', 'application', 'appref-ms',
  'settingcontent-ms', 'appx', 'appxbundle', 'msix', 'msixbundle', 'diagcab', 'library-ms', 'search-ms', 'searchconnector-ms', 'xbap', 'chm', 'hlp', 'dll', 'sys', 'ocx', 'cer', 'crt', 'der',
  // macOS
  'app', 'command', 'tool', 'workflow', 'action', 'terminal', 'pkg', 'mpkg', 'dmg', 'scpt', 'scptd', 'applescript', 'osax', 'prefpane', 'kext', 'webloc', 'inetloc', 'fileloc',
  // Linux and Unix
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'run', 'bin', 'out', 'elf', 'so', 'desktop', 'appimage', 'deb', 'rpm', 'snap', 'flatpak', 'flatpakref',
  // Interpreted languages and runtimes that are often associated with their interpreter
  'jar', 'jnlp', 'class', 'py', 'pyw', 'pyc', 'pyz', 'pl', 'pm', 'rb', 'php', 'lua', 'tcl', 'r', 'ahk', 'au3', 'swf',
  // Disk images that mount with one double-click (and carry their own programs), and Office files that run code:
  // Excel add-ins, web queries, SYLK, OneNote, and macro-enabled documents
  'iso', 'img', 'vhd', 'vhdx', 'xll', 'iqy', 'slk', 'one', 'docm', 'xlsm', 'pptm',
]);

export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * Whether opening `name` could run code, so it is only revealed in its folder. An allow-list (SEC-34): a file opens
 * only when its extension is a known document or media type; any other extension (`.dotm`, `.mhtml`, `.rdp`,
 * `.code-workspace`, one nobody has heard of) is revealed, since a deny-list of dangerous types always misses some.
 * `mode` (POSIX permission bits) marks extension-less programs; other extension-less names (folders, `README`) open.
 */
export function isExecutableName(name: string, mode?: number): boolean {
  const base = (name.split(/[\\/]/).pop() ?? name).replace(/[. ]+$/, '');
  const ext = extensionOf(base);
  if (ext && EXECUTABLE_EXTENSIONS.has(ext)) return true;
  if (ext && !DOCUMENT_EXTENSIONS.has(ext) && !VIEWABLE_EXTENSIONS.has(ext)) return true;
  // A file with an execute bit and no recognisable document extension is treated as a program.
  if (typeof mode === 'number' && (mode & 0o111) !== 0 && !DOCUMENT_EXTENSIONS.has(ext)) return true;
  return false;
}

/** Extensions that stay documents even with an execute bit (files copied from FAT drives often have it). */
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt', 'md', 'html', 'htm', 'xhtml', 'svg', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'xml', 'css', 'log',
  'glb', 'gltf', 'obj', 'stl', 'ply', 'fbx', 'wav', 'mp3', 'ogg', 'flac', 'm4a', 'mp4', 'webm', 'mov', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'zip',
]);

/** Beyond DOCUMENT_EXTENSIONS: more pictures, sound, video, 3D, plain-text and source files, archives and model files, which open in a viewer or an editor and run nothing. */
const VIEWABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'avif', 'heic', 'tif', 'tiff', 'ico', 'aac', 'opus', 'oga', 'aif', 'aiff', 'mid', 'midi', 'mkv', 'avi', 'm4v', 'mpg', 'mpeg', 'ogv', '3mf', 'usdz', 'odp', 'ini', 'cfg', 'conf', 'ts', 'tsx', 'jsx', 'rs', 'go', 'c', 'h', 'cpp', 'hpp', 'java', 'kt', 'swift', 'cs', 'sql', 'diff', 'patch', 'rst', 'tex', 'srt', 'vtt', 'lock', 'env', 'gitignore', 'dockerfile', 'tgz', 'gz', 'tar', 'safetensors', 'gguf', 'npz', 'npy', 'parquet', 'jsonl', 'ndjson', 'epub',
]);

const BROWSER_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml', 'svg']);
export const opensInBrowser = (name: string): boolean => BROWSER_EXTENSIONS.has(extensionOf(name));

/* ------------------------------------------------------------------ candidates */

const URLISH = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
/** A token that looks like a path in running text: has a separator or a file extension with a letter in it. */
const PLAIN_PATH = /(?:~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/)?(?:[\w@+-][\w@+.-]*[\\/])*[\w@+-][\w@+.-]*\.[A-Za-z][A-Za-z0-9]{0,9}\b[\\/]?|(?:~|\.{1,2})?(?:[\\/][\w@+.-]+)+[\\/]?/g;
const NOT_FILES = /^(?:e\.g|i\.e|etc|vs|a\.m|p\.m|n\.b|u\.s|Mr|Mrs|Dr|St)\.?$/i;

/** Whether `s` could be a file name or path (not a URL, a version number, an abbreviation or a sentence). */
export function looksLikePath(raw: string): boolean {
  const s = raw.trim();
  if (s.length === 0 || s.length > 1024 || s.includes('\0') || s.includes('\n')) return false;
  if (URLISH.test(s) || s.startsWith('-') || NOT_FILES.test(s)) return false;
  if (/^[\d.]+$/.test(s) || /^v?\d+(?:\.\d+)+(?:[-+][\w.]+)?$/.test(s)) return false;
  if (/[<>|"*?`]/.test(s)) return false;
  // Inside a code span spaces are allowed ("my notes.txt"); a long phrase is not a file name.
  if (s.split(/\s+/).length > 4) return false;
  const hasSep = /[\\/]/.test(s);
  const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,9}[\\/]?$/.test(s);
  if (!hasSep && !hasExt) return false;
  if (s === '/' || s === '.' || s === '..' || s === '~') return false;
  return true;
}

/** Strip a trailing `:12` / `:12:3` line reference and sentence punctuation. */
export function cleanCandidate(raw: string): string {
  let s = raw.trim().replace(/^['"(]+|['")]+$/g, '');
  s = s.replace(/:\d+(?::\d+)?$/, '');
  s = s.replace(/[.,;:!?]+$/, '');
  return s;
}

/** Inline code spans (`like this`) of a Markdown text, outside fenced code blocks. */
function codeSpans(markdown: string): string[] {
  const out: string[] = [];
  const withoutFences = markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:\n\1[^\n]*|$)/gm, '');
  for (const m of withoutFences.matchAll(/(`+)([^`\n]+?)\1(?!`)/g)) out.push(m[2]!.trim());
  return out;
}

/** Path-like words in plain text (outside code). */
export function plainPathTokens(text: string): { start: number; end: number; value: string }[] {
  const out: { start: number; end: number; value: string }[] = [];
  for (const m of text.matchAll(PLAIN_PATH)) {
    const start = m.index ?? 0;
    // Part of a URL or an e-mail address: skip.
    const before = text.slice(Math.max(0, start - 3), start);
    if (before.endsWith('://') || /[\w@]$/.test(text.slice(Math.max(0, start - 1), start))) continue;
    const value = cleanCandidate(m[0]);
    if (!looksLikePath(value)) continue;
    out.push({ start, end: start + m[0].length - (m[0].length - m[0].trimEnd().length), value });
  }
  return out;
}

/** Every distinct word of an assistant message that might name a file: code spans first, then plain-text paths. */
export function extractCandidates(markdown: string, max = 120): string[] {
  const seen = new Set<string>();
  const add = (v: string) => {
    const c = cleanCandidate(v);
    if (seen.size < max && looksLikePath(c)) seen.add(c);
  };
  for (const span of codeSpans(markdown)) add(span);
  const prose = markdown
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:\n\1[^\n]*|$)/gm, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/<?https?:\/\/\S+/g, ' ');
  for (const t of plainPathTokens(prose)) add(t.value);
  return [...seen];
}

export type TextSegment = { text: string; file: null } | { text: string; file: string };

/** Split plain text into runs, marking the path-like words that resolved to a file (`resolved` holds candidates). */
export function splitLinkedText(text: string, resolved: (candidate: string) => boolean): TextSegment[] {
  const segs: TextSegment[] = [];
  let at = 0;
  for (const t of plainPathTokens(text)) {
    if (!resolved(t.value)) continue;
    // Keep trailing punctuation that cleanCandidate dropped outside the link.
    const raw = text.slice(t.start, t.end);
    const idx = raw.indexOf(t.value);
    const s = t.start + Math.max(0, idx);
    const e = s + t.value.length;
    if (s < at) continue;
    if (s > at) segs.push({ text: text.slice(at, s), file: null });
    segs.push({ text: text.slice(s, e), file: t.value });
    at = e;
  }
  if (at < text.length) segs.push({ text: text.slice(at), file: null });
  return segs.length ? segs : [{ text, file: null }];
}

/* ------------------------------------------------------------------ files a turn touched */

const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'multi_edit']);
const READ_TOOLS: ReadonlySet<string> = new Set(['read']);

export interface TouchedFile {
  /** Absolute path as the tool reported it (or the workspace-relative media path). */
  path: string;
  change: 'created' | 'edited' | 'read' | 'media';
}

/** Files one finished tool call created, changed, read or produced (media), from its structured result. */
export function filesOfTool(name: string, ok: boolean, meta: Record<string, unknown> | null | undefined): TouchedFile[] {
  if (!ok || !meta) return [];
  const out: TouchedFile[] = [];
  const p = typeof meta.path === 'string' ? meta.path : null;
  if (p && WRITE_TOOLS.has(name)) out.push({ path: p, change: meta.created === true ? 'created' : 'edited' });
  else if (p && READ_TOOLS.has(name)) out.push({ path: p, change: 'read' });
  const media = meta.media as { files?: unknown } | undefined;
  if (media && Array.isArray(media.files)) {
    for (const f of media.files as { path?: unknown; abs_path?: unknown }[]) {
      const fp = typeof f?.abs_path === 'string' ? f.abs_path : typeof f?.path === 'string' ? f.path : null;
      if (fp) out.push({ path: fp, change: 'media' });
    }
  }
  return out;
}

/**
 * Every path the session's tools touched, from its event log (used by main as the allow-list beyond the cwd). Team
 * and orchestrator workers report their tools inside `worker_event`, so their files count as the session's too (a
 * worker in its own git worktree writes outside the session folder).
 */
export function touchedFromEvents(events: readonly HarnessEvent[]): TouchedFile[] {
  const out: TouchedFile[] = [];
  const walk = (e: HarnessEvent, depth: number): void => {
    if (e.type === 'tool_call_finished') out.push(...filesOfTool(e.name, e.ok, e.meta ?? null));
    else if (e.type === 'worker_event' && depth < 3 && e.event) walk(e.event, depth + 1);
  };
  for (const e of events) walk(e, 0);
  return out;
}

/* ------------------------------------------------------------------ fleet tasks */

/**
 * Fleet agents are not sessions, but their transcripts get file links too. The renderer names a fleet task with
 * this key in the `sessionId` field of the `files.*` channels; main resolves it against that task's environment and
 * the files its tools touched, exactly as for a session.
 */
const FLEET_PREFIX = 'fleet:';

export function fleetLinkScope(fleetId: string, taskId: string): string {
  return `${FLEET_PREFIX}${fleetId}/${taskId}`;
}

export function parseFleetLinkScope(id: string): { fleetId: string; taskId: string } | null {
  if (!id.startsWith(FLEET_PREFIX)) return null;
  const rest = id.slice(FLEET_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  const fleetId = rest.slice(0, slash);
  const taskId = rest.slice(slash + 1);
  if (taskId.includes('/') || fleetId.includes('\\') || taskId.includes('\\') || fleetId.includes('..') || taskId.includes('..')) return null;
  return { fleetId, taskId };
}

/** The path a tool card is about (for its right-click menu), or null. */
export function pathOfToolItem(tool: Pick<ToolItem, 'name' | 'args' | 'meta'>): string | null {
  if (typeof tool.meta?.path === 'string') return tool.meta.path;
  if (WRITE_TOOLS.has(tool.name) || READ_TOOLS.has(tool.name)) {
    const a = tool.args;
    const v = a.path ?? a.file_path ?? a.filepath ?? a.file ?? a.filename;
    return typeof v === 'string' && v ? v : null;
  }
  return null;
}

/**
 * The files each turn created or changed, keyed by the id of the turn's final assistant message. A turn is what
 * follows one user message; its files are shown under its last assistant message once the turn is over.
 */
export function changedFilesByTurn(t: Pick<Transcript, 'items'>, busy: boolean): Map<string, TouchedFile[]> {
  const result = new Map<string, TouchedFile[]>();
  let files: TouchedFile[] = [];
  let lastAssistant: string | null = null;
  const flush = () => {
    if (lastAssistant && files.length) {
      const seen = new Set<string>();
      result.set(
        lastAssistant,
        files.filter((f) => !seen.has(f.path) && seen.add(f.path)),
      );
    }
    files = [];
    lastAssistant = null;
  };
  for (const item of t.items) {
    if (item.kind === 'user') flush();
    else if (item.kind === 'tool') {
      for (const f of filesOfTool(item.name, item.state === 'ok', item.meta)) if (f.change !== 'read') files.push(f);
    } else if (item.kind === 'assistant' && item.text && !item.streaming) lastAssistant = item.id;
  }
  // The turn still running has no row yet: the chip row belongs under the final answer.
  if (!busy) flush();
  return result;
}

export function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** The menu label for revealing a file, in the words of each system. */
export function revealLabel(platform: string): string {
  return platform === 'win32' ? 'Show in Explorer' : platform === 'darwin' ? 'Show in Finder' : 'Show in file manager';
}

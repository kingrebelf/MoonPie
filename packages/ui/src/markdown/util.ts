/** Pure helpers for the markdown renderer. No React, no DOM: unit-tested in test/markdown.test.ts. */

const SAFE_PROTOCOL = /^(https?:|mailto:)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Returns a safe href or null. Allowed: http(s), mailto, and relative URLs (path, query, fragment).
 * Control characters and whitespace are stripped first, the way browsers do, so `java\nscript:` cannot slip by.
 * `relative: false` refuses scheme-less links other than `#fragment`: in model-written text a `[report](report.html)`
 * would navigate the app itself away (a 404 in the desktop window, a same-origin GET in the web UI).
 */
export function sanitizeHref(href: string | null | undefined, opts: { relative?: boolean } = {}): string | null {
  if (!href) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = href.replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('//')) return null; // protocol-relative: could leave the origin unnoticed
  if (HAS_SCHEME.test(cleaned)) return SAFE_PROTOCOL.test(cleaned) ? cleaned : null;
  if (opts.relative === false && !cleaned.startsWith('#')) return null;
  return cleaned;
}

/** Image sources: the same rule as links, plus inline `data:image/*` (generated previews) and `blob:`. */
export function sanitizeSrc(src: string | null | undefined): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (/^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i.test(trimmed)) return trimmed;
  if (/^blob:/i.test(trimmed)) return trimmed;
  const safe = sanitizeHref(trimmed);
  return safe && !/^mailto:/i.test(safe) ? safe : null;
}

export function isExternalHref(href: string): boolean {
  return /^(https?:)?\/\//i.test(href) || /^mailto:/i.test(href);
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript', typescript: 'typescript', mts: 'typescript', cts: 'typescript',
  tsx: 'tsx', jsx: 'jsx',
  js: 'javascript', javascript: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json',
  sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash', console: 'bash', shellsession: 'bash', curl: 'bash',
  py: 'python', python: 'python', python3: 'python', py3: 'python',
  yml: 'yaml', yaml: 'yaml',
  sql: 'sql', sqlite: 'sql', postgres: 'sql', postgresql: 'sql',
  css: 'css', scss: 'css',
  html: 'xml', xml: 'xml', svg: 'xml', htm: 'xml', vue: 'xml',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  diff: 'diff', patch: 'diff',
  rs: 'rust', rust: 'rust',
  go: 'go', golang: 'go',
  ini: 'ini', toml: 'ini', conf: 'ini', cfg: 'ini', env: 'ini', dotenv: 'ini', systemd: 'ini', service: 'ini',
  http: 'http',
  text: 'plaintext', txt: 'plaintext', plain: 'plaintext', plaintext: 'plaintext', '': 'plaintext',
};

/**
 * Maps an info string from a code fence ("ts", "python title=x.py", "{.bash}") to a registered grammar id, or
 * "plaintext" when we have none. The grammars are the compact set registered in highlight.ts.
 */
export function resolveLanguage(info: string | null | undefined): string {
  if (!info) return 'plaintext';
  const first = info.trim().toLowerCase().replace(/^\{?\.?/, '').split(/[\s,{}:]/)[0] ?? '';
  return Object.hasOwn(LANGUAGE_ALIASES, first) ? (LANGUAGE_ALIASES[first] ?? 'plaintext') : 'plaintext';
}

const LANGUAGE_LABELS: Record<string, string> = {
  typescript: 'TypeScript', tsx: 'TSX', jsx: 'JSX', javascript: 'JavaScript', json: 'JSON', bash: 'Shell',
  python: 'Python', yaml: 'YAML', sql: 'SQL', css: 'CSS', xml: 'HTML', markdown: 'Markdown', diff: 'Diff',
  rust: 'Rust', go: 'Go', ini: 'Config', http: 'HTTP', plaintext: 'Text',
};

/** Human label for a code block header. Unknown fence names are shown as written. */
export function languageLabel(info: string | null | undefined): string {
  const id = resolveLanguage(info);
  if (id === 'plaintext') {
    const raw = (info ?? '').trim().split(/\s/)[0] ?? '';
    return raw && !Object.hasOwn(LANGUAGE_ALIASES, raw.toLowerCase()) ? raw : 'Text';
  }
  const raw = (info ?? '').trim().toLowerCase();
  if (raw === 'html' || raw === 'htm') return 'HTML';
  if (raw === 'xml') return 'XML';
  if (raw === 'svg') return 'SVG';
  if (raw === 'toml') return 'TOML';
  if (raw === 'ini') return 'INI';
  return LANGUAGE_LABELS[id] ?? id;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_START = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: |\t|$)/;
const INDENTED = /^(?: {2,}|\t)\S/;

export interface FenceState {
  /** True when the text ends inside a code fence that has not been closed yet. */
  open: boolean;
  /** Info string of the open fence. */
  info: string;
}

/** Scans for an unclosed fenced code block (the normal state while a model is still writing code). */
export function fenceState(source: string): FenceState {
  let marker: string | null = null;
  let info = '';
  for (const line of source.split('\n')) {
    const m = FENCE_OPEN.exec(line);
    if (!m) continue;
    const run = m[1] ?? '';
    if (marker === null) {
      // A backtick fence's info string may not contain backticks (CommonMark): that is inline code.
      if (run[0] === '`' && (m[2] ?? '').includes('`')) continue;
      marker = run;
      info = (m[2] ?? '').trim();
    } else if (run[0] === marker[0] && run.length >= marker.length && (m[2] ?? '').trim() === '') {
      marker = null;
      info = '';
    }
  }
  return { open: marker !== null, info };
}

/**
 * Splits a document into top-level blocks at blank lines, never inside a code fence. Each block is lexed and
 * rendered on its own, so while text streams in only the last block's string changes and every earlier block
 * keeps its identity (and its memoised React subtree).
 *
 * Blank-line-separated list items and indented continuation paragraphs are kept with their list, so loose lists
 * keep their numbering and nesting.
 */
export function splitBlocks(source: string): string[] {
  const text = source.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let marker: string | null = null;
  let pendingBlank = 0;

  const flush = () => {
    if (current.length) blocks.push(current.join('\n'));
    current = [];
  };

  for (const line of lines) {
    const m = FENCE_OPEN.exec(line);
    if (marker !== null) {
      current.push(line);
      if (m && (m[1] ?? '')[0] === marker[0] && (m[1] ?? '').length >= marker.length && (m[2] ?? '').trim() === '') {
        marker = null;
      }
      continue;
    }
    if (line.trim() === '') {
      if (current.length) pendingBlank += 1;
      continue;
    }
    if (pendingBlank > 0) {
      const first = current[0] ?? '';
      const inList = LIST_START.test(first);
      const continues = inList && (LIST_START.test(line) || INDENTED.test(line));
      if (continues) {
        for (let i = 0; i < pendingBlank; i += 1) current.push('');
      } else {
        flush();
      }
      pendingBlank = 0;
    }
    if (m && !((m[1] ?? '')[0] === '`' && (m[2] ?? '').includes('`'))) marker = m[1] ?? null;
    current.push(line);
  }
  flush();
  return blocks;
}

function countUnescaped(text: string, token: string): number {
  let n = 0;
  let i = 0;
  while ((i = text.indexOf(token, i)) !== -1) {
    if (i === 0 || text[i - 1] !== '\\') n += 1;
    i += token.length;
  }
  return n;
}

/**
 * Makes the last, still-growing block render calmly: closes dangling inline code, bold and strikethrough, and
 * hides a half-written link target. Without this the text flips between literal asterisks and bold on every
 * other token. Only applied to the final block while streaming, and never inside a code fence.
 */
export function healPartial(block: string): string {
  if (fenceState(block).open) return block;
  if (/^ {0,3}(`{3,}|~{3,})/.test(block)) return block;
  let out = block;

  // A link whose URL is still arriving: show the label only.
  out = out.replace(/\[([^\]\n]*)\]\([^)\n]*$/, '$1');
  // An unfinished label: drop the opening bracket so it does not pop in and out.
  out = out.replace(/!?\[([^\]\n]*)$/, '$1');

  const nl = out.lastIndexOf('\n');
  const head = out.slice(0, nl + 1);
  let tail = out.slice(nl + 1);

  // Table rows and headings need no healing; work on the last line only (inline spans do not cross blocks).
  if (countUnescaped(tail, '`') % 2 === 1) {
    tail += '`';
    return head + tail;
  }
  // Markers with nothing after them yet ("**", "~~", "*", "_") would render literally: hold them back.
  tail = tail.replace(/(\*{1,3}|~~|_{1,2})$/, '');
  const withoutCode = tail.replace(/`[^`]*`/g, '');
  if (countUnescaped(withoutCode, '**') % 2 === 1) tail += '**';
  if (countUnescaped(withoutCode, '~~') % 2 === 1) tail += '~~';
  return head + tail;
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae',
  hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', rarr: '\u2192', larr: '\u2190', times: '\u00d7',
  deg: '\u00b0', middot: '\u00b7', bull: '\u2022', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
};

/** Decodes the HTML entities a model is likely to write. Output is used as React text, never as HTML. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,10});/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    return Object.hasOwn(ENTITIES, body.toLowerCase()) ? (ENTITIES[body.toLowerCase()] ?? whole) : whole;
  });
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk' | 'meta';
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

/** Parses a unified diff into display rows with old/new line numbers. */
export function parseDiff(diff: string): DiffLine[] {
  const rows: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', text: line, oldNo: null, newNo: null });
    } else if (!inHunk || /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |\\ No newline)/.test(line)) {
      if (/^(diff --git)/.test(line)) inHunk = false;
      rows.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
    } else {
      rows.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return rows;
}

export function diffStats(rows: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    if (r.kind === 'add') added += 1;
    else if (r.kind === 'del') removed += 1;
  }
  return { added, removed };
}

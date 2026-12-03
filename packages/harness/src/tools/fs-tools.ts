import { z } from 'zod';
import { createTwoFilesPatch } from 'diff';
import { looksBinary } from '../env/search.js';
import type { Environment } from '../env/types.js';
import { clip, truncateMiddle } from '../util/truncate.js';
import { errorMessage } from '../util/async.js';
import { defineTool, type PermissionContext, type ToolContext, type ToolResult } from './types.js';

const PATH_ALIASES = { file_path: 'path', filepath: 'path', file: 'path', filename: 'path', file_name: 'path', target_file: 'path', absolute_path: 'path' };

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
const DEFAULT_LINE_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;

function rel(ctx: { cwd: string }, env: Environment | undefined, abs: string): string {
  if (!env) return abs;
  const r = env.path.relative(ctx.cwd, abs);
  return r === '' ? '.' : r.startsWith('..') ? abs : r;
}

async function pathPermission(args: { path?: string }, ctx: PermissionContext): Promise<{ path: string; realPath?: string }> {
  const abs = ctx.env.resolve(args.path ?? '.');
  try {
    return { path: abs, realPath: await ctx.env.realpath(abs) };
  } catch {
    return { path: abs };
  }
}

/** Names in the same directory that look like the missing file, to help the model recover. */
async function similarNames(env: Environment, abs: string): Promise<string[]> {
  try {
    const dir = env.path.dirname(abs);
    const base = env.path.basename(abs).toLowerCase();
    const stem = base.replace(/\.[^.]+$/, '');
    const entries = await env.readdir(dir);
    return entries
      .filter((e) => {
        const n = e.name.toLowerCase();
        return n === base || n.startsWith(stem) || stem.startsWith(n.replace(/\.[^.]+$/, '')) || n.includes(stem);
      })
      .slice(0, 5)
      .map((e) => env.path.join(dir, e.name));
  } catch {
    return [];
  }
}

function sniffImage(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

export const readTool = defineTool({
  name: 'read',
  description: 'Read a file. Returns numbered lines. Use offset/limit for large files. Images (png, jpg, gif, webp) are returned as images.',
  schema: z.object({
    path: z.string().min(1).describe('File path, absolute or relative to the working directory'),
    offset: z.number().int().min(1).optional().describe('First line to read (1-based)'),
    limit: z.number().int().min(1).optional().describe(`Max lines to read (default ${DEFAULT_LINE_LIMIT})`),
  }),
  aliases: { ...PATH_ALIASES, start_line: 'offset', line: 'offset', lines: 'limit', max_lines: 'limit' },
  risk: 'read',
  summarize: (a) => `Read ${a.path}${a.offset ? ` from line ${a.offset}` : ''}`,
  permission: pathPermission,
  async execute(args, ctx): Promise<ToolResult> {
    const abs = ctx.env.resolve(args.path);
    const st = await ctx.env.stat(abs);
    if (!st) {
      const similar = await similarNames(ctx.env, abs);
      return { isError: true, content: `File not found: ${abs}${similar.length ? `\nDid you mean: ${similar.join(', ')}` : '\nUse glob or ls to find the right path.'}` };
    }
    if (st.type === 'dir') return { isError: true, content: `${abs} is a directory. Use the ls tool to list it.` };
    const ext = abs.slice(abs.lastIndexOf('.') + 1).toLowerCase();
    if (IMAGE_TYPES[ext]) {
      if (st.size > MAX_IMAGE_BYTES) return { isError: true, content: `Image is too large to load (${st.size} bytes, limit ${MAX_IMAGE_BYTES}).` };
      const bytes = await ctx.env.readFile(abs);
      const mimeType = sniffImage(bytes) ?? IMAGE_TYPES[ext]!;
      return { content: `Image file ${abs} (${mimeType}, ${bytes.length} bytes).`, images: [{ mimeType, data: Buffer.from(bytes).toString('base64') }], meta: { path: abs, image: true } };
    }
    if (st.size > MAX_TEXT_BYTES) {
      return { isError: true, content: `File is too large to read at once (${st.size} bytes). Use grep to search it, or bash with head/tail/sed -n to view a part.` };
    }
    const bytes = await ctx.env.readFile(abs);
    if (looksBinary(bytes)) {
      const img = sniffImage(bytes);
      if (img && bytes.length <= MAX_IMAGE_BYTES) return { content: `Image file ${abs} (${img}, ${bytes.length} bytes).`, images: [{ mimeType: img, data: Buffer.from(bytes).toString('base64') }], meta: { path: abs, image: true } };
      return { isError: true, content: `${abs} is a binary file (${bytes.length} bytes) and cannot be shown as text.` };
    }
    const text = Buffer.from(bytes).toString('utf8').replace(/^﻿/, '');
    if (text.length === 0) return { content: `(${abs} is empty)`, meta: { path: abs, totalLines: 0 } };
    const lines = text.split(/\r?\n/);
    if (lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    const start = Math.min(args.offset ?? 1, Math.max(1, total + 1));
    if (start > total) return { isError: true, content: `offset ${start} is past the end of the file (${total} lines).` };
    const limit = args.limit ?? DEFAULT_LINE_LIMIT;
    const slice = lines.slice(start - 1, start - 1 + limit);
    const width = String(start + slice.length - 1).length;
    let body = slice.map((l, i) => `${String(start + i).padStart(width)}\t${l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + ' [line truncated]' : l}`).join('\n');
    const end = start + slice.length - 1;
    let shownEnd = end;
    if (body.length > ctx.maxOutputChars) {
      // Cut on a line boundary so line numbers stay trustworthy, and say where to resume.
      const cut = body.lastIndexOf('\n', ctx.maxOutputChars);
      body = body.slice(0, cut > 0 ? cut : ctx.maxOutputChars);
      shownEnd = start + body.split('\n').length - 1;
    }
    const notes: string[] = [];
    if (shownEnd < total || start > 1) notes.push(`[Showing lines ${start}-${shownEnd} of ${total}.${shownEnd < total ? ` Call read again with offset=${shownEnd + 1} to continue.` : ''}]`);
    return { content: notes.length ? `${body}\n${notes.join('\n')}` : body, meta: { path: abs, totalLines: total, startLine: start, endLine: shownEnd } };
  },
});

function makeDiff(path: string, before: string, after: string): string {
  try {
    const patch = createTwoFilesPatch(path, path, before, after, '', '', { context: 3 });
    return truncateMiddle(patch, 40_000).text;
  } catch {
    return '';
  }
}

/**
 * Keep the original of `abs` in the session's checkpoints before a tool changes it (docs/AGENT-UNDO.md). Returns
 * fields for the result's meta: `checkpoint` (the turn id hosts revert with) and, when no copy could be kept,
 * `checkpointSkipped`.
 */
async function checkpointBefore(ctx: ToolContext, abs: string): Promise<{ checkpoint?: string; checkpointSkipped?: string }> {
  const saved = await ctx.services.checkpoints?.before(abs, ctx.toolCallId);
  if (!saved) return {};
  return { checkpoint: saved.turnId, ...(saved.skipped ? { checkpointSkipped: saved.skipped } : {}) };
}

function countLines(text: string): number {
  return text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

export const writeTool = defineTool({
  name: 'write',
  description: 'Create a file or overwrite it completely with the given content. Parent directories are created. To change part of an existing file, use edit.',
  schema: z.object({
    path: z.string().min(1).describe('File path, absolute or relative to the working directory'),
    content: z.string().describe('Full file content'),
  }),
  aliases: { ...PATH_ALIASES, contents: 'content', text: 'content', data: 'content', file_text: 'content' },
  risk: 'write',
  summarize: (a) => `Write ${a.path} (${countLines(a.content)} line${countLines(a.content) === 1 ? '' : 's'})`,
  permission: pathPermission,
  async execute(args, ctx): Promise<ToolResult> {
    const abs = ctx.env.resolve(args.path);
    const st = await ctx.env.stat(abs);
    if (st?.type === 'dir') return { isError: true, content: `${abs} is a directory.` };
    let before: string | null = null;
    if (st && st.size <= 2_000_000) {
      const bytes = await ctx.env.readFile(abs);
      if (!looksBinary(bytes)) before = Buffer.from(bytes).toString('utf8');
    }
    const checkpoint = await checkpointBefore(ctx, abs);
    await ctx.env.writeFile(abs, args.content);
    await ctx.services.checkpoints?.after(abs, args.content);
    const lines = countLines(args.content);
    return {
      content: `${st ? 'Overwrote' : 'Created'} ${abs} (${lines} lines, ${Buffer.byteLength(args.content)} bytes).`,
      meta: { path: abs, created: !st, diff: before !== null ? makeDiff(abs, before, args.content) : makeDiff(abs, '', args.content), ...checkpoint },
    };
  },
});

export interface EditSpec {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export type EditOutcome = { ok: true; content: string; replacements: number } | { ok: false; error: string };

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function findAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return out;
    out.push(i);
    from = i + Math.max(1, needle.length);
  }
}

/** Explain why `old` was not found and how to fix the call. */
function notFoundHint(content: string, old: string): string {
  const hints: string[] = [];
  if (/^\s*\d+\t/m.test(old) && old.split('\n').every((l) => l === '' || /^\s*\d+\t/.test(l))) {
    hints.push('old_string contains the line-number prefixes from read output. Remove the leading numbers and tab from every line.');
  }
  const contentLines = content.split(/\r?\n/);
  const oldLines = old.split(/\r?\n/);
  while (oldLines.length > 1 && oldLines[oldLines.length - 1]!.trim() === '') oldLines.pop();
  while (oldLines.length > 1 && oldLines[0]!.trim() === '') oldLines.shift();
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ');
  const wanted = oldLines.map(norm);
  const starts: number[] = [];
  if (wanted.some((w) => w !== '')) {
    for (let i = 0; i + wanted.length <= contentLines.length; i++) {
      let ok = true;
      for (let j = 0; j < wanted.length; j++) {
        if (norm(contentLines[i + j]!) !== wanted[j]) {
          ok = false;
          break;
        }
      }
      if (ok) starts.push(i);
    }
  }
  if (starts.length > 0) {
    const s = starts[0]!;
    const actual = contentLines.slice(s, s + wanted.length).join('\n');
    hints.push(
      `The text exists at line${wanted.length > 1 ? `s ${s + 1}-${s + wanted.length}` : ` ${s + 1}`} but differs in whitespace or indentation. Use this exact text as old_string:\n${clip(actual, 1500)}`,
    );
  } else {
    const first = wanted.find((w) => w.length >= 4);
    if (first) {
      const at = contentLines.findIndex((l) => norm(l) === first);
      const partial = at === -1 ? contentLines.findIndex((l) => norm(l).includes(first) || (first.length > 12 && first.includes(norm(l)) && norm(l).length > 8)) : at;
      if (partial !== -1) {
        const from = Math.max(0, partial - 1);
        const to = Math.min(contentLines.length, partial + Math.max(3, wanted.length + 1));
        hints.push(`A similar line is at line ${partial + 1}, but the following text differs. Actual file content there:\n${contentLines.slice(from, to).map((l, i) => `${from + i + 1}\t${clip(l, 300)}`).join('\n')}`);
      }
    }
  }
  if (hints.length === 0) hints.push('Read the file again and copy the text to replace exactly, including indentation.');
  return hints.join('\n');
}

/** Apply one exact-string replacement. Pure; exported for tests. */
export function applyEdit(content: string, edit: EditSpec): EditOutcome {
  let { old_string: oldStr, new_string: newStr } = edit;
  if (oldStr === newStr) return { ok: false, error: 'old_string and new_string are identical; nothing to change.' };
  if (oldStr === '') {
    if (content.trim() === '') return { ok: true, content: newStr, replacements: 1 };
    return { ok: false, error: 'old_string is empty but the file has content. Provide the exact text to replace, or use write to replace the whole file.' };
  }
  // Match line endings of the file so LF input edits CRLF files.
  const crlf = content.includes('\r\n');
  if (crlf && !oldStr.includes('\r')) {
    oldStr = oldStr.replace(/\n/g, '\r\n');
    newStr = newStr.replace(/\r?\n/g, '\r\n');
  } else if (!crlf && oldStr.includes('\r\n') && !content.includes(oldStr)) {
    oldStr = oldStr.replace(/\r\n/g, '\n');
    newStr = newStr.replace(/\r\n/g, '\n');
  }
  let hits = findAll(content, oldStr);
  if (hits.length === 0 && oldStr.endsWith('\n') === false && content.endsWith(oldStr + (crlf ? '\r\n' : '\n')) === false) {
    // Tolerate a trailing-whitespace-only difference at the very end of old_string.
    const trimmed = oldStr.replace(/[ \t]+$/, '');
    if (trimmed !== oldStr && trimmed !== '') {
      const alt = findAll(content, trimmed);
      if (alt.length === 1) {
        hits = alt;
        oldStr = trimmed;
      }
    }
  }
  if (hits.length === 0) return { ok: false, error: `old_string was not found in the file.\n${notFoundHint(content, edit.old_string)}` };
  if (hits.length > 1 && !edit.replace_all) {
    const lines = hits.slice(0, 10).map((h) => lineOf(content, h));
    return {
      ok: false,
      error: `old_string matches ${hits.length} places (lines ${lines.join(', ')}${hits.length > 10 ? ', ...' : ''}). Include more surrounding lines so it matches exactly one place, or set replace_all to true to change all of them.`,
    };
  }
  if (edit.replace_all) return { ok: true, content: content.split(oldStr).join(newStr), replacements: hits.length };
  const at = hits[0]!;
  return { ok: true, content: content.slice(0, at) + newStr + content.slice(at + oldStr.length), replacements: 1 };
}

async function loadForEdit(env: Environment, abs: string, allowCreate: boolean): Promise<{ ok: true; text: string; exists: boolean; bom: boolean } | { ok: false; result: ToolResult }> {
  const st = await env.stat(abs);
  if (!st) {
    if (allowCreate) return { ok: true, text: '', exists: false, bom: false };
    const similar = await similarNames(env, abs);
    return { ok: false, result: { isError: true, content: `File not found: ${abs}${similar.length ? `\nDid you mean: ${similar.join(', ')}` : ''}\nUse write to create a new file.` } };
  }
  if (st.type === 'dir') return { ok: false, result: { isError: true, content: `${abs} is a directory.` } };
  if (st.size > MAX_TEXT_BYTES) return { ok: false, result: { isError: true, content: `File is too large to edit (${st.size} bytes).` } };
  const bytes = await env.readFile(abs);
  if (looksBinary(bytes)) return { ok: false, result: { isError: true, content: `${abs} is a binary file and cannot be edited as text.` } };
  let text = Buffer.from(bytes).toString('utf8');
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  return { ok: true, text, exists: true, bom };
}

function editSnippet(content: string, newStr: string): string {
  if (!newStr) return '';
  const at = content.indexOf(newStr);
  if (at === -1) return '';
  const lines = content.split('\n');
  const startLine = lineOf(content, at);
  const endLine = startLine + newStr.split('\n').length - 1;
  const from = Math.max(1, startLine - 2);
  const to = Math.min(lines.length, endLine + 2);
  const shown = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${clip(l.replace(/\r$/, ''), 300)}`);
  return truncateMiddle(shown.join('\n'), 2500).text;
}

const editSchema = z.object({
  path: z.string().min(1).describe('File to edit'),
  old_string: z.string().describe('Exact text to replace (must match the file exactly, including indentation)'),
  new_string: z.string().describe('Replacement text'),
  replace_all: z.boolean().optional().describe('Replace every occurrence instead of requiring a unique match'),
});
const EDIT_ALIASES = { ...PATH_ALIASES, old: 'old_string', new: 'new_string', old_str: 'old_string', new_str: 'new_string', old_text: 'old_string', new_text: 'new_string', search: 'old_string', replace: 'new_string' };

export const editTool = defineTool({
  name: 'edit',
  description: 'Replace an exact string in a file. old_string must match exactly one place (add surrounding lines to make it unique) unless replace_all is true. Read the file first.',
  schema: editSchema,
  aliases: EDIT_ALIASES,
  risk: 'write',
  summarize: (a) => `Edit ${a.path}${a.replace_all ? ' (replace all)' : ''}`,
  permission: pathPermission,
  async execute(args, ctx): Promise<ToolResult> {
    const abs = ctx.env.resolve(args.path);
    const loaded = await loadForEdit(ctx.env, abs, args.old_string === '');
    if (!loaded.ok) return loaded.result;
    const outcome = applyEdit(loaded.text, args);
    if (!outcome.ok) return { isError: true, content: `Edit failed for ${abs}: ${outcome.error}` };
    const checkpoint = await checkpointBefore(ctx, abs);
    const written = (loaded.bom ? '﻿' : '') + outcome.content;
    await ctx.env.writeFile(abs, written);
    await ctx.services.checkpoints?.after(abs, written);
    const snippet = editSnippet(outcome.content, args.new_string);
    return {
      content: `Edited ${abs}: ${outcome.replacements} replacement${outcome.replacements === 1 ? '' : 's'}.${snippet ? `\nResult:\n${snippet}` : ''}`,
      meta: { path: abs, replacements: outcome.replacements, created: !loaded.exists, diff: makeDiff(abs, loaded.text, outcome.content), ...checkpoint },
    };
  },
});

export const multiEditTool = defineTool({
  name: 'multi_edit',
  description: 'Apply several exact-string replacements to one file in order, atomically: if any edit fails, the file is left unchanged.',
  schema: z.object({
    path: z.string().min(1).describe('File to edit'),
    edits: z
      .array(z.object({ old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }))
      .min(1)
      .describe('Edits applied one after another; each sees the result of the previous one'),
  }),
  aliases: PATH_ALIASES,
  risk: 'write',
  summarize: (a) => `Edit ${a.path} (${a.edits.length} changes)`,
  permission: pathPermission,
  async execute(args, ctx): Promise<ToolResult> {
    const abs = ctx.env.resolve(args.path);
    const loaded = await loadForEdit(ctx.env, abs, args.edits[0]?.old_string === '');
    if (!loaded.ok) return loaded.result;
    let content = loaded.text;
    let total = 0;
    for (let i = 0; i < args.edits.length; i++) {
      const outcome = applyEdit(content, args.edits[i]!);
      if (!outcome.ok) {
        return { isError: true, content: `multi_edit failed at edit ${i + 1} of ${args.edits.length}; no changes were written to ${abs}.\n${outcome.error}` };
      }
      content = outcome.content;
      total += outcome.replacements;
    }
    const checkpoint = await checkpointBefore(ctx, abs);
    const written = (loaded.bom ? '﻿' : '') + content;
    await ctx.env.writeFile(abs, written);
    await ctx.services.checkpoints?.after(abs, written);
    return {
      content: `Edited ${abs}: applied ${args.edits.length} edit${args.edits.length === 1 ? '' : 's'} (${total} replacement${total === 1 ? '' : 's'}).`,
      meta: { path: abs, replacements: total, created: !loaded.exists, diff: makeDiff(abs, loaded.text, content), ...checkpoint },
    };
  },
});

export const globTool = defineTool({
  name: 'glob',
  description: 'Find files by glob pattern, e.g. "**/*.ts" or "src/**/test_*.py". Returns paths, most recently modified first.',
  schema: z.object({
    pattern: z.string().min(1).describe('Glob pattern'),
    path: z.string().optional().describe('Directory to search in (default: working directory)'),
  }),
  aliases: { glob: 'pattern', directory: 'path', dir: 'path', cwd: 'path' },
  risk: 'read',
  summarize: (a) => `Find files matching ${a.pattern}${a.path ? ` in ${a.path}` : ''}`,
  permission: (a, ctx) => pathPermission({ path: a.path ?? (ctx.env.path.isAbsolute(a.pattern) ? a.pattern.split(/[*?[{]/)[0] : '.') }, ctx),
  async execute(args, ctx): Promise<ToolResult> {
    const base = args.path ? ctx.env.resolve(args.path) : ctx.cwd;
    const limit = 200;
    const res = await ctx.env.glob(args.pattern, { cwd: base, limit, signal: ctx.signal });
    if (res.paths.length === 0) return { content: `No files match ${args.pattern} in ${base}.`, meta: { count: 0 } };
    const lines = res.paths.map((p) => rel({ cwd: base }, ctx.env, p));
    return { content: lines.join('\n') + (res.truncated ? `\n[More than ${limit} matches; narrow the pattern.]` : ''), meta: { count: res.paths.length, truncated: res.truncated } };
  },
});

export const grepTool = defineTool({
  name: 'grep',
  description: 'Search file contents with a regular expression. Returns matching lines as path:line: text. Use glob to limit file types.',
  schema: z.object({
    pattern: z.string().min(1).describe('Regular expression'),
    path: z.string().optional().describe('File or directory to search (default: working directory)'),
    glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts"'),
    ignore_case: z.boolean().optional(),
    output_mode: z.enum(['content', 'files', 'count']).optional().describe('content = matching lines (default), files = file names only, count = matches per file'),
    context: z.number().int().min(0).max(20).optional().describe('Lines of context around each match'),
    limit: z.number().int().min(1).max(2000).optional().describe('Max matching lines (default 200)'),
  }),
  aliases: { regex: 'pattern', query: 'pattern', include: 'glob', directory: 'path', dir: 'path', case_insensitive: 'ignore_case', '-i': 'ignore_case', '-C': 'context', mode: 'output_mode' },
  risk: 'read',
  summarize: (a) => `Search for /${clip(a.pattern, 60)}/${a.path ? ` in ${a.path}` : ''}${a.glob ? ` (${a.glob})` : ''}`,
  permission: pathPermission,
  async execute(args, ctx): Promise<ToolResult> {
    const target = args.path ? ctx.env.resolve(args.path) : ctx.cwd;
    const limit = args.limit ?? 200;
    let res;
    try {
      res = await ctx.env.grep({ pattern: args.pattern, path: target, glob: args.glob, ignoreCase: args.ignore_case, context: args.context, limit, signal: ctx.signal });
    } catch (err) {
      return { isError: true, content: `grep failed: ${errorMessage(err)}` };
    }
    const real = res.matches.filter((m) => !m.isContext);
    if (real.length === 0) return { content: `No matches for /${args.pattern}/ in ${target}.`, meta: { count: 0 } };
    const r = (p: string) => rel({ cwd: ctx.cwd }, ctx.env, p);
    const mode = args.output_mode ?? 'content';
    let body: string;
    if (mode === 'files') {
      body = [...new Set(real.map((m) => r(m.file)))].join('\n');
    } else if (mode === 'count') {
      const counts = new Map<string, number>();
      for (const m of real) counts.set(m.file, (counts.get(m.file) ?? 0) + 1);
      body = [...counts.entries()].map(([f, n]) => `${r(f)}: ${n}`).join('\n');
    } else {
      body = res.matches.map((m) => (m.isContext ? `${r(m.file)}-${m.line}- ${m.text}` : `${r(m.file)}:${m.line}: ${m.text}`)).join('\n');
    }
    const note = res.truncated ? `\n[Stopped after ${limit} matches; narrow the pattern or path.]` : '';
    return { content: truncateMiddle(body, ctx.maxOutputChars, { hint: 'Narrow the search.' }).text + note, meta: { count: real.length, truncated: res.truncated, engine: res.engine } };
  },
});

export const lsTool = defineTool({
  name: 'ls',
  description: 'List a directory. Directories end with "/".',
  schema: z.object({
    path: z.string().optional().describe('Directory to list (default: working directory)'),
  }),
  aliases: { directory: 'path', dir: 'path', ...PATH_ALIASES },
  risk: 'read',
  summarize: (a) => `List ${a.path ?? '.'}`,
  permission: pathPermission,
  async execute(args, ctx): Promise<ToolResult> {
    const abs = args.path ? ctx.env.resolve(args.path) : ctx.cwd;
    const st = await ctx.env.stat(abs);
    if (!st) return { isError: true, content: `Directory not found: ${abs}` };
    if (st.type !== 'dir') return { isError: true, content: `${abs} is a file, not a directory. Use read to view it.` };
    const entries = await ctx.env.readdir(abs);
    if (entries.length === 0) return { content: `${abs} is empty.`, meta: { count: 0 } };
    entries.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
    const max = 500;
    const lines = entries.slice(0, max).map((e) => (e.type === 'dir' ? `${e.name}/` : `${e.name}${e.size !== undefined ? `  (${formatSize(e.size)})` : ''}${e.isSymlink ? '  [symlink]' : ''}`));
    return { content: `${abs}:\n${lines.join('\n')}${entries.length > max ? `\n[${entries.length - max} more entries not shown]` : ''}`, meta: { count: entries.length } };
  },
});

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

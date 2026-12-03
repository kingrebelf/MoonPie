/**
 * Turns what the user pastes into the fleet launcher into a list of tasks.
 * Pure functions: used by the renderer for the live preview and unit-tested on their own.
 */

export interface ParsedTable {
  header: string[];
  rows: Record<string, string>[];
  errors: string[];
}

export interface DraftTask {
  label: string;
  prompt: string;
  vars: Record<string, string>;
}

export interface DraftResult {
  tasks: DraftTask[];
  errors: string[];
  /** Placeholders used by the template. */
  placeholders: string[];
  /** Columns available in the input. */
  columns: string[];
}

export type InputFormat = 'auto' | 'lines' | 'csv' | 'jsonl';

const MAX_TASKS = 500;

/** Pick the delimiter that splits the header line into the most cells. */
export function detectDelimiter(text: string): ',' | '\t' | ';' {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  const count = (d: string) => splitCsvLine(first, d).length;
  const tab = count('\t');
  const semi = count(';');
  const comma = count(',');
  if (tab > comma && tab >= semi) return '\t';
  if (semi > comma) return ';';
  return ',';
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += c;
    } else if (c === '"' && cur === '') quoted = true;
    else if (c === delimiter) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** RFC 4180 CSV (quoted fields, doubled quotes, newlines inside quotes), with `,`, `;` or tab as the delimiter. */
export function parseCsv(text: string, delimiter: string = detectDelimiter(text)): ParsedTable {
  const records: string[][] = [];
  const errors: string[] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  let line = 1;
  let quoteLine = 0;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else {
        if (c === '\n') line++;
        cur += c;
      }
      continue;
    }
    if (c === '"' && cur === '') {
      quoted = true;
      quoteLine = line;
    } else if (c === delimiter) {
      row.push(cur);
      cur = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cur);
      cur = '';
      if (row.some((cell) => cell.trim() !== '')) records.push(row);
      row = [];
      line++;
    } else cur += c;
  }
  if (quoted) errors.push(`Line ${quoteLine}: a quoted field is never closed.`);
  row.push(cur);
  if (row.some((cell) => cell.trim() !== '')) records.push(row);

  const headerRow = records.shift();
  if (!headerRow) return { header: [], rows: [], errors: errors.length ? errors : ['The input is empty.'] };
  const header = headerRow.map((h, i) => h.trim() || `column${i + 1}`);
  const seen = new Set<string>();
  for (const h of header) {
    if (seen.has(h)) errors.push(`Column "${h}" appears more than once; the last one wins.`);
    seen.add(h);
  }
  const rows = records.map((cells, r) => {
    if (cells.length > header.length) errors.push(`Row ${r + 2} has ${cells.length} cells but the header has ${header.length}; the extra cells are ignored.`);
    const record: Record<string, string> = {};
    header.forEach((h, i) => (record[h] = (cells[i] ?? '').trim()));
    return record;
  });
  return { header, rows, errors };
}

/** One JSON value per line. Objects become rows (values stringified); strings become `{ input }`. */
export function parseJsonl(text: string): ParsedTable {
  const rows: Record<string, string>[] = [];
  const errors: string[] = [];
  const header: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      errors.push(`Line ${i + 1}: not valid JSON.`);
      return;
    }
    const row: Record<string, string> = {};
    if (typeof value === 'string' || typeof value === 'number') row.input = String(value);
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) row[k] = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
    } else {
      errors.push(`Line ${i + 1}: expected an object or a string.`);
      return;
    }
    for (const k of Object.keys(row)) if (!header.includes(k)) header.push(k);
    rows.push(row);
  });
  return { header, rows, errors };
}

/**
 * Plain list. One item per line; when the text contains lines made only of `---`, those separate items instead,
 * so an item can span several lines.
 */
export function parseLines(text: string): string[] {
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const blocks = /^\s*-{3,}\s*$/m.test(src) ? src.split(/^\s*-{3,}\s*$/m) : src.split('\n');
  return blocks.map((b) => b.trim()).filter((b) => b !== '');
}

export function detectFormat(text: string): Exclude<InputFormat, 'auto'> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return 'lines';
  if (lines.every((l) => /^\s*[{"]/.test(l)) && lines.every((l) => isJson(l))) return 'jsonl';
  const d = detectDelimiter(text);
  const widths = lines.slice(0, 20).map((l) => splitCsvLine(l, d).length);
  if (lines.length >= 2 && widths[0]! > 1 && widths.every((w) => w === widths[0])) return 'csv';
  return 'lines';
}

function isJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

export function parseInputs(text: string, format: InputFormat = 'auto'): ParsedTable {
  const f = format === 'auto' ? detectFormat(text) : format;
  if (f === 'csv') return parseCsv(text);
  if (f === 'jsonl') return parseJsonl(text);
  const items = parseLines(text);
  return { header: ['input'], rows: items.map((input) => ({ input })), errors: [] };
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.\- ]+?)\s*\}\}/g;

export function templatePlaceholders(template: string): string[] {
  const names: string[] = [];
  for (const m of template.matchAll(PLACEHOLDER)) if (!names.includes(m[1]!)) names.push(m[1]!);
  return names;
}

/**
 * Fill `{{name}}` placeholders from a row. `{{input}}` falls back to the first column, and `{{1}}`, `{{2}}`, ...
 * address columns by position. Unknown placeholders are left in place and reported.
 */
export function expandTemplate(template: string, row: Record<string, string>, header: string[] = Object.keys(row)): { text: string; missing: string[] } {
  const missing: string[] = [];
  const lower = new Map(Object.keys(row).map((k) => [k.toLowerCase(), k]));
  const out = template.replace(PLACEHOLDER, (whole, rawName: string) => {
    const name = rawName.trim();
    const key = lower.get(name.toLowerCase());
    if (key !== undefined) return row[key] ?? '';
    if (/^\d+$/.test(name)) {
      const col = header[Number(name) - 1];
      if (col !== undefined) return row[col] ?? '';
    }
    if (name.toLowerCase() === 'input' && header[0] !== undefined) return row[header[0]] ?? '';
    if (!missing.includes(name)) missing.push(name);
    return whole;
  });
  return { text: out, missing };
}

export function shortLabel(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

const LABEL_COLUMNS = ['label', 'name', 'title', 'id'];

function labelFor(row: Record<string, string>, prompt: string): string {
  for (const want of LABEL_COLUMNS) {
    const key = Object.keys(row).find((k) => k.toLowerCase() === want);
    if (key && row[key]) return shortLabel(row[key]!);
  }
  return shortLabel(prompt);
}

/** Mode 1: a list of prompts (one per line, `---` blocks, or JSONL / CSV with a `prompt` column). */
export function tasksFromPrompts(text: string, format: InputFormat = 'auto'): DraftResult {
  const table = parseInputs(text, format);
  const errors = [...table.errors];
  const promptKey = table.header.find((h) => ['prompt', 'task', 'input'].includes(h.toLowerCase())) ?? table.header[0];
  const tasks: DraftTask[] = [];
  table.rows.forEach((row, i) => {
    const prompt = (promptKey ? row[promptKey] : '')?.trim() ?? '';
    if (!prompt) {
      errors.push(`Item ${i + 1} has no prompt.`);
      return;
    }
    tasks.push({ label: labelFor(row, prompt), prompt, vars: row });
  });
  return cap({ tasks, errors, placeholders: [], columns: table.header });
}

/** Mode 2: one template, expanded once per input row. */
export function tasksFromTemplate(template: string, inputText: string, format: InputFormat = 'auto'): DraftResult {
  const placeholders = templatePlaceholders(template);
  const errors: string[] = [];
  if (!template.trim()) errors.push('Write a prompt template first.');
  const table = parseInputs(inputText, format);
  errors.push(...table.errors);
  if (template.trim() && placeholders.length === 0) errors.push('The template has no {{placeholder}}; every agent would get the same prompt.');
  const tasks: DraftTask[] = [];
  const reported = new Set<string>();
  table.rows.forEach((row) => {
    const { text, missing } = expandTemplate(template, row, table.header);
    for (const m of missing) {
      if (reported.has(m)) continue;
      reported.add(m);
      errors.push(`Placeholder {{${m}}} matches no column (${table.header.join(', ') || 'none'}).`);
    }
    if (text.trim()) tasks.push({ label: labelFor(row, Object.values(row)[0] ?? text), prompt: text, vars: row });
  });
  return cap({ tasks, errors, placeholders, columns: table.header });
}

/** Mode 3: the same prompt in each of several places. `{{target}}` in the prompt is replaced by the place. */
export function tasksAcrossTargets(prompt: string, targets: { label: string }[]): DraftResult {
  const errors: string[] = [];
  if (!prompt.trim()) errors.push('Write the task first.');
  if (targets.length === 0) errors.push('Add at least one folder or host.');
  const tasks = prompt.trim()
    ? targets.map((t) => ({ label: shortLabel(t.label), prompt: expandTemplate(prompt, { target: t.label }).text, vars: { target: t.label } }))
    : [];
  return cap({ tasks, errors, placeholders: templatePlaceholders(prompt), columns: ['target'] });
}

function cap(result: DraftResult): DraftResult {
  if (result.tasks.length > MAX_TASKS) {
    result.errors.push(`Only the first ${MAX_TASKS} of ${result.tasks.length} tasks are used.`);
    result.tasks = result.tasks.slice(0, MAX_TASKS);
  }
  return result;
}

import { extname } from 'node:path';
import type { DatasetFormat } from '@moonpie/shared';
import { isRecord } from '../../util/misc.js';

/** The fields of each dataset format (packages/shared/src/training.ts, `DATASET_FORMATS`). */
export const FORMAT_FIELDS: Record<DatasetFormat, readonly string[]> = {
  chat: ['messages'],
  instruction: ['instruction', 'input', 'output'],
  completion: ['prompt', 'completion'],
  text: ['text'],
  preference: ['prompt', 'chosen', 'rejected'],
  kto: ['prompt', 'completion', 'label'],
  prompt_answer: ['prompt', 'answer'],
};

/** Fields a row must have (after the mapping) for the format. */
export const REQUIRED_FIELDS: Record<DatasetFormat, readonly string[]> = {
  chat: ['messages'],
  instruction: ['instruction', 'output'],
  completion: ['prompt', 'completion'],
  text: ['text'],
  preference: ['prompt', 'chosen', 'rejected'],
  kto: ['prompt', 'completion', 'label'],
  prompt_answer: ['prompt'],
};

/** Usual column names of public datasets, per format field, tried when no mapping names the column. */
const ALIASES: Record<string, readonly string[]> = {
  messages: ['messages', 'conversations', 'conversation', 'chat', 'dialog'],
  instruction: ['instruction', 'question', 'query', 'prompt'],
  input: ['input', 'context'],
  output: ['output', 'response', 'answer', 'completion'],
  prompt: ['prompt', 'question', 'query', 'instruction', 'problem'],
  completion: ['completion', 'response', 'output', 'answer'],
  text: ['text', 'content', 'document', 'body'],
  chosen: ['chosen', 'preferred', 'good'],
  rejected: ['rejected', 'dispreferred', 'bad'],
  label: ['label', 'desirable', 'good'],
  answer: ['answer', 'solution', 'target', 'output'],
};

/** Guess a dataset's format from its column names. */
export function guessFormat(columns: readonly string[]): DatasetFormat {
  const has = (name: string): boolean => columns.includes(name);
  const any = (...names: string[]): boolean => names.some(has);
  if (any('messages', 'conversations', 'conversation')) return 'chat';
  if (has('chosen') && has('rejected')) return 'preference';
  if (any('prompt', 'question') && any('completion', 'response') && has('label')) return 'kto';
  if (has('instruction') && any('output', 'response')) return 'instruction';
  if (has('prompt') && has('completion')) return 'completion';
  if (any('prompt', 'question', 'problem') && any('answer', 'solution')) return 'prompt_answer';
  if (any('prompt', 'question') && any('response', 'output')) return 'completion';
  return 'text';
}

/** The source column a format field is read from: the mapping, the field itself, else a usual alias. */
export function sourceColumn(field: string, mapping: Record<string, string>, columns: readonly string[]): string | null {
  if (mapping[field]) return mapping[field];
  if (columns.includes(field)) return field;
  return (ALIASES[field] ?? []).find((alias) => columns.includes(alias)) ?? null;
}

const ROLE: Record<string, string> = { human: 'user', user: 'user', gpt: 'assistant', assistant: 'assistant', model: 'assistant', bot: 'assistant', system: 'system', tool: 'tool' };

/** ShareGPT `{from, value}` turns and plain strings as `{role, content}` messages. */
function normaliseMessages(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((turn) => {
    if (!isRecord(turn)) return turn;
    if (typeof turn.role === 'string' && 'content' in turn) return turn;
    const from = typeof turn.from === 'string' ? turn.from.toLowerCase() : null;
    if (from !== null && 'value' in turn) return { role: ROLE[from] ?? from, content: turn.value };
    return turn;
  });
}

/** A row as the trainer sees it: the format's fields, read through the mapping. */
export function applyMapping(row: Record<string, unknown>, format: DatasetFormat, mapping: Record<string, string>): Record<string, unknown> {
  const columns = Object.keys(row);
  const out: Record<string, unknown> = {};
  for (const field of FORMAT_FIELDS[format]) {
    const column = sourceColumn(field, mapping, columns);
    if (column === null || row[column] === undefined) continue;
    out[field] = field === 'messages' ? normaliseMessages(row[column]) : row[column];
  }
  return out;
}

/** Whether a mapped row has what its format needs. */
export function rowUsable(row: Record<string, unknown>, format: DatasetFormat): boolean {
  return REQUIRED_FIELDS[format].every((field) => row[field] !== undefined && row[field] !== null && row[field] !== '');
}

/** The prompt of a mapped row (for synthesis from an existing dataset): the last user turn, the instruction, the prompt. */
export function promptOf(row: Record<string, unknown>): string | null {
  const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
  if (Array.isArray(row.messages)) {
    const users = row.messages.filter((turn): turn is Record<string, unknown> => isRecord(turn) && turn.role === 'user');
    return text(users.at(-1)?.content);
  }
  if (text(row.instruction)) return [text(row.instruction), text(row.input)].filter(Boolean).join('\n\n');
  return text(row.prompt) ?? text(row.text);
}

/** Plain text (a `.txt` upload) as `text` rows: paragraphs joined up to about `chunk` characters per row. */
export function textRows(text: string, chunk = 4000): { text: string }[] {
  const paragraphs = text.replace(/\r\n/g, '\n').split(/\n\s*\n+/).map((part) => part.trim()).filter(Boolean);
  const rows: { text: string }[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length + 2 > chunk) {
      rows.push({ text: current });
      current = '';
    }
    if (paragraph.length > chunk) {
      for (let start = 0; start < paragraph.length; start += chunk) rows.push({ text: paragraph.slice(start, start + chunk) });
      continue;
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  if (current) rows.push({ text: current });
  return rows;
}

export type UploadKind = 'jsonl' | 'json' | 'csv' | 'parquet' | 'txt' | 'md' | 'zip';

/**
 * What an uploaded dataset file is, from its first bytes and then its name (as `uploads.ts` types media by content):
 * zip and parquet by their magic numbers, JSON lines and JSON by their first characters, CSV and Markdown by name.
 * Null for anything else (binary data, an image, an archive of another kind).
 */
export function sniffDataset(bytes: Buffer, filename: string): UploadKind | null {
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x504b0304) return 'zip';
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === 'PAR1') return 'parquet';
  const head = bytes.subarray(0, 64 * 1024);
  // Text only from here: NUL bytes mean binary.
  if (head.includes(0)) return null;
  const text = head.toString('utf8').replace(/^﻿/, '');
  const ext = extname(filename).toLowerCase();
  const first = text.trimStart()[0];
  if (first === '{') {
    const lines = text.split('\n').filter((line) => line.trim());
    // Several lines that each start an object: JSON lines (the last one may be cut off by the 64 KiB window).
    if (ext === '.jsonl' || ext === '.ndjson' || (lines.length > 1 && lines.slice(0, 5).every((line) => line.trimStart().startsWith('{')) && isObjectLine(lines[0] as string))) return 'jsonl';
    return 'json';
  }
  if (first === '[') return 'json';
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
  if (ext === '.json') return 'json';
  return 'txt';
}

function isObjectLine(line: string): boolean {
  try {
    return isRecord(JSON.parse(line));
  } catch {
    return false;
  }
}

import type { DatasetFormat } from '@moonpie/shared';
import { isRecord } from '../../../util/misc.js';
import { applyMapping, rowUsable } from '../formats.js';

/** RFC 4180 CSV (quotes, doubled quotes, newlines inside quotes) with any one-character delimiter. */
export function parseCsv(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^﻿/, '');
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i] as string;
    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"' && field === '') quoted = true;
    else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += char;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

/** CSV text as one string, quoting where needed. */
export function toCsv(rows: readonly Record<string, unknown>[]): string {
  const columns: string[] = [];
  for (const row of rows) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  return `${[csvLine(columns), ...rows.map((row) => csvLine(columns.map((column) => row[column])))].join('\n')}\n`;
}

/** One CSV line (no line end) of these cells: text as is, anything else as JSON, quoted where needed. */
export function csvLine(values: readonly unknown[]): string {
  const cell = (value: unknown): string => {
    const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return values.map(cell).join(',');
}

/**
 * Question / answer text: blocks separated by blank lines, each with `Q:` / `A:` (or `User:` / `Assistant:`,
 * `### Instruction` / `### Response`) markers. A block of several exchanges becomes one conversation.
 */
export function parseQa(text: string): { turns: { role: 'user' | 'assistant' | 'system'; content: string }[] }[] {
  const marker = /^(?:#{1,4}\s*)?(q|question|user|human|prompt|instruction|a|answer|assistant|gpt|bot|response|output|system)\s*[:：]?\s*$|^(q|question|user|human|prompt|instruction|a|answer|assistant|gpt|bot|response|output|system)\s*[:：]\s*(.*)$/i;
  const roleOf = (word: string): 'user' | 'assistant' | 'system' => {
    const w = word.toLowerCase();
    if (w === 'system') return 'system';
    return ['a', 'answer', 'assistant', 'gpt', 'bot', 'response', 'output'].includes(w) ? 'assistant' : 'user';
  };
  const out: { turns: { role: 'user' | 'assistant' | 'system'; content: string }[] }[] = [];
  let current: { role: 'user' | 'assistant' | 'system'; content: string }[] = [];
  let open: { role: 'user' | 'assistant' | 'system'; content: string } | null = null;
  const flush = (): void => {
    if (open) {
      open.content = open.content.trim();
      if (open.content) current.push(open);
    }
    open = null;
  };
  const endBlock = (): void => {
    flush();
    if (current.some((turn) => turn.role === 'assistant')) out.push({ turns: current });
    current = [];
  };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let blank = 0;
  for (const line of lines) {
    const match = marker.exec(line.trim());
    if (match) {
      const word = (match[1] ?? match[2]) as string;
      const role = roleOf(word);
      // A new user turn after a blank line and a finished answer starts a new example.
      if (role !== 'assistant' && blank > 0 && (open as { role: string } | null)?.role === 'assistant') endBlock();
      flush();
      open = { role, content: match[3] ?? '' };
      blank = 0;
      continue;
    }
    if (line.trim() === '') blank += 1;
    else blank = 0;
    if (open) (open as { content: string }).content += `\n${line}`;
  }
  endBlock();
  return out;
}

/** A Q&A example as a row of a format. */
export function qaRow(turns: { role: string; content: string }[], format: DatasetFormat): Record<string, unknown> {
  const system = turns.find((turn) => turn.role === 'system')?.content;
  const users = turns.filter((turn) => turn.role === 'user');
  const assistants = turns.filter((turn) => turn.role === 'assistant');
  const prompt = users[0]?.content ?? '';
  const answer = assistants[0]?.content ?? '';
  switch (format) {
    case 'chat':
      return { messages: turns.map((turn) => ({ role: turn.role, content: turn.content })) };
    case 'instruction':
      return { instruction: prompt, input: '', output: answer, ...(system ? { system } : {}) };
    case 'completion':
      return { prompt, completion: answer };
    case 'prompt_answer':
      return { prompt, answer };
    case 'kto':
      return { prompt, completion: answer, label: true };
    case 'preference':
      return { prompt, chosen: answer, rejected: assistants[1]?.content ?? '' };
    default:
      return { text: turns.map((turn) => `${turn.role === 'user' ? 'User' : turn.role === 'assistant' ? 'Assistant' : 'System'}: ${turn.content}`).join('\n\n') };
  }
}

/** Parse pasted or imported text into rows of a format. */
export function parseRows(input: { text: string; kind: string; format: DatasetFormat; header: boolean; mapping?: Record<string, string> }): { kind: string; columns: string[]; rows: Record<string, unknown>[]; usable: number; warnings: string[] } {
  const warnings: string[] = [];
  const text = input.text.trim();
  let kind = input.kind;
  if (kind === 'auto') {
    if (/^\[/.test(text)) kind = 'json';
    else if (/^\{/.test(text)) kind = text.split('\n').filter((line) => line.trim()).every((line) => /^\s*\{.*\}\s*$/.test(line)) ? 'jsonl' : 'json';
    else if (/^(?:#{1,4}\s*)?(q|question|user|human|instruction)\s*[:：]?/im.test(text) && /^(?:#{1,4}\s*)?(a|answer|assistant|response|output|gpt)\s*[:：]?/im.test(text)) kind = 'qa';
    else {
      const first = text.split('\n')[0] ?? '';
      if ((first.match(/\t/g) ?? []).length >= 1) kind = 'tsv';
      else if ((first.match(/,/g) ?? []).length >= 1 && text.split('\n').length > 1) kind = 'csv';
      else kind = 'text';
    }
  }
  let rows: Record<string, unknown>[] = [];
  if (kind === 'jsonl') {
    text.split('\n').forEach((line, index) => {
      if (!line.trim()) return;
      try {
        const value = JSON.parse(line) as unknown;
        if (isRecord(value)) rows.push(value);
        else warnings.push(`line ${index + 1}: not a JSON object`);
      } catch {
        warnings.push(`line ${index + 1}: not valid JSON`);
      }
    });
  } else if (kind === 'json') {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      return { kind, columns: [], rows: [], usable: 0, warnings: [`not valid JSON: ${(error as Error).message}`] };
    }
    const list = Array.isArray(value) ? value : isRecord(value) ? (Array.isArray(value.data) ? value.data : Array.isArray(value.rows) ? value.rows : [value]) : [];
    rows = list.filter(isRecord);
    if (rows.length < list.length) warnings.push(`${list.length - rows.length} entries are not objects and were left out`);
  } else if (kind === 'csv' || kind === 'tsv') {
    const table = parseCsv(text, kind === 'tsv' ? '\t' : ',');
    const header = input.header ? (table.shift() ?? []) : (table[0] ?? []).map((_, index) => `column_${index + 1}`);
    const names = header.map((name, index) => name.trim() || `column_${index + 1}`);
    for (const cells of table) {
      const row: Record<string, unknown> = {};
      names.forEach((name, index) => {
        const cell = cells[index] ?? '';
        // A cell holding JSON (a messages list) is read as JSON.
        if (/^\s*[[{]/.test(cell)) {
          try {
            row[name] = JSON.parse(cell);
            return;
          } catch {
            // plain text
          }
        }
        row[name] = cell;
      });
      if (cells.length !== names.length) warnings.push(`a row has ${cells.length} cells, the header ${names.length}`);
      rows.push(row);
    }
    // Two plain columns of a header-less paste: prompt and answer.
    if (!input.header && names.length === 2) rows = rows.map((row) => ({ prompt: row.column_1, answer: row.column_2 }));
  } else if (kind === 'qa') {
    rows = parseQa(text).map((example) => qaRow(example.turns, input.format));
    if (rows.length === 0) warnings.push('no question / answer pairs were found (use lines starting with Q: and A:)');
  } else {
    rows = text.split(/\n\s*\n+/).map((part) => part.trim()).filter(Boolean).map((part) => ({ text: part }));
  }
  if (warnings.length > 20) warnings.splice(20, warnings.length - 20, `… and ${warnings.length - 20} more`);
  const mapping = input.mapping ?? {};
  // QA rows are already in the format; others are mapped when a mapping is given.
  const shaped = kind === 'qa' || Object.keys(mapping).length === 0 ? rows : rows.map((row) => applyMapping(row, input.format, mapping));
  const columns: string[] = [];
  for (const row of shaped.slice(0, 200)) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  const usable = shaped.filter((row) => rowUsable(applyMapping(row, input.format, {}), input.format)).length;
  return { kind, columns, rows: shaped, usable, warnings };
}

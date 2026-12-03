import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATASET_TEMPLATES, DatasetCreateRequestSchema, DatasetDedupeRequestSchema, DatasetExportRequestSchema, DatasetFilterRequestSchema,
  DatasetFromChatsSchema, DatasetParseRequestSchema, DatasetRowsEditSchema, DatasetSplitRequestSchema, IMAGE_EXPORTS, TEXT_EXPORTS,
  type DatasetExportFile, type DatasetExportFormat, type DatasetFormat, type DatasetLibraryFields, type DatasetVersion, type ImageDatasetKind,
} from '@moonpie/shared';
import { z } from 'zod';
import type { Principal } from '../../../auth/principal.js';
import type { AppContext } from '../../../context.js';
import { ApiError } from '../../../http/errors.js';
import { errorMessage, isRecord, nowS } from '../../../util/misc.js';
import { regexOverTexts } from '../../../util/regex-worker.js';
import type { DatasetRow, DatasetStore } from '../datasets.js';
import { parseBody } from '../datasets.js';
import { CappedLines, eachJsonl, eachJsonlAsync } from '../files.js';
import { FORMAT_FIELDS, applyMapping, rowUsable } from '../formats.js';
import { csvLine, parseRows } from './parse.js';
import type { DatasetTools } from './tools.js';

/** The most rows and bytes one text export may hold (413 above). */
const EXPORT_MAX_ROWS = 10_000_000;
const EXPORT_MAX_BYTES = 8 * 1024 * 1024 * 1024;
const json = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
};

/** Rows a hand edit may rewrite in one go (the file is rewritten whole). */
const EDIT_MAX_ROWS = 500_000;
const EXPORT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
/** Longest a dataset filter's regex may run over all rows (SEC-02). */
const REGEX_BUDGET_MS = 5_000;

export type Who = { principal: Principal };

/** Size of a folder, recursively (best effort). */
export function folderBytes(dir: string): number {
  let total = 0;
  const walk = (path: string, depth: number): void => {
    if (depth > 6) return;
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // gone meanwhile
        }
      }
    }
  };
  walk(dir, 0);
  return total;
}

/** A seeded shuffle (mulberry32), so a split can be made again the same. */
export function seededOrder(count: number, seed: number): number[] {
  let state = seed || 1;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = Array.from({ length: count }, (_, index) => index);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  return order;
}

/** All the text of a mapped row, for filters and dedupe. */
export function rowText(row: Record<string, unknown>): string {
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (isRecord(value)) Object.values(value).forEach(walk);
  };
  walk(row);
  return parts.join('\n');
}

/** A row as ShareGPT, ChatML or Alpaca (from its mapped form). */
export function convertRow(row: Record<string, unknown>, format: DatasetFormat, target: 'sharegpt' | 'chatml' | 'alpaca'): Record<string, unknown> | null {
  let messages: { role: string; content: string }[] = [];
  const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value));
  if (format === 'chat' && Array.isArray(row.messages)) {
    messages = row.messages.filter(isRecord).map((turn) => ({ role: text(turn.role) || 'user', content: text(turn.content) }));
  } else if (format === 'instruction') {
    messages = [{ role: 'user', content: [text(row.instruction), text(row.input)].filter(Boolean).join('\n\n') }, { role: 'assistant', content: text(row.output) }];
  } else if (format === 'completion' || format === 'kto') {
    messages = [{ role: 'user', content: text(row.prompt) }, { role: 'assistant', content: text(row.completion) }];
  } else if (format === 'prompt_answer') {
    messages = [{ role: 'user', content: text(row.prompt) }, { role: 'assistant', content: text(row.answer) }];
  } else if (format === 'preference') {
    messages = [{ role: 'user', content: text(row.prompt) }, { role: 'assistant', content: text(row.chosen) }];
  } else if (format === 'text') {
    if (target === 'alpaca') return { instruction: '', input: '', output: text(row.text) };
    messages = [{ role: 'assistant', content: text(row.text) }];
  }
  if (messages.length === 0) return null;
  if (target === 'chatml') return { messages };
  if (target === 'sharegpt') return { conversations: messages.map((turn) => ({ from: turn.role === 'user' ? 'human' : turn.role === 'assistant' ? 'gpt' : turn.role, value: turn.content })) };
  const system = messages.find((turn) => turn.role === 'system')?.content;
  const user = messages.filter((turn) => turn.role === 'user');
  const assistant = messages.filter((turn) => turn.role === 'assistant');
  return { instruction: user[0]?.content ?? '', input: '', output: assistant[0]?.content ?? '', ...(system ? { system } : {}) };
}

export interface LibraryTaskState {
  kind: 'caption' | 'check' | 'export' | 'ingest';
  done: number;
  total: number;
  detail: string | null;
  abort: AbortController;
}

/**
 * The Dataset Library's operations on any dataset: creating by hand, tags, hand edits of rows, chats as rows,
 * versions (snapshots), splits, dedupe, filters and exports. Downloads (downloads.ts), images (images.ts) and the
 * Hub browser (browser.ts) build on it.
 */
export class DatasetLibrary {
  /** Background tasks per dataset (captioning, checks, export renders). */
  readonly tasks = new Map<string, LibraryTaskState>();
  /** Fields the download manager and the image store add (set in index.ts). */
  downloadOf: (row: DatasetRow) => DatasetLibraryFields['download'] = () => null;
  imagesOf: (id: string) => number = () => 0;
  /** Image sets snapshot and restore their image rows through these (images.ts). */
  imageSnapshot: ((id: string, dir: string) => void) | null = null;
  imageRestore: ((id: string, dir: string) => void) | null = null;
  imageExport: ((row: DatasetRow, request: z.infer<typeof DatasetExportRequestSchema>, out: string, signal: AbortSignal, progress: (done: number, total: number) => void) => Promise<void>) | null = null;
  private diskCache = new Map<string, { at: number; bytes: number }>();

  constructor(
    readonly ctx: AppContext,
    readonly store: DatasetStore,
    readonly tools: () => DatasetTools,
  ) {}

  // ---- fields -------------------------------------------------------------------------------------------

  fields(row: DatasetRow): DatasetLibraryFields {
    const meta = json<Record<string, unknown>>(row.meta, {});
    const task = this.tasks.get(row.id);
    const hub = isRecord(meta.hub) ? meta.hub : null;
    return {
      modality: row.modality === 'image' ? 'image' : 'text',
      image_kind: row.modality === 'image' ? ((meta.image_kind as ImageDatasetKind | undefined) ?? 'caption') : null,
      tags: json<string[]>(row.tags, []),
      description: row.description ?? '',
      version: row.version ?? 1,
      disk_bytes: this.disk(row.id),
      images: row.modality === 'image' ? this.imagesOf(row.id) : 0,
      parent_id: row.parent_id ?? null,
      hub: hub
        ? { repo: String(hub.repo), config: typeof hub.config === 'string' ? hub.config : null, split: String(hub.split ?? 'train'), revision: typeof hub.revision === 'string' ? hub.revision : null, license: typeof hub.license === 'string' ? hub.license : null, gated: hub.gated === true }
        : null,
      download: this.downloadOf(row),
      task: task ? { kind: task.kind, done: task.done, total: task.total, detail: task.detail } : null,
      account: row.account ?? null,
    };
  }

  /** Bytes on disk, cached for 30 s (walking an image folder is not free). */
  disk(id: string): number {
    const hit = this.diskCache.get(id);
    if (hit && Date.now() - hit.at < 30_000) return hit.bytes;
    const bytes = folderBytes(this.store.dir(id));
    this.diskCache.set(id, { at: Date.now(), bytes });
    return bytes;
  }

  touchDisk(id: string): void {
    this.diskCache.delete(id);
  }

  meta(row: DatasetRow): Record<string, unknown> {
    return json<Record<string, unknown>>(row.meta, {});
  }

  setMeta(id: string, patch: Record<string, unknown>): void {
    const row = this.store.row(id);
    if (!row) return;
    this.store.update(id, { meta: JSON.stringify({ ...this.meta(row), ...patch }) });
  }

  view(principal: Principal, id: string): ReturnType<DatasetStore['get']> {
    return this.store.get(principal, id);
  }

  // ---- create, tags, templates, parse --------------------------------------------------------------------

  async create(who: Who, body: unknown): Promise<ReturnType<DatasetStore['get']>> {
    const input = parseBody(DatasetCreateRequestSchema, body);
    const template = input.template ? DATASET_TEMPLATES.find((item) => item.id === input.template) : undefined;
    if (input.template && !template) throw new ApiError(422, 'invalid_request', `template: no template ${input.template}`, { param: 'template' });
    const modality = template?.modality ?? input.modality;
    const format = template?.format ?? input.format;
    const imageKind = template?.image_kind ?? input.image_kind;
    const id = this.store.newId();
    mkdirSync(this.store.dir(id), { recursive: true });
    const rows = modality === 'text' ? (input.rows.length ? input.rows : (template?.rows ?? [])) : [];
    writeFileSync(join(this.store.dir(id), 'data.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o640 });
    this.store.insert({
      id, ...this.store.ownerFields(who.principal), name: input.name, format, source: 'manual', origin: template ? template.title : null, state: 'ready',
      modality, tags: [...new Set(input.tags.map((tag) => tag.toLowerCase()))], description: input.description,
      meta: { ...(modality === 'image' ? { image_kind: imageKind, caption_template: template?.caption_template ?? '{trigger}, {caption}', trigger: '' } : {}), ...(template ? { template: template.id } : {}) },
    });
    await this.store.refreshStats(id);
    this.store.update(id, { progress: 1 });
    return this.store.get(who.principal, id);
  }

  tags(principal: Principal): { tags: { tag: string; count: number }[] } {
    const { datasets } = this.store.list(principal, { limit: 5000, offset: 0 });
    const counts = new Map<string, number>();
    for (const dataset of datasets) for (const tag of dataset.library?.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return { tags: [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag, count]) => ({ tag, count })) };
  }

  parse(body: unknown): ReturnType<typeof parseRows> {
    const input = parseBody(DatasetParseRequestSchema, body);
    const result = parseRows({ text: input.text, kind: input.kind, format: input.format, header: input.header, ...(input.mapping ? { mapping: input.mapping } : {}) });
    // The answer is a preview; very large pastes are appended in pages by the client anyway.
    return result;
  }

  // ---- rows by hand ------------------------------------------------------------------------------------------

  private requireText(principal: Principal, id: string, what: string): DatasetRow {
    const row = this.store.require(principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `${what} needs a ready dataset (this one is ${row.state})`);
    if (row.modality === 'image') throw new ApiError(409, 'conflict', `${what} works on text datasets; image datasets are edited image by image`);
    return row;
  }

  private dataFile(id: string): string {
    return join(this.store.dir(id), 'data.jsonl');
  }

  private async readAll(id: string): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    if (!existsSync(this.dataFile(id))) return rows;
    await eachJsonl(this.dataFile(id), (row) => {
      rows.push(row);
      if (rows.length > EDIT_MAX_ROWS) throw new ApiError(413, 'payload_too_large', `datasets over ${EDIT_MAX_ROWS} rows cannot be edited by hand here; filter or split them first`);
    });
    return rows;
  }

  private writeAll(id: string, rows: readonly Record<string, unknown>[]): void {
    const file = this.dataFile(id);
    writeFileSync(`${file}.tmp`, rows.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o640 });
    renameSync(`${file}.tmp`, file);
    this.touchDisk(id);
  }

  async editRows(who: Who, id: string, body: unknown): Promise<ReturnType<DatasetStore['get']>> {
    const row = this.requireText(who.principal, id, 'Editing rows');
    const edit = parseBody(DatasetRowsEditSchema, body);
    if (edit.base_version !== undefined && edit.base_version !== row.version) throw new ApiError(409, 'conflict', `The dataset changed meanwhile (it is at version ${row.version}, the editor read ${edit.base_version}); reload it`);
    if (edit.snapshot) this.snapshot(row, 'Before a hand edit', true);
    const rows = await this.readAll(id);
    for (const { index, row: next } of edit.set) {
      if (index >= rows.length) throw new ApiError(422, 'invalid_request', `set: row ${index} does not exist (${rows.length} rows)`, { param: 'set' });
      rows[index] = next;
    }
    const drop = new Set(edit.delete);
    const kept = drop.size ? rows.filter((_, index) => !drop.has(index)) : rows;
    kept.push(...edit.append);
    if (kept.length > EDIT_MAX_ROWS) throw new ApiError(413, 'payload_too_large', `at most ${EDIT_MAX_ROWS} rows`);
    this.writeAll(id, kept);
    await this.store.refreshStats(id);
    return this.store.get(who.principal, id);
  }

  async fromChats(who: Who, id: string, body: unknown): Promise<ReturnType<DatasetStore['get']>> {
    // Chat history is the signed-in user's own (session-only everywhere else): an API key, even one of the same
    // account, does not read it.
    if (who.principal.kind !== 'session') throw new ApiError(403, 'forbidden', 'Adding chats needs a signed-in user: chat history is not readable with an API key');
    const row = this.requireText(who.principal, id, 'Adding chats');
    const input = parseBody(DatasetFromChatsSchema, body);
    const user = who.principal.user.id;
    const format = row.format as DatasetFormat;
    const added: Record<string, unknown>[] = [];
    const missing: string[] = [];
    for (const conversation of input.conversations) {
      const stored = this.ctx.db.get<{ data: string }>('SELECT data FROM chat_conversations WHERE user_id = ? AND id = ? AND deleted = 0', user, conversation);
      const data = json<Record<string, unknown>>(stored?.data, {});
      if (!stored || !Array.isArray(data.messages)) {
        missing.push(conversation);
        continue;
      }
      const text = (value: unknown): string => {
        if (typeof value === 'string') return value;
        if (Array.isArray(value)) return value.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
        return '';
      };
      let messages = data.messages
        .filter(isRecord)
        .filter((message) => ['user', 'assistant', 'system'].includes(String(message.role)) && (input.include_system || message.role !== 'system'))
        .map((message) => ({ role: String(message.role), content: text(message.content).trim() }))
        .filter((message) => message.content !== '');
      if (typeof data.system === 'string' && input.include_system && data.system.trim()) messages.unshift({ role: 'system', content: data.system.trim() });
      if (input.last_turns > 0) {
        const system = messages.filter((message) => message.role === 'system');
        const rest = messages.filter((message) => message.role !== 'system');
        // Start at the user turn of the Nth exchange from the end (not at the answer before it).
        let users = 0;
        let start = 0;
        for (let i = rest.length - 1; i >= 0; i -= 1) {
          if (rest[i]?.role !== 'user') continue;
          users += 1;
          start = i;
          if (users >= input.last_turns) break;
        }
        if (users < input.last_turns) start = 0;
        messages = [...system, ...rest.slice(start)];
      }
      if (!messages.some((message) => message.role === 'assistant')) continue;
      if (format === 'chat') added.push({ messages });
      else {
        const converted = convertRow({ messages }, 'chat', 'alpaca') as Record<string, unknown>;
        const shaped: Record<string, unknown> =
          format === 'instruction' ? converted
            : format === 'completion' ? { prompt: converted.instruction, completion: converted.output }
              : format === 'prompt_answer' ? { prompt: converted.instruction, answer: converted.output }
                : format === 'kto' ? { prompt: converted.instruction, completion: converted.output, label: true }
                  : { text: messages.map((message) => `${message.role}: ${message.content}`).join('\n\n') };
        added.push(shaped);
      }
    }
    if (added.length === 0) throw new ApiError(422, 'invalid_request', missing.length ? `These chats were not found: ${missing.slice(0, 5).join(', ')}` : 'The chats hold no answers to learn from', { param: 'conversations' });
    const rows = await this.readAll(id);
    this.writeAll(id, [...rows, ...added]);
    await this.store.refreshStats(id);
    return this.store.get(who.principal, id);
  }

  // ---- versions ----------------------------------------------------------------------------------------------

  private versionsDir(id: string): string {
    return join(this.store.dir(id), 'versions');
  }

  /** Copy the current state into versions/v<version> and move the dataset to the next version. */
  snapshot(row: DatasetRow, note: string, auto: boolean): DatasetVersion {
    const version = row.version ?? 1;
    const dir = join(this.versionsDir(row.id), `v${version}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    if (existsSync(this.dataFile(row.id))) copyFileSync(this.dataFile(row.id), join(dir, 'data.jsonl'));
    if (row.modality === 'image') this.imageSnapshot?.(row.id, dir);
    const meta = this.meta(row);
    const record: DatasetVersion = { version, note: note.slice(0, 500), rows: row.rows, images: row.modality === 'image' ? this.imagesOf(row.id) : 0, bytes: folderBytes(dir), created_at: nowS(), auto };
    writeFileSync(join(dir, 'version.json'), JSON.stringify({ ...record, format: row.format, mapping: json(row.mapping, {}), meta: { trigger: meta.trigger, caption_template: meta.caption_template, image_kind: meta.image_kind } }), { mode: 0o640 });
    this.store.update(row.id, { version: version + 1 });
    this.touchDisk(row.id);
    // Automatic snapshots are kept to the last 10.
    const autos = this.versionList(row.id).filter((item) => item.auto);
    for (const old of autos.slice(10)) rmSync(join(this.versionsDir(row.id), `v${old.version}`), { recursive: true, force: true });
    return record;
  }

  versionList(id: string): DatasetVersion[] {
    let names: string[] = [];
    try {
      names = readdirSync(this.versionsDir(id));
    } catch {
      return [];
    }
    const out: DatasetVersion[] = [];
    for (const name of names) {
      if (!/^v\d+$/.test(name)) continue;
      const record = json<DatasetVersion | null>(existsSync(join(this.versionsDir(id), name, 'version.json')) ? readFileSync(join(this.versionsDir(id), name, 'version.json'), 'utf8') : null, null);
      if (record) out.push({ version: record.version, note: record.note, rows: record.rows, images: record.images, bytes: record.bytes, created_at: record.created_at, auto: record.auto });
    }
    return out.sort((a, b) => b.version - a.version);
  }

  versions(principal: Principal, id: string): { versions: DatasetVersion[]; current: number } {
    const row = this.store.require(principal, id);
    return { versions: this.versionList(id), current: row.version };
  }

  takeSnapshot(who: Who, id: string, body: unknown): DatasetVersion {
    const row = this.store.require(who.principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Only a ready dataset can be snapshotted (this one is ${row.state})`);
    const note = isRecord(body) && typeof body.note === 'string' ? body.note : '';
    return this.snapshot(row, note || 'Snapshot', false);
  }

  async restore(who: Who, id: string, version: number): Promise<ReturnType<DatasetStore['get']>> {
    const row = this.store.require(who.principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Only a ready dataset can be restored (this one is ${row.state})`);
    if (this.tasks.has(id)) throw new ApiError(409, 'conflict', 'Wait for the task that runs on this dataset to finish');
    const dir = join(this.versionsDir(id), `v${version}`);
    if (!existsSync(join(dir, 'version.json'))) throw new ApiError(404, 'not_found', `Version ${version} does not exist`);
    const saved = json<Record<string, unknown>>(readFileSync(join(dir, 'version.json'), 'utf8'), {});
    this.snapshot(row, `Before restoring version ${version}`, true);
    if (existsSync(join(dir, 'data.jsonl'))) copyFileSync(join(dir, 'data.jsonl'), this.dataFile(id));
    if (row.modality === 'image') this.imageRestore?.(id, dir);
    const savedMeta = isRecord(saved.meta) ? saved.meta : {};
    const patch: Record<string, unknown> = {};
    for (const key of ['trigger', 'caption_template', 'image_kind']) if (savedMeta[key] !== undefined) patch[key] = savedMeta[key];
    this.setMeta(id, patch);
    if (typeof saved.format === 'string') this.store.update(id, { format: saved.format, mapping: JSON.stringify(isRecord(saved.mapping) ? saved.mapping : {}) });
    await this.store.refreshStats(id);
    if (row.modality === 'image') this.store.update(id, { rows: this.imagesOf(id) });
    return this.store.get(who.principal, id);
  }

  dropVersion(principal: Principal, id: string, version: number): { deleted: true } {
    this.store.require(principal, id);
    const dir = join(this.versionsDir(id), `v${version}`);
    if (!existsSync(dir)) throw new ApiError(404, 'not_found', `Version ${version} does not exist`);
    rmSync(dir, { recursive: true, force: true });
    this.touchDisk(id);
    return { deleted: true };
  }

  // ---- split, dedupe, filter ---------------------------------------------------------------------------------

  async split(who: Who, id: string, body: unknown, imageSplit: (row: DatasetRow, ratios: { train: number; val: number; test: number }, seed: number) => number): Promise<{ datasets: ReturnType<DatasetStore['get']>[]; changed?: number }> {
    const row = this.store.require(who.principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Only a ready dataset can be split (this one is ${row.state})`);
    const input = parseBody(DatasetSplitRequestSchema, body);
    const sum = input.train + input.val + input.test;
    if (sum <= 0) throw new ApiError(422, 'invalid_request', 'train, val and test cannot all be 0', { param: 'train' });
    const ratios = { train: input.train / sum, val: input.val / sum, test: input.test / sum };
    if (row.modality === 'image') {
      const changed = imageSplit(row, ratios, input.seed);
      return { datasets: [this.store.get(who.principal, id)], changed };
    }
    const rows = await this.readAll(id);
    if (rows.length < 2) throw new ApiError(422, 'invalid_request', 'A dataset needs at least two rows to be split');
    const order = seededOrder(rows.length, input.seed);
    const nVal = Math.round(rows.length * ratios.val);
    const nTest = Math.round(rows.length * ratios.test);
    const parts: { name: 'train' | 'val' | 'test'; indexes: number[] }[] = [
      { name: 'val', indexes: order.slice(0, nVal) },
      { name: 'test', indexes: order.slice(nVal, nVal + nTest) },
      { name: 'train', indexes: order.slice(nVal + nTest) },
    ];
    const made: ReturnType<DatasetStore['get']>[] = [];
    for (const part of parts.filter((item) => item.indexes.length > 0).reverse()) {
      const child = this.store.newId();
      mkdirSync(this.store.dir(child), { recursive: true });
      writeFileSync(join(this.store.dir(child), 'data.jsonl'), part.indexes.sort((a, b) => a - b).map((index) => `${JSON.stringify(rows[index])}\n`).join(''), { mode: 0o640 });
      this.store.insert({
        id: child, ...this.store.ownerFields(who.principal), name: `${row.name} · ${part.name}`.slice(0, 120), format: row.format as DatasetFormat, source: 'split', origin: row.name, state: 'ready',
        mapping: json(row.mapping, {}), tags: json<string[]>(row.tags, []), description: `The ${part.name} split (${Math.round(part.indexes.length / rows.length * 100)} %) of ${row.name}, seed ${input.seed}.`, parent_id: row.id,
        meta: { split: part.name, seed: input.seed, ...(isRecord(this.meta(row).hub) ? { hub: this.meta(row).hub } : {}) },
      });
      await this.store.refreshStats(child);
      this.store.update(child, { progress: 1 });
      made.push(this.store.get(who.principal, child));
    }
    return { datasets: made };
  }

  async dedupe(who: Who, id: string, body: unknown, imageDedupe: (row: DatasetRow, distance: number, dryRun: boolean) => { removed: number; kept: number }): Promise<{ removed: number; kept: number; dataset: ReturnType<DatasetStore['get']> }> {
    const row = this.store.require(who.principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Only a ready dataset can be deduplicated (this one is ${row.state})`);
    const input = parseBody(DatasetDedupeRequestSchema, body);
    if (row.modality === 'image') {
      const result = imageDedupe(row, input.distance, input.dry_run);
      return { ...result, dataset: this.store.get(who.principal, id) };
    }
    const format = row.format as DatasetFormat;
    const mapping = json<Record<string, string>>(row.mapping, {});
    const rows = await this.readAll(id);
    const seen = new Set<string>();
    const kept: Record<string, unknown>[] = [];
    for (const stored of rows) {
      const mapped = applyMapping(stored, format, mapping);
      let key: string;
      if (input.mode === 'exact') key = JSON.stringify(stored);
      else {
        const source = input.mode === 'prompt' ? rowText({ p: mapped.prompt ?? mapped.instruction ?? (Array.isArray(mapped.messages) ? mapped.messages.filter((turn) => isRecord(turn) && turn.role === 'user') : mapped.text) }) : rowText(mapped);
        key = source.toLowerCase().replace(/\s+/g, ' ').trim();
      }
      const hash = createHash('sha1').update(key).digest('hex');
      if (seen.has(hash)) continue;
      seen.add(hash);
      kept.push(stored);
    }
    const removed = rows.length - kept.length;
    if (!input.dry_run && removed > 0) {
      this.snapshot(row, `Before removing ${removed} duplicates`, true);
      this.writeAll(id, kept);
      await this.store.refreshStats(id);
    }
    return { removed, kept: kept.length, dataset: this.store.get(who.principal, id) };
  }

  async filter(who: Who, id: string, body: unknown, imageFilter: (row: DatasetRow, flags: string[], dryRun: boolean) => { removed: number; kept: number }): Promise<{ removed: number; kept: number; dataset: ReturnType<DatasetStore['get']> }> {
    const row = this.store.require(who.principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Only a ready dataset can be filtered (this one is ${row.state})`);
    const input = parseBody(DatasetFilterRequestSchema, body);
    if (row.modality === 'image') {
      if (input.drop_flags.length === 0) throw new ApiError(422, 'invalid_request', 'drop_flags: name the flags whose images to drop', { param: 'drop_flags' });
      return { ...imageFilter(row, input.drop_flags, input.dry_run), dataset: this.store.get(who.principal, id) };
    }
    if (input.regex) {
      // Checked here for a clear error; it runs in the regex worker below (SEC-02).
      try {
        new RegExp(input.regex, 'i');
      } catch (error) {
        throw new ApiError(422, 'invalid_request', `regex: ${errorMessage(error)}`, { param: 'regex' });
      }
    }
    const format = row.format as DatasetFormat;
    const mapping = json<Record<string, string>>(row.mapping, {});
    const contains = input.contains?.toLowerCase();
    const excludes = input.excludes?.toLowerCase();
    const rows = await this.readAll(id);
    const texts: string[] = [];
    let kept = rows.filter((stored) => {
      const mapped = applyMapping(stored, format, mapping);
      if (input.drop_unusable && !rowUsable(mapped, format)) return false;
      const text = rowText(mapped);
      if (input.min_chars !== undefined && text.length < input.min_chars) return false;
      if (input.max_chars !== undefined && text.length > input.max_chars) return false;
      const lower = text.toLowerCase();
      if (contains && !lower.includes(contains)) return false;
      if (excludes && lower.includes(excludes)) return false;
      texts.push(text);
      return true;
    });
    if (input.regex && kept.length > 0) {
      // A user's pattern may backtrack for hours: it runs off the event loop, with a deadline (SEC-02).
      const hits = (await regexOverTexts({ op: 'test', pattern: input.regex, flags: 'i' }, texts, REGEX_BUDGET_MS)) as boolean[];
      kept = kept.filter((_, index) => hits[index]);
    }
    const removed = rows.length - kept.length;
    if (!input.dry_run && removed > 0) {
      if (kept.length === 0) throw new ApiError(422, 'invalid_request', 'The filter would remove every row');
      this.snapshot(row, `Before filtering out ${removed} rows`, true);
      this.writeAll(id, kept);
      await this.store.refreshStats(id);
    }
    return { removed, kept: kept.length, dataset: this.store.get(who.principal, id) };
  }

  // ---- exports -----------------------------------------------------------------------------------------------

  private exportsDir(id: string): string {
    return join(this.store.dir(id), 'exports');
  }

  private exportName(row: DatasetRow, format: DatasetExportFormat, ext: string): string {
    const base = row.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || 'dataset';
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    return `${base}-v${row.version}-${format}-${stamp}.${ext}`;
  }

  exportUrl(id: string, file: string): string {
    return `/v1/training/datasets/${id}/exports/${encodeURIComponent(file)}`;
  }

  exportList(principal: Principal, id: string): { exports: DatasetExportFile[] } {
    this.store.require(principal, id);
    const dir = this.exportsDir(id);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return { exports: [] };
    }
    const out: DatasetExportFile[] = [];
    for (const name of names) {
      if (name.endsWith('.json') || name.endsWith('.part') || name.endsWith('.tmp')) continue;
      const info = json<{ format?: DatasetExportFormat; state?: DatasetExportFile['state']; error?: string | null }>(existsSync(join(dir, `${name}.json`)) ? readFileSync(join(dir, `${name}.json`), 'utf8') : null, {});
      let bytes = 0;
      let created = 0;
      try {
        const stat = statSync(join(dir, name));
        bytes = stat.size;
        created = stat.mtimeMs / 1000;
      } catch {
        continue;
      }
      out.push({ file: name, format: info.format ?? 'jsonl', bytes, created_at: created, url: this.exportUrl(id, name), state: info.state ?? 'ready', error: info.error ?? null });
    }
    // Renders in progress have only their record so far.
    for (const name of names.filter((item) => item.endsWith('.json'))) {
      const file = name.slice(0, -5);
      if (out.some((item) => item.file === file)) continue;
      const info = json<{ format?: DatasetExportFormat; state?: DatasetExportFile['state']; error?: string | null; created_at?: number }>(readFileSync(join(dir, name), 'utf8'), {});
      if (info.state === 'rendering' || info.state === 'failed') out.push({ file, format: info.format ?? 'jsonl', bytes: 0, created_at: info.created_at ?? 0, url: this.exportUrl(id, file), state: info.state, error: info.error ?? null });
    }
    return { exports: out.sort((a, b) => b.created_at - a.created_at) };
  }

  exportPath(principal: Principal, id: string, file: string): string {
    this.store.require(principal, id);
    if (!EXPORT_FILE.test(file) || file.endsWith('.json')) throw new ApiError(404, 'not_found', 'Unknown export');
    const path = join(this.exportsDir(id), file);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', 'Unknown export');
    return path;
  }

  removeExport(principal: Principal, id: string, file: string): { deleted: true } {
    this.store.require(principal, id);
    if (!EXPORT_FILE.test(file)) throw new ApiError(404, 'not_found', 'Unknown export');
    rmSync(join(this.exportsDir(id), file), { force: true });
    rmSync(join(this.exportsDir(id), `${file}.json`), { force: true });
    this.touchDisk(id);
    return { deleted: true };
  }

  /** Write an export. Text exports are written before answering (parquet and the HF folder by the tool); image exports render in the background. */
  async startExport(who: Who, id: string, body: unknown): Promise<{ status: number; file: DatasetExportFile }> {
    const row = this.store.require(who.principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Only a ready dataset can be exported (this one is ${row.state})`);
    const request = parseBody(DatasetExportRequestSchema, body);
    const image = row.modality === 'image';
    const allowed = image ? IMAGE_EXPORTS : TEXT_EXPORTS;
    if (!allowed.includes(request.format)) throw new ApiError(422, 'invalid_request', `format: ${image ? 'an image' : 'a text'} dataset exports as ${allowed.join(', ')}`, { param: 'format' });
    const dir = this.exportsDir(id);
    mkdirSync(dir, { recursive: true });
    const ext = ({ jsonl: 'jsonl', parquet: 'parquet', sharegpt: 'jsonl', chatml: 'jsonl', alpaca: 'jsonl', hf: 'zip', csv: 'csv', images_zip: 'zip', diffusion: 'zip', vlm: 'zip' } as const)[request.format];
    const file = this.exportName(row, request.format, image && request.format === 'parquet' ? 'zip' : ext);
    const out = join(dir, file);
    const record = (state: DatasetExportFile['state'], error: string | null = null): void => writeFileSync(`${out}.json`, JSON.stringify({ format: request.format, state, error, created_at: nowS() }), { mode: 0o640 });
    if (image) {
      if (!this.imageExport) throw new ApiError(503, 'model_unavailable', 'Image exports are not available on this server');
      if (this.tasks.has(id)) throw new ApiError(409, 'conflict', 'Another task runs on this dataset; wait for it to finish');
      record('rendering');
      const abort = new AbortController();
      const task: LibraryTaskState = { kind: 'export', done: 0, total: row.rows, detail: `Rendering ${request.format}`, abort };
      this.tasks.set(id, task);
      void this.imageExport(row, request, out, abort.signal, (done, total) => {
        task.done = done;
        task.total = total;
      })
        .then(() => record('ready'))
        .catch((error: unknown) => {
          rmSync(out, { force: true });
          record('failed', errorMessage(error));
        })
        .finally(() => {
          this.tasks.delete(id);
          this.touchDisk(id);
        });
      return { status: 202, file: { file, format: request.format, bytes: 0, created_at: nowS(), url: this.exportUrl(id, file), state: 'rendering', error: null } };
    }
    const format = row.format as DatasetFormat;
    const mapping = json<Record<string, string>>(row.mapping, {});
    // Row by row, from the dataset file to the export file: a dataset of any size is never held in memory.
    const shape = (stored: Record<string, unknown>): Record<string, unknown> | null => {
      const shaped = applyMapping(stored, format, mapping);
      if (!rowUsable(shaped, format)) return null;
      return request.format === 'sharegpt' || request.format === 'chatml' || request.format === 'alpaca' ? convertRow(shaped, format, request.format) : shaped;
    };
    const limits = { rows: EXPORT_MAX_ROWS, bytes: EXPORT_MAX_BYTES, what: 'The export' };
    const writeRows = async (path: string): Promise<number> => {
      const lines = new CappedLines(path, limits);
      try {
        if (request.format === 'csv') {
          // Two passes: the columns first (every key any row has), then the rows.
          const columns: string[] = [];
          const known = new Set<string>();
          await eachJsonl(this.dataFile(id), (stored) => {
            const item = shape(stored);
            if (!item) return;
            for (const key of Object.keys(item)) {
              if (known.has(key) || known.size >= 1000) continue;
              known.add(key);
              columns.push(key);
            }
          });
          let header = false;
          await eachJsonlAsync(this.dataFile(id), async (stored) => {
            const item = shape(stored);
            if (!item) return;
            if (!header) {
              await lines.write(csvLine(columns));
              header = true;
            }
            await lines.write(csvLine(columns.map((column) => item[column])));
          });
          await lines.close();
          return header ? lines.rows - 1 : 0;
        }
        await eachJsonlAsync(this.dataFile(id), async (stored) => {
          const item = shape(stored);
          if (item) await lines.write(JSON.stringify(item));
        });
        await lines.close();
        return lines.rows;
      } catch (error) {
        lines.destroy();
        throw error;
      }
    };
    try {
      let written: number;
      if (request.format === 'parquet' || request.format === 'hf') {
        const rowsFile = join(dir, `${file}.rows.tmp`);
        try {
          written = await writeRows(rowsFile);
          if (written > 0) await this.tools().run('table', { rows: rowsFile, out, layout: request.format, name: row.name });
        } finally {
          rmSync(rowsFile, { force: true });
        }
      } else written = await writeRows(out);
      if (written === 0) throw new ApiError(422, 'invalid_request', 'No usable rows to export (check the format and the column mapping)');
    } catch (error) {
      rmSync(out, { force: true });
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, 'internal_error', `The export failed: ${errorMessage(error)}`);
    }
    record('ready');
    this.touchDisk(id);
    const stat = statSync(out);
    return { status: 201, file: { file, format: request.format, bytes: stat.size, created_at: stat.mtimeMs / 1000, url: this.exportUrl(id, file), state: 'ready', error: null } };
  }

  /** Copy a dataset folder's rows (used by splits of image sets in the future); kept small on purpose. */
  copyRows(from: string, to: string): void {
    cpSync(join(this.store.dir(from), 'data.jsonl'), join(this.store.dir(to), 'data.jsonl'));
  }
}

export { FORMAT_FIELDS };

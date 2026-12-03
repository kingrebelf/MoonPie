import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatasetTools, ToolCommand, ToolProgress } from '../../src/generators/training/library/tools.js';

/** Measurements the stand-in reports for a picture (by its file name in the upload). */
export interface StubMeasure {
  phash: string | null;
  sharpness: number | null;
}

/** An empty zip (end of central directory only): what a render or an HF folder export stands in for. */
export const EMPTY_ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);

const isPng = (bytes: Buffer): boolean => bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));

/**
 * A stand-in for `workers/train/dataset_tools.py` (DatasetLibraryService.tools): writes the files the real tool
 * writes, so the server's side of every command can be tested without the training worker's Python.
 *
 * - ingest: pictures (PNG) are stored content-addressed in `images_dir`, records go to `out` (items.jsonl) with the
 *   measurements of `measure` (by name); a `.txt` beside a picture is its caption; anything else is corrupt.
 * - probe: the measurements of `probes` (by stored file name).
 * - render / table: a placeholder file at the out path.
 * - convert: `convertRows` to `out_rows` and `convertImages` to `out_images`.
 */
export class StubDatasetTools implements DatasetTools {
  readonly calls: { command: ToolCommand; spec: Record<string, unknown> }[] = [];
  readonly measure = new Map<string, StubMeasure>();
  readonly probes = new Map<string, Record<string, unknown>>();
  convertRows: Record<string, unknown>[] = [];
  convertImages: Record<string, unknown>[] = [];
  /** Milliseconds a render takes (so a test can see the export in state 'rendering'). */
  renderMs = 50;

  available(): boolean {
    return true;
  }

  async run(command: ToolCommand, spec: Record<string, unknown>, options: { onProgress?: (progress: ToolProgress) => void; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    this.calls.push({ command, spec });
    switch (command) {
      case 'ingest':
        return this.ingest(spec);
      case 'probe': {
        const names = (spec.names as string[]) ?? [];
        return { images: names.map((name) => ({ name, ...(this.probes.get(name) ?? { corrupt: true }) })) };
      }
      case 'render': {
        const items = readFileSync(String(spec.items), 'utf8').split('\n').filter(Boolean);
        await new Promise((resolve) => setTimeout(resolve, this.renderMs));
        options.onProgress?.({ progress: items.length, total: items.length });
        writeFileSync(String(spec.out_zip), EMPTY_ZIP);
        return { images: items.length };
      }
      case 'table': {
        const rows = readFileSync(String(spec.rows), 'utf8').split('\n').filter(Boolean);
        writeFileSync(String(spec.out), spec.layout === 'hf' ? EMPTY_ZIP : Buffer.concat([Buffer.from('PAR1'), Buffer.from(JSON.stringify({ rows: rows.length })), Buffer.from('PAR1')]));
        return { rows: rows.length };
      }
      case 'convert': {
        for (const file of (spec.files as string[]) ?? []) if (!existsSync(file)) throw new Error(`missing ${file}`);
        writeFileSync(String(spec.out_rows), this.convertRows.map((row) => `${JSON.stringify(row)}\n`).join(''));
        if (this.convertImages.length) {
          mkdirSync(dirname(String(spec.out_images)), { recursive: true });
          writeFileSync(String(spec.out_images), this.convertImages.map((row) => `${JSON.stringify(row)}\n`).join(''));
        }
        return { rows: this.convertRows.length };
      }
      case 'medium':
        return {};
      default:
        throw new Error(`unknown command ${String(command)}`);
    }
  }

  private ingest(spec: Record<string, unknown>): Record<string, unknown> {
    const files = (spec.files as { path: string; name: string }[]) ?? [];
    const imagesDir = String(spec.images_dir);
    mkdirSync(imagesDir, { recursive: true });
    const captions = new Map<string, string>();
    for (const file of files) if (file.name.endsWith('.txt')) captions.set(file.name.replace(/\.txt$/, ''), readFileSync(file.path, 'utf8').trim());
    const records: Record<string, unknown>[] = [];
    const skipped: { name: string; error: string }[] = [];
    let corrupt = 0;
    for (const file of files) {
      if (file.name.endsWith('.txt')) continue;
      const bytes = readFileSync(file.path);
      if (!isPng(bytes)) {
        corrupt += 1;
        skipped.push({ name: file.name, error: 'not a picture' });
        records.push({ name: file.name, corrupt: true });
        continue;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const stored = `${sha256}.png`;
      writeFileSync(join(imagesDir, stored), bytes);
      const measure = this.measure.get(file.name) ?? { phash: null, sharpness: null };
      const caption = captions.get(file.name.replace(/\.[a-z]+$/, ''));
      records.push({ name: file.name, file: stored, sha256, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length, phash: measure.phash, sharpness: measure.sharpness, ...(caption ? { caption } : {}) });
    }
    writeFileSync(String(spec.out), records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    return { corrupt, skipped };
  }
}

/** A multipart/form-data body with one `file` part per entry. */
export function multipart(files: { name: string; bytes: Buffer; type?: string }[], boundary = 'xDATASETxBOUNDARYx'): { body: Buffer; type: string } {
  const parts: Buffer[] = [];
  for (const file of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type ?? 'application/octet-stream'}\r\n\r\n`));
    parts.push(file.bytes);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

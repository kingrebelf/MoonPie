/**
 * Resumable chunked uploads of a GGUF from this computer (`/api/models/uploads*`).
 *
 * The server keeps what it has received (`received`), across a reload of this page and a restart of the server; the
 * browser keeps a small note per upload in localStorage (name, size, modification time, id) so that after a reload
 * picking the same file again goes on where it stopped. A browser cannot keep a `File` across a reload, so the file
 * has to be chosen again; nothing is sent twice.
 */
import type { ModelUpload } from '../../api';
import { ApiError, api } from '../../api';

export interface UploadNote {
  id: string;
  name: string;
  size: number;
  lastModified: number;
}

const KEY = 'moonpie.model-uploads.v1';

export function readNotes(): UploadNote[] {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((n): n is UploadNote => !!n && typeof (n as UploadNote).id === 'string' && typeof (n as UploadNote).size === 'number') : [];
  } catch {
    return [];
  }
}

function writeNotes(notes: UploadNote[]): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(notes.slice(-20)));
  } catch {
    // private mode: uploads still work, they just do not survive a reload
  }
}

export function forgetNote(id: string): void {
  writeNotes(readNotes().filter((n) => n.id !== id));
}

export function noteFor(file: { name: string; size: number; lastModified: number }): UploadNote | undefined {
  return readNotes().find((n) => n.name === file.name && n.size === file.size && n.lastModified === file.lastModified);
}

/** The next chunk to send: `[start, end)`, or null when everything is there. */
export function nextChunk(received: number, size: number, chunkBytes: number): [number, number] | null {
  if (received >= size) return null;
  return [received, Math.min(size, received + Math.max(1, chunkBytes))];
}

/** A file name the server accepts: letters, digits, dot, dash, underscore, ending `.gguf`. */
export function safeName(name: string): string {
  const base = name.replace(/\.gguf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 180) || 'model';
  return `${base}.gguf`;
}

export type RunnerState = 'starting' | 'sending' | 'paused' | 'finishing' | 'complete' | 'failed' | 'cancelled';

export interface RunnerView {
  state: RunnerState;
  upload: ModelUpload | null;
  sent: number;
  size: number;
  /** Bytes per second over the last chunks. */
  speed: number;
  error: string | null;
  /** True when the server already had part of the file (a resume). */
  resumed: boolean;
}

/**
 * Sends one file chunk by chunk. `pause` lets the chunk in flight finish; `cancel` aborts it and deletes the upload
 * on the server. A dropped request is tried again three times; a 409 (wrong offset) is answered by asking the
 * server where it is and going on from there.
 */
export class UploadRunner {
  private view: RunnerView;
  private paused = false;
  private cancelled = false;
  private controller: AbortController | null = null;
  private samples: { at: number; bytes: number }[] = [];
  private running = false;

  constructor(
    readonly file: File,
    private readonly onChange: (view: RunnerView) => void,
    private readonly options: { overwrite?: boolean; retryDelayMs?: number } = {},
  ) {
    this.view = { state: 'starting', upload: null, sent: 0, size: file.size, speed: 0, error: null, resumed: false };
  }

  get current(): RunnerView {
    return this.view;
  }

  private set(patch: Partial<RunnerView>): void {
    this.view = { ...this.view, ...patch };
    this.onChange(this.view);
  }

  /** Create the upload on the server, or find the one this file already has, and send what is missing. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    try {
      let upload = this.view.upload;
      if (!upload) {
        const note = noteFor(this.file);
        if (note) {
          upload = await api.library.uploads.get(note.id).catch(() => null);
          if (!upload || upload.state === 'cancelled' || upload.state === 'failed') {
            forgetNote(note.id);
            upload = null;
          } else this.set({ resumed: upload.received > 0 });
        }
        if (!upload) {
          upload = await api.library.uploads.create({ filename: safeName(this.file.name), size: this.file.size, overwrite: this.options.overwrite ?? false });
          writeNotes([...readNotes().filter((n) => n.id !== upload?.id), { id: upload.id, name: this.file.name, size: this.file.size, lastModified: this.file.lastModified }]);
        }
      }
      this.set({ upload, sent: upload.received, state: upload.state === 'complete' ? 'complete' : 'sending', error: null });
      await this.pump(upload);
    } catch (e) {
      if (!this.cancelled) this.set({ state: 'failed', error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.running = false;
    }
  }

  private async pump(initial: ModelUpload): Promise<void> {
    let upload = initial;
    let failures = 0;
    while (!this.cancelled) {
      if (upload.state === 'complete' || upload.state === 'failed') break;
      if (this.paused) {
        this.set({ state: 'paused', speed: 0 });
        return;
      }
      const range = nextChunk(upload.received, upload.size, upload.chunk_bytes);
      this.controller = new AbortController();
      try {
        const blob = range ? this.file.slice(range[0], range[1]) : new Blob([]);
        if (!range) this.set({ state: 'finishing' });
        upload = await api.library.uploads.chunk(upload.id, upload.received, blob, { signal: this.controller.signal });
        failures = 0;
        this.sample(upload.received);
        this.set({ upload, sent: upload.received, state: upload.state === 'complete' ? 'complete' : upload.received >= upload.size ? 'finishing' : 'sending' });
      } catch (e) {
        if (this.cancelled) return;
        if (e instanceof ApiError && e.status === 409 && !this.paused) {
          // The server has a different offset (a chunk landed but its answer was lost, or another tab sent one).
          upload = await api.library.uploads.get(upload.id);
          this.set({ upload, sent: upload.received });
          continue;
        }
        if (this.paused) continue;
        failures += 1;
        if (failures > 3 || (e instanceof ApiError && e.status < 500 && e.status !== 0 && e.status !== 408)) throw e;
        await new Promise((r) => setTimeout(r, (this.options.retryDelayMs ?? 1500) * failures));
        upload = await api.library.uploads.get(upload.id).catch(() => upload);
      } finally {
        this.controller = null;
      }
    }
    if (upload.state === 'complete') {
      forgetNote(upload.id);
      this.set({ state: 'complete', upload, speed: 0 });
    } else if (upload.state === 'failed') {
      forgetNote(upload.id);
      this.set({ state: 'failed', upload, error: upload.error, speed: 0 });
    }
  }

  private sample(bytes: number): void {
    const now = Date.now();
    this.samples.push({ at: now, bytes });
    while (this.samples.length > 2 && now - (this.samples[0]?.at ?? now) > 10_000) this.samples.shift();
    const first = this.samples[0];
    const seconds = first ? (now - first.at) / 1000 : 0;
    this.view.speed = first && seconds > 0 ? Math.round((bytes - first.bytes) / seconds) : 0;
  }

  /** Stop after the chunk in flight. */
  pause(): void {
    this.paused = true;
    if (!this.running) this.set({ state: 'paused', speed: 0 });
  }

  resume(): void {
    if (this.view.state === 'complete') return;
    void this.start();
  }

  /** Abort and delete the upload (and its partial file) on the server. */
  async cancel(): Promise<void> {
    this.cancelled = true;
    this.controller?.abort();
    const id = this.view.upload?.id;
    if (id) {
      forgetNote(id);
      await api.library.uploads.cancel(id).catch(() => undefined);
    }
    this.set({ state: 'cancelled', speed: 0 });
  }
}

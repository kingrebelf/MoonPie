/**
 * Reading a memory import that is too big to send as text (a ChatGPT conversations.json can be hundreds of MB): the
 * file is read and parsed here, in a Web Worker where the page allows one (import.worker.ts), and only the items are
 * sent for the preview.
 */
import { MEMORY_IMPORT_LIMITS, parseMemoryImport, type MemoryImportFormat, type ParsedImport } from '@moonpie/shared';

/** Files above this are refused before they are read: the browser would have to hold them whole, twice. */
export const MEMORY_IMPORT_MAX_FILE_BYTES = 512 * 1024 * 1024;

/** Items read from a big file that are sent for the preview; more are left out with a warning. */
export const LOCAL_ITEM_CAP = MEMORY_IMPORT_LIMITS.items * 5;

export interface LocalParseResult {
  items: ParsedImport['items'];
  format: MemoryImportFormat;
  warnings: string[];
  /** How many items were found in all (more than `items.length` when the cap cut the list). */
  found: number;
}

/** Parse the whole text and keep what a preview takes, saying how many were left out. */
export function parseLocally(content: string, options: { filename?: string; format?: MemoryImportFormat }): LocalParseResult {
  const parsed = parseMemoryImport(content, { ...options, maxChars: Number.POSITIVE_INFINITY });
  const items = parsed.items.slice(0, LOCAL_ITEM_CAP).map((i) => ({ ...i, content: i.content.slice(0, MEMORY_IMPORT_LIMITS.itemChars * 2) }));
  const warnings = [...parsed.warnings];
  const left = parsed.items.length - items.length;
  if (left > 0) warnings.unshift(`${left.toLocaleString('en')} more ${left === 1 ? 'was' : 'were'} left out (at most ${LOCAL_ITEM_CAP.toLocaleString('en')} are read from one file).`);
  return { items, format: parsed.format, warnings, found: parsed.items.length };
}

export type WorkerRequest = { file: Blob; filename: string; format?: MemoryImportFormat };
export type WorkerMessage = { type: 'progress'; stage: 'reading' | 'parsing' } | { type: 'done'; result: LocalParseResult } | { type: 'error'; message: string };

/**
 * Read and parse `file` off the main thread. Where workers are not allowed (the desktop app's page forbids them) or
 * not available (tests), it is done here instead, the same way.
 */
export function parseFileLocally(file: Blob, options: { filename: string; format?: MemoryImportFormat }, onStage?: (stage: 'reading' | 'parsing') => void): Promise<LocalParseResult> {
  const fallback = async (): Promise<LocalParseResult> => {
    onStage?.('reading');
    const text = await file.text();
    onStage?.('parsing');
    return parseLocally(text, options);
  };
  let worker: Worker;
  try {
    if (typeof Worker === 'undefined') return fallback();
    worker = new Worker(new URL('./import.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return fallback();
  }
  return new Promise<LocalParseResult>((resolve, reject) => {
    let started = false;
    worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
      started = true;
      const m = e.data;
      if (m.type === 'progress') onStage?.(m.stage);
      else {
        worker.terminate();
        if (m.type === 'done') resolve(m.result);
        else reject(new Error(m.message));
      }
    };
    // A worker the page's policy blocks fails before it answers: do it here instead.
    worker.onerror = (e) => {
      worker.terminate();
      if (!started) fallback().then(resolve, reject);
      else reject(new Error(e.message || 'Reading the file failed.'));
    };
    worker.postMessage({ file, ...options } satisfies WorkerRequest);
  });
}

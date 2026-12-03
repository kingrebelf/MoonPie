/** Reads and parses a big memory import off the main thread (import-parse.ts). */
import { parseLocally, type WorkerMessage, type WorkerRequest } from './import-parse';

const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  try {
    post({ type: 'progress', stage: 'reading' });
    const text = await e.data.file.text();
    post({ type: 'progress', stage: 'parsing' });
    post({ type: 'done', result: parseLocally(text, { filename: e.data.filename, ...(e.data.format ? { format: e.data.format } : {}) }) });
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};

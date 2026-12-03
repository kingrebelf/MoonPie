/**
 * The uploads this page is sending, kept outside React so they survive a tab switch: leaving "Add from file" no
 * longer strands a runner that nobody shows, and coming back re-attaches to it. Choosing a file that is already
 * being sent returns the runner that is sending it instead of starting a second one on the same upload id.
 */
import { useSyncExternalStore } from 'react';
import { addUnloadGuard } from '@moonpie/ui';
import { UploadRunner, type RunnerView } from './upload';

export interface ActiveUpload {
  /** `name:size:lastModified`: the same file chosen twice has the same key. */
  key: string;
  runner: UploadRunner;
  view: RunnerView;
}

type MakeRunner = (file: File, onChange: (view: RunnerView) => void) => UploadRunner;

export const uploadKey = (file: { name: string; size: number; lastModified: number }): string => `${file.name}:${file.size}:${file.lastModified}`;

/** A runner that is still doing something (or can be resumed): a second one for the same file must not start. */
export const isLive = (view: RunnerView): boolean => view.state !== 'cancelled' && view.state !== 'failed';
/** Sending right now (counts for the tab badge and the leave-page warning). */
export const isSending = (view: RunnerView): boolean => view.state === 'starting' || view.state === 'sending' || view.state === 'finishing';

export function createUploadStore(make: MakeRunner = (file, onChange) => new UploadRunner(file, onChange)) {
  let items: ActiveUpload[] = [];
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const fn of [...listeners]) fn(); };
  const update = (next: ActiveUpload[]): void => { items = next; emit(); };

  return {
    get: (): ActiveUpload[] => items,
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    /**
     * Start sending `file`, or return the runner already sending it. `started` is false for the latter, and the
     * caller should not call `runner.start()` again.
     */
    start(file: File): { runner: UploadRunner; started: boolean } {
      const key = uploadKey(file);
      const existing = items.find((a) => a.key === key && isLive(a.view));
      if (existing) return { runner: existing.runner, started: false };
      const runner = make(file, (view) => update(items.map((a) => (a.runner === runner ? { ...a, view } : a))));
      update([{ key, runner, view: runner.current }, ...items.filter((a) => a.key !== key)]);
      return { runner, started: true };
    },
    sending: (): number => items.filter((a) => isSending(a.view)).length,
  };
}

export const uploadStore = createUploadStore();

// Closing or reloading the page stops the uploads (a browser cannot keep a File across a reload): ask first.
addUnloadGuard(() => uploadStore.sending() > 0);

export function useUploads(): ActiveUpload[] {
  return useSyncExternalStore(uploadStore.subscribe, uploadStore.get, uploadStore.get);
}

export function useSendingUploads(): number {
  const all = useUploads();
  return all.filter((a) => isSending(a.view)).length;
}

/** One "play a sample" player for the whole Voice studio: a second press stops it, another voice replaces it. */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api';
import { errorText } from '../util';

export interface PreviewEvents {
  playing(id: string | null): void;
  loading(id: string | null): void;
  error(error: { id: string; text: string } | null): void;
}

export interface PreviewDeps {
  fetchBlob(url: string): Promise<Blob>;
  makeAudio(url: string): HTMLAudioElement;
  objectUrl(blob: Blob): string;
  revoke(url: string): void;
}

const browserDeps: PreviewDeps = {
  fetchBlob: (url) => api.jobs.blob(url),
  makeAudio: (url) => new Audio(url),
  objectUrl: (blob) => URL.createObjectURL(blob),
  revoke: (url) => URL.revokeObjectURL(url),
};

/**
 * The player outside React. Every play and stop bumps a request number: a fetch that comes back after a newer press
 * is dropped, never played, so two slow presses can never both sound (UI-24).
 */
export function createPreviewPlayer(ev: PreviewEvents, deps: PreviewDeps = browserDeps) {
  let audio: HTMLAudioElement | null = null;
  let url: string | null = null;
  let current: string | null = null;
  let request = 0;
  const cache = new Map<string, Blob>();

  const stop = (): void => {
    request += 1;
    audio?.pause();
    audio = null;
    if (url) deps.revoke(url);
    url = null;
    current = null;
    ev.playing(null);
    ev.loading(null);
  };

  const play = async (id: string, source: string | Blob): Promise<void> => {
    if (current === id) {
      stop();
      return;
    }
    stop();
    const mine = request;
    ev.error(null);
    try {
      let blob = typeof source === 'string' ? cache.get(source) : source;
      if (!blob) {
        ev.loading(id);
        blob = await deps.fetchBlob(source as string);
        cache.set(source as string, blob);
        if (request !== mine) return;
        ev.loading(null);
      }
      const u = deps.objectUrl(blob);
      url = u;
      const a = deps.makeAudio(u);
      audio = a;
      current = id;
      a.onended = () => {
        if (request === mine) stop();
      };
      ev.playing(id);
      await a.play();
    } catch (e) {
      if (request !== mine) return;
      ev.error({ id, text: errorText(e) });
      stop();
    }
  };

  return { play, stop, get audio() { return audio; } };
}

export function usePreview() {
  const [playing, setPlaying] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  const player = useRef<ReturnType<typeof createPreviewPlayer> | null>(null);
  player.current ??= createPreviewPlayer({ playing: setPlaying, loading: setLoading, error: setError });
  const { play, stop } = player.current;
  useEffect(() => stop, [stop]);
  return { playing, loading, error, play, stop };
}

export type Preview = ReturnType<typeof usePreview>;

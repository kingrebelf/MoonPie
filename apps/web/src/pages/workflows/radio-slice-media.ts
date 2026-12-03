/**
 * Where an `<audio>` or `<video>` element of Pie Radio and Daily Slice loads from. On a real server that is the route
 * itself (the session cookie goes with it, and the browser streams it with range requests). The in-app mock only
 * answers `fetch`, so there the file is fetched and handed over as an object URL.
 */
import { useEffect, useState } from 'react';
import { isMock, requestRaw } from '../../api';

/** A URL the media element can play. Object URLs made here are the caller's to revoke (`releaseUrl`). */
export async function playableUrl(url: string): Promise<string> {
  if (!isMock) return url;
  const res = await requestRaw('GET', url);
  return URL.createObjectURL(await res.blob());
}

export function releaseUrl(url: string | null | undefined): void {
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
}

/** `playableUrl` for an element drawn by React: null until it is ready (or when `url` is null). */
export function usePlayable(url: string | null): string | null {
  const [src, setSrc] = useState<string | null>(isMock ? null : url);
  useEffect(() => {
    if (!isMock) {
      setSrc(url);
      return undefined;
    }
    let made: string | null = null;
    let gone = false;
    setSrc(null);
    if (url) {
      void playableUrl(url)
        .then((ready) => {
          if (gone) releaseUrl(ready);
          else setSrc((made = ready));
        })
        .catch(() => undefined);
    }
    return () => {
      gone = true;
      releaseUrl(made);
    };
  }, [url]);
  return src;
}

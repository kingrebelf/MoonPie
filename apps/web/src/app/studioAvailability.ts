import { useMemo } from 'react';
import { useQuery } from '../api';
import { training } from '../api/endpoints/training';
import { fetchCapabilities } from '../pages/chat/lib/media-tools';
import { STUDIO_KINDS, type StudioKindId } from './nav';

/**
 * Studio tabs whose engine this server does not have: a generator missing from `GET /v1/capabilities` (not set
 * up, or `enabled: false` in `pool.models`), or a training worker that is not installed. They are left out of the
 * Studio tab bar and the side nav instead of showing a tab that can only fail. Nothing is hidden until the answer
 * is in, or when it cannot be read (no scope, offline): every tab then shows as before.
 */
export function useHiddenStudioTabs(enabled = true): ReadonlySet<StudioKindId> {
  const caps = useQuery('studio:capabilities', (signal) => fetchCapabilities(signal), { enabled, refreshMs: 120_000 });
  const train = useQuery('studio:training-info', (signal) => training.info({ signal }), { enabled, refreshMs: 300_000 });
  const capsData = caps.data;
  const trainData = train.data;
  return useMemo(() => {
    const hidden = new Set<StudioKindId>();
    const generators = capsData?.generators;
    if (generators) {
      const installed = new Set<string>(generators.map((g) => g.kind));
      for (const k of STUDIO_KINDS) if (k.id !== 'train' && !installed.has(k.kind)) hidden.add(k.id);
    }
    if (trainData && trainData.installed === false) hidden.add('train');
    return hidden;
  }, [capsData, trainData]);
}

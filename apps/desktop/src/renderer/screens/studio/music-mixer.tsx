/**
 * The stem mixer (packages/ui/src/studio/MixerDialog.tsx, the same dialog as the web Studio's) on the desktop: the
 * requests and the stem files go through main (the key stays there).
 */
import { useMemo, type ComponentProps } from 'react';
import { MixerDialog as SharedMixer, type MixerHost } from '@moonpie/ui/studio';
import type { JobView } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';

type Made = Awaited<ReturnType<typeof renderMix>>;

const renderMix = (jobId: string, mix: Parameters<MixerHost['save']>[1]) => call('studio.musicMixRender', { id: jobId, mix });

const baseHost: Omit<MixerHost<Made>, 'notify'> = {
  get: (jobId) => call('studio.musicMix', { id: jobId }),
  save: (jobId, mix) => call('studio.musicMixSave', { id: jobId, mix }),
  reset: (jobId) => call('studio.musicMixReset', { id: jobId }),
  render: renderMix,
  // The stems and the original through main: `studio.file` of the source song.
  audio: async (view, name) => {
    const bytes = await call('studio.file', { jobId: view.source_job_id, which: 'file', name: name === 'original' ? 'audio.wav' : `${name}.wav` });
    return bytes.data.slice().buffer as ArrayBuffer;
  },
  errorText: errorMessage,
};

type Props = Omit<ComponentProps<typeof SharedMixer<Made>>, 'host' | 'onRendered'> & { onRendered?: (jobs: JobView[]) => void };

export function MixerDialog({ onRendered, ...props }: Props) {
  const toast = useApp((s) => s.toast);
  const host = useMemo<MixerHost<Made>>(() => ({ ...baseHost, notify: (tone, title, description) => toast(tone, title, description) }), [toast]);
  return <SharedMixer<Made> {...props} host={host} onRendered={onRendered ? (made) => onRendered(made.jobs?.length ? made.jobs : [made as unknown as JobView]) : undefined} />;
}

/** The stem mixer (packages/ui/src/studio/MixerDialog.tsx, shared with the desktop) on the web API. */
import { useMemo, type ComponentProps } from 'react';
import { useToast } from '@moonpie/ui';
import { MixerDialog as SharedMixer, type MixerHost } from '@moonpie/ui/studio';
import type { JobCreated } from '@moonpie/shared';
import { api } from '../../api';
import { errorText } from './util';

const baseHost: Omit<MixerHost<JobCreated>, 'notify'> = {
  get: (jobId, signal) => api.studio.musicMix.get(jobId, { signal }),
  save: (jobId, mix) => api.studio.musicMix.save(jobId, mix),
  reset: (jobId) => api.studio.musicMix.reset(jobId),
  render: (jobId, mix) => api.studio.musicMix.render(jobId, { mix }),
  audio: async (view, name) => {
    const url = name === 'original' ? view.original_url : view.stems.find((s) => s.name === name)?.url;
    if (!url) throw new Error(`No ${name} stem`);
    return (await api.jobs.blob(url)).arrayBuffer();
  },
  errorText,
};

type Props = Omit<ComponentProps<typeof SharedMixer<JobCreated>>, 'host' | 'onRendered'> & { onRendered?: (jobId: string) => void };

export function MixerDialog({ onRendered, ...props }: Props) {
  const toast = useToast();
  const host = useMemo<MixerHost<JobCreated>>(() => ({ ...baseHost, notify: (tone, title, description) => toast.toast({ tone, title, ...(description ? { description } : {}) }) }), [toast]);
  return <SharedMixer<JobCreated> {...props} host={host} onRendered={onRendered ? (made) => onRendered(made.id) : undefined} />;
}

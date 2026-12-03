/**
 * "Extend this clip" and "join clips" in the desktop Studio's gallery (the same server routes as the web Studio:
 * `POST /v1/jobs/{id}/extend` and `POST /v1/videos/join`, docs/VIDEO-EXTEND.md), through the `studio.videoExtend` and
 * `studio.videoJoin` channels of main.
 */
import { useEffect, useState } from 'react';
import { FastForward, ImageDown, Layers, Rabbit, Sparkles, Timer, Turtle, Waves } from 'lucide-react';
import { Button, Dialog, Field, Segmented, Slider, Textarea } from '@moonpie/ui';
import { VIDEO_EXTEND_OVERLAP, VIDEO_JOIN_LIMITS, extendInfoOf } from '@moonpie/shared';
import type { JobView } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { titleOf } from './parts';

type Mode = 'last_frame' | 'smooth';

/** "Part 2" of a run of clips, or null. */
export function partOf(job: Pick<JobView, 'params'>): number | null {
  const info = extendInfoOf(job.params as Record<string, unknown>);
  return info ? info.index + 1 : null;
}

/**
 * The clips to join for `job`: the clips it continues, followed back through the jobs at hand, then the job itself.
 * Stops where a clip is missing from the list or not finished.
 */
export function chainOf(job: JobView, jobs: readonly JobView[]): JobView[] {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const chain: JobView[] = [job];
  for (let info = extendInfoOf(job.params as Record<string, unknown>); info && chain.length < VIDEO_JOIN_LIMITS.max;) {
    const parent = byId.get(info.of);
    if (!parent || parent.state !== 'succeeded' || chain.includes(parent)) break;
    chain.unshift(parent);
    info = extendInfoOf(parent.params as Record<string, unknown>);
  }
  return chain;
}

export function ExtendClipDialog({ job, onClose, onDone }: { job: JobView | null; onClose: () => void; onDone: (title: string) => void }) {
  const [mode, setMode] = useState<Mode>('last_frame');
  const [overlap, setOverlap] = useState<number>(VIDEO_EXTEND_OVERLAP.default);
  const [prompt, setPrompt] = useState('');
  const [seconds, setSeconds] = useState(5);
  const [quality, setQuality] = useState<'fast' | 'quality'>('quality');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!job) return;
    setPrompt(String(job.params['prompt'] ?? ''));
    const s = Number(job.params['seconds']);
    setSeconds(Number.isFinite(s) && s >= 1 ? Math.min(5, Math.round(s)) : 5);
    setQuality(job.params['quality'] === 'fast' ? 'fast' : 'quality');
    setError(null);
  }, [job]);
  const submit = async () => {
    if (!job) return;
    if (prompt.trim().length < 2) return setError('Say what happens next (at least 2 characters).');
    setBusy(true);
    try {
      await call('studio.videoExtend', { jobId: job.id, mode, ...(mode === 'smooth' ? { overlap } : {}), prompt: prompt.trim(), seconds, quality });
      onDone(titleOf(job));
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!job}
      onClose={onClose}
      width={560}
      title={<span className="sd-xt-title"><FastForward size={17} /> Extend this clip</span>}
      description={job ? `A new clip that picks up where "${titleOf(job)}" ends, linked to it so the two can be joined later.` : undefined}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" icon={<FastForward size={14} />} loading={busy} onClick={() => void submit()} data-testid="studio-extend-submit">Extend clip</Button></>}
    >
      <div className="sd-xt">
        <Field label="How the next clip starts">
          <Segmented<Mode>
            value={mode}
            onChange={setMode}
            aria-label="How the next clip starts"
            options={[
              { value: 'last_frame', label: 'From the last frame', icon: <ImageDown size={14} />, title: 'The final picture of this clip is the first picture of the next' },
              { value: 'smooth', label: 'Smooth continuation', icon: <Waves size={14} />, title: 'The next clip starts with the last few frames, so the motion carries on' },
            ]}
          />
        </Field>
        <p className="sd-xt-hint">
          {mode === 'smooth' ? 'The model sees the last few frames, not just one, so speed and direction carry over without a jolt.' : 'Works with any clip: the last frame becomes the start image of the next one.'}
        </p>
        {mode === 'smooth' && (
          <Field label={<span className="sd-xt-label"><Layers size={13} /> Frames to carry over</span>}>
            <Slider value={overlap} onChange={setOverlap} min={VIDEO_EXTEND_OVERLAP.min} max={VIDEO_EXTEND_OVERLAP.max} format={(v) => `${v} frames`} aria-label="Frames to carry over" />
          </Field>
        )}
        <Field label={<span className="sd-xt-label"><Sparkles size={13} /> What happens next</span>} error={error ?? undefined}>
          <Textarea rows={3} value={prompt} maxLength={2000} invalid={!!error} onChange={(e) => (setPrompt(e.target.value), setError(null))} data-testid="studio-extend-prompt" />
        </Field>
        <div className="sd-xt-row">
          <Field label={<span className="sd-xt-label"><Timer size={13} /> Length</span>}>
            <Slider value={seconds} onChange={setSeconds} min={1} max={5} format={(v) => `${v} s`} aria-label="Length in seconds" />
          </Field>
          <Field label="Quality">
            <Segmented value={quality} onChange={setQuality} aria-label="Quality" options={[{ value: 'fast', label: 'Fast', icon: <Rabbit size={13} /> }, { value: 'quality', label: 'Quality', icon: <Turtle size={13} /> }]} />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}

/** Join a run of clips; the toast says how it went. */
export async function joinChain(chain: JobView[], toast: (tone: 'ok' | 'danger', title: string, body?: string) => void, onChanged: () => void): Promise<void> {
  try {
    const made = await call('studio.videoJoin', { jobIds: chain.map((j) => j.id), trimOverlap: true });
    toast('ok', `${chain.length} clips joined`, titleOf(made));
    onChanged();
  } catch (e) {
    toast('danger', 'Could not join the clips', errorMessage(e));
  }
}


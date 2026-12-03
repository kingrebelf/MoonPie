import { useCallback, useEffect, useState } from 'react';
import { AudioLines, Wand2 } from 'lucide-react';
import type { VoiceLibraryEntry } from '@moonpie/shared';
import { Badge, Button, Callout, EmptyState } from '../components/core';
import { SectionHeader } from '../visual/SectionHeader';
import type { TrainingHost } from './model';

/** Seconds of kept recordings a profile shows next to its train button. */
function kept(v: VoiceLibraryEntry): number {
  return Math.round((v.profile?.speech_seconds ?? 0) + (v.profile?.singing_seconds ?? 0));
}

/**
 * Voice models (docs/VOICE-PROFILES.md): the caller's voice profiles, each with the singing model trained on its own
 * recordings. Training runs on the voice-swap worker (not the LLM trainer), so it is listed here rather than under Runs.
 */
export function VoiceModels({ voices }: { voices: NonNullable<TrainingHost['voices']> }) {
  const [list, setList] = useState<VoiceLibraryEntry[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    voices.list().then((rows) => setList(rows.filter((v) => v.type === 'clone' && v.owner !== 'shared')), (e: Error) => setError(e.message));
  }, [voices]);
  useEffect(load, [load]);
  const training = list?.some((v) => v.profile?.model === 'training');
  useEffect(() => {
    if (!training) return undefined;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [training, load]);
  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="tr-voice-models" aria-label="Voice models" data-testid="training-voice-models">
      <SectionHeader icon={AudioLines} title="Voice models" subtitle="A singing model trained on one person's recordings, for songs sung in their voice. Record or upload in the Voice studio first." />
      {error && <Callout tone="danger">{error}</Callout>}
      {list && !list.length && <EmptyState compact title="No voices yet" description="Make a voice profile in the Voice studio (several recordings, singing too), then train its model here." />}
      {list && list.length > 0 && (
        <ul className="tr-voice-models__list">
          {list.map((v) => {
            const state = v.profile?.model ?? 'none';
            return (
              <li key={v.id}>
                <b className="mp-truncate">{v.name}</b>
                <span className="mp-num">{v.profile ? `${kept(v)} s kept · ${Math.round(v.profile.singing_seconds)} s singing` : 'one recording (not a profile yet)'}</span>
                <Badge size="sm" tone={state === 'ready' ? 'ok' : state === 'failed' ? 'danger' : state === 'training' ? 'info' : 'neutral'}>{state === 'none' ? 'not trained' : state}</Badge>
                <Button size="sm" variant={state === 'ready' ? 'ghost' : 'primary'} icon={<Wand2 size={13} />} loading={busy === v.id || state === 'training'} disabled={!v.profile || busy !== null} onClick={() => void act(v.id, () => voices.train(v.id))} data-testid="training-voice-train">
                  {state === 'ready' ? 'Train again' : 'Train'}
                </Button>
                {state === 'ready' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act(v.id, () => voices.removeModel(v.id))}>Forget</Button>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

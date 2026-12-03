import { useEffect, useState } from 'react';
import { Download, Headphones, Languages, RefreshCw, SlidersHorizontal, Star, X } from 'lucide-react';
import { Badge, Button, IconButton, Menu, Spinner, Tooltip, useToast } from '@moonpie/ui';
import type { SpeechFormat } from '@moonpie/shared';
import { api } from '../../../api';
import { WaveformPlayer } from '@moonpie/ui/media';
import { errorText, saveBlob } from '../util';
import { displayText, engineFacts, randomSeed } from '@moonpie/ui/studio';
import { useIncognitoHere } from '../incognito';
import { cancelLive, dismissBatch, keep, loadIntoForm, regenerate, useTakes } from './store';
import type { Batch, Take } from './store';
import { NarrationBoard } from './NarrationBoard';
import { askTranslate } from '../translate';

const FORMATS: SpeechFormat[] = ['mp3', 'wav', 'flac', 'opus', 'aac'];

function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

function TakeCard({ take, index, text, total }: { take: Take; index: number; text: string; total: number }) {
  const src = useObjectUrl(take.audio);
  const toast = useToast();
  const [saving, setSaving] = useState<SpeechFormat | null>(null);
  const base = `${take.voice.label} ${displayText(text).slice(0, 32)}`.trim();
  const format = take.request.response_format ?? 'mp3';
  const download = async (f: SpeechFormat) => {
    if (!take.audio) return;
    if (f === format) {
      saveBlob(take.audio, base, f);
      return;
    }
    // Another container: the same settings and seed spoken again in that format.
    setSaving(f);
    try {
      const again = await api.studio.speech({ ...take.request, response_format: f, ...(take.seed !== null ? { seed: take.seed } : {}) });
      saveBlob(again.audio, base, f);
    } catch (e) {
      toast.toast({ tone: 'danger', title: `Could not make the ${f.toUpperCase()}`, description: errorText(e) });
    } finally {
      setSaving(null);
    }
  };
  return (
    <article className={`vs-take${take.kept ? ' is-kept' : ''}`} data-testid="voice-take-card" data-state={take.status} data-seed={take.seed ?? ''} aria-label={`Take ${index + 1} of ${total}`}>
      <header className="vs-take__head">
        <span className="vs-take__n">Take {index + 1}</span>
        {take.seed !== null && <span className="vs-take__seed mp-num" title="Seed: send it again for the same take">seed {take.seed}</span>}
        {take.kept && <Badge size="sm" tone="ok">Kept</Badge>}
      </header>
      {take.status === 'running' && take.live ? (
        <div className="vs-take__live" role="status" data-testid="voice-take-live">
          <span className="vs-eq" aria-hidden><i /><i /><i /></span>
          <Headphones size={15} aria-hidden /> {take.liveSeconds ? `Playing as it is made · ${take.liveSeconds.toFixed(1)} s so far` : 'Starting… it plays as soon as the first words are ready'}
          <Button size="sm" variant="ghost" onClick={() => cancelLive(take.key)} data-testid="voice-take-stop">Stop</Button>
        </div>
      ) : take.status === 'running' ? (
        <div className="vs-take__wait" role="status"><Spinner size={16} /> Speaking…</div>
      ) : take.status === 'failed' ? (
        <p className="vs-take__error" role="alert">{take.error}</p>
      ) : src ? (
        <WaveformPlayer src={src} data={take.audio ?? undefined} title={`Take ${index + 1}`} compact />
      ) : null}
      <footer className="vs-take__actions">
        <Button size="sm" variant={take.kept ? 'primary' : 'outline'} icon={<Star size={13} />} disabled={take.status !== 'done'} aria-pressed={take.kept} data-testid="voice-take-keep" onClick={() => void keep(take, !take.kept).then((ok) => { if (!ok) toast.error(take.kept ? 'Could not unkeep it' : 'Could not keep it', 'The server did not take the change. Try again.'); })}>{take.kept ? 'Kept' : 'Keep'}</Button>
        <Tooltip content="The same settings with a new seed"><IconButton size="sm" variant="ghost" label="Speak this take again" disabled={take.status === 'running'} onClick={() => void regenerate(take, randomSeed())}><RefreshCw size={14} /></IconButton></Tooltip>
        <Tooltip content="Load this take's settings and seed into the form to tweak them"><IconButton size="sm" variant="ghost" label="Tweak this take" data-testid="voice-take-tweak" onClick={() => loadIntoForm(take)}><SlidersHorizontal size={14} /></IconButton></Tooltip>
        {take.jobId && <Tooltip content="The same line in another language, same voice: a new clip"><IconButton size="sm" variant="ghost" label="Translate this take" data-testid="voice-take-translate" disabled={take.status !== 'done'} onClick={() => askTranslate({ id: take.jobId as string, name: displayText(text).slice(0, 40), kind: 'voice' })}><Languages size={14} /></IconButton></Tooltip>}
        <Menu
          label="Download"
          trigger={<IconButton size="sm" variant="ghost" label="Download" disabled={take.status !== 'done'}>{saving ? <Spinner size={13} /> : <Download size={14} />}</IconButton>}
          items={FORMATS.map((f) => ({ id: f, label: f.toUpperCase(), hint: f === format ? 'as made' : 'made again, same seed', onSelect: () => void download(f) }))}
        />
      </footer>
    </article>
  );
}

function BatchView({ batch, latest }: { batch: Batch; latest: boolean }) {
  const first = batch.takes[0];
  const running = batch.takes.filter((t) => t.status === 'running').length;
  return (
    <section className="st-take vs-batch" data-testid={latest ? 'voice-take' : 'voice-batch'} aria-label={latest ? 'The lines just spoken' : 'Earlier takes'}>
      <header className="st-take__head">
        <div style={{ minWidth: 0 }}>
          <div className="mp-eyebrow">{latest ? 'Just spoken' : 'Earlier'} · {first?.voice.label} · {first ? engineFacts(first.engine).label : ''}{first?.request.preset ? ` · ${first.request.preset}` : ''}</div>
          <blockquote className="st-take__text" title={batch.text !== displayText(batch.text) ? batch.text : undefined}>{displayText(batch.text)}</blockquote>
        </div>
        {!latest && <IconButton size="sm" variant="ghost" label="Hide these takes" onClick={() => dismissBatch(batch.id)}><X size={14} /></IconButton>}
      </header>
      <span className="mp-sr-only" aria-live="polite">{running ? `${running} of ${batch.takes.length} takes still speaking` : `${batch.takes.length} takes ready`}</span>
      <div className={`vs-takes vs-takes--${batch.takes.length}`}>
        {batch.takes.map((t, i) => <TakeCard key={t.key} take={t} index={i} text={batch.text} total={batch.takes.length} />)}
      </div>
    </section>
  );
}

/** The narrations and takes of this visit, newest first. Nothing until the first line is spoken. */
export function VoiceTakes() {
  const all = useTakes().batches;
  // Takes of an incognito session show only while it is on, and ordinary takes only while it is off.
  const incognito = useIncognitoHere();
  const batches = all.filter((b) => b.incognito === incognito);
  return (
    <>
      <NarrationBoard />
      {batches.length > 0 && (
        <div className="vs-board">
          {batches.map((b, i) => <BatchView key={b.id} batch={b} latest={i === 0} />)}
        </div>
      )}
    </>
  );
}

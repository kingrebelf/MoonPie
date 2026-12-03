import { useEffect, useId, useState } from 'react';
import { Play, Plus, Trash2 } from 'lucide-react';
import { Button, Callout, Dialog, Field, IconButton, Input, Select, Slider, Spinner } from '@moonpie/ui';
import type { BuiltinVoice, KokoroLanguage, VoiceLibraryEntry, VoiceMixPart } from '@moonpie/shared';
import { api } from '../../../api';
import { errorText } from '../util';
import { normaliseMix, parseTags, validateBlend } from '@moonpie/ui/studio';
import type { Preview } from './preview';

const LINE = 'Hello! This is a blend of voices. How does it sound?';

/** Mix 2 or 3 Kokoro voices by weight into a named voice (the server averages their style vectors). */
export function BlendDialog({ open, onClose, onCreated, builtins, languages, preview, editing }: { open: boolean; onClose: () => void; onCreated: (entry: VoiceLibraryEntry) => void; builtins: BuiltinVoice[]; languages: Record<string, string>; preview: Preview; editing?: VoiceLibraryEntry | null }) {
  const own = builtins.filter((v) => !v.alias_of);
  const [name, setName] = useState('');
  const [tags, setTags] = useState('');
  const [language, setLanguage] = useState<KokoroLanguage | ''>('');
  const [parts, setParts] = useState<VoiceMixPart[]>([]);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? '');
    setTags(editing?.tags.join(', ') ?? '');
    setLanguage((editing?.language as KokoroLanguage) ?? '');
    setParts(editing?.mix?.map((m) => ({ ...m })) ?? [{ voice: own[0]?.id ?? 'af_heart', weight: 0.5 }, { voice: own.find((v) => v.id[1] === 'm')?.id ?? own[1]?.id ?? 'am_michael', weight: 0.5 }]);
    setTried(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  const problem = validateBlend(name, parts);
  const shares = normaliseMix(parts);
  const options = own.map((v) => ({ value: v.id, label: `${v.name ?? v.id} · ${v.language ?? ''}${v.gender ? `, ${v.gender}` : ''}` }));
  const setPart = (i: number, change: Partial<VoiceMixPart>) => setParts((ps) => ps.map((p, j) => (j === i ? { ...p, ...change } : p)));

  const hear = async () => {
    if (parts.length < 2) return;
    setHearing(true);
    setError(null);
    try {
      const answer = await api.studio.speech({ input: LINE, voice: parts[0]?.voice ?? 'af_heart', mix: shares, ...(language ? { language } : {}), response_format: 'mp3' });
      await preview.play('blend-draft', answer.audio);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setHearing(false);
    }
  };
  const save = async () => {
    setTried(true);
    if (problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = { name: name.trim(), tags: parseTags(tags), mix: shares, language };
      const entry = editing ? await api.studio.voices.update(editing.id, body) : await api.studio.voices.blend(body);
      onCreated(entry);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing ? `Edit ${editing.name}` : 'Blend voices'}
      description="Kokoro voices are style vectors: a blend is their weighted average, a new voice in between. Blends always speak with Kokoro."
      width={560}
      className="vs-dialog"
      footer={<>
        <Button variant="ghost" icon={hearing ? <Spinner size={14} /> : <Play size={14} />} disabled={hearing || parts.length < 2} onClick={() => void hear()} data-testid="voice-blend-hear">Hear it</Button>
        <Button variant="gold" loading={busy} onClick={() => void save()} data-testid="voice-blend-save">{editing ? 'Save' : 'Save the blend'}</Button>
      </>}
    >
      <form className="vs-blend" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
        {parts.map((p, i) => (
          <div className="vs-blend__part" key={i} data-testid="voice-blend-part">
            <Select<string> value={p.voice} onChange={(voice) => setPart(i, { voice })} options={options} aria-label={`Voice ${i + 1}`} />
            <Slider aria-label={`Weight of voice ${i + 1}`} value={p.weight} min={0.05} max={1} step={0.05} format={() => `${Math.round((shares[i]?.weight ?? 0) * 100)}%`} onChange={(weight) => setPart(i, { weight })} />
            <IconButton size="sm" variant="ghost" label={`Remove voice ${i + 1}`} disabled={parts.length <= 2} onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}><Trash2 size={14} /></IconButton>
          </div>
        ))}
        {parts.length < 3 && <Button type="button" size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setParts((ps) => [...ps, { voice: own[2]?.id ?? 'bf_emma', weight: 0.33 }])}>Add a third voice</Button>}
        <p className="vs-note" aria-live="polite" data-testid="voice-blend-shares">{shares.map((s) => `${s.voice} ${Math.round(s.weight * 100)}%`).join(' + ')}</p>
        <div className="vs-row2">
          <Field label="Name" htmlFor={nameId} error={tried && problem?.includes('name') ? problem : undefined}>
            <Input id={nameId} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Warm narrator" data-testid="voice-blend-name" />
          </Field>
          <Field label="Accent" hint="Default: the first voice's language">
            <Select<string> value={language} onChange={(v) => setLanguage(v as KokoroLanguage | '')} aria-label="Accent" options={[{ value: '', label: 'Automatic' }, ...Object.entries(languages).map(([value, label]) => ({ value, label }))]} />
          </Field>
        </div>
        <Field label="Tags" optional hint="Comma separated"><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
        {tried && problem && !problem.includes('name') && <Callout tone="warn">{problem}</Callout>}
        {error && <Callout tone="danger" title="That did not work">{error}</Callout>}
      </form>
    </Dialog>
  );
}

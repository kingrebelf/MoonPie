/**
 * "Translate…" of a finished speech clip, song or avatar video (docs/TRANSLATE.md), shared by the web Studio and the desktop app.
 * Each host passes a `TranslateHost`: the web app calls the server, the desktop app its own IPC.
 *
 * Pick a language (only what the model can do; a go-between is named when another engine stands in), then either
 * "Translate now" (one step: the server translates and makes it) or "Edit first" (the translation is shown to read
 * and change, line by line for songs with the literal meaning and syllable counts beside it). Either way the result
 * is a NEW item next to the original; the original is never changed.
 */
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Languages, PencilLine, Wand2 } from 'lucide-react';
import type { SongTranslateMode, TranslateOptions, TranslateTarget, TranslatePreview, TranslateRequest, TranslatedLine } from '@moonpie/shared';
import { Badge, Button, Callout, Field, Segmented, Select, Slider, Spinner, Textarea } from '../components/core';
import { Dialog } from '../components/overlays';
import './translate.css';

export interface TranslateHost {
  /** `GET /v1/jobs/{id}/translate`. */
  options(jobId: string): Promise<TranslateOptions>;
  /** `POST /v1/jobs/{id}/translate/preview`: the translation, nothing made. */
  preview(jobId: string, request: Pick<TranslateRequest, 'language' | 'engine' | 'mode'>): Promise<TranslatePreview>;
  /** `POST /v1/jobs/{id}/translate`: the new job(s). */
  translate(jobId: string, request: TranslateRequest): Promise<{ jobs: { id: string; name?: string | null }[] }>;
}

export interface TranslateDialogProps {
  /** The clip or song (null: closed). */
  job: { id: string; name?: string | null; kind: string } | null;
  host: TranslateHost;
  onClose: () => void;
  /** The new item(s) were asked for. */
  onMade: (jobs: { id: string; name?: string | null }[]) => void;
  /** Errors as text (each host has its own error shapes). */
  errorText?: (error: unknown) => string;
}

/** What the item is called: a clip (speech), a song, or a video (avatar). */
const nounOf = (kind: string | undefined): string => (kind === 'song' || kind === 'music' ? 'song' : kind === 'video' || kind === 'avatar' ? 'video' : 'clip');

const MODE_LABEL: Record<SongTranslateMode, string> = { cover: 'Cover (keep the melody)', fresh: 'Make it again' };
const defaultError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const LAST_KEY = 'moonpie.translate.last';
const readLast = (): string => {
  try {
    return localStorage.getItem(LAST_KEY) ?? '';
  } catch {
    return '';
  }
};

/** The table of an adapted song: sung line, its literal meaning, syllables (original → new). */
export function LyricsTable({ lines }: { lines: TranslatedLine[] }) {
  return (
    <table className="tr-lines" data-testid="translate-lines">
      <thead><tr><th>Sung</th><th>Meaning</th><th title="Syllables: original → translation">Syl.</th></tr></thead>
      <tbody>
        {lines.map((line, i) => line.tag ? (
          <tr key={i} className="tr-lines__tag"><td colSpan={3}>{line.tag}</td></tr>
        ) : (
          <tr key={i}>
            <td>{line.sung}</td>
            <td className="tr-lines__literal">{line.literal}</td>
            <td className={`tr-lines__syl${line.syllables_source && line.syllables && Math.abs(line.syllables - line.syllables_source) > 2 ? ' is-off' : ''}`}>
              {line.syllables_source ? `${line.syllables_source} → ${line.syllables ?? '?'}` : (line.syllables ?? '')}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export interface TranslateLanguagePickerProps {
  /** The languages offered (`TranslateOptions.targets`, or `voiceTranslateTargets` from @moonpie/shared). */
  targets: readonly TranslateTarget[];
  value: string;
  onChange: (language: string) => void;
  /** The engine note under the select (go-between, other voice). Default: shown. */
  showNote?: boolean;
  label?: string;
}

/**
 * The "Translate…" language picker on its own: only the languages given, a stand-in engine named in the option
 * ("Spanish · via Chatterbox Multilingual") and its note below. Used by `TranslateDialog` and by studios with their
 * own translate flow (the avatar).
 */
export function TranslateLanguagePicker({ targets, value, onChange, showNote = true, label = 'Into' }: TranslateLanguagePickerProps) {
  const options = targets.map((t) => ({ value: t.language, label: t.go_between ? `${t.name} · via ${t.engine_label}` : t.name }));
  const target = targets.find((t) => t.language === value) ?? null;
  return (
    <>
      <Field label={label}>
        <Select<string> aria-label="Language" value={value} onChange={onChange} options={options} data-testid="translate-language" />
      </Field>
      {showNote && target && (target.go_between || target.note) && (
        <p className={`tr-note${target.go_between ? ' is-go-between' : ''}`} data-testid="translate-note">
          {target.go_between && <Badge size="sm" tone="accent">Go-between</Badge>} {target.note}
        </p>
      )}
    </>
  );
}

export function TranslateDialog({ job, host, onClose, onMade, errorText = defaultError }: TranslateDialogProps) {
  const [options, setOptions] = useState<TranslateOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [language, setLanguage] = useState('');
  const [mode, setMode] = useState<SongTranslateMode | ''>('');
  const [strength, setStrength] = useState(0.5);
  const [preview, setPreview] = useState<TranslatePreview | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<'preview' | 'make' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOptions(null);
    setLoadError(null);
    setPreview(null);
    setError(null);
    setMode('');
    if (!job) return;
    let live = true;
    host.options(job.id).then((o) => {
      if (!live) return;
      setOptions(o);
      const last = readLast();
      const pick = o.targets.find((t) => t.language === last) ?? o.targets.find((t) => t.language === 'es') ?? o.targets[0];
      setLanguage(pick?.language ?? '');
    }, (e: unknown) => live && setLoadError(errorText(e)));
    return () => {
      live = false;
    };
  }, [job, host, errorText]);

  const target = useMemo(() => options?.targets.find((t) => t.language === language) ?? null, [options, language]);
  const song = options?.kind === 'song';
  const chosenMode: SongTranslateMode | undefined = song ? ((mode || target?.mode) as SongTranslateMode | undefined) : undefined;
  const request = (): TranslateRequest => ({
    language,
    ...(mode ? { mode } : {}),
    ...(song && chosenMode === 'cover' ? { strength } : {}),
  });

  const changeLanguage = (code: string): void => {
    setLanguage(code);
    setPreview(null);
    setError(null);
  };

  const remember = (): void => {
    try {
      localStorage.setItem(LAST_KEY, language);
    } catch {
      // private window
    }
  };

  const editFirst = async (): Promise<void> => {
    if (!job) return;
    setBusy('preview');
    setError(null);
    try {
      const p = await host.preview(job.id, { language, ...(mode ? { mode } : {}) });
      setPreview(p);
      setText(p.text);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const make = async (withText: boolean): Promise<void> => {
    if (!job) return;
    setBusy('make');
    setError(null);
    try {
      const made = await host.translate(job.id, { ...request(), ...(withText ? { text } : {}) });
      remember();
      onMade(made.jobs);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const title = job ? `Translate “${job.name || `this ${nounOf(job.kind)}`}”` : 'Translate';
  const noun = nounOf(options?.kind ?? job?.kind);

  const footer = options?.translatable ? (
    <>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      {preview ? (
        <Button variant="primary" icon={<Languages size={14} />} loading={busy === 'make'} disabled={!text.trim() || busy !== null} onClick={() => void make(true)} data-testid="translate-make">
          Make it in {target?.name ?? language}
        </Button>
      ) : (
        <>
          <Button variant="outline" icon={<PencilLine size={14} />} loading={busy === 'preview'} disabled={!language || busy !== null} onClick={() => void editFirst()} data-testid="translate-edit-first">Edit first</Button>
          <Button variant="primary" icon={<Wand2 size={14} />} loading={busy === 'make'} disabled={!language || busy !== null} onClick={() => void make(false)} data-testid="translate-now">Translate now</Button>
        </>
      )}
    </>
  ) : (
    <Button variant="ghost" onClick={onClose}>Close</Button>
  );

  return (
    <Dialog open={job !== null} onClose={onClose} title={title} width={preview && song ? 860 : 560} footer={footer} className="tr-dialog">
      <div className="tr-body" data-testid="translate-dialog">
        {loadError ? (
          <Callout tone="danger" icon={<AlertTriangle size={16} />}>{loadError}</Callout>
        ) : !options ? (
          <div className="tr-wait"><Spinner size={16} /> Looking at what this {nounOf(job?.kind)} can become…</div>
        ) : !options.translatable ? (
          <Callout tone="warn" title="Nothing to translate">{options.reason}</Callout>
        ) : options.targets.length === 0 ? (
          <Callout tone="warn">No engine on this server can {song ? 'sing' : 'speak'} another language for this {noun}.</Callout>
        ) : (
          <>
            <p className="tr-hint">
              A new {noun} is made next to this one{song ? ' with the same style, tempo, key and seed' : noun === 'video' ? ' in the same voice, lip-synced again' : ' in the same voice'}. The original stays as it is.
            </p>
            <TranslateLanguagePicker targets={options.targets} value={language} onChange={changeLanguage} showNote={false} />
            {song && options.modes && options.modes.length > 1 && (
              <Field label="How">
                <Segmented<SongTranslateMode>
                  aria-label="How the song is made again"
                  value={chosenMode ?? 'cover'}
                  onChange={(m) => { setMode(m); setPreview(null); }}
                  options={options.modes.map((m) => ({ value: m, label: MODE_LABEL[m] }))}
                />
              </Field>
            )}
            {song && chosenMode === 'cover' && (
              <Slider label="Melody" value={strength} onChange={setStrength} min={0} max={1} step={0.05} format={(v) => (v < 0.35 ? 'very close' : v > 0.65 ? 'free' : 'close')} />
            )}
            {target && (target.go_between || target.note) && (!mode || mode === target.mode) && (
              <p className={`tr-note${target.go_between ? ' is-go-between' : ''}`} data-testid="translate-note">
                {target.go_between && <Badge size="sm" tone="accent">Go-between</Badge>} {target.note}
              </p>
            )}
            {preview && (
              <div className="tr-preview" data-testid="translate-preview">
                <details className="tr-source">
                  <summary>Original{preview.source_language ? ` (${preview.source_language})` : ''}</summary>
                  <pre>{preview.source_text}</pre>
                </details>
                <div className={song && preview.lines?.length ? 'tr-split' : undefined}>
                  <Field label={song ? 'Lyrics to sing (edit freely)' : 'Text to speak (edit freely)'} hint={`Translated by ${preview.model}`}>
                    <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={song ? 16 : 8} data-testid="translate-text" />
                  </Field>
                  {song && preview.lines?.length ? <LyricsTable lines={preview.lines} /> : null}
                </div>
              </div>
            )}
            {busy === 'preview' && <div className="tr-wait"><Spinner size={16} /> Translating{song ? ' as singable lyrics' : ''}… the language model may have to load first.</div>}
            {error && <Callout tone="danger" icon={<AlertTriangle size={16} />}>{error}</Callout>}
          </>
        )}
      </div>
    </Dialog>
  );
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Maximize2, Minimize2, Pause, Play, RotateCcw } from 'lucide-react';
import type { AvatarRecordingStep } from '@moonpie/shared';
import { Button, IconButton, Segmented, Select, Slider, Switch, Textarea } from '../components/core';
import { formatSeconds } from './model';
import {
  PROMPTER_LIMITS, SCRIPT_TEMPLATES, loadPrompterPrefs, savePrompterPrefs, parseScript, prompterProgress, scriptSeconds, templateForStep,
  type PrompterPrefs, type PrompterSize, type ScriptToken,
} from './scripts';

export interface ScriptPrompterProps {
  prefs: PrompterPrefs;
  onPrefs: (prefs: PrompterPrefs) => void;
  /**
   * In the recorder: the step being recorded (its ready-made script is shown) and whether a take is recording (the
   * prompter starts from the top with it and stops with it). Without `step` the person picks any ready-made script,
   * for footage they record on another camera and upload.
   */
  step?: AvatarRecordingStep;
  recording?: boolean;
}

/**
 * The prompter settings: one shared copy for every prompter on the page (the recorder's and "Script to read"), loaded
 * on first use and saved on each change (this browser only). Two separate copies used to save a stale one over a
 * script typed in the other.
 */
export const prompterPrefsStore = (() => {
  let prefs: PrompterPrefs | null = null;
  const listeners = new Set<() => void>();
  return {
    get(): PrompterPrefs {
      prefs ??= loadPrompterPrefs();
      return prefs;
    },
    set(next: PrompterPrefs): void {
      prefs = next;
      savePrompterPrefs(next);
      for (const fn of [...listeners]) fn();
    },
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    /** For tests: forget the loaded copy. */
    reset(): void {
      prefs = null;
    },
  };
})();

export function usePrompterPrefs(): [PrompterPrefs, (prefs: PrompterPrefs) => void] {
  const prefs = useSyncExternalStore(prompterPrefsStore.subscribe, prompterPrefsStore.get, prompterPrefsStore.get);
  return [prefs, prompterPrefsStore.set];
}

/** One paragraph of a script: text to read, pauses as a gap and cues as chips. */
export function ScriptParagraph({ tokens }: { tokens: readonly ScriptToken[] }) {
  return (
    <p className="mp-avs-script__para">
      {tokens.map((t, i) =>
        t.kind === 'text' ? <span key={i}>{t.text}</span>
          : t.kind === 'pause' ? <span key={i} className="mp-avs-script__pause" title="Pause for a breath">⏸ pause</span>
          : <span key={i} className="mp-avs-script__cue">{t.text}</span>,
      )}
    </p>
  );
}

/**
 * An optional script to read while recording training footage: a ready-made one for the step (varied mouth shapes,
 * pauses, a few tones) or the person's own, shown large near the top of the screen, close to the camera. It can
 * scroll on its own like a teleprompter, at a chosen speed.
 */
export function ScriptPrompter({ prefs, onPrefs, step, recording }: ScriptPrompterProps) {
  const [picked, setPicked] = useState<string>(SCRIPT_TEMPLATES[0]!.id);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [full, setFull] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const set = <K extends keyof PrompterPrefs>(key: K, value: PrompterPrefs[K]): void => onPrefs({ ...prefs, [key]: value });

  const template = step ? templateForStep(step) : (SCRIPT_TEMPLATES.find((t) => t.id === picked) ?? SCRIPT_TEMPLATES[0]!);
  const text = prefs.useOwn ? prefs.own : template.text;
  const paragraphs = useMemo(() => parseScript(text), [text]);
  const total = useMemo(() => scriptSeconds(text, prefs.wpm), [text, prefs.wpm]);

  // The recorder drives it: a new take starts from the top, stopping stops it.
  useEffect(() => {
    if (recording === undefined) return;
    if (recording) setElapsed(0);
    setPlaying(recording && prefs.scroll);
  }, [recording, prefs.scroll]);

  useEffect(() => {
    if (!playing) return;
    const from = Date.now() - elapsed * 1000;
    const id = window.setInterval(() => setElapsed((Date.now() - from) / 1000), 100);
    return () => window.clearInterval(id);
    // Restart the clock only when playing starts or stops; `elapsed` is where it resumes from.
  }, [playing]);

  useEffect(() => setElapsed(0), [text]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.scrollTop = prompterProgress(elapsed, total) * Math.max(0, el.scrollHeight - el.clientHeight);
  }, [elapsed, total, paragraphs, prefs.size, full]);

  useEffect(() => {
    const done = (): void => setFull(document.fullscreenElement === panel.current && !!panel.current);
    document.addEventListener('fullscreenchange', done);
    return () => document.removeEventListener('fullscreenchange', done);
  }, []);

  function toggleFull(): void {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void panel.current?.requestFullscreen?.().catch(() => undefined);
  }
  const canFull = typeof document !== 'undefined' && !!document.fullscreenEnabled;
  const finished = playing && prompterProgress(elapsed, total) >= 1;

  return (
    <div className="mp-avs-script" ref={panel} data-full={full || undefined}>
      <div className="mp-avs-script__bar">
        {step ? <span className="mp-avs-script__title">{prefs.useOwn ? 'Your script' : template.label}</span> : (
          <Select size="sm" className="mp-avs-script__pick" aria-label="Ready-made script" value={picked} disabled={prefs.useOwn} onChange={setPicked} options={SCRIPT_TEMPLATES.map((t) => ({ value: t.id, label: t.label }))} />
        )}
        <Segmented<'ready' | 'own'> size="sm" aria-label="Which script" value={prefs.useOwn ? 'own' : 'ready'} onChange={(v) => set('useOwn', v === 'own')}
          options={[{ value: 'ready', label: 'Ready-made' }, { value: 'own', label: 'My own' }]} />
        <span className="mp-avs-script__time" title="Reading time at this speed">≈ {formatSeconds(total)}</span>
        <span className="mp-avs-script__spacer" />
        {prefs.scroll && (
          <>
            <IconButton size="sm" variant="ghost" label={playing ? 'Pause scrolling' : 'Scroll'} onClick={() => setPlaying((p) => !p)} disabled={paragraphs.length === 0}>{playing ? <Pause size={14} /> : <Play size={14} />}</IconButton>
            <IconButton size="sm" variant="ghost" label="Back to the top" onClick={() => setElapsed(0)}><RotateCcw size={14} /></IconButton>
          </>
        )}
        {canFull && <IconButton size="sm" variant="ghost" label={full ? 'Leave full screen' : 'Full screen'} onClick={toggleFull}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</IconButton>}
      </div>

      {prefs.useOwn && !full && (
        <Textarea rows={4} aria-label="Your script" value={prefs.own} maxLength={20_000} onChange={(e) => set('own', e.target.value)}
          placeholder="Paste or write what you want to say. A blank line starts a new paragraph; [pause] is a breath; other [words] are cues, like [smile]." />
      )}

      <div className={`mp-avs-script__text mp-avs-script__text--${prefs.size}`} ref={box} data-scroll={prefs.scroll || undefined} aria-live="off">
        {paragraphs.length === 0
          ? <p className="mp-avs-script__empty">Your script is empty. Write it above, or switch to the ready-made one.</p>
          : paragraphs.map((tokens, i) => <ScriptParagraph key={i} tokens={tokens} />)}
      </div>
      {finished && <p className="mp-avs-script__note">End of the script: keep talking freely until the time is up, or stop.</p>}

      <details className="mp-avs-script__opts">
        <summary>Prompter settings</summary>
        <div className="mp-avs-script__optsrow">
          <Switch checked={prefs.scroll} onChange={(v) => set('scroll', v)} label="Scroll like a teleprompter" description="Starts with each take (or with the play button). Off: the script stays still." />
          <Slider label="Speed" min={PROMPTER_LIMITS.minWpm} max={PROMPTER_LIMITS.maxWpm} step={5} value={prefs.wpm} format={(v) => `${v} words/min`} onChange={(v) => set('wpm', v)} disabled={!prefs.scroll} />
          <Segmented<PrompterSize> size="sm" aria-label="Text size" value={prefs.size} onChange={(v) => set('size', v)} options={[{ value: 's', label: 'A' }, { value: 'm', label: 'A+' }, { value: 'l', label: 'A++' }]} />
          {!step && <Button size="sm" variant="ghost" onClick={() => { setElapsed(0); setPlaying(true); }} disabled={!prefs.scroll || paragraphs.length === 0}>Start from the top</Button>}
        </div>
      </details>
    </div>
  );
}

/**
 * Recording quality of life (UI-F07), shared by the web and the desktop: pick the microphone or camera, see the
 * local level check of a take, and go back to one of the last takes.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, Mic, Pause, Play } from 'lucide-react';
import { Select } from '../components/core';
import { useInputDevices, type InputKind } from './devices';
import type { Recording } from './recorder';
import type { TakeCheck } from './take-check';
import './recording.css';

/** The microphone or camera to record with. Hidden while the browser lists one device or none. */
export function DevicePicker({ kind, disabled, className }: { kind: InputKind; disabled?: boolean; className?: string }) {
  const { devices, selected, select } = useInputDevices(kind);
  if (devices.length < 2) return null;
  const label = kind === 'audioinput' ? 'Microphone' : 'Camera';
  const hasDefault = devices.some((d) => d.deviceId === 'default');
  const options = [...(hasDefault ? [] : [{ value: '', label: 'System default' }]), ...devices.map((d) => ({ value: d.deviceId === 'default' ? '' : d.deviceId, label: d.label }))];
  return (
    <label className={`mp-devpick${className ? ` ${className}` : ''}`} data-testid={`device-picker-${kind}`}>
      {kind === 'audioinput' ? <Mic size={13} aria-hidden /> : <Camera size={13} aria-hidden />}
      <span className="mp-sr-only">{label}</span>
      <Select size="sm" aria-label={label} value={selected ?? ''} disabled={disabled} onChange={(v) => select(v || null)} options={options} />
    </label>
  );
}

/** The local level check of a take: one line, only when something is off (or `showOk`). */
export function TakeCheckNote({ check, showOk = false }: { check: TakeCheck | undefined; showOk?: boolean }) {
  if (!check || check.verdict === 'unknown' || (check.verdict === 'ok' && !showOk)) return null;
  const ok = check.verdict === 'ok';
  return (
    <p className={`mp-takecheck mp-takecheck--${check.verdict}`} role={ok ? 'status' : 'alert'} data-testid="take-check" data-verdict={check.verdict}>
      {ok ? <CheckCircle2 size={14} aria-hidden /> : <AlertTriangle size={14} aria-hidden />}
      <span>{ok ? `Level is good (peak ${Math.round(check.peakDb)} dBFS).` : check.message}</span>
    </p>
  );
}

const VERDICT: Record<TakeCheck['verdict'], string> = { ok: 'Good level', quiet: 'Quiet', clipping: 'Clips', silent: 'Silent', unknown: '' };

/**
 * The last takes of this step (newest first): listen to each, and use an earlier one instead of the latest. Shown
 * once there are two or more.
 */
export function TakeList({ takes, current, onPick, disabled }: { takes: readonly Recording[]; current: Recording | null; onPick(take: Recording): void; disabled?: boolean }) {
  const urls = useMemo(() => (typeof URL !== 'undefined' && URL.createObjectURL ? takes.map((t) => URL.createObjectURL(t.blob)) : []), [takes]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<number | null>(null);
  useEffect(() => () => audio.current?.pause(), []);
  if (takes.length < 2) return null;
  const play = (i: number) => {
    audio.current?.pause();
    if (playing === i) {
      setPlaying(null);
      return;
    }
    const url = urls[i];
    if (!url || typeof Audio === 'undefined') return;
    const a = new Audio(url);
    audio.current = a;
    a.onended = () => setPlaying(null);
    void a.play().then(() => setPlaying(i), () => setPlaying(null));
  };
  return (
    <ol className="mp-takes" aria-label="Last takes" data-testid="take-list">
      {takes.map((t, i) => {
        const on = current?.blob === t.blob;
        const verdict = t.check ? VERDICT[t.check.verdict] : '';
        return (
          <li key={t.at ?? i} className={on ? 'is-on' : undefined}>
            <button type="button" className="mp-takes__play" aria-label={playing === i ? `Pause take ${takes.length - i}` : `Listen to take ${takes.length - i}`} onClick={() => play(i)}>
              {playing === i ? <Pause size={13} /> : <Play size={13} />}
            </button>
            <span className="mp-takes__name">Take {takes.length - i}{i === 0 ? ' (latest)' : ''}</span>
            <span className="mp-takes__len mp-num">{t.seconds.toFixed(1)} s</span>
            {verdict && <span className={`mp-takes__verdict is-${t.check?.verdict}`}>{verdict}</span>}
            {on ? <span className="mp-takes__used">In use</span> : <button type="button" className="mp-takes__use" disabled={disabled} onClick={() => onPick(t)}>Use this take</button>}
          </li>
        );
      })}
    </ol>
  );
}

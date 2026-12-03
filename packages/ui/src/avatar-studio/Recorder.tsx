import { useEffect, useRef, useState } from 'react';
import { Camera, Check, Circle, RotateCcw, Square, Upload } from 'lucide-react';
import { AVATAR_RECORDING_STEPS, type AvatarRecordingStep } from '@moonpie/shared';
import { Button, Callout, Meter, Switch } from '../components/core';
import { ScriptPrompter, usePrompterPrefs } from './ScriptPrompter';
import { formatSeconds } from './model';
import { startTake, type RecordedTake, type TakeHandle } from './take-recorder';
import { useInputDevices, withDevice } from '../studio/devices';
import { DevicePicker } from '../studio/RecordingKit';

/** The best container the browser can record: MP4 where it can (Safari, new Chrome), else WebM. */
export function recorderMime(): string {
  const candidates = ['video/mp4;codecs=avc1,mp4a', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  if (typeof MediaRecorder === 'undefined') return '';
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

export interface RecorderProps {
  /** Called with each finished take; resolves when it is uploaded. */
  onTake: (file: Blob, step: AvatarRecordingStep, filename: string) => Promise<void>;
  /** Steps already recorded well (shown as done). */
  done?: readonly string[];
  framing: 'head' | 'half_body';
  /** True while a take is recording or waits for "Use this take" (closing the recorder would lose it). */
  onBusyChange?: (busy: boolean) => void;
}

/**
 * "Record yourself": the guided steps (talk to the camera, talk with your hands, turn your head, expressions, listen
 * quietly), each with a timer and a framing guide. Takes are uploaded as they are made and checked by the server.
 */
export function Recorder({ onTake, done = [], framing, onBusyChange }: RecorderProps) {
  const [stepIndex, setStepIndex] = useState(0);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [take, setTake] = useState<RecordedTake | null>(null);
  const [uploading, setUploading] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const recorder = useRef<TakeHandle | null>(null);
  const takeRef = useRef<RecordedTake | null>(null);
  takeRef.current = take;
  const timer = useRef<number | null>(null);
  const step = AVATAR_RECORDING_STEPS[stepIndex] ?? AVATAR_RECORDING_STEPS[0];
  const [prompter, setPrompter] = usePrompterPrefs();
  const busy = recording || !!take;
  const busyRef = useRef(onBusyChange);
  busyRef.current = onBusyChange;
  useEffect(() => busyRef.current?.(busy), [busy]);

  useEffect(() => () => {
    stream?.getTracks().forEach((track) => track.stop());
    if (timer.current) window.clearInterval(timer.current);
  }, [stream]);
  // Leaving: drop a running recording without its late `onstop`, and free a take that was never used.
  useEffect(() => () => {
    recorder.current?.dispose();
    recorder.current = null;
    if (takeRef.current) URL.revokeObjectURL(takeRef.current.url);
    busyRef.current?.(false);
  }, []);

  useEffect(() => {
    if (video.current && stream) video.current.srcObject = stream;
  }, [stream, take]);

  // The camera and microphone picked in this browser (UI-F07); a new pick reopens the camera when no take is running.
  const cam = useInputDevices('videoinput');
  const mic = useInputDevices('audioinput');
  async function start(): Promise<void> {
    setError(null);
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: withDevice({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }, cam.selected),
        audio: withDevice({ echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, mic.selected),
      });
      setStream(media);
      // Labels appear once the permission is given.
      void cam.refresh();
      void mic.refresh();
    } catch (e) {
      setError(e instanceof Error ? `The camera or microphone could not be opened: ${e.message}` : 'The camera or microphone could not be opened');
    }
  }

  const picked = `${cam.selected ?? ''}|${mic.selected ?? ''}`;
  const lastPicked = useRef(picked);
  useEffect(() => {
    if (lastPicked.current === picked) return;
    lastPicked.current = picked;
    if (!stream || recording || take) return;
    stream.getTracks().forEach((track) => track.stop());
    setStream(null);
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked]);

  function ended(): void {
    recorder.current = null;
    setRecording(false);
    if (timer.current) window.clearInterval(timer.current);
    timer.current = null;
  }

  function record(): void {
    if (!stream) return;
    const mimeType = recorderMime();
    // The take keeps the step it was recorded for, and stops by itself a little after the step's length.
    recorder.current = startTake({
      stream, stepId: step.id, seconds: step.seconds, ...(mimeType ? { mimeType } : {}),
      onTake: (t) => { ended(); setTake(t); },
    });
    setRecording(true);
    setElapsed(0);
    const started = Date.now();
    timer.current = window.setInterval(() => setElapsed((Date.now() - started) / 1000), 250);
  }

  function stop(): void {
    recorder.current?.stop();
  }

  async function keep(): Promise<void> {
    if (!take) return;
    setUploading(true);
    try {
      const ext = take.blob.type.includes('mp4') ? 'mp4' : 'webm';
      await onTake(take.blob, take.stepId, `${take.stepId}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`);
      URL.revokeObjectURL(take.url);
      setTake(null);
      const at = AVATAR_RECORDING_STEPS.findIndex((s) => s.id === take.stepId);
      setStepIndex(Math.min(AVATAR_RECORDING_STEPS.length - 1, (at < 0 ? stepIndex : at) + 1));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="mp-avs-rec">
      <ol className="mp-avs-rec__steps">
        {AVATAR_RECORDING_STEPS.map((s, i) => (
          <li key={s.id}>
            <button
              type="button" className="mp-avs-rec__step" data-active={i === stepIndex || undefined} data-done={done.includes(s.id) || undefined}
              disabled={busy && i !== stepIndex} title={busy && i !== stepIndex ? 'Finish this take first: use it or record again' : undefined} onClick={() => !busy && setStepIndex(i)}
            >
              {done.includes(s.id) ? <Check size={14} aria-hidden /> : <span className="mp-avs-rec__num">{i + 1}</span>}
              <span>{s.label}</span>
              <small>{formatSeconds(s.seconds)}</small>
            </button>
          </li>
        ))}
      </ol>
      <div className="mp-avs-rec__body">
        <p className="mp-avs-rec__hint">{step.hint}</p>
        <Switch checked={prompter.show} onChange={(show) => setPrompter({ ...prompter, show })} label="Show a script to read"
          description="Optional: a ready-made script for this step (varied sounds, pauses and tones), or your own." />
        {prompter.show && <ScriptPrompter prefs={prompter} onPrefs={setPrompter} step={step.id} recording={recording} />}
        <div className={`mp-avs-rec__stage mp-avs-rec__stage--${framing}`}>
          {take ? (
            <video src={take.url} controls playsInline className="mp-avs-rec__video" />
          ) : stream ? (
            <>
              <video ref={video} autoPlay muted playsInline className="mp-avs-rec__video mp-avs-rec__video--mirror" />
              <div className="mp-avs-rec__guide" aria-hidden />
            </>
          ) : (
            <div className="mp-avs-rec__off">
              <Camera size={28} aria-hidden />
              <Button variant="primary" onClick={() => void start()}>Turn on the camera</Button>
              <small>Face a window or a lamp, camera at eye level, plain background, quiet room.</small>
            </div>
          )}
          {recording && <div className="mp-avs-rec__clock"><Circle size={10} fill="currentColor" aria-hidden /> {formatSeconds(elapsed)} / {formatSeconds(step.seconds)}</div>}
        </div>
        {!recording && !take && (
          <div className="mp-avs-rec__devices">
            <DevicePicker kind="videoinput" />
            <DevicePicker kind="audioinput" />
          </div>
        )}
        {recording && <Meter value={Math.min(1, elapsed / step.seconds)} label="Recording time" />}
        {error && <Callout tone="danger">{error}</Callout>}
        <div className="mp-avs-rec__actions">
          {stream && !take && !recording && <Button variant="primary" icon={<Circle size={14} />} onClick={record}>Record “{step.label}”</Button>}
          {recording && <Button variant="danger" icon={<Square size={14} />} onClick={stop}>Stop</Button>}
          {take && (
            <>
              <Button variant="primary" icon={<Upload size={14} />} loading={uploading} onClick={() => void keep()}>Use this take</Button>
              <Button variant="ghost" icon={<RotateCcw size={14} />} disabled={uploading} onClick={() => { URL.revokeObjectURL(take.url); setTake(null); }}>Record again</Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

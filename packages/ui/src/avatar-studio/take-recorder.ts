/**
 * One recording of the avatar recorder, without React: the take remembers the step it was recorded for (so choosing
 * another step afterwards cannot file it under the wrong one), stops on its own a little after the step's length
 * (a timer, not animation frames, so it also stops in a hidden tab), and `dispose` drops it without a late callback
 * on an unmounted component.
 */
import type { AvatarRecordingStep } from '@moonpie/shared';

export interface RecordedTake {
  blob: Blob;
  url: string;
  stepId: AvatarRecordingStep;
}

/** Seconds of slack after the step's length before the recording stops by itself. */
export const AUTO_STOP_SLACK_S = 3;

type RecorderLike = Pick<MediaRecorder, 'start' | 'stop' | 'state' | 'mimeType'> & {
  ondataavailable: ((event: BlobEvent) => void) | null;
  onstop: (() => void) | null;
};

export interface TakeRecorderOptions {
  stream: MediaStream;
  stepId: AvatarRecordingStep;
  /** The step's planned length: the recording stops at `seconds + AUTO_STOP_SLACK_S`. */
  seconds: number;
  mimeType?: string;
  /** The finished take (after Stop or the automatic stop). */
  onTake: (take: RecordedTake) => void;
  /** For tests: the MediaRecorder and the object-URL maker. */
  makeRecorder?: (stream: MediaStream, options: MediaRecorderOptions) => RecorderLike;
  makeUrl?: (blob: Blob) => string;
}

export interface TakeHandle {
  /** Stop recording; `onTake` follows with the take. */
  stop(): void;
  /** Throw the recording away: stop it if it runs, and never call `onTake`. */
  dispose(): void;
}

export function startTake(options: TakeRecorderOptions): TakeHandle {
  const make = options.makeRecorder ?? ((stream, o) => new MediaRecorder(stream, o) as RecorderLike);
  const makeUrl = options.makeUrl ?? ((blob) => URL.createObjectURL(blob));
  const stepId = options.stepId;
  const rec = make(options.stream, { ...(options.mimeType ? { mimeType: options.mimeType } : {}), videoBitsPerSecond: 12_000_000, audioBitsPerSecond: 192_000 });
  const chunks: Blob[] = [];
  let auto: ReturnType<typeof setTimeout> | null = null;
  const clear = (): void => {
    if (auto !== null) clearTimeout(auto);
    auto = null;
  };
  rec.ondataavailable = (event) => {
    if (event.data.size) chunks.push(event.data);
  };
  rec.onstop = () => {
    clear();
    const blob = new Blob(chunks, { type: rec.mimeType || 'video/webm' });
    options.onTake({ blob, url: makeUrl(blob), stepId });
  };
  const stop = (): void => {
    clear();
    if (rec.state !== 'inactive') rec.stop();
  };
  rec.start(1000);
  auto = setTimeout(stop, (Math.max(1, options.seconds) + AUTO_STOP_SLACK_S) * 1000);
  return {
    stop,
    dispose() {
      clear();
      rec.onstop = null;
      rec.ondataavailable = null;
      if (rec.state !== 'inactive') rec.stop();
    },
  };
}

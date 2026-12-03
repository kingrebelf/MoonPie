/**
 * When each sentence of an avatar turn plays, and which picture belongs to the sound playing right now.
 *
 * The server sends, per sentence: its description (`seg`), the whole sound, then the pictures one by one, often
 * slower or burstier than they play. This is the jitter buffer: a sentence starts only once its sound is here and
 * enough pictures have arrived that playback cannot catch up with the ones still coming; sentences are queued back
 * to back on the audio clock; the picture shown is always the newest one at or before the playing position.
 * Pure: time comes in through `tick(now)` (the AudioContext clock), so tests drive it with numbers.
 */
import type { SegMessage } from './tlv';

export const FPS = 25;

export interface TimelineOptions {
  /** How far ahead of `now` a sentence is scheduled, so the audio hardware gets it in time (seconds). */
  lead?: number;
  /** Pictures always wanted beyond the computed minimum before a sentence starts. */
  margin?: number;
  /** A sentence whose pictures never arrive still starts after this long with its sound alone (seconds). */
  maxWait?: number;
  /** How long before the current sentence ends the next one is scheduled (seconds). */
  lookahead?: number;
}

interface Seg {
  info: SegMessage;
  /** Seconds of sound; null until the `A` frame arrived. */
  audio: number | null;
  /** Which picture numbers have arrived. */
  have: boolean[];
  got: number;
  /** Audio-clock time the sentence starts at; null until scheduled. */
  at: number | null;
  length: number;
  /** When the sound arrived, for `maxWait`. */
  audioAt: number | null;
}

export interface TimelineTick {
  /** A sentence to start now: play its sound at `at`. */
  start: { seg: SegMessage; at: number } | null;
  /** The picture to show now (sentence id and picture number), or null to keep what is shown. */
  show: { seg: number; index: number } | null;
  /** The sentence being spoken, for captions and the expression. */
  speaking: SegMessage | null;
  /** True once the stream ended and everything received has played. */
  finished: boolean;
}

/** Pictures a sentence needs before it may start, given how fast they are being made. */
export function framesNeeded(frames: number, rate: number, margin = 3): number {
  const behind = Math.ceil(frames * Math.max(0, 1 - rate / FPS));
  return Math.min(frames, behind + margin);
}

export class TurnTimeline {
  private readonly segs: (Seg | undefined)[] = [];
  private next = 0;
  /** Sentences handed to the audio clock, oldest first; the head is the one playing. */
  private readonly queue: Seg[] = [];
  private end = 0;
  private ended = false;
  private shown: { seg: number; index: number } | null = null;
  private readonly lead: number;
  private readonly margin: number;
  private readonly maxWait: number;
  private readonly lookahead: number;

  constructor(options: TimelineOptions = {}) {
    this.lead = options.lead ?? 0.04;
    this.margin = options.margin ?? 3;
    this.maxWait = options.maxWait ?? 4;
    this.lookahead = options.lookahead ?? 0.2;
  }

  addSegment(info: SegMessage): void {
    this.segs[info.id] = { info, audio: null, have: [], got: 0, at: null, length: 0, audioAt: null };
  }

  /** The sound of a sentence arrived (`seconds` long). Unknown sentences are ignored. */
  addAudio(seg: number, seconds: number, now = 0): void {
    const s = this.segs[seg];
    if (!s) return;
    s.audio = seconds;
    s.audioAt = now;
  }

  /** A picture arrived (decoded or not: arrival is what the buffer counts). */
  addFrame(seg: number, index: number): void {
    const s = this.segs[seg];
    if (!s || s.have[index]) return;
    s.have[index] = true;
    s.got += 1;
  }

  /** The stream ended: nothing more will arrive. */
  finish(): void {
    this.ended = true;
  }

  /** Sentences known so far. */
  get count(): number {
    return this.segs.length;
  }

  /** Seconds of speech scheduled but not yet played at `now`. */
  buffered(now: number): number {
    return Math.max(0, this.end - now);
  }

  tick(now: number): TimelineTick {
    let start: TimelineTick['start'] = null;
    // The next sentence is handed to the audio clock a little before the current one ends, so there is no gap.
    if (this.end - now <= this.lookahead) {
      const seg = this.segs[this.next];
      if (seg && seg.audio !== null) {
        const need = framesNeeded(seg.info.frames, seg.info.rate, this.margin);
        // Once the stream has ended no more pictures can come: play what there is.
        const waitedOut = this.ended || (seg.audioAt !== null && now - seg.audioAt >= this.maxWait);
        if (seg.got >= need || waitedOut) {
          seg.at = Math.max(now + this.lead, this.end);
          seg.length = Math.max(seg.audio, seg.info.frames / FPS);
          this.end = seg.at + seg.length;
          this.queue.push(seg);
          this.next += 1;
          start = { seg: seg.info, at: seg.at };
        }
      } else if (this.ended && now >= this.end) {
        // A sentence announced without its sound (the stream was cut) is skipped.
        if (seg) {
          this.next += 1;
          return this.tick(now);
        }
        return { start: null, show: null, speaking: null, finished: true };
      }
    }
    while (this.queue.length > 1 && now >= (this.queue[1] as Seg).at!) this.queue.shift();
    const head = this.queue[0];
    const seg = head && head.at !== null && now >= head.at && now < head.at + head.length ? head : null;
    let show: TimelineTick['show'] = null;
    if (seg && seg.at !== null) {
      let i = Math.min(seg.info.frames - 1, Math.floor((now - seg.at) * FPS));
      while (i > 0 && !seg.have[i]) i -= 1;
      if (seg.have[i] && (this.shown?.seg !== seg.info.id || this.shown.index !== i)) {
        this.shown = { seg: seg.info.id, index: i };
        show = this.shown;
      }
    }
    return { start, show, speaking: seg ? seg.info : null, finished: false };
  }
}

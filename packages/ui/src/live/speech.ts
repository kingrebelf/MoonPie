import type { Pcm } from './voice';

/** Kokoro can leave nearly a second of padding across a join. Keep quiet consonants and all
 * internal pauses. The server's general-purpose -45 dB cut can clip a trailing 's' or 't'. */
export function trimSpeech(pcm: Pcm): Pcm {
  const { samples, rate } = pcm;
  const step = Math.max(1, Math.round(rate / 100));
  const quiet = (32768 * 10 ** (-56 / 20)) ** 2;
  let first = -1, last = 0;
  for (let i = 0; i < samples.length; i += step) {
    let energy = 0;
    const end = Math.min(samples.length, i + step);
    for (let s = i; s < end; s++) energy += samples[s]! ** 2;
    if (energy > (end - i) * quiet) {
      if (first < 0) first = i;
      last = end;
    }
  }
  if (first < 0) return pcm;
  return { samples: samples.subarray(Math.max(0, first - step*4), last + step*7), rate };
}

/** Spoken forms for the English Live voices. Keep captions, history and worker instructions verbatim. */
const UNITS: Record<string, string> = {
  fps: 'frames per second', hz: 'hertz', khz: 'kilohertz', mhz: 'megahertz', ghz: 'gigahertz',
  ms: 'milliseconds', mb: 'megabytes', gb: 'gigabytes', tb: 'terabytes', kb: 'kilobytes',
  mbps: 'megabits per second', gbps: 'gigabits per second', px: 'pixels',
};

export function spokenForm(text: string): string {
  return text
    .replace(/\bMoon[- ]?Pie\b/gi, 'Moon Pie')
    .replace(/\bQwen(?=\d)/gi, 'Kwen ')
    .replace(/\bQwen\b/gi, 'Kwen')
    .replace(/\bVRAM\b/g, 'vee ram')
    .replace(/\be\.g\.(?=\s|$)/gi, 'for example')
    .replace(/\bi\.e\.(?=\s|$)/gi, 'that is')
    .replace(/\b(\d+(?:\.\d+)?)\s*(FPS|fps|[kKMG]?Hz|hz|ms|[kKMGT]B|[MG]bps|px)\b/g, (_, n: string, unit: string) => {
      const name = UNITS[unit.toLowerCase()]!;
      return n + ' ' + (Number(n) === 1 ? name.replace(/s(?= |$)/, '') : name);
    })
    .replace(/\b(v?\d+(?:\.\d+){2,})\b/gi, (s) => s.replace(/^v/i, 'version ').replace(/\./g, ' point '))
    .replace(/\b(\d+)%/g, '$1 percent')
    .replace(/\s+[—–]\s+|—/g, ', ')
    .replace(/…|\.{3,}/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Edge padding already provides a short beat. Only add the balance of a sentence break. */
export function phraseGap(previous: string): number {
  return /[.!?…]["'”’)]?$/.test(previous.trim()) ? 0.095 : 0;
}

/** RMS and spectral balance in 10 ms hops, computed once from the actual audio being scheduled.
 * Looking just ahead gives the lips time to move into shape before the vowel becomes audible.
 */
export class SpeechTrack {
  private readonly levels: Float32Array;
  private readonly shapes: Uint8Array;
  constructor(samples: Int16Array, rate: number) {
    const hop = Math.max(1, Math.round(rate / 100));
    const n = Math.ceil(samples.length / hop);
    this.levels = new Float32Array(n);
    this.shapes = new Uint8Array(n);
    // Two one-pole filters at 700 Hz and 1800 Hz. Compare energy instead of summing logarithmic FFT bins
    // (that consistently favoured the widest band). Mix a little adjacent context for consonants.
    const low = 1 - Math.exp(-2 * Math.PI * 700 / rate);
    const mid = 1 - Math.exp(-2 * Math.PI * 1800 / rate);
    let bass = 0, body = 0, prev = 0;
    for (let i = 0; i < n; i++) {
      let sum = 0, dark = 0, bright = 0, total = 0;
      const end = Math.min((i + 1) * hop, samples.length);
      for (let j = i * hop; j < end; j++) {
        const x = samples[j]! / 32768;
        sum += x*x;
        const signal = x - 0.92 * prev;
        prev = x;
        bass += low * (signal - bass);
        body += mid * (signal - body);
        dark += bass*bass;
        bright += (signal-body)**2;
        total += signal*signal;
      }
      this.levels[i] = Math.min(1, Math.sqrt(sum / hop) * 6.5);
      this.shapes[i] = this.levels[i]! < 0.045 ? 0 : bright > 0.39 * total ? 2 : dark > 0.59 * total ? 3 : 1;
    }
  }

  level(seconds: number): number {
    const t = seconds * 100;
    const i = Math.floor(t);
    const x = this.levels[i] ?? 0;
    return x + ((this.levels[i+1] ?? 0) - x) * (t - i);
  }

  vowel(seconds: number): number {
    const i = Math.round(seconds * 100);
    const v = this.shapes[i] ?? 0;
    return v && (v === this.shapes[i-1] || v === this.shapes[i+1]) ? v : 0;
  }
}

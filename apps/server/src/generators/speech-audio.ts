/**
 * Plain PCM helpers for joining speech on the server (generators/speech-pro.ts): read a WAV, bring it to mono 16-bit
 * 24 kHz, trim silence at the ends, write a WAV header, and the ffmpeg arguments of each speech container (the same
 * encoders the voice worker uses, workers/voice/worker.py FORMATS / encoder_args).
 */

/** The rate the speech workers speak at, and the rate narration parts are joined at. */
export const SPEECH_RATE = 24000;
const OPUS_RATES = [8000, 12000, 16000, 24000, 48000];

export interface Pcm {
  rate: number;
  /** Mono 16-bit samples. */
  samples: Int16Array;
}

/**
 * Decode a WAV file (PCM 8/16/24/32-bit or 32-bit float, any channel count) to mono 16-bit samples. Returns null
 * when it is not a WAV this can read (the caller then asks ffmpeg). A data chunk that runs past the end of the file
 * (a header written before the length was known) is read to the end.
 */
export function decodeWav(bytes: Buffer): Pcm | null {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let format = 0;
  let channels = 0;
  let rate = 0;
  let bits = 0;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= bytes.length) {
      format = bytes.readUInt16LE(body);
      channels = bytes.readUInt16LE(body + 2);
      rate = bytes.readUInt32LE(body + 4);
      bits = bytes.readUInt16LE(body + 14);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (format === 0xfffe && size >= 26 && body + 26 <= bytes.length) format = bytes.readUInt16LE(body + 24);
    } else if (id === 'data') {
      if (!channels || !rate || (format !== 1 && format !== 3)) return null;
      const width = bits / 8;
      if (![1, 2, 3, 4].includes(width) || (format === 3 && width !== 4)) return null;
      const end = Math.min(bytes.length, size === 0 || size === 0xffffffff ? bytes.length : body + size);
      const frames = Math.floor((end - body) / (width * channels));
      const out = new Int16Array(frames);
      for (let frame = 0; frame < frames; frame += 1) {
        let sum = 0;
        for (let channel = 0; channel < channels; channel += 1) {
          const at = body + (frame * channels + channel) * width;
          let value: number;
          if (format === 3) value = bytes.readFloatLE(at) * 32767;
          else if (width === 1) value = (bytes.readUInt8(at) - 128) * 256;
          else if (width === 2) value = bytes.readInt16LE(at);
          else if (width === 3) value = bytes.readIntLE(at, 3) / 256;
          else value = bytes.readInt32LE(at) / 65536;
          sum += value;
        }
        out[frame] = clamp16(sum / channels);
      }
      return { rate, samples: out };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

const clamp16 = (value: number): number => Math.max(-32768, Math.min(32767, Math.round(value)));

/** Linear-interpolation resampling (speech at 16 to 48 kHz into 24 kHz: plenty for joining parts). */
export function resample(pcm: Pcm, rate: number): Pcm {
  if (pcm.rate === rate || pcm.samples.length === 0) return { rate, samples: pcm.samples };
  const length = Math.max(1, Math.round((pcm.samples.length * rate) / pcm.rate));
  const out = new Int16Array(length);
  const step = pcm.rate / rate;
  const last = pcm.samples.length - 1;
  for (let index = 0; index < length; index += 1) {
    const at = index * step;
    const left = Math.min(last, Math.floor(at));
    const right = Math.min(last, left + 1);
    const t = at - left;
    out[index] = clamp16((pcm.samples[left] as number) * (1 - t) + (pcm.samples[right] as number) * t);
  }
  return { rate, samples: out };
}

/**
 * Where the sound starts and ends: 10 ms frames whose RMS is over `thresholdDb` dBFS, with `keepMs` kept around
 * (the worker's trim_silence). All-silent audio keeps everything.
 */
export function soundBounds(samples: Int16Array, rate = SPEECH_RATE, thresholdDb = -45, keepMs = 60): { start: number; end: number } {
  const frame = Math.max(1, Math.floor(rate / 100));
  const frames = Math.floor(samples.length / frame);
  const limit = 10 ** (thresholdDb / 20) * 32768;
  let first = -1;
  let lastLoud = -1;
  for (let index = 0; index < frames; index += 1) {
    let sum = 0;
    for (let n = index * frame; n < (index + 1) * frame; n += 1) sum += (samples[n] as number) ** 2;
    if (Math.sqrt(sum / frame) > limit) {
      if (first < 0) first = index;
      lastLoud = index;
    }
  }
  if (first < 0) return { start: 0, end: samples.length };
  const keep = Math.floor((rate * keepMs) / 1000);
  return { start: Math.max(0, first * frame - keep), end: Math.min(samples.length, (lastLoud + 1) * frame + keep) };
}

/** A 44-byte header of a mono 16-bit WAV holding `dataBytes` of samples. */
export function wavHeader(dataBytes: number, rate = SPEECH_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** Samples as little-endian bytes. */
export function pcmBytes(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) out.writeInt16LE(samples[index] as number, index * 2);
  return out;
}

/** The rate a file of `format` is written at when `rate` is asked for (Opus carries only a few rates). */
export function outputRate(format: string, rate: number): number {
  return format === 'opus' && !OPUS_RATES.includes(rate) ? 48000 : rate;
}

export const SPEECH_MIME: Record<string, string> = { mp3: 'audio/mpeg', opus: 'audio/opus', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', pcm: 'audio/pcm' };

/**
 * ffmpeg arguments after an `-f s16le -ar 24000 -ac 1` input for `format` at `rate` (with loudness normalisation when
 * asked), writing to a file or a pipe. A pipe gets a stream-friendly container (WAV with unknown length, Ogg Opus,
 * ADTS AAC, MP3 frames, FLAC).
 */
export function encoderArgs(format: string, rate: number, options: { normalize?: boolean; lufs?: number } = {}): string[] {
  const codec: Record<string, string[]> = {
    mp3: ['-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3'],
    opus: ['-c:a', 'libopus', '-b:a', '48k', '-f', 'ogg'],
    aac: ['-c:a', 'aac', '-b:a', '64k', '-f', 'adts'],
    flac: ['-c:a', 'flac', '-f', 'flac'],
    wav: ['-c:a', 'pcm_s16le', '-f', 'wav'],
    pcm: ['-c:a', 'pcm_s16le', '-f', 's16le'],
  };
  const lufs = Math.max(-30, Math.min(-10, options.lufs ?? -16));
  const filters = options.normalize ? ['-af', `loudnorm=I=${lufs}:TP=-1.5:LRA=11`] : [];
  return [...filters, '-ar', String(outputRate(format, rate)), ...(codec[format] ?? codec.wav!)];
}

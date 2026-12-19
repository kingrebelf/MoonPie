import type { Vocal } from './protocol';
import type { Pcm } from './voice';

// One lazy bundle per character. Each entry contains one complete mono MP3.
// Decode locally so a breathing sound never visits a speech engine, even on fallback.
export const CLIPS = {
  chuckle: 'chuckle', haha: 'laugh', hehe: 'chuckle', sigh: 'sigh',
  groan: 'groan', scoff: 'scoff', hmm: 'hmm', gasp: 'gasp', tsk: 'tsk',
  phew: 'exhale', aww: 'aww', ooh: 'ooh', ugh: 'groan', yawn: 'groan',
} as const satisfies Record<Vocal, string>;

type Clip = (typeof CLIPS)[Vocal] | 'back';
type Bank = Record<Clip, string>;

export async function reactionBank(persona: string): Promise<Bank> {
  return (await import(`./sounds/${persona}.json`)).default as Bank;
}

export class Reactions {
  private readonly cache = new Map<string, Promise<Pcm | null>>();
  private lastSigh = '';

  load(ctx: AudioContext, persona: string, cue: Vocal | 'back'): Promise<Pcm | null> {
    let key: Clip = cue === 'back' ? 'back' : CLIPS[cue];
    if (cue === 'sigh') {
      if (this.lastSigh === persona) key = 'exhale';
      this.lastSigh = key === 'sigh' ? persona : '';
    }
    const id = persona + '/' + key;
    const cached = this.cache.get(id);
    if (cached) return cached;
    const load = this.decode(ctx, persona, key).catch(() => {
      this.cache.delete(id);
      return null;
    });
    this.cache.set(id, load);
    return load;
  }

  private async decode(ctx: AudioContext, persona: string, key: Clip): Promise<Pcm> {
    const bank = await reactionBank(persona);
    const bytes = Uint8Array.from(atob(bank[key]), (c) => c.charCodeAt(0));
    const decoded = await ctx.decodeAudioData(bytes.buffer);
    const samples = Int16Array.from(decoded.getChannelData(0), (s) => Math.round(Math.max(-1, Math.min(1, s)) * 32767));
    return { samples, rate: decoded.sampleRate };
  }
}

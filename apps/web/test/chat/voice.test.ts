import { describe, expect, it } from 'vitest';
import { SPEECH_MAX_CHARS, clock, joinDictation, speakableText, voiceAccess } from '../../src/pages/chat/lib/voice';

describe('chat voice: dictation and read aloud', () => {
  it('offers both only with the voice generator, and dictation only where the browser can record', () => {
    expect(voiceAccess(['image', 'voice'], true)).toEqual({ dictate: true, readAloud: true, reason: null });
    expect(voiceAccess(['voice'], false)).toMatchObject({ dictate: false, readAloud: true, reason: expect.stringMatching(/https/) });
    expect(voiceAccess(['image'], true)).toMatchObject({ dictate: false, readAloud: false, reason: expect.stringMatching(/voice/) });
  });

  it('puts dictated words after what is already typed, with one space', () => {
    expect(joinDictation('', '  hello there ')).toBe('hello there');
    expect(joinDictation('Write a poem', 'about the moon')).toBe('Write a poem about the moon');
    expect(joinDictation('Line one\n', 'line two')).toBe('Line one\nline two');
    expect(joinDictation('Keep me', '   ')).toBe('Keep me');
  });

  it('reads the words of an answer, not its Markdown', () => {
    const md = [
      '# Result',
      '',
      'Here is **bold** and *soft* text with `code` and a [link](https://example.com).',
      '',
      '```ts',
      'const secret = 1;',
      '```',
      '',
      '- first item',
      '- second item',
      '',
      '![a picture](x.png)',
    ].join('\n');
    const said = speakableText(md);
    expect(said).toContain('Result');
    expect(said).toContain('Here is bold and soft text with code and a link');
    expect(said).toContain('(code)');
    expect(said).toContain('first item');
    expect(said).not.toMatch(/[#*`]|https|const secret|x\.png/);
  });

  it('cuts long answers at a sentence end within the speech limit', () => {
    const long = Array.from({ length: 400 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const said = speakableText(long);
    expect(said.length).toBeLessThanOrEqual(SPEECH_MAX_CHARS);
    expect(said.endsWith('.')).toBe(true);
    expect(speakableText('word '.repeat(2000), 100).length).toBeLessThanOrEqual(100);
  });

  it('shows the recording time as m:ss', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(65_400)).toBe('1:05');
  });
});

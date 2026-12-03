import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MEDIA_TOOL_LABEL, MediaResultCard, MediaToolIcon, hasMediaToolIcon, singerOf, toolKind, type MediaFile, type MediaResultMeta } from '../src/media';

const song = (settings: Record<string, unknown>, tool: MediaResultMeta['tool'] = 'voice_swap'): MediaResultMeta => ({
  kind: 'music', tool, prompt: 'folk, sung by Grandad', settings, job_ids: ['mus_1'], elapsed_s: 4,
  files: [{ path: 'media/music/lullaby-grandad.wav', abs_path: '/w/media/music/lullaby-grandad.wav', mime: 'audio/wav', bytes: 9600, role: 'main' } as MediaFile],
});

describe('songs sung in a library voice', () => {
  it('the result card says who sings it', () => {
    const out = renderToStaticMarkup(<MediaResultCard meta={song({ singer_voice: 'v0000aaaa', singer_voice_name: 'Grandad' })} resolveUrl={(f) => f.abs_path} />);
    expect(out).toContain('data-testid="media-singer"');
    expect(out).toMatch(/Sung by (<!-- -->)?Grandad/);
    const plain = renderToStaticMarkup(<MediaResultCard meta={song({ engine: 'ace' }, 'generate_music')} resolveUrl={(f) => f.abs_path} />);
    expect(plain).not.toContain('media-singer');
  });

  it('reads the singer from the settings', () => {
    expect(singerOf(song({ singer_voice: 'v0000aaaa' }))).toBe('v0000aaaa');
    expect(singerOf(song({}))).toBeNull();
  });

  it('labels and draws the new tools', () => {
    expect(MEDIA_TOOL_LABEL.voice_swap).toBe('Sing in a voice');
    expect(MEDIA_TOOL_LABEL.list_voices).toBe('List voices');
    expect(toolKind('voice_swap')).toBe('music');
    expect(hasMediaToolIcon('voice_swap')).toBe(true);
    expect(hasMediaToolIcon('bash')).toBe(false);
    expect(renderToStaticMarkup(<MediaToolIcon name="voice_swap" />)).toContain('lucide-mic-vocal');
    expect(renderToStaticMarkup(<MediaToolIcon name="something_new" />)).toContain('lucide-sparkles');
  });
});

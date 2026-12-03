import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MediaProgressCard, MediaResultCard, mainFiles, pictureFor, progressFacts, quickActionPrompt, quickActionsFor, stageLabel,
  type MediaFile, type MediaProgressData, type MediaResultMeta,
} from '../src/media';

const html = (node: React.ReactElement): string => renderToStaticMarkup(node);
const file = (path: string, mime: string, role: MediaFile['role'] = 'main', extra: Partial<MediaFile> = {}): MediaFile => ({ path, abs_path: `/work/${path}`, mime, bytes: 123_456, role, ...extra });
const meta = (kind: MediaResultMeta['kind'], files: MediaFile[], extra: Partial<MediaResultMeta> = {}): MediaResultMeta => ({
  kind, tool: kind === '3d' ? 'image_to_3d' : kind === 'speech' ? 'generate_speech' : `generate_${kind}`, prompt: 'a moon pie on a plate', settings: {}, job_ids: ['j1'], files, elapsed_s: 12.4, ...extra,
});
const resolve = (f: MediaFile): string => `/files/${f.path}`;
const chipsOf = (markup: string): string[] => [...markup.matchAll(/data-action="([a-z_0-9]+)"/g)].map((m) => m[1] as string);
const noop = (): void => {};

describe('MediaResultCard', () => {
  it('images: a grid of the resolved pictures, the per-kind chips, open links', () => {
    const m = meta('image', [file('media/image/a.png', 'image/png', 'main', { width: 1024, height: 768, job_id: 'j1' }), file('media/image/b.png', 'image/png', 'main', { job_id: 'j2' })]);
    const out = html(<MediaResultCard meta={m} resolveUrl={resolve} onOpen={noop} onQuickAction={noop} />);
    expect(out).toContain('data-kind="image"');
    expect(out).toContain('src="/files/media/image/a.png"');
    expect(out).toContain('src="/files/media/image/b.png"');
    expect(out).toContain('2 images');
    expect(out).toContain('1024 × 768');
    expect(chipsOf(out)).toEqual(['variations', 'higher_quality', 'cut_out', 'make_3d']);
    expect(out).toContain('aria-label="Use as reference: a.png"');
    expect(out).toContain('aria-label="Make 3D: b.png"');
    expect(out).toContain('aria-label="Open a.png"');
    expect(out).not.toContain('Reveal');
  });

  it('prefers the thumbnail of the same job for the grid', () => {
    const m = meta('image', [file('media/image/a.png', 'image/png', 'main', { job_id: 'j1' }), file('media/image/a.thumb.jpg', 'image/jpeg', 'thumb', { job_id: 'j1' })]);
    const out = html(<MediaResultCard meta={m} resolveUrl={resolve} />);
    expect(out).toContain('src="/files/media/image/a.thumb.jpg"');
    expect(out.match(/<img /g)?.length).toBe(1);
  });

  it('no callbacks: no chips, no file links, no per-picture actions', () => {
    const out = html(<MediaResultCard meta={meta('image', [file('x.png', 'image/png')])} resolveUrl={resolve} />);
    expect(chipsOf(out)).toEqual([]);
    expect(out).not.toContain('mp-mres__files');
    expect(out).not.toContain('mp-mres__mini');
  });

  it('cutout: checkerboard and only "Make 3D"', () => {
    const out = html(<MediaResultCard meta={meta('cutout', [file('media/cutout/a.png', 'image/png')], { tool: 'remove_background' })} resolveUrl={resolve} onQuickAction={noop} onReveal={noop} />);
    expect(out).toContain('mp-media-checker');
    expect(chipsOf(out)).toEqual(['make_3d']);
    expect(out).toContain('Reveal');
  });

  it('3D: the poster with a button that loads the viewer (three is not loaded up front)', () => {
    const m = meta('3d', [file('media/3d/pie.glb', 'model/gltf-binary', 'glb', { job_id: 'j1' }), file('media/3d/pie.png', 'image/png', 'poster', { job_id: 'j1' })]);
    const out = html(<MediaResultCard meta={m} resolveUrl={resolve} onQuickAction={noop} />);
    expect(out).toContain('data-testid="media-load-3d"');
    expect(out).toContain('src="/files/media/3d/pie.png"');
    expect(out).not.toContain('mp-glb-canvas');
    expect(chipsOf(out)).toEqual(['variations', 'higher_quality']);
  });

  it('sound and speech: a waveform player per file', () => {
    const sound = html(<MediaResultCard meta={meta('sound', [file('media/sound/rain.wav', 'audio/wav', 'main', { duration: 5 })])} resolveUrl={resolve} onQuickAction={noop} />);
    expect(sound).toContain('mp-wave');
    expect(chipsOf(sound)).toEqual(['variations', 'higher_quality']);
    const speech = html(<MediaResultCard meta={meta('speech', [file('media/speech/hello.mp3', 'audio/mpeg')])} resolveUrl={resolve} onQuickAction={noop} />);
    expect(speech).toContain('data-kind="speech"');
    expect(chipsOf(speech)).toEqual(['variations']);
  });

  it('music: a waveform player per take and the licence of the engine', () => {
    const files = [file('media/music/hi.wav', 'audio/wav', 'main', { duration: 61 }), file('media/music/hi-2.wav', 'audio/wav', 'main', { duration: 58 })];
    const restricted = html(<MediaResultCard meta={{ ...meta('music', files), license: { engine: 'levo', name: 'Tencent', commercial_use: false, note: 'Personal, research and education use only.' } }} resolveUrl={resolve} onQuickAction={noop} />);
    expect(restricted).toContain('mp-wave');
    expect(restricted).toContain('2 songs');
    expect(restricted).toContain('data-commercial="no"');
    expect(restricted).toContain('Not for commercial use');
    expect(restricted).toContain('Personal, research and education use only.');
    expect(chipsOf(restricted)).toEqual(['variations']);
    const open = html(<MediaResultCard meta={{ ...meta('music', files.slice(0, 1)), license: { engine: 'ace', name: 'MIT', commercial_use: true, note: 'MIT licence.' } }} resolveUrl={resolve} />);
    expect(open).toContain('Commercial use OK');
    expect(html(<MediaResultCard meta={meta('sound', files.slice(0, 1))} resolveUrl={resolve} />)).not.toContain('media-license');
  });

  it('video: the poster first, the clip on demand, "Add sound" offered', () => {
    const m = meta('video', [file('media/video/clip.mp4', 'video/mp4', 'main', { width: 832, height: 480, job_id: 'j1' }), file('media/video/clip.jpg', 'image/jpeg', 'poster', { job_id: 'j1' })]);
    const out = html(<MediaResultCard meta={m} resolveUrl={resolve} onQuickAction={noop} />);
    expect(out).toContain('/files/media/video/clip.jpg');
    expect(out).not.toContain('src="/files/media/video/clip.mp4"');
    expect(out).toContain('data-testid="media-play-video"');
    expect(chipsOf(out)).toEqual(['variations', 'higher_quality', 'add_sound']);
  });

  it('an async resolver shows a loading state first', () => {
    const out = html(<MediaResultCard meta={meta('image', [file('x.png', 'image/png')])} resolveUrl={async (f) => `/late/${f.path}`} />);
    expect(out).not.toContain('<img');
    expect(out).toContain('aria-label="Loading"');
  });
});

describe('MediaProgressCard', () => {
  const data = (extra: Partial<MediaProgressData> = {}): MediaProgressData => ({ type: 'media_progress', tool: 'generate_video', job_id: 'job_42', stage: 'running', progress: 0.42, message: 'Generating frames', ...extra });

  it('stage, message, percentage, bar value and cancel', () => {
    const out = html(<MediaProgressCard data={data({ eta_s: 40, index: 1, count: 4 })} onCancel={noop} />);
    expect(out).toContain('Generate video');
    expect(out).toContain('Generating');
    expect(out).toContain('Generating frames');
    expect(out).toContain('42 %');
    expect(out).toContain('~40 s left');
    expect(out).toContain('2 of 4');
    expect(out).toContain('aria-valuenow="42"');
    expect(out).toContain('Cancel');
  });

  it('queued: place in the queue and an indeterminate bar', () => {
    const out = html(<MediaProgressCard data={data({ stage: 'queued', progress: 0, queue_position: 3, message: 'Waiting for a GPU' })} onCancel={noop} />);
    expect(out).toContain('#3 in queue');
    expect(out).toContain('is-indet');
    expect(out).not.toContain('aria-valuenow');
    expect(out).not.toContain(' %');
  });

  it('no cancel without a handler, nor once done; "Cancelling…" while sending', () => {
    expect(html(<MediaProgressCard data={data()} />)).not.toContain('mp-mprog__cancel');
    expect(html(<MediaProgressCard data={data({ stage: 'done', progress: 1 })} onCancel={noop} />)).not.toContain('mp-mprog__cancel');
    expect(html(<MediaProgressCard data={data()} onCancel={noop} cancelling />)).toContain('Cancelling…');
  });
});

describe('media helpers', () => {
  it('quick actions per kind', () => {
    expect(quickActionsFor('image')).toContain('cut_out');
    expect(quickActionsFor('sound')).not.toContain('make_3d');
    expect(quickActionsFor('video')).toContain('add_sound');
    expect(quickActionsFor('cutout')).toEqual(['make_3d']);
  });

  it('main files and their pictures', () => {
    const m = meta('3d', [file('a.glb', 'model/gltf-binary', 'glb', { job_id: 'a' }), file('a.png', 'image/png', 'poster', { job_id: 'a' }), file('b.png', 'image/png', 'poster', { job_id: 'b' })]);
    const [glb] = mainFiles(m);
    expect(glb?.path).toBe('a.glb');
    expect(pictureFor(m, glb as MediaFile)?.path).toBe('a.png');
  });

  it('follow-up prompts name the file', () => {
    const m = meta('image', [file('media/image/x.png', 'image/png')]);
    expect(quickActionPrompt('make_3d', m)).toBe('Turn media/image/x.png into a 3D model.');
    expect(quickActionPrompt('variations', m)).toMatch(/^Make 3 variations of media\/image\/x\.png \("a moon pie on a plate"\)/);
    expect(quickActionPrompt('cut_out', m, undefined, 'image job img_1')).toBe('Remove the background of image job img_1.');
  });

  it('progress words', () => {
    expect(stageLabel('loading')).toBe('Loading the model');
    expect(stageLabel('warming')).toBe('Warming');
    expect(progressFacts({ type: 'media_progress', tool: 'generate_image', stage: 'submitting', message: '' })).toEqual([]);
  });
});

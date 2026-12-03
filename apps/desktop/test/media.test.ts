import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';
import type { CapabilitiesResponse, CapabilityEntry } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { MEDIA_RESULT_TOOLS, RelPathSchema, deniedKinds, mediaCardFor, mediaChips, mediaMetaOf, mediaProgressOf, studioTabs, waitText } from '../src/shared/media';
import { applyEvents, emptyTranscript, settleTranscript, type ToolItem, type Transcript } from '../src/shared/transcript';

let seq = 0;
function ev(payload: Record<string, unknown>): HarnessEvent {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq, agentId: 'root', rootAgentId: 'root', ...payload } as unknown as HarnessEvent;
}
const toolOf = (t: Transcript, id: string) => t.items.find((i) => i.kind === 'tool' && i.id === id) as ToolItem;

const media = {
  kind: 'image',
  tool: 'generate_image',
  prompt: 'a moon pie',
  settings: { width: 1024, height: 1024 },
  job_ids: ['img_1'],
  files: [{ path: 'media/image/moon-pie.png', abs_path: '/w/media/image/moon-pie.png', mime: 'image/png', bytes: 2048, role: 'main', width: 1024, height: 1024, job_id: 'img_1' }],
};
const progress = { type: 'media_progress', tool: 'generate_image', job_id: 'img_1', stage: 'queued', queue_position: 2, message: 'Waiting for the image model, 2nd in line' };

function entry(kind: CapabilityEntry['kind'], patch: Partial<CapabilityEntry> = {}): CapabilityEntry {
  const scope = { image: 'images', cutout: 'images', upscale: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', voice: 'voice', avatar: 'avatar', render: 'render', decisions: 'decisions' }[kind];
  return { kind, title: `${kind} model`, scope, allowed: true, model: kind, state: 'ready', wait_s: 0, detail: 'Ready.', gpus: 1, run_s: 5, job_schema: {}, defaults: {}, limits: {}, ...patch };
}
const caps = (generators: CapabilityEntry[]): CapabilitiesResponse => ({ object: 'capabilities', scopes: [], generators, version: 't' });

describe('transcript reducer: media tools', () => {
  it('keeps the latest progress data of a media tool, then its meta.media', () => {
    let t = applyEvents(emptyTranscript(), [
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'generate_image', args: { prompt: 'a moon pie' }, summary: 'Generate image', risk: 'network' }),
      ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'info', chunk: 'Submitting\n', data: { ...progress, stage: 'submitting', message: 'Submitting' } }),
      ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'info', chunk: 'Queued\n', data: progress }),
      ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'info', chunk: 'plain text only\n' }),
    ]);
    let tool = toolOf(t, 'c1');
    expect(tool.mediaProgress).toEqual(progress);
    expect(tool.live).toBe('Submitting\nQueued\nplain text only\n');
    expect(mediaCardFor(tool)).toEqual({ kind: 'progress', data: progress });

    t = applyEvents(t, [ev({ type: 'tool_call_finished', toolCallId: 'c1', name: 'generate_image', ok: true, output: 'Saved media/image/moon-pie.png', imageCount: 0, durationMs: 4000, outcome: 'ok', meta: { media } })]);
    tool = toolOf(t, 'c1');
    expect(tool.state).toBe('ok');
    const card = mediaCardFor(tool);
    expect(card?.kind).toBe('result');
    expect(card && card.kind === 'result' ? card.meta.files[0]!.path : '').toBe('media/image/moon-pie.png');
  });

  it('ignores progress data that is not media progress and progress for unknown calls', () => {
    const t = applyEvents(emptyTranscript(), [
      ev({ type: 'tool_call_started', toolCallId: 'b', name: 'bash', args: { command: 'ls' }, summary: 'ls', risk: 'exec' }),
      ev({ type: 'tool_call_progress', toolCallId: 'b', stream: 'stdout', chunk: 'a\n', data: { type: 'other' } }),
      ev({ type: 'tool_call_progress', toolCallId: 'nope', stream: 'info', chunk: 'x', data: progress }),
    ]);
    expect(toolOf(t, 'b').mediaProgress).toBeUndefined();
    expect(t.items).toHaveLength(1);
  });

  it('an interrupted media tool without a result falls back to the ordinary card', () => {
    const t = settleTranscript(
      applyEvents(emptyTranscript(), [
        ev({ type: 'status_changed', status: 'running_tools', previous: 'thinking' }),
        ev({ type: 'tool_call_started', toolCallId: 'c', name: 'generate_video', args: {}, summary: '', risk: 'network' }),
        ev({ type: 'tool_call_progress', toolCallId: 'c', stream: 'info', chunk: '', data: { ...progress, tool: 'generate_video' } }),
      ]),
    );
    expect(toolOf(t, 'c').state).toBe('interrupted');
    expect(mediaCardFor(toolOf(t, 'c'))).toBeNull();
  });
});

describe('media card selection', () => {
  const base = { name: 'generate_image', state: 'running', meta: null } as const;
  it('a running media tool shows a progress card, with a default before the first progress', () => {
    const c = mediaCardFor(base);
    expect(c?.kind).toBe('progress');
    expect(c && c.kind === 'progress' ? c.data.stage : '').toBe('submitting');
  });
  it('a finished media tool with meta.media shows the result, whatever the tool', () => {
    expect(mediaCardFor({ name: 'mcp__x__make', state: 'ok', meta: { media } })?.kind).toBe('result');
  });
  it('keeps the ordinary card for approvals, failures, other tools and the capability listing', () => {
    expect(mediaCardFor({ ...base, permission: { decision: null } })).toBeNull();
    expect(mediaCardFor({ ...base, state: 'pending' })).toBeNull();
    expect(mediaCardFor({ ...base, state: 'error', meta: { error: 'x' } })).toBeNull();
    expect(mediaCardFor({ name: 'bash', state: 'running', meta: null })).toBeNull();
    expect(mediaCardFor({ name: 'list_media_capabilities', state: 'running', meta: null })).toBeNull();
    expect(MEDIA_RESULT_TOOLS.has('list_media_capabilities')).toBe(false);
    expect(MEDIA_RESULT_TOOLS.has('image_to_3d')).toBe(true);
    // The voice listing is an ordinary card; a song sung in a library voice is a media card.
    expect(mediaCardFor({ name: 'list_voices', state: 'running', meta: null })).toBeNull();
    expect(MEDIA_RESULT_TOOLS.has('list_voices')).toBe(false);
    expect(MEDIA_RESULT_TOOLS.has('voice_swap')).toBe(true);
  });
  it('validates meta.media and progress data', () => {
    expect(mediaMetaOf({ media: { kind: 'image' } })).toBeNull();
    expect(mediaMetaOf(null)).toBeNull();
    expect(mediaMetaOf({ media })).toBe(media);
    expect(mediaProgressOf({ type: 'media_progress' })).toBeNull();
    expect(mediaProgressOf(progress)).toBe(progress);
  });
});

describe('composer chip row', () => {
  it('folds cutout into Image, keeps a fixed order and leaves out what the key may not use', () => {
    const chips = mediaChips(
      caps([
        entry('voice'),
        entry('cutout'),
        entry('sound', { state: 'failed', detail: 'out of memory' }),
        entry('3d', { state: 'cold', wait_s: 240, title: 'TRELLIS.2' }),
        entry('image'),
        entry('video', { allowed: false }),
        entry('avatar'),
      ]),
    );
    expect(chips.map((c) => c.label)).toEqual(['Image', '3D', 'Sound', 'Voice']);
    expect(chips.find((c) => c.kind === '3d')).toMatchObject({ tone: 'cold', tooltip: 'TRELLIS.2: loads on first use, ~4 min' });
    expect(chips.find((c) => c.kind === 'sound')).toMatchObject({ tone: 'failed' });
    expect(chips.find((c) => c.kind === 'image')).toMatchObject({ tone: 'ready' });
  });
  it('a cutout alone still shows Image; nothing at all hides the row', () => {
    expect(mediaChips(caps([entry('cutout', { state: 'loading', wait_s: 30 })])).map((c) => [c.label, c.tone])).toEqual([['Image', 'cold']]);
    expect(mediaChips(caps([]))).toEqual([]);
    expect(mediaChips(null)).toEqual([]);
  });
  it('formats waits', () => {
    expect(waitText(0)).toBe('');
    expect(waitText(42)).toBe('~40 s');
    expect(waitText(95)).toBe('~2 min');
  });
});

describe('studio tabs', () => {
  it('lists a tab per installed and allowed kind; the rest are explained', () => {
    const c = caps([entry('image'), entry('cutout'), entry('3d'), entry('sound'), entry('voice', { allowed: false }), entry('avatar', { allowed: false })]);
    expect(studioTabs(c)).toEqual(['images', '3d', 'sound']);
    expect(deniedKinds(c).map((d) => [d.tab, d.scope])).toEqual([
      ['voice', 'voice'],
      ['avatar', 'avatar'],
    ]);
    expect(studioTabs(null)).toEqual([]);
  });
});

describe('IPC contract', () => {
  it('has the media and studio channels', () => {
    for (const ch of ['media.capabilities', 'media.readFile', 'media.open', 'media.cancelJob', 'studio.create', 'studio.jobs', 'studio.file', 'studio.download', 'studio.sendToSession', 'studio.speech', 'studio.voices', 'studio.avatar', 'studio.favorite', 'studio.derive']) expect(isChannel(ch), ch).toBe(true);
  });
  it('only takes workspace-relative paths for media files', () => {
    for (const ok of ['media/image/a.png', 'media/3d/m.glb', 'a.wav']) expect(RelPathSchema.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['/etc/passwd', '../x.png', 'media/../../x', 'C:/x.png', 'media\\x.png', 'media//x.png', '']) expect(RelPathSchema.safeParse(bad).success, bad).toBe(false);
    expect(api['media.readFile'].schema.safeParse({ path: 'media/x.png', sessionId: 's1' }).success).toBe(true);
    expect(api['studio.create'].schema.safeParse({ kind: 'avatar', body: {} }).success).toBe(false);
    expect(api['studio.file'].schema.safeParse({ jobId: '../x', which: 'result' }).success).toBe(false);
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { MediaProgressData as SharedProgress, MediaResultMeta as SharedMeta } from '@moonpie/shared';
import type { MediaProgressData as UiProgress, MediaResultMeta as UiMeta } from '@moonpie/ui/media';
import type { AgentHarnessEvent, AgentStreamEvent } from '../../src/api';
import { applyEvents, emptyTranscript, seedTranscript, type ToolItem, type Transcript } from '../../src/pages/agents/lib/reduce';
import { mediaProgressOf, mediaResultOf } from '../../src/pages/agents/lib/media';
import { SessionMediaProvider, ToolMedia, followUpText } from '../../src/pages/agents/MediaParts';

let seq = 0;
function agent(type: string, fields: Record<string, unknown> = {}): AgentStreamEvent {
  const n = ++seq;
  const event = { type, id: `evt_${n}`, seq: n, ts: 1_795_000_000_000 + n, agentId: 'agt_root', rootAgentId: 'agt_root', sessionId: 'ses_x', ...fields } as AgentHarnessEvent;
  return { kind: 'agent', seq: n, time: event.ts, session_id: 'ses_x', event };
}
const tool = (t: Transcript): ToolItem => t.items.find((i): i is ToolItem => i.kind === 'tool') as ToolItem;

const progress = (extra: Partial<SharedProgress> = {}): SharedProgress => ({ type: 'media_progress', tool: 'generate_image', job_id: 'img_1', stage: 'running', progress: 0.5, message: 'Generating, 50 %', ...extra });
const media: SharedMeta = {
  kind: 'image', tool: 'generate_image', prompt: 'a moon pie', settings: { width: 1024, height: 1024, steps: 4 }, job_ids: ['img_1'], elapsed_s: 9.2,
  files: [{ path: 'media/image/moon-pie.png', abs_path: '/work/media/image/moon-pie.png', mime: 'image/png', bytes: 812_345, role: 'main', width: 1024, height: 1024, job_id: 'img_1' }],
};

describe('media tools in the session reducer', () => {
  test('progress keeps the latest data (not a log), the result lands on finish', () => {
    const started = agent('tool_call_started', { toolCallId: 'call_1', name: 'generate_image', args: { prompt: 'a moon pie' } });
    const p1 = agent('tool_call_progress', { toolCallId: 'call_1', chunk: 'Queued, #2', data: progress({ stage: 'queued', progress: 0, queue_position: 2, message: 'Queued, #2' }) });
    const p2 = agent('tool_call_progress', { toolCallId: 'call_1', chunk: 'Generating, 50 %', data: progress() });
    let t = applyEvents(emptyTranscript(), [started, p1, p2]);
    expect(tool(t).status).toBe('running');
    expect(tool(t).mediaProgress).toEqual(progress());
    expect(tool(t).live).toBe('Generating, 50 %');
    const done = agent('tool_call_finished', { toolCallId: 'call_1', name: 'generate_image', ok: true, outcome: 'ok', output: 'Saved media/image/moon-pie.png', durationMs: 9200, meta: { media } });
    t = applyEvents(t, [done]);
    expect(tool(t).status).toBe('ok');
    expect(tool(t).media).toEqual(media);
    expect(tool(t).mediaProgress).toBeNull();
  });

  test('an older server: chunk only, no data', () => {
    const t = applyEvents(emptyTranscript(), [
      agent('tool_call_started', { toolCallId: 'c', name: 'generate_sound', args: {} }),
      agent('tool_call_progress', { toolCallId: 'c', chunk: 'working… ' }),
      agent('tool_call_progress', { toolCallId: 'c', chunk: 'still working' }),
    ]);
    expect(tool(t).mediaProgress ?? null).toBeNull();
    expect(tool(t).live).toBe('working… still working');
  });

  test('a stored copy in the transcript is read back', () => {
    const t = seedTranscript({
      session: { last_seq: 5 } as never,
      todos: [],
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'generate_image', arguments: '{"prompt":"x"}' } }], meta: { id: 'm1' } },
        { role: 'tool', tool_call_id: 'call_9', name: 'generate_image', content: 'ok', meta: { id: 'm2', outcome: 'ok', media } },
      ],
    } as never);
    expect(tool(t).media).toEqual(media);
  });

  test('defensive parsing', () => {
    expect(mediaResultOf({ kind: 'nope', files: [] })).toBeNull();
    expect(mediaResultOf({ kind: 'image' })).toBeNull();
    expect(mediaResultOf({ kind: 'sound', files: [{ path: '/media/sound/a.wav', role: 'weird' }, { nope: 1 }] })).toMatchObject({ kind: 'sound', files: [{ path: 'media/sound/a.wav', role: 'main', mime: 'application/octet-stream' }], job_ids: [] });
    expect(mediaProgressOf({ type: 'other' })).toBeNull();
    expect(mediaProgressOf({ type: 'media_progress', tool: 'generate_video', stage: 'queued', queue_position: null })).toEqual({ type: 'media_progress', tool: 'generate_video', stage: 'queued', message: '', queue_position: null });
  });

  test('the shared contract types are accepted by the ui cards', () => {
    const asUi: UiMeta = media;
    const asUiProgress: UiProgress = progress();
    expect(asUi.kind).toBe('image');
    expect(asUiProgress.stage).toBe('running');
  });
});

describe('media cards in a tool card', () => {
  const render = (item: ToolItem, status: 'ok' | 'running', canControl = true): string =>
    renderToStaticMarkup(createElement(SessionMediaProvider, { projectId: 'prj_1', send: () => {}, interrupt: () => {}, interrupting: false, canControl, children: createElement(ToolMedia, { tool: item, status }) }));
  const base = (): ToolItem => tool(applyEvents(emptyTranscript(), [agent('tool_call_started', { toolCallId: 'k', name: 'generate_image', args: {} })]));

  test('result card with chips when the viewer controls the session, without when not', () => {
    const item = { ...base(), status: 'ok' as const, media };
    const mine = render(item, 'ok');
    expect(mine).toContain('data-testid="media-result"');
    expect(mine).toContain('data-action="make_3d"');
    expect(mine).toContain('Open');
    expect(mine).not.toContain('Reveal');
    expect(render(item, 'ok', false)).not.toContain('data-action=');
  });

  test('progress card with a stop button while running', () => {
    const out = render({ ...base(), mediaProgress: progress({ stage: 'queued', queue_position: 3, progress: 0 }) }, 'running');
    expect(out).toContain('data-testid="media-progress"');
    expect(out).toContain('#3 in queue');
    expect(out).toContain('Stop agent');
    expect(render({ ...base(), mediaProgress: progress() }, 'running', false)).not.toContain('Stop agent');
  });

  test('nothing for other tools', () => {
    expect(render(base(), 'running')).toBe('');
  });

  test('chips become follow-up messages', () => {
    expect(followUpText('make_3d', media)).toBe('Turn media/image/moon-pie.png into a 3D model.');
    expect(followUpText('variations', media)).toContain('Make 3 variations of media/image/moon-pie.png');
  });
});

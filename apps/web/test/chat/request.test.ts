import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '../../src/pages/chat/lib/model';
import {
  DEFAULT_SAMPLING, buildChatRequest, classifyFile, estimateTokens, inlineFile, normalizeSampling, samplingChanges, userText,
  type Sampling,
} from '../../src/pages/chat/lib/request';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const u = (content: string, extra: Partial<ChatMsg> = {}): ChatMsg => ({ id: `u${content}`, role: 'user', content, createdAt: 1, ...extra });
const a = (content: string, extra: Partial<ChatMsg> = {}): ChatMsg => ({ id: `a${content}`, role: 'assistant', content, createdAt: 2, ...extra });
const S = (over: Partial<Sampling> = {}): Sampling => ({ ...DEFAULT_SAMPLING, ...over });

describe('buildChatRequest', () => {
  it('resends the whole conversation in order', () => {
    const req = buildChatRequest({ model: 'qwen3.8-27b', vision: true, sampling: S(), messages: [u('one'), a('two'), u('three')] });
    expect(req.model).toBe('qwen3.8-27b');
    expect(req.stream).toBe(true);
    expect(req.messages).toEqual([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }]);
  });

  it('puts the system prompt first, trimmed, and leaves it out when blank', () => {
    const withSys = buildChatRequest({ model: 'm', vision: false, sampling: S({ systemPrompt: '  Be brief.  ' }), messages: [u('hi')] });
    expect(withSys.messages[0]).toEqual({ role: 'system', content: 'Be brief.' });
    expect(withSys.messages).toHaveLength(2);
    const none = buildChatRequest({ model: 'm', vision: false, sampling: S({ systemPrompt: '   ' }), messages: [u('hi')] });
    expect(none.messages.map((m) => m.role)).toEqual(['user']);
  });

  it('sends images as image_url content parts after one text part', () => {
    const m = u('What is this?', { attachments: [{ id: '1', kind: 'image', name: 'a.png', size: 1, dataUrl: PNG }, { id: '2', kind: 'image', name: 'b.png', size: 1, dataUrl: `${PNG}x` }] });
    const req = buildChatRequest({ model: 'm', vision: true, sampling: S(), messages: [m] });
    expect(req.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: PNG } }, { type: 'image_url', image_url: { url: `${PNG}x` } }],
    });
  });

  it('sends an image with no text as image parts only', () => {
    const req = buildChatRequest({ model: 'm', vision: true, sampling: S(), messages: [u('', { attachments: [{ id: '1', kind: 'image', name: 'a.png', size: 1, dataUrl: PNG }] })] });
    expect(req.messages[0]?.content).toEqual([{ type: 'image_url', image_url: { url: PNG } }]);
  });

  it('leaves images out for a model without vision and for images dropped from storage', () => {
    const img = { id: '1', kind: 'image' as const, name: 'a.png', size: 1, dataUrl: PNG };
    const noVision = buildChatRequest({ model: 'm', vision: false, sampling: S(), messages: [u('look', { attachments: [img] })] });
    expect(noVision.messages[0]).toEqual({ role: 'user', content: 'look' });
    const dropped = buildChatRequest({ model: 'm', vision: true, sampling: S(), messages: [u('look', { attachments: [{ id: '1', kind: 'image', name: 'a.png', size: 1, dropped: true }] })] });
    expect(dropped.messages[0]).toEqual({ role: 'user', content: 'look' });
    // a message that was only an image has nothing left to send
    const onlyImage = buildChatRequest({ model: 'm', vision: false, sampling: S(), messages: [u('', { attachments: [img] }), u('next')] });
    expect(onlyImage.messages).toEqual([{ role: 'user', content: 'next' }]);
  });

  it('inlines text files as "File: <name>" and a fenced block', () => {
    const m = u('Review', { attachments: [{ id: 't', kind: 'text', name: 'main.py', size: 9, text: 'print(1)\n' }] });
    expect(userText(m)).toBe('Review\n\nFile: main.py\n```\nprint(1)\n```');
    const req = buildChatRequest({ model: 'm', vision: true, sampling: S(), messages: [m] });
    expect(req.messages[0]).toEqual({ role: 'user', content: 'Review\n\nFile: main.py\n```\nprint(1)\n```' });
  });

  it('uses a longer fence when the file contains one, and says when the content is gone', () => {
    expect(inlineFile({ id: 't', kind: 'text', name: 'r.md', size: 1, text: '```js\nx\n```' })).toBe('File: r.md\n````\n```js\nx\n```\n````');
    expect(inlineFile({ id: 't', kind: 'text', name: 'r.md', size: 1, dropped: true })).toContain('no longer available');
    expect(inlineFile({ id: 'i', kind: 'image', name: 'x.png', size: 1 })).toBe('');
  });

  it('skips empty and failed assistant turns and never resends thinking or tool calls', () => {
    const req = buildChatRequest({
      model: 'm', vision: false, sampling: S(),
      messages: [u('q1'), a('', { error: 'boom' }), u('q2'), a('answer', { reasoning: 'secret plan', toolCalls: [{ id: 'c', name: 'web_search', arguments: '{}' }] })],
    });
    expect(req.messages).toEqual([{ role: 'user', content: 'q1' }, { role: 'user', content: 'q2' }, { role: 'assistant', content: 'answer' }]);
    expect(JSON.stringify(req)).not.toContain('secret plan');
  });

  it('maps the sampling settings', () => {
    const req = buildChatRequest({ model: 'm', vision: false, messages: [u('x')], sampling: S({ temperature: 0.8, topP: 0.9, topK: 40, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.5, frequencyPenalty: 0.25, maxTokens: 512, seed: 7 }) });
    expect(req).toMatchObject({ temperature: 0.8, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, presence_penalty: 0.5, frequency_penalty: 0.25, max_tokens: 512, seed: 7 });
  });

  it('turns thinking off with reasoning_effort none and sends nothing when it is on', () => {
    const on = buildChatRequest({ model: 'm', vision: false, messages: [u('x')], sampling: S({ thinking: true }) });
    expect('reasoning_effort' in on).toBe(false);
    const off = buildChatRequest({ model: 'm', vision: false, messages: [u('x')], sampling: S({ thinking: false }) });
    expect(off.reasoning_effort).toBe('none');
  });

  it('greedy (temperature 0) sends none of top-p, top-k and min-p', () => {
    const req = buildChatRequest({ model: 'm', vision: false, messages: [u('x')], sampling: S({ temperature: 0, minP: 0.1 }) });
    expect(req.temperature).toBe(0);
    expect('top_p' in req).toBe(false);
    expect('top_k' in req).toBe(false);
    expect('min_p' in req).toBe(false);
  });

  it('omits every sampler that is off, and never sends a field the server does not know', () => {
    const req = buildChatRequest({ model: 'm', vision: false, messages: [u('x')], sampling: S() });
    for (const field of ['max_tokens', 'seed', 'min_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty', 'moonpie_mcp', 'strata_mcp', 'thinking_budget_tokens']) expect(field in req, field).toBe(false);
    expect(Object.keys(req).sort()).toEqual(['messages', 'model', 'stream', 'temperature', 'top_k', 'top_p']);
  });

  it('keeps seed 0', () => {
    expect(buildChatRequest({ model: 'm', vision: false, messages: [u('x')], sampling: S({ seed: 0 }) }).seed).toBe(0);
  });
});

describe('sampling settings', () => {
  it('has the legacy defaults', () => {
    expect(DEFAULT_SAMPLING).toMatchObject({ thinking: true, temperature: 0.6, topP: 0.95, topK: 20, minP: 0, repeatPenalty: 1, presencePenalty: 0, frequencyPenalty: 0, maxTokens: null, seed: null, showThinking: true });
  });
  it('normalises junk to defaults and clamps ranges', () => {
    expect(normalizeSampling(null)).toEqual(DEFAULT_SAMPLING);
    expect(normalizeSampling('x')).toEqual(DEFAULT_SAMPLING);
    const n = normalizeSampling({ thinking: 7, temperature: 9, topP: 0, topK: 500, minP: 3, repeatPenalty: 0.2, maxTokens: '2048', seed: '', showThinking: 'yes', systemPrompt: 5 });
    expect(n).toEqual({ ...DEFAULT_SAMPLING, temperature: 1.5, topP: 0.05, topK: 100, minP: 0.5, repeatPenalty: 1, maxTokens: 2048, seed: null });
  });
  it('reads the effort word older versions stored as on or off', () => {
    expect(normalizeSampling({ thinking: 'none' }).thinking).toBe(false);
    expect(normalizeSampling({ thinking: 'high' }).thinking).toBe(true);
    expect(normalizeSampling({ thinking: false }).thinking).toBe(false);
    // settings saved before the tools switch was removed still load
    expect(normalizeSampling({ mcp: true, temperature: 0.7 })).toEqual({ ...DEFAULT_SAMPLING, temperature: 0.7 });
  });
  it('snaps to the slider steps', () => {
    expect(normalizeSampling({ temperature: 0.62 }).temperature).toBe(0.6);
    expect(normalizeSampling({ temperature: 0.03 }).temperature).toBe(0.05);
    expect(normalizeSampling({ temperature: 0 }).temperature).toBe(0);
    expect(normalizeSampling({ topK: 20.4 }).topK).toBe(20);
  });
  it('treats non-positive max tokens as unset and accepts seed 0', () => {
    expect(normalizeSampling({ maxTokens: 0 }).maxTokens).toBeNull();
    expect(normalizeSampling({ maxTokens: -5 }).maxTokens).toBeNull();
    expect(normalizeSampling({ seed: 0 }).seed).toBe(0);
    expect(normalizeSampling({ seed: 'abc' }).seed).toBeNull();
  });
  it('counts changed settings', () => {
    expect(samplingChanges(DEFAULT_SAMPLING)).toBe(0);
    expect(samplingChanges(S({ temperature: 0, systemPrompt: 'x' }))).toBe(2);
  });
});

describe('files and estimates', () => {
  it('classifies attachments by MIME type and extension', () => {
    expect(classifyFile('a.png', 'image/png')).toBe('image');
    expect(classifyFile('a.svg', 'image/svg+xml')).toBeNull();
    expect(classifyFile('notes.txt', 'text/plain')).toBe('text');
    expect(classifyFile('main.rs', '')).toBe('text');
    expect(classifyFile('data.json', 'application/json')).toBe('text');
    expect(classifyFile('Dockerfile', '')).toBe('text');
    expect(classifyFile('movie.mp4', 'video/mp4')).toBeNull();
    expect(classifyFile('archive.zip', 'application/zip')).toBeNull();
  });
  it('estimates tokens roughly', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('hi')).toBe(1);
    const n = estimateTokens('The quick brown fox jumps over the lazy dog.');
    expect(n).toBeGreaterThan(8);
    expect(n).toBeLessThan(16);
    expect(estimateTokens('日本語のテキスト')).toBe(8);
  });
});

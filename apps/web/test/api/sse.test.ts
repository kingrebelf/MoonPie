import { describe, expect, it } from 'vitest';
import { SseDecoder, parseSSE, queuePositionFromComment } from '../../src/api/sse';
import type { SseMessage } from '../../src/api/sse';

function decodeAll(chunks: string[]): SseMessage[] {
  const d = new SseDecoder();
  const out: SseMessage[] = [];
  for (const c of chunks) out.push(...d.push(c));
  out.push(...d.end());
  return out;
}

function streamOf(chunks: (string | Uint8Array)[], delayMs = 0): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const c = chunks[i++];
      if (c === undefined) return controller.close();
      controller.enqueue(typeof c === 'string' ? enc.encode(c) : c);
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<SseMessage[]> {
  const out: SseMessage[] = [];
  for await (const m of parseSSE(stream, signal)) out.push(m);
  return out;
}

const SAMPLE = ': queue 2\n\nevent: progress\nid: 7\ndata: {"a":1}\n\ndata: line one\ndata: line two\n\n: keep-alive\ndata: [DONE]\n\n';

describe('SseDecoder', () => {
  it('parses events, ids, comments and multi-line data', () => {
    const msgs = decodeAll([SAMPLE]);
    expect(msgs).toEqual([
      { event: 'comment', data: '', id: null, comment: 'queue 2' },
      { event: 'progress', data: '{"a":1}', id: '7', comment: null },
      { event: 'message', data: 'line one\nline two', id: '7', comment: null },
      { event: 'comment', data: '', id: '7', comment: 'keep-alive' },
      { event: 'message', data: '[DONE]', id: '7', comment: null },
    ]);
  });

  it('gives the same result for every chunk boundary', () => {
    const whole = decodeAll([SAMPLE]);
    for (let cut = 1; cut < SAMPLE.length; cut++) expect(decodeAll([SAMPLE.slice(0, cut), SAMPLE.slice(cut)])).toEqual(whole);
    expect(decodeAll(SAMPLE.split(''))).toEqual(whole);
  });

  it('handles CRLF and bare CR line endings, also split across chunks', () => {
    const crlf = SAMPLE.replace(/\n/g, '\r\n');
    const cr = SAMPLE.replace(/\n/g, '\r');
    const whole = decodeAll([SAMPLE]);
    expect(decodeAll([crlf])).toEqual(whole);
    expect(decodeAll([cr])).toEqual(whole);
    expect(decodeAll(crlf.split(''))).toEqual(whole);
    for (let cut = 1; cut < crlf.length; cut++) expect(decodeAll([crlf.slice(0, cut), crlf.slice(cut)])).toEqual(whole);
  });

  it('follows the field rules: one leading space stripped, no colon means empty value, unknown fields ignored', () => {
    expect(decodeAll(['data:  two spaces\n\n'])[0]?.data).toBe(' two spaces');
    expect(decodeAll(['data:nospace\n\n'])[0]?.data).toBe('nospace');
    expect(decodeAll(['data\n\n'])[0]?.data).toBe('');
    expect(decodeAll(['foo: bar\ndata: x\n\n'])).toHaveLength(1);
    expect(decodeAll(['event: only\n\n'])).toHaveLength(0);
    expect(decodeAll(['data: a\n\n\n\ndata: b\n\n']).map((m) => m.data)).toEqual(['a', 'b']);
  });

  it('strips a byte order mark and records retry', () => {
    const d = new SseDecoder();
    expect(d.push('﻿retry: 1500\ndata: x\n\n')[0]?.data).toBe('x');
    expect(d.retry).toBe(1500);
  });

  it('drops an event that was not terminated by a blank line, but keeps a trailing comment', () => {
    expect(decodeAll(['data: a\n\ndata: unfinished'])).toHaveLength(1);
    expect(decodeAll(['data: a\n\n: queue 1']).map((m) => m.comment)).toEqual([null, 'queue 1']);
  });
});

describe('parseSSE', () => {
  it('reads a byte stream, including a multi-byte character split across chunks', async () => {
    const bytes = new TextEncoder().encode('data: héllo ☾\n\n: queue 3\n\ndata: end\n\n');
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.slice(i, i + 3));
    const msgs = await collect(streamOf(chunks));
    expect(msgs.map((m) => m.comment ?? m.data)).toEqual(['héllo ☾', 'queue 3', 'end']);
  });

  it('stops and cancels the stream when the consumer breaks', async () => {
    let cancelled = false;
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new TextEncoder().encode(`data: ${n++}\n\n`));
      },
      cancel() {
        cancelled = true;
      },
    });
    const seen: string[] = [];
    for await (const m of parseSSE(stream)) {
      seen.push(m.data);
      if (seen.length === 3) break;
    }
    expect(seen).toEqual(['0', '1', '2']);
    expect(cancelled).toBe(true);
  });

  it('rejects with an AbortError when the signal aborts', async () => {
    const controller = new AbortController();
    const stream = streamOf(['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n', 'data: 4\n\n'], 20);
    const seen: string[] = [];
    const run = (async () => {
      for await (const m of parseSSE(stream, controller.signal)) {
        seen.push(m.data);
        if (seen.length === 1) controller.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toEqual(['1']);
  });
});

describe('queuePositionFromComment', () => {
  it('reads `queue N` and ignores everything else', () => {
    expect(queuePositionFromComment('queue 3')).toBe(3);
    expect(queuePositionFromComment('queue 0')).toBe(0);
    expect(queuePositionFromComment('keep-alive')).toBeNull();
    expect(queuePositionFromComment(null)).toBeNull();
  });
});

/**
 * NInfer refuses a request whose pictures together pass 32,768 vision tokens ("vision raw patches exceed processor
 * budget"). The gateway leaves the oldest pictures out so long agent runs with many screenshots keep going.
 */
import { describe, expect, it } from 'vitest';
import { fitPictureBudget, NINFER_PICTURE_TOKEN_BUDGET, NINFER_PICTURE_TOKEN_LIMIT, PICTURE_LEFT_OUT, pictureTokens } from '../../src/llm/picture-budget.js';

/** A PNG header that says `width` x `height` (enough for the size reader). */
function png(width: number, height: number): string {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head.toString('base64');
}

const screenshot = png(2560, 1440); // 80 x 45 blocks = 3,600 tokens
const chatImage = (data: string) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } });

/** An agent-run history: one tool call per screenshot, each picture in its own user message, as the harness sends it. */
function run(pictures: number): Record<string, unknown> {
  const messages: unknown[] = [{ role: 'system', content: 'You are an agent.' }, { role: 'user', content: 'Check the page.' }];
  for (let i = 0; i < pictures; i++) {
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'screenshot', arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `Screenshot ${i}` });
    messages.push({ role: 'user', content: [{ type: 'text', text: `[screenshot ${i}]` }, chatImage(screenshot)] });
  }
  return { model: 'qwen4', messages };
}

describe('picture budget for NInfer', () => {
  it('counts one token per 32x32 block, capped per picture', () => {
    expect(pictureTokens(screenshot)).toBe(3600);
    expect(pictureTokens(png(1000, 1000))).toBe(32 * 32);
    expect(pictureTokens(png(20000, 20000))).toBe(16_384);
    expect(pictureTokens('not a picture')).toBe(16_384);
  });

  it('leaves a request that fits alone, without copying it', () => {
    const body = run(7);
    const fitted = fitPictureBudget('chat', body);
    expect(fitted.dropped).toBe(0);
    expect(fitted.body).toBe(body);
  });

  it('leaves out the oldest pictures of a long run and keeps the newest under the limit', () => {
    const body = run(15); // 54,000 tokens: the run that stopped
    const before = JSON.stringify(body);
    const fitted = fitPictureBudget('chat', body);
    expect(JSON.stringify(body)).toBe(before); // the caller's body is untouched
    expect(fitted.dropped).toBeGreaterThan(0);
    const messages = fitted.body.messages as { role: string; content: unknown }[];
    const pictures = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as { type: string; text?: string }[];
    const kept = pictures.filter((p) => p.type === 'image_url');
    const leftOut = pictures.filter((p) => p.type === 'text' && p.text === PICTURE_LEFT_OUT);
    expect(kept.length + leftOut.length).toBe(15);
    expect(leftOut.length).toBe(fitted.dropped);
    expect(kept.length * 3600).toBeLessThanOrEqual(NINFER_PICTURE_TOKEN_BUDGET);
    expect(kept.length * 3600).toBeLessThan(NINFER_PICTURE_TOKEN_LIMIT);
    // The newest picture is the last part of the last message.
    const last = messages[messages.length - 1]!.content as { type: string }[];
    expect(last[1]!.type).toBe('image_url');
    // Oldest first: every left-out picture comes before every kept one.
    const order = pictures.filter((p) => p.type === 'image_url' || p.text === PICTURE_LEFT_OUT).map((p) => p.type);
    expect(order.lastIndexOf('text')).toBeLessThan(order.indexOf('image_url'));
  });

  it('keeps the same cut for a few turns so the prompt cache still works', () => {
    const cuts = [9, 10, 11, 12, 13].map((n) => fitPictureBudget('chat', run(n)).dropped);
    // Over budget from 8 pictures (28,800); half-budget steps mean the cut does not move on every new picture.
    expect(new Set(cuts).size).toBeLessThan(cuts.length);
    for (const n of [8, 9, 10, 11, 12, 13, 14, 15, 30, 60]) {
      const { dropped } = fitPictureBudget('chat', run(n));
      expect((n - dropped) * 3600).toBeLessThanOrEqual(NINFER_PICTURE_TOKEN_BUDGET);
      expect(n - dropped).toBeGreaterThanOrEqual(1);
    }
  });

  it('handles Anthropic and Responses pictures too', () => {
    const big = png(4096, 4096); // 16,384 tokens each
    const messages = {
      model: 'm',
      messages: [
        { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } }] }] },
      ],
    };
    const fitted = fitPictureBudget('messages', messages);
    expect(fitted.dropped).toBe(1);
    expect(JSON.stringify(fitted.body.messages)).toContain(PICTURE_LEFT_OUT);
    const responses = { model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${big}` }, { type: 'input_image', image_url: `data:image/png;base64,${big}` }] }] };
    expect(fitPictureBudget('responses', responses).dropped).toBe(1);
  });

  it('never touches kinds that carry no pictures', () => {
    const body = run(20);
    expect(fitPictureBudget('embeddings', body).body).toBe(body);
  });
});

import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';
import { REQUEST_LOG_MAX, applyEvents, emptyTranscript } from '../src/shared/transcript';
import { cacheReported, tokenMixSegments } from '../src/renderer/screens/sessions/UsageCharts';

let seq = 0;
function usageEv(prompt: number, cached: number, output: number, agentId = 'root'): HarnessEvent {
  const u = { promptTokens: prompt, completionTokens: output, cachedTokens: cached, totalTokens: prompt + output, requests: 1 };
  return { type: 'usage', last: u, total: u, totalWithSubagents: u, contextTokens: prompt + output, contextWindow: 65536, agentId, rootAgentId: 'root', seq: ++seq, ts: 1000 + seq } as unknown as HarnessEvent;
}

describe('usage request log', () => {
  it('keeps one entry per request of the agent, oldest first', () => {
    const t = applyEvents(emptyTranscript(), [usageEv(1000, 0, 50), usageEv(1800, 900, 70)]);
    expect(t.requestLog.map((r) => [r.prompt, r.cached, r.output])).toEqual([[1000, 0, 50], [1800, 900, 70]]);
  });

  it('drops the oldest requests past the cap', () => {
    const events = Array.from({ length: REQUEST_LOG_MAX + 5 }, (_, i) => usageEv(i, 0, 1));
    const t = applyEvents(emptyTranscript(), events);
    expect(t.requestLog).toHaveLength(REQUEST_LOG_MAX);
    expect(t.requestLog[0]?.prompt).toBe(5);
  });
});

describe('cached figure', () => {
  it('reads a zero after several requests as not reported (the server hides it)', () => {
    expect(cacheReported({ cachedTokens: 0, requests: 236 })).toBe(false);
    expect(cacheReported({ cachedTokens: 0, requests: 1 })).toBe(true);
    expect(cacheReported({ cachedTokens: 12, requests: 236 })).toBe(true);
  });

  it('splits input into new and cached only when cache figures are known', () => {
    const u = { promptTokens: 1000, cachedTokens: 600, completionTokens: 50, totalTokens: 1050, requests: 3 };
    expect(tokenMixSegments(u, true).map((s) => [s.id, s.value])).toEqual([['input', 400], ['cached', 600], ['output', 50]]);
    expect(tokenMixSegments({ ...u, cachedTokens: 0 }, false).map((s) => [s.id, s.value])).toEqual([['input', 1000], ['output', 50]]);
  });
});

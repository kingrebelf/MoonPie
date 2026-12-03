import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ContextBreakdown, ContextMeter, InfoSection, cleanInfoPanelPrefs, contextAriaLabel, contextLevel, contextView, formatContextShare, formatContextTokens, scaleParts,
} from '../src/context-meter';

describe('context meter maths', () => {
  it('scales estimated parts to the measured total exactly', () => {
    const parts = [{ key: 'messages' as const, tokens: 600 }, { key: 'system_prompt' as const, tokens: 300 }, { key: 'system_tools' as const, tokens: 100 }];
    const scaled = scaleParts(parts, 81_221);
    expect(scaled.reduce((n, p) => n + p.tokens, 0)).toBe(81_221);
    expect(scaled.map((p) => p.tokens)).toEqual([48_733, 24_366, 8122]);
    // No estimate at all: the total is messages.
    expect(scaleParts([{ key: 'skills' as const, tokens: 0 }], 500)).toEqual([{ key: 'skills', tokens: 0 }, { key: 'messages', tokens: 500, estimated: true }]);
  });

  it('turns warning at 80 % and danger at 95 % without compaction', () => {
    expect(contextLevel(0, 1000)).toBe('calm');
    expect(contextLevel(799, 1000)).toBe('calm');
    expect(contextLevel(800, 1000)).toBe('warning');
    expect(contextLevel(949, 1000)).toBe('warning');
    expect(contextLevel(950, 1000)).toBe('danger');
    expect(contextLevel(10, 0)).toBe('calm');
  });

  it('turns warning near the compaction point and danger at it', () => {
    // Window 32k, compaction at 75 % (24k): warning from 20.8k (10 % of the window below), danger from 24k.
    expect(contextLevel(20_000, 32_000, 24_000)).toBe('calm');
    expect(contextLevel(20_800, 32_000, 24_000)).toBe('warning');
    expect(contextLevel(24_000, 32_000, 24_000)).toBe('danger');
    // A late compaction point never pushes danger past 95 %.
    expect(contextLevel(960, 1000, 990)).toBe('danger');
  });

  it('draws parts, the autocompact buffer and free space that add up to the window', () => {
    const view = contextView({
      used: 302_800, limit: 1_000_000, compactAt: 967_000, measured: true,
      parts: [{ key: 'messages', tokens: 246_900 }, { key: 'system_tools', tokens: 30_100 }, { key: 'system_prompt', tokens: 9200 }, { key: 'skills', tokens: 7900 }, { key: 'mcp_tools', tokens: 6800 }, { key: 'memory', tokens: 102 }],
    });
    expect(view.fill).toBeCloseTo(0.3028);
    expect(view.level).toBe('calm');
    expect(view.rows.map((r) => r.key)).toEqual(['messages', 'system_tools', 'mcp_tools', 'system_prompt', 'skills', 'memory', 'buffer', 'free']);
    expect(view.rows.find((r) => r.key === 'buffer')!.tokens).toBe(33_000);
    expect(view.rows.find((r) => r.key === 'free')!.tokens).toBe(664_200);
    expect(view.rows.reduce((n, r) => n + r.tokens, 0)).toBe(1_000_000);
  });

  it('draws what the parts do not explain as messages, and never negative free space', () => {
    const view = contextView({ used: 900, limit: 800, measured: true, parts: [{ key: 'system_prompt', tokens: 100 }] });
    expect(view.rows.find((r) => r.key === 'messages')!.tokens).toBe(800);
    expect(view.rows.find((r) => r.key === 'free')!.tokens).toBe(0);
    expect(view.fill).toBe(1);
    expect(view.level).toBe('danger');
  });

  it('formats like Claude\'s panel', () => {
    expect(formatContextTokens(302_800)).toBe('302.8K');
    expect(formatContextTokens(1_000_000)).toBe('1M');
    expect(formatContextTokens(33_000)).toBe('33K');
    expect(formatContextTokens(102)).toBe('102');
    expect(formatContextShare(0.247)).toBe('25%');
    expect(formatContextShare(0.009)).toBe('0.9%');
    expect(formatContextShare(0)).toBe('0.0%');
  });
});

describe('context meter accessibility', () => {
  const view = contextView({ used: 27_900, limit: 32_768, compactAt: 24_576, measured: true, parts: [{ key: 'messages', tokens: 27_900 }] });

  it('names the meter with the numbers', () => {
    expect(contextAriaLabel(view)).toBe('Context: 85% used, 27.9K of 32.8K tokens; compacts at 24.6K');
    const out = renderToStaticMarkup(<ContextMeter view={view} />);
    expect(out).toContain('aria-label="Context: 85% used, 27.9K of 32.8K tokens; compacts at 24.6K"');
    expect(out).toContain('data-level="danger"');
    expect(out).toMatch(/^<button type="button"/);
  });

  it('gives the breakdown a table with a caption and the bar a text alternative', () => {
    const out = renderToStaticMarkup(<ContextBreakdown view={view} />);
    expect(out).toContain('<caption class="mp-sr-only">Context use by part</caption>');
    expect(out).toMatch(/role="img" aria-label="Context split: Messages 27.9K, Autocompact buffer 8.2K, Free space 0"/);
  });

  it('folds a section with a button that says whether it is open', () => {
    const open = renderToStaticMarkup(<InfoSection title="Context" open onToggle={() => {}}><p>x</p></InfoSection>);
    expect(open).toContain('aria-expanded="true"');
    const closed = renderToStaticMarkup(<InfoSection title="Context" open={false} onToggle={() => {}}><p>x</p></InfoSection>);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toMatch(/<div id="[^"]+" class="mp-info__secbody" hidden="">/);
  });

  it('keeps only valid remembered panel state', () => {
    expect(cleanInfoPanelPrefs({ chat: { open: false, collapsed: ['context', 3] }, 'Bad Key': { open: true }, agents: 'x' })).toEqual({ chat: { open: false, collapsed: ['context'] } });
    expect(cleanInfoPanelPrefs(null)).toEqual({});
  });
});

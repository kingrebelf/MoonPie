import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent/agent.js';
import { compactionPoint, estimateContextParts, scaleContextParts, type ContextPart } from '../src/agent/context.js';
import { LocalEnvironment } from '../src/env/local.js';
import { FakeLlmServer } from './helpers/fake-llm.js';
import { tmpDir, write } from './helpers/tmp.js';

const sum = (parts: readonly ContextPart[]): number => parts.reduce((n, p) => n + p.tokens, 0);

describe('context breakdown maths', () => {
  it('scales estimates to the measured total exactly, keeping proportions', () => {
    const parts: ContextPart[] = [
      { key: 'messages', tokens: 700 },
      { key: 'system_tools', tokens: 200 },
      { key: 'system_prompt', tokens: 100 },
    ];
    const scaled = scaleContextParts(parts, 2001);
    expect(sum(scaled)).toBe(2001);
    expect(scaled.map((p) => p.tokens)).toEqual([1401, 400, 200]);
    // Odd totals and many small parts still add up.
    const many = Array.from({ length: 7 }, (_, i) => ({ key: 'messages' as const, tokens: i + 1 }));
    expect(sum(scaleContextParts(many, 1000))).toBe(1000);
    expect(sum(scaleContextParts(many, 3))).toBe(3);
  });

  it('puts the whole total on messages when there is no estimate, and never goes negative', () => {
    expect(scaleContextParts([{ key: 'messages', tokens: 0 }, { key: 'skills', tokens: 0 }], 50)).toEqual([{ key: 'messages', tokens: 50 }, { key: 'skills', tokens: 0 }]);
    expect(sum(scaleContextParts([{ key: 'messages', tokens: -5 }, { key: 'skills', tokens: 10 }], 20))).toBe(20);
    expect(sum(scaleContextParts([{ key: 'messages', tokens: 10 }], -3))).toBe(0);
  });

  it('splits the system prompt into its sections and tools into built-in and MCP', () => {
    const memoryIndex = 'm'.repeat(350);
    const instructions = [{ content: 'i'.repeat(700) }];
    const skillsText = 's'.repeat(35);
    const systemPrompt = `${'p'.repeat(3500)}${memoryIndex}${instructions[0]!.content}${skillsText}`;
    const parts = estimateContextParts({ systemPrompt, memoryIndex, instructions, skillsText, tools: [{ tokens: 40, mcp: false }, { tokens: 60, mcp: true }, { tokens: 5, mcp: false }], messageTokens: 123 });
    const by = Object.fromEntries(parts.map((p) => [p.key, p.tokens]));
    expect(by).toEqual({ messages: 123, system_tools: 45, mcp_tools: 60, memory: 100, instructions: 200, skills: 10, system_prompt: 1000 });
  });

  it('puts the compaction point where the harness compacts', () => {
    expect(compactionPoint(32_768)).toBe(24_576);
    expect(compactionPoint(100_000, { threshold: 0.6 })).toBe(60_000);
    expect(compactionPoint(100_000, { enabled: false })).toBeNull();
  });
});

describe('Agent.contextReport', () => {
  let server: FakeLlmServer;
  let env: LocalEnvironment;
  beforeEach(async () => {
    server = await new FakeLlmServer().start();
  });
  afterEach(async () => {
    await server.close();
    await env.dispose();
  });

  it('estimates before the first request, then scales to the server count and adds what came after', async () => {
    const dir = await tmpDir('mp-ctx-');
    await write(dir, 'AGENTS.md', 'Always answer in French.\n'.repeat(20));
    env = new LocalEnvironment({ cwd: dir });
    const agent = new Agent({
      llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
      env, permissionMode: 'bypass', memory: false, skills: false, contextWindow: 40_000, compaction: { threshold: 0.5 }, autoTitle: false,
    });
    const before = await agent.contextReport();
    expect(before.measured).toBe(false);
    expect(before.window).toBe(40_000);
    expect(before.compactAt).toBe(20_000);
    expect(before.instructionFiles).toHaveLength(1);
    expect(before.instructionFiles[0]!.path).toMatch(/AGENTS\.md$/);
    expect(before.tools.some((t) => t.name === 'read' && !t.mcp)).toBe(true);
    expect(before.used).toBe(sum(before.parts));
    expect(before.parts.find((p) => p.key === 'system_tools')!.tokens).toBeGreaterThan(100);

    server.enqueue({ content: 'Bonjour.', usage: { prompt_tokens: 5000, completion_tokens: 20 } });
    await agent.run('Hello');
    const after = await agent.contextReport();
    expect(after.measured).toBe(true);
    expect(after.used).toBe(5020);
    expect(sum(after.parts)).toBe(5020);
    expect(after.parts.some((p) => p.key === 'since_update')).toBe(false);
  });
});

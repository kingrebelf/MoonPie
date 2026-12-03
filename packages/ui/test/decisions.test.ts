import { describe, expect, it } from 'vitest';
import { CLASSIC_EXAMPLES, DEMO_EXAMPLES, EXAMPLES, curlSnippet, fromRequest, newQuestion, noulCertainty, problems, pythonSnippet, toRequest } from '../src/decisions/model';

describe('decisions playground model', () => {
  it('round-trips every example through the builder unchanged', () => {
    expect(DEMO_EXAMPLES).toHaveLength(6);
    expect(CLASSIC_EXAMPLES).toHaveLength(6);
    expect(EXAMPLES).toHaveLength(12);
    expect(new Set(EXAMPLES.map((e) => e.id)).size).toBe(12);
    expect(DEMO_EXAMPLES.every((e) => e.demo)).toBe(true);
    expect(CLASSIC_EXAMPLES.some((e) => e.demo)).toBe(false);
    for (const ex of EXAMPLES) {
      const draft = fromRequest(ex.request);
      expect(problems(draft), ex.id).toEqual({});
      expect(toRequest(draft), ex.id).toEqual(ex.request);
    }
  });

  it('uses all three question types across the examples', () => {
    const types = new Set(EXAMPLES.flatMap((e) => Object.values(e.request.questions).map((q) => q.type)));
    expect([...types].sort()).toEqual(['choice', 'noul', 'score']);
  });

  it('names what blocks a run', () => {
    const q = { ...newQuestion('choice'), name: 'bad name' };
    const out = problems({ state: '', questions: [q] });
    expect(out['']).toMatch(/text to judge/);
    expect(out[q.id]).toMatch(/Name/);
    const dup = newQuestion('noul');
    expect(Object.values(problems({ state: 's', questions: [{ ...dup, instructions: 'x' }, { ...dup, id: 'other', instructions: 'y' }] }))).toContain(`Two questions are called "${dup.name}".`);
  });

  it('drops empty noul criteria and keeps null option descriptions', () => {
    const req = toRequest(fromRequest({ state: 's', questions: { a: { type: 'noul', instructions: 'q' }, b: { type: 'choice', instructions: 'q', criteria: { x: null, y: 'why' } } } }));
    expect(req.questions).toEqual({ a: { type: 'noul', instructions: 'q' }, b: { type: 'choice', instructions: 'q', criteria: { x: null, y: 'why' } } });
  });

  it('builds curl and typesafe-sdk snippets for the base URL', () => {
    const req = EXAMPLES.find((e) => e.id === 'npc')!.request;
    const curl = curlSnippet('https://ai.example.com/', req);
    expect(curl).toContain('curl -s https://ai.example.com/v1/decisions');
    expect(curl).toContain(`I'\\''ll burn`); // the single quote survives the shell
    const py = pythonSnippet('https://ai.example.com', req);
    expect(py).toContain('base_url="https://ai.example.com/v1/decisions"');
    expect(py).toContain('r.nouls["threat"].noul');
    expect(py).toContain('r.scores["anger"].score');
    expect(py).toContain('"criteria": ["calm", "irritated", "furious"]');
  });

  it('measures yes/no certainty on the confidence scale', () => {
    expect(noulCertainty(0.5)).toBeCloseTo(0, 5);
    expect(noulCertainty(0.9)).toBeCloseTo(0.531, 2);
    expect(noulCertainty(0.1)).toBeCloseTo(noulCertainty(0.9), 9);
  });
});

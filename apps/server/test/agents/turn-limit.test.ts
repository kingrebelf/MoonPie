import { describe, expect, it } from 'vitest';
import { effectiveMaxTurns } from '@moonpie/shared';

describe('effectiveMaxTurns', () => {
  it('has no limit by default', () => {
    expect(effectiveMaxTurns(undefined, { default_max_turns: 0, max_turns: 0 })).toBe(0);
    expect(effectiveMaxTurns(0, { default_max_turns: 0, max_turns: 0 })).toBe(0);
  });
  it("uses the session's own request, else the server default", () => {
    expect(effectiveMaxTurns(300, { default_max_turns: 0, max_turns: 0 })).toBe(300);
    expect(effectiveMaxTurns(null, { default_max_turns: 120, max_turns: 0 })).toBe(120);
  });
  it('lowers everything to the cap, and an unlimited request to the cap', () => {
    expect(effectiveMaxTurns(5000, { default_max_turns: 0, max_turns: 200 })).toBe(200);
    expect(effectiveMaxTurns(undefined, { default_max_turns: 5000, max_turns: 200 })).toBe(200);
    expect(effectiveMaxTurns(undefined, { default_max_turns: 0, max_turns: 200 })).toBe(200);
    expect(effectiveMaxTurns(50, { default_max_turns: 0, max_turns: 200 })).toBe(50);
  });
});

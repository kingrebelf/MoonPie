/** UI-F05: stepping through the Library's results from the details drawer. */
import { describe, expect, it } from 'vitest';
import { isPicture, positionLabel, stepIn } from '../../src/pages/library/browse';

const ids = ['a', 'b', 'c'];

describe('library browse', () => {
  it('moves to the neighbour in list order', () => {
    expect(stepIn(ids, 'b', 1, 3)).toEqual({ to: 'c' });
    expect(stepIn(ids, 'b', -1, 3)).toEqual({ to: 'a' });
  });
  it('stops at the ends without wrapping', () => {
    expect(stepIn(ids, 'a', -1, 3)).toEqual({ stay: true });
    expect(stepIn(ids, 'c', 1, 3)).toEqual({ stay: true });
  });
  it('asks for the next page at the last loaded result when the server has more', () => {
    expect(stepIn(ids, 'c', 1, 10)).toEqual({ more: true });
    expect(stepIn(ids, 'a', -1, 10)).toEqual({ stay: true });
  });
  it('stays when nothing is open or the open one is gone', () => {
    expect(stepIn(ids, null, 1, 3)).toEqual({ stay: true });
    expect(stepIn(ids, 'z', 1, 3)).toEqual({ stay: true });
  });
  it('labels the position against the server total', () => {
    expect(positionLabel(ids, 'b', 120)).toBe('2 of 120');
    expect(positionLabel(ids, 'z', 120)).toBeNull();
  });
  it('shows only finished pictures full screen', () => {
    expect(isPicture({ kind: 'image', state: 'succeeded' })).toBe(true);
    expect(isPicture({ kind: 'cutout', state: 'succeeded' })).toBe(true);
    expect(isPicture({ kind: 'image', state: 'failed' })).toBe(false);
    expect(isPicture({ kind: 'music', state: 'succeeded' })).toBe(false);
  });
});

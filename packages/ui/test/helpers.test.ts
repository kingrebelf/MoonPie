import { describe, expect, it } from 'vitest';
import { fuzzyScore } from '../src/components/data';
import { statusTone } from '../src/components/core';

describe('fuzzyScore', () => {
  it('treats an empty or blank query as a weak match for everything', () => {
    expect(fuzzyScore('', 'Monitor')).toBe(1);
    expect(fuzzyScore('   ', 'Monitor')).toBe(1);
  });

  it('returns 0 when the query is not a subsequence', () => {
    expect(fuzzyScore('xyz', 'Monitor')).toBe(0);
    expect(fuzzyScore('monitors', 'Monitor')).toBe(0);
    expect(fuzzyScore('rm', 'Monitor')).toBe(0); // order matters
    expect(fuzzyScore('a', '')).toBe(0);
  });

  it('is case-insensitive and trims the query', () => {
    expect(fuzzyScore('MON', 'monitor')).toBe(fuzzyScore('mon', 'Monitor'));
    expect(fuzzyScore('  mon ', 'Monitor')).toBe(fuzzyScore('mon', 'Monitor'));
  });

  it('scores a direct substring by position, with a bonus at a word start', () => {
    expect(fuzzyScore('mon', 'Monitor')).toBe(130); // 100 - 0 + 30
    expect(fuzzyScore('keys', 'API keys')).toBe(126); // 100 - 4 + 30
    expect(fuzzyScore('nit', 'Monitor')).toBe(98); // 100 - 2, mid-word
    expect(fuzzyScore('set', 'Settings')).toBeGreaterThan(fuzzyScore('set', 'Reset password'));
  });

  it('ranks any direct substring above a scattered subsequence', () => {
    const direct = fuzzyScore('gal', 'Design gallery');
    const scattered = fuzzyScore('dgl', 'Design gallery');
    expect(scattered).toBeGreaterThan(0);
    expect(direct).toBeGreaterThan(scattered);
  });

  it('rewards word starts and contiguous runs in subsequence matches', () => {
    // "sm": S(ettings) m(odels) hits two word starts; in "customs" neither letter starts a word.
    expect(fuzzyScore('sm', 'Settings models')).toBeGreaterThan(fuzzyScore('sm', 'customs'));
    // "abd": the run a-b is contiguous in "abxd" but broken in "axbxd".
    expect(fuzzyScore('abd', 'abxd')).toBeGreaterThan(fuzzyScore('abd', 'axbxd'));
    expect(fuzzyScore('abd', 'abxd')).toBe(2 + 1 + 4 + (2 + 2) + (2 + 1));
  });
});

describe('statusTone', () => {
  it.each([
    ['ok', 'ok'], ['healthy', 'ok'], ['ready', 'ok'], ['loaded', 'ok'], ['succeeded', 'ok'], ['live', 'ok'], ['home', 'ok'], ['verified', 'ok'],
    ['running', 'accent'], ['busy', 'accent'], ['generating', 'accent'], ['working', 'accent'],
    ['borrowed', 'info'], ['reading', 'info'], ['downloading', 'info'],
    ['loading', 'gold'], ['starting', 'gold'], ['switching', 'gold'], ['queued', 'gold'], ['waiting_permission', 'gold'], ['draining', 'gold'], ['reconnecting', 'gold'],
    ['degraded', 'warn'], ['throttled', 'warn'], ['legacy', 'warn'], ['expiring', 'warn'],
    ['failed', 'danger'], ['error', 'danger'], ['offline', 'danger'], ['expired', 'danger'], ['revoked', 'danger'], ['denied', 'danger'],
    ['idle', 'neutral'], ['unloaded', 'neutral'], ['disabled', 'neutral'], ['cancelled', 'neutral'], ['paused', 'neutral'], ['external', 'neutral'],
  ] as const)('%s is %s', (status, tone) => {
    expect(statusTone(status)).toBe(tone);
  });

  it('falls back to neutral for unknown words and does not normalise case', () => {
    expect(statusTone('')).toBe('neutral');
    expect(statusTone('frobnicating')).toBe('neutral');
    expect(statusTone('Running')).toBe('neutral');
    expect(statusTone('toString')).toBe('neutral');
  });
});

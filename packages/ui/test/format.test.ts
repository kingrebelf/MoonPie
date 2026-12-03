import { describe, expect, it } from 'vitest';
import {
  formatBytes, formatClock, formatCurrency, formatDate, formatDuration, formatEnergy, formatInt, formatMb,
  formatNumber, formatPercent, formatRateMb, formatRelativeTime, formatSeconds, formatTemp, formatTimeTick,
  formatTokPerSec, formatTokens, formatWatts, mbToGb,
} from '../src/lib/format';

describe('numbers', () => {
  it('formatNumber is compact', () => {
    expect(formatNumber(0)).toBe('0');
    expect(formatNumber(950)).toBe('950');
    expect(formatNumber(1200)).toBe('1.2k');
    expect(formatNumber(3_400_000)).toBe('3.4M');
    expect(formatNumber(5_600_000_000)).toBe('5.6B');
    expect(formatNumber(999_960)).toBe('1M');
    expect(formatNumber(1000)).toBe('1k');
    expect(formatNumber(-1500)).toBe('-1.5k');
    expect(formatNumber(2.345)).toBe('2.3');
    expect(formatNumber(42.5)).toBe('42.5');
    expect(formatNumber(null)).toBe('–');
    expect(formatNumber(NaN)).toBe('–');
  });
  it('formatInt adds separators', () => {
    expect(formatInt(1234567)).toBe('1,234,567');
    expect(formatInt(999)).toBe('999');
  });
  it('tokens', () => {
    expect(formatTokens(812)).toBe('812');
    expect(formatTokens(4200)).toBe('4.2k');
    expect(formatTokPerSec(42.53)).toBe('42.5 tok/s');
    expect(formatTokPerSec(128.4)).toBe('128 tok/s');
    expect(formatTokPerSec(60, false)).toBe('60');
    expect(formatTokPerSec(undefined)).toBe('–');
  });
  it('percent', () => {
    expect(formatPercent(0.5)).toBe('50%');
    expect(formatPercent(0.034)).toBe('3.4%');
    expect(formatPercent(87.2, { scale: 100 })).toBe('87%');
    expect(formatPercent(0.9876, { digits: 2 })).toBe('98.76%');
    expect(formatPercent(0)).toBe('0%');
  });
});

describe('sizes', () => {
  it('formatBytes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3 GiB');
  });
  it('formatMb converts MiB to GiB', () => {
    expect(formatMb(512)).toBe('512 MiB');
    expect(formatMb(24 * 1024)).toBe('24 GiB');
    expect(formatMb(18_650)).toBe('18.2 GiB');
    expect(formatMb(2 * 1024 * 1024)).toBe('2 TiB');
    expect(mbToGb(16_384)).toBe('16');
    expect(mbToGb(18_650)).toBe('18.2');
  });
  it('rates', () => {
    expect(formatRateMb(12.4)).toBe('12 MB/s');
    expect(formatRateMb(2.44)).toBe('2.4 MB/s');
    expect(formatRateMb(0.4)).toBe('400 kB/s');
    expect(formatRateMb(1500)).toBe('1.5 GB/s');
    expect(formatRateMb(0)).toBe('0 MB/s');
  });
});

describe('time', () => {
  it('formatDuration', () => {
    expect(formatDuration(340)).toBe('340 ms');
    expect(formatDuration(2300)).toBe('2.3 s');
    expect(formatDuration(42_000)).toBe('42 s');
    expect(formatDuration(245_000)).toBe('4m 05s');
    expect(formatDuration(3_840_000)).toBe('1h 04m');
    expect(formatDuration(2 * 86_400_000 + 3 * 3_600_000)).toBe('2d 3h');
    expect(formatDuration(null)).toBe('–');
    expect(formatSeconds(2.3)).toBe('2.3 s');
  });
  it('formatRelativeTime', () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTime(now - 1000, now)).toBe('just now');
    expect(formatRelativeTime(now - 12_000, now)).toBe('12s ago');
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatRelativeTime(now - 2 * 86_400_000, now)).toBe('2d ago');
    expect(formatRelativeTime(now + 4 * 60_000, now)).toBe('in 4m');
    expect(formatRelativeTime(new Date(now - 400 * 86_400_000), now)).toBe('1y ago');
    expect(formatRelativeTime(null)).toBe('–');
  });
  it('formatClock', () => {
    const t = Date.UTC(2026, 10, 23, 14, 3, 27);
    expect(formatClock(t, { utc: true })).toBe('14:03:27');
    expect(formatClock(t, { utc: true, seconds: false })).toBe('14:03');
    expect(formatClock(undefined)).toBe('–');
    expect(formatClock(new Date(NaN))).toBe('–');
  });
  it('formatDate and tick labels', () => {
    const d = new Date(2026, 10, 23, 14, 3, 27);
    expect(formatDate(d, d.getTime())).toBe('23 Nov');
    expect(formatDate(new Date(2025, 0, 5), d.getTime())).toBe('5 Jan 2025');
    expect(formatTimeTick(d.getTime(), 86_400_000)).toBe('23 Nov');
    expect(formatTimeTick(d.getTime(), 300_000)).toBe('14:03');
    expect(formatTimeTick(d.getTime(), 10_000)).toBe('14:03:27');
  });
});

describe('physical units', () => {
  it('watts and energy', () => {
    expect(formatWatts(87.4)).toBe('87 W');
    expect(formatWatts(1240)).toBe('1.24 kW');
    expect(formatEnergy(420)).toBe('420 Wh');
    expect(formatEnergy(3200)).toBe('3.2 kWh');
    expect(formatEnergy(1_400_000)).toBe('1.4 MWh');
  });
  it('currency keeps precision for small amounts', () => {
    expect(formatCurrency(0.042)).toBe('$0.042');
    expect(formatCurrency(0.5)).toBe('$0.50');
    expect(formatCurrency(1.2)).toBe('$1.20');
    expect(formatCurrency(1234.4)).toBe('$1,234');
    expect(formatCurrency(123_000)).toBe('$123k');
    expect(formatCurrency(12, 'EUR')).toBe('€12.00');
    expect(formatCurrency(0)).toBe('$0.00');
    expect(formatCurrency(-3.5)).toBe('-$3.50');
  });
  it('temperature', () => {
    expect(formatTemp(71.4)).toBe('71 °C');
    expect(formatTemp(null)).toBe('–');
  });
});

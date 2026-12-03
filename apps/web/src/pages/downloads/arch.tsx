import { Cpu } from 'lucide-react';
import { Badge, IconTile, Segmented } from '@moonpie/ui';
import type { DownloadArtifact } from '../../api';

/**
 * Architecture choice on the Desktop app page. Windows and Linux builds come for x86-64 and ARM64; the browser's
 * guess is a starting point, and the picker lets the person say which computer they have. The server also keeps the
 * previous version next to the newest one (for a rollback), so the page leads with the newest.
 */

export type ArchChoice = 'x64' | 'arm64';

/** `1.2.3` vs `1.2.3-beta.1`: negative when a < b. A pre-release sorts below its release; null sorts lowest. */
export function compareVersions(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const split = (v: string) => {
    const [core = '', pre = ''] = v.split(/-(.*)/s);
    return { nums: core.split('.').map((n) => Number(n) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i += 1) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

/** The newest version among the files, or null. */
export function newestVersion(list: DownloadArtifact[]): string | null {
  return list.reduce<string | null>((best, a) => (a.version && compareVersions(a.version, best) > 0 ? a.version : best), null);
}

/** The CPUs there are builds for on one platform (universal builds count for both). */
export function archChoices(list: DownloadArtifact[], platform: string): ArchChoice[] {
  const mine = list.filter((a) => a.platform === platform);
  const out: ArchChoice[] = [];
  for (const arch of ['x64', 'arm64'] as const) if (mine.some((a) => a.arch === arch)) out.push(arch);
  return out;
}

/** What each CPU is called on each system, in words a person recognises. */
export function archLabel(arch: ArchChoice, platform: string): { label: string; hint: string } {
  if (platform === 'macos') return arch === 'arm64' ? { label: 'Apple silicon', hint: 'M1 and later' } : { label: 'Intel', hint: 'Macs from before 2021' };
  if (arch === 'arm64') return { label: 'ARM64', hint: platform === 'windows' ? 'Snapdragon and other ARM laptops' : 'Raspberry Pi 4/5, ARM servers and laptops' };
  return { label: 'x86-64', hint: 'Intel and AMD processors (most PCs)' };
}

/** "Which computer is this?" with the browser's guess marked. Shown only when there is a real choice. */
export function ArchPicker({ platform, choices, value, detected, onChange }: { platform: string; choices: ArchChoice[]; value: ArchChoice; detected: ArchChoice | null; onChange: (arch: ArchChoice) => void }) {
  if (choices.length < 2) return null;
  const current = archLabel(value, platform);
  return (
    <div className="dl-archpick" data-testid="downloads-arch-picker" data-value={value}>
      <span className="dl-archpick__label">
        <IconTile icon={Cpu} tone="gold" size="xs" /> Processor
      </span>
      <Segmented<ArchChoice>
        size="sm"
        aria-label="Processor of this computer"
        value={value}
        onChange={onChange}
        options={choices.map((arch) => ({ value: arch, label: archLabel(arch, platform).label, title: archLabel(arch, platform).hint }))}
      />
      <span className="dl-archpick__hint">
        {current.hint}
        {detected === value && <Badge size="sm" tone="neutral">Detected</Badge>}
      </span>
    </div>
  );
}

import { describe, expect, it } from 'vitest';
import type { DownloadArtifact } from '@moonpie/shared';
import { recommend } from '../../src/pages/downloads/DownloadsPage';
import { archChoices, archLabel, compareVersions, newestVersion } from '../../src/pages/downloads/arch';

const art = (name: string, platform: DownloadArtifact['platform'], arch: DownloadArtifact['arch'], format: string, version: string, variant: DownloadArtifact['variant'] = null): DownloadArtifact => ({ name, url: `/downloads/${name}`, size_bytes: 1, sha256: '0'.repeat(64), modified_at: 0, platform, arch, format, version, variant });

// What a server holds with ARM64 builds and the previous version kept for a rollback.
const LIST = [
  art('Moon-Pie-0.5.0-win-x64-setup.exe', 'windows', 'x64', 'exe', '0.5.0', 'installer'),
  art('Moon-Pie-0.5.0-win-arm64-setup.exe', 'windows', 'arm64', 'exe', '0.5.0', 'installer'),
  art('Moon-Pie-0.4.0-win-x64-setup.exe', 'windows', 'x64', 'exe', '0.4.0', 'installer'),
  art('Moon-Pie-0.5.0-linux-x64.AppImage', 'linux', 'x64', 'AppImage', '0.5.0'),
  art('Moon-Pie-0.5.0-linux-amd64.deb', 'linux', 'x64', 'deb', '0.5.0'),
  art('Moon-Pie-0.4.0-linux-arm64.AppImage', 'linux', 'arm64', 'AppImage', '0.4.0'),
  art('Moon-Pie-0.4.0-linux-x64.AppImage', 'linux', 'x64', 'AppImage', '0.4.0'),
];

describe('downloads page: processor and version', () => {
  it('leads with the newest version', () => {
    expect(recommend(LIST, 'windows', 'x64', false)?.name).toBe('Moon-Pie-0.5.0-win-x64-setup.exe');
    expect(recommend(LIST, 'linux', null, false)?.name).toBe('Moon-Pie-0.5.0-linux-x64.AppImage');
  });

  it('follows the chosen processor', () => {
    expect(recommend(LIST, 'windows', 'arm64', false)?.name).toBe('Moon-Pie-0.5.0-win-arm64-setup.exe');
    // An ARM64 Linux computer cannot run the x86-64 build: the older ARM64 one beats the newer x86-64 one.
    expect(recommend(LIST, 'linux', 'arm64', false)?.name).toBe('Moon-Pie-0.4.0-linux-arm64.AppImage');
  });

  it('offers a processor choice only where there are builds for both', () => {
    expect(archChoices(LIST, 'windows')).toEqual(['x64', 'arm64']);
    expect(archChoices(LIST, 'linux')).toEqual(['x64', 'arm64']);
    expect(archChoices(LIST, 'macos')).toEqual([]);
    expect(archChoices(LIST.filter((a) => a.arch === 'x64'), 'windows')).toEqual(['x64']);
  });

  it('names the processors in plain words', () => {
    expect(archLabel('arm64', 'windows').hint).toMatch(/Snapdragon/);
    expect(archLabel('x64', 'linux').label).toBe('x86-64');
    expect(archLabel('arm64', 'macos').label).toBe('Apple silicon');
  });

  it('compares versions', () => {
    expect(newestVersion(LIST)).toBe('0.5.0');
    expect(compareVersions('0.5.0', '0.5.0-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions(null, '0.1.0')).toBeLessThan(0);
    expect(newestVersion([])).toBeNull();
  });
});

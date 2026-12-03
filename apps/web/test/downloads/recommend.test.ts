import { describe, expect, it } from 'vitest';
import type { DownloadArtifact } from '@moonpie/shared';
import { connectLink, recommend } from '../../src/pages/downloads/DownloadsPage';

const art = (name: string, platform: DownloadArtifact['platform'], arch: DownloadArtifact['arch'], format: string, variant: DownloadArtifact['variant'] = null): DownloadArtifact => ({ name, url: `/downloads/${name}`, size_bytes: 1, sha256: '0'.repeat(64), modified_at: 0, platform, arch, format, version: '0.1.0', variant });
const LIST = [
  art('Moon-Pie-0.1.0-win-x64-portable.exe', 'windows', 'x64', 'exe', 'portable'),
  art('Moon-Pie-0.1.0-win-x64-setup.exe', 'windows', 'x64', 'exe', 'installer'),
  art('Moon-Pie-0.1.0-mac-x64.zip', 'macos', 'x64', 'zip'),
  art('Moon-Pie-0.1.0-mac-x64.dmg', 'macos', 'x64', 'dmg'),
  art('Moon-Pie-0.1.0-mac-arm64.dmg', 'macos', 'arm64', 'dmg'),
  art('Moon-Pie-0.1.0-linux-x64.AppImage', 'linux', 'x64', 'AppImage'),
  art('Moon-Pie-0.1.0-linux-amd64.deb', 'linux', 'x64', 'deb'),
];

describe('the download to lead with', () => {
  it('Windows: the installer, not the portable exe', () => expect(recommend(LIST, 'windows', null, false)?.name).toBe('Moon-Pie-0.1.0-win-x64-setup.exe'));
  it('macOS: the dmg for this CPU, Apple silicon when unknown', () => {
    expect(recommend(LIST, 'macos', 'x64', false)?.name).toBe('Moon-Pie-0.1.0-mac-x64.dmg');
    expect(recommend(LIST, 'macos', 'arm64', false)?.name).toBe('Moon-Pie-0.1.0-mac-arm64.dmg');
    expect(recommend(LIST, 'macos', null, false)?.name).toBe('Moon-Pie-0.1.0-mac-arm64.dmg');
  });
  it('Ubuntu and Debian: the .deb; other Linux: the AppImage', () => {
    expect(recommend(LIST, 'linux', 'x64', true)?.name).toBe('Moon-Pie-0.1.0-linux-amd64.deb');
    expect(recommend(LIST, 'linux', 'x64', false)?.name).toBe('Moon-Pie-0.1.0-linux-x64.AppImage');
  });
  it('nothing for a phone, or a platform without builds', () => {
    expect(recommend(LIST, 'mobile', null, false)).toBeUndefined();
    expect(recommend(LIST.filter((a) => a.platform !== 'macos'), 'macos', 'arm64', false)).toBeUndefined();
  });
  it('builds the deep link the desktop app understands', () => expect(connectLink('https://ai.example.com')).toBe('moonpie://connect?server=https%3A%2F%2Fai.example.com'));
});

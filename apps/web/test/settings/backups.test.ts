/**
 * Settings → Backup, the parts added for backups kept on the server: the helpers (schedule in words, next runs,
 * size estimate, mass-delete selections, restore commands), the mock routes through the real client, and the
 * stored-backups card rendered from a list.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToastProvider } from '@moonpie/ui';
import { BACKUP_DEFAULTS, STORED_BACKUP_NAME, helpFor } from '@moonpie/shared';
import type { StoredBackup, StoredBackupList } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { MOCK_ESTIMATE, backupsStore } from '../../src/api/mock/routes-backups';
import { stopWorld } from '../../src/api/mock/world';
import { sectionOf } from '../../src/pages/settings/draft';
import { StoredBackupsCard } from '../../src/pages/settings/sections/backup/StoredBackupsCard';
import {
  estimateSlices, estimateTotal, hourLabel, manifestParts, restoreCommands, scheduleSentence, select, selectedBytes, upcomingRuns, withDefaults,
} from '../../src/pages/settings/sections/backup/logic';

const backup = (name: string, at: number, scheduled: boolean, bytes = 100): StoredBackup => ({ name, bytes, created_at: at, scheduled, manifest: null });

describe('backup helpers', () => {
  it('says the schedule in words and lists the next runs', () => {
    expect(scheduleSentence(BACKUP_DEFAULTS)).toMatch(/^Off/);
    expect(scheduleSentence({ ...BACKUP_DEFAULTS, schedule: 'daily', hour: 3, keep: 7 })).toBe('Every day at 3 am, keeping the newest 7.');
    expect(scheduleSentence({ ...BACKUP_DEFAULTS, schedule: 'weekly', hour: 23, weekday: 6, keep: 4 })).toBe('Every Saturday at 11 pm, keeping the newest 4.');
    expect([0, 12, 15].map(hourLabel)).toEqual(['midnight', 'noon', '3 pm']);
    const monday = new Date(2026, 10, 2, 12, 0, 0).getTime();
    expect(upcomingRuns({ schedule: 'daily', hour: 3, weekday: 0 }, monday).map((t) => new Date(t).getDate())).toEqual([3, 4, 5]);
    expect(upcomingRuns({ schedule: 'weekly', hour: 3, weekday: 6 }, monday, 2).map((t) => new Date(t).getDate())).toEqual([7, 14]);
    expect(upcomingRuns({ schedule: 'off', hour: 3, weekday: 0 }, monday)).toEqual([]);
    expect(withDefaults({ schedule: 'daily' })).toEqual({ ...BACKUP_DEFAULTS, schedule: 'daily' });
    expect(withDefaults(undefined)).toEqual(BACKUP_DEFAULTS);
  });

  it('adds up the chosen parts and draws their shares', () => {
    const none = { metrics: false, projects: false, voices: false, favourites: false };
    expect(estimateTotal(MOCK_ESTIMATE, none)).toBe(MOCK_ESTIMATE.database.bytes + MOCK_ESTIMATE.config.bytes);
    const both = { ...none, voices: true, favourites: true };
    expect(estimateTotal(MOCK_ESTIMATE, both)).toBe(MOCK_ESTIMATE.database.bytes + MOCK_ESTIMATE.config.bytes + MOCK_ESTIMATE.voices.bytes + MOCK_ESTIMATE.favourites.bytes);
    const slices = estimateSlices(MOCK_ESTIMATE, both);
    expect(slices.map((s) => s.id)).toEqual(['database', 'voices', 'favourites']);
    expect(slices.reduce((sum, s) => sum + s.share, 0)).toBeCloseTo(1);
  });

  it('selects backups for mass delete', () => {
    const now = 1_800_000_000;
    const list = [backup('c', now - 3600, true, 10), backup('b', now - 40 * 86_400, false, 20), backup('a', now - 50 * 86_400, true, 30)];
    expect([...select.scheduled(list)]).toEqual(['c', 'a']);
    expect([...select.manual(list)]).toEqual(['b']);
    expect([...select.allButNewest(list, 1)]).toEqual(['b', 'a']);
    expect([...select.olderThan(list, 30, now)]).toEqual(['b', 'a']);
    expect([...select.toggle(new Set(['a']), 'a')]).toEqual([]);
    expect(selectedBytes(list, select.all(list))).toBe(60);
  });

  it('names what an archive holds and how to restore it on the machine', () => {
    const m = { version: '1', schema_version: 5, created_at: 1, includes_secrets: true, includes_metrics: false, includes_projects: true, includes_voices: true, includes_favourites: true, favourites: 3 };
    expect(manifestParts(m).map((p) => p.label)).toEqual(['Database and settings', 'Master key', 'Agent projects', 'Voice library', '3 starred']);
    expect(manifestParts(null)).toEqual([]);
    expect(restoreCommands("/srv/it's/", 'moonpie-backup-2026-11-02-03-00-00-scheduled.tar.gz', m)).toBe(
      "moonpie-server restore --file '/srv/it'\\''s/moonpie-backup-2026-11-02-03-00-00-scheduled.tar.gz' --voices --favourites\nsystemctl --user restart moonpie-server",
    );
  });

  it('has help for every new control and owns the config section', () => {
    for (const key of ['backups.schedule', 'backups.keep', 'backups.include_voices', 'backups.include_favourites', 'ui.backup.include_voices', 'ui.backup.include_favourites', 'ui.backup.stored']) expect(helpFor(key), key).toBeTruthy();
    expect(helpFor('backups.include_secrets')?.risk).toBe('danger');
    expect(sectionOf('backups.schedule')).toBe('backup');
  });
});

describe('the backups mock routes', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('are for admins only', () => {
    for (const [m, p] of [['GET', '/api/system/backups'], ['POST', '/api/system/backups'], ['DELETE', '/api/system/backups/x'], ['POST', '/api/system/backups/x/restore'], ['GET', '/api/system/backup/estimate']] as const) {
      expect(routeNeed(m, p), `${m} ${p}`).toBe('admin');
    }
  });

  it('list, estimate, write one, restore from one and delete several', async () => {
    const before = await api.backups.list();
    expect(before.backups.length).toBe(8);
    expect(before.backups.every((b) => STORED_BACKUP_NAME.test(b.name))).toBe(true);
    expect(before.schedule).toMatchObject({ frequency: 'daily', keep: 7 });
    expect(before.schedule.next_at).toBeGreaterThan(0);
    expect((await api.backups.estimate()).voices.voices).toBe(12);

    const made = await api.backups.run({ include_projects: false });
    expect(made).toMatchObject({ scheduled: false, manifest: { includes_voices: true, includes_favourites: true, includes_projects: false } });
    expect((await api.backups.list()).backups.some((b) => b.name === made.name)).toBe(true);

    const staged = await api.backups.restore(made.name, { voices: true });
    expect(staged.restored).toContain('outputs/avatar/voices/ (missing files only)');
    expect(staged.skipped).toContain('outputs/ starred results (favourites=1)');

    const blob = await api.backups.download(made.name);
    expect(blob.size).toBeGreaterThan(0);
    for (const b of (await api.backups.list()).backups.filter((x) => x.scheduled).slice(0, 3)) await api.backups.remove(b.name);
    expect((await api.backups.list()).backups.length).toBe(6);
    await expect(api.backups.remove('not-a-backup.txt')).rejects.toMatchObject({ status: 404 });

    // The schedule follows PATCH /api/settings.
    await api.settings.patch({ backups: { schedule: 'off' } } as never);
    expect(backupsStore.config.schedule).toBe('off');
    expect((await api.backups.list()).schedule.next_at).toBeNull();
  });
});

describe('the stored-backups card', () => {
  it('draws the disk meter, one row per backup with its parts, and the restore steps', () => {
    const now = Date.now();
    const status: StoredBackupList = {
      dir: '/srv/backups',
      backups: [
        { ...backup('moonpie-backup-2026-11-02-03-00-00-scheduled.tar.gz', now / 1000 - 3600, true, 4096), manifest: { version: '1', schema_version: 5, created_at: 1, includes_secrets: false, includes_metrics: false, includes_projects: false, includes_voices: true, includes_favourites: true, favourites: 9 } },
        backup('moonpie-backup-2026-10-20-10-00-00.tar.gz', now / 1000 - 9 * 86_400, false, 8192),
      ],
      total_bytes: 12_288,
      free_bytes: 1_000_000,
      schedule: { frequency: 'daily', next_at: Math.floor(now / 1000) + 3600, keep: 7, running: false, last: null },
    };
    const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(StoredBackupsCard, { status, loading: false, error: null, onRetry: () => undefined, nowMs: now })));
    expect(html).toContain('data-testid="backup-disk"');
    expect(html.match(/data-testid="backup-row"/g)).toHaveLength(2);
    expect(html).toContain('Voice library');
    expect(html).toContain('9 starred');
    expect(html).toContain('manifest unreadable');
    expect(html).toContain('Delete selected');
    expect(html).toContain('moonpie-server restore --file /srv/backups/');
  });

  it('says when there are none', () => {
    const status: StoredBackupList = { dir: '/srv/backups', backups: [], total_bytes: 0, free_bytes: null, schedule: { frequency: 'off', next_at: null, keep: 7, running: false, last: null } };
    const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(StoredBackupsCard, { status, loading: false, error: null, onRetry: () => undefined, nowMs: Date.now() })));
    expect(html).toContain('No backups here yet');
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isChannel, parseRequest } from '../src/shared/api';
import { ServerScenes, scenesOf } from '../src/renderer/screens/ServerScenes';

const scene = (id: string, extra: object = {}) => ({ id, name: id.toUpperCase(), description: '', icon: 'music', keep_loaded: ['music'], prefer_gpus: {}, release_others: true, timetable: null, created_at: 1, updated_at: 1, last_applied_at: null, ...extra });

describe('pool scenes on the desktop Server screen', () => {
  it('has an IPC channel that takes a scene id only', () => {
    expect(isChannel('server.pool.scene')).toBe(true);
    expect(parseRequest('server.pool.scene', { serverId: 'srv1', scene: 'music-session' })).toEqual({ serverId: 'srv1', scene: 'music-session' });
    expect(() => parseRequest('server.pool.scene', { serverId: 'srv1', scene: '../etc' })).toThrow();
  });

  it('keeps only well-formed scenes from the overview', () => {
    expect(scenesOf({ scenes: [scene('a'), { id: 3 }, null] }).map((s) => s.id)).toEqual(['a']);
    expect(scenesOf({})).toEqual([]);
  });

  it('draws a tile with an icon, the kept models, the timetable and the active badge', () => {
    const html = renderToStaticMarkup(createElement(ServerScenes, {
      status: { scenes: [scene('music-session', { timetable: { enabled: true, start: '09:00', end: '17:00', days: [1, 2, 3, 4, 5], timezone: null } })], active: { scene: 'music-session', source: 'manual' }, pending: [{ model: 'llm', scene: 'music-session', since: 1 }] },
      onApply: () => undefined,
    }));
    expect(html).toContain('server-scene-music-session');
    expect(html).toContain('Weekdays 09:00-17:00');
    expect(html).toContain('In force');
    expect(html).toContain('Unloading when idle: llm');
    expect((html.match(/<svg/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
});

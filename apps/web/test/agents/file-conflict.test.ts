/** UI-14: a file editor save does not overwrite what an agent wrote meanwhile. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { FileContent, Project } from '../../src/api/types';
import { FileConflict } from '../../src/pages/agents/FileViewer';
import { harness } from '../contract/harness';

describe('conditional file writes (mock server)', () => {
  it('refuses a save over a newer copy with 409 and accepts the matching one', async () => {
    const h = harness();
    const project = await h.json<Project>('/api/projects', { body: { name: 'conflict', template: 'node-script' }, status: 201 });
    const url = `/api/projects/${project.id}/files/notes.md`;
    await h.json(url, { method: 'PUT', body: { content: 'first' }, status: 201 });
    const opened = await h.json<FileContent>(url);
    await h.json(url, { method: 'PUT', body: { content: 'mine', if_modified_at: opened.modified_at } });
    const mine = await h.json<FileContent>(url);
    h.world.tick(5);
    await h.json(url, { method: 'PUT', body: { content: 'the agent wrote this' } });
    const refused = await h.json<{ error: { code: string }; modified_at: number }>(url, { method: 'PUT', body: { content: 'mine again', if_modified_at: mine.modified_at }, status: 409 });
    expect(refused.error.code).toBe('conflict');
    expect((await h.json<FileContent>(url)).content).toBe('the agent wrote this');
  });
});

describe('the conflict callout', () => {
  it('offers Reload and Overwrite', () => {
    const html = renderToStaticMarkup(createElement(FileConflict, { deleted: false, busy: false, onReload: () => undefined, onOverwrite: () => undefined }));
    expect(html).toContain('This file changed on the server');
    expect(html).toContain('file-conflict-reload');
    expect(html).toContain('Overwrite');
    const gone = renderToStaticMarkup(createElement(FileConflict, { deleted: true, busy: false, onReload: () => undefined, onOverwrite: () => undefined }));
    expect(gone).toContain('deleted on the server');
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { HarnessEvent } from '@moonpie/harness';
import { api, isChannel } from '../src/shared/api';
import {
  changedFilesByTurn,
  cleanCandidate,
  extractCandidates,
  filesOfTool,
  isExecutableName,
  looksLikePath,
  pathOfToolItem,
  revealLabel,
  splitLinkedText,
  touchedFromEvents,
} from '../src/shared/file-links';
import { absoluteOf, allowedPath, downloadTarget, isInside, localView, openActionFor, resolveCandidate, type Scope } from '../src/main/file-links-core';
import { applyEvents, emptyTranscript } from '../src/shared/transcript';

let seq = 0;
function ev(payload: Record<string, unknown>): HarnessEvent {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq, agentId: 'root', rootAgentId: 'root', ...payload } as unknown as HarnessEvent;
}

describe('file links: candidates in a message', () => {
  it('finds the file of the radon.html answer, in code and in prose', () => {
    const text = 'Done. Created `radon.html` with the chart.\n\nTo view it, open the file in a browser. See also docs/notes.md and ./out/data.csv.';
    const c = extractCandidates(text);
    expect(c).toContain('radon.html');
    expect(c).toContain('docs/notes.md');
    expect(c).toContain('./out/data.csv');
  });

  it('leaves out URLs, versions, abbreviations, flags and fenced code', () => {
    const text = 'Visit https://example.com/a.html, use v1.2.3 or 3.14, e.g. this, pass `--out.json`.\n\n```\ncat secret.txt\n```\nand `npm run build`.';
    const c = extractCandidates(text);
    expect(c).not.toContain('https://example.com/a.html');
    expect(c.some((x) => x.includes('example.com'))).toBe(false);
    expect(c).not.toContain('v1.2.3');
    expect(c).not.toContain('3.14');
    expect(c).not.toContain('e.g');
    expect(c).not.toContain('--out.json');
    expect(c).not.toContain('secret.txt');
    expect(c).not.toContain('npm run build');
  });

  it('cleans line references and punctuation', () => {
    expect(cleanCandidate('src/app.ts:42:7')).toBe('src/app.ts');
    expect(cleanCandidate('radon.html.')).toBe('radon.html');
    expect(cleanCandidate('"report.pdf"')).toBe('report.pdf');
    expect(looksLikePath('my notes.txt')).toBe(true);
    expect(looksLikePath('this is a whole sentence about things.txt')).toBe(false);
    expect(looksLikePath('/')).toBe(false);
    expect(looksLikePath('README')).toBe(false);
    expect(looksLikePath('src/')).toBe(true);
  });

  it('splits prose around resolved names only, keeping punctuation outside', () => {
    const segs = splitLinkedText('Open radon.html. Not other.html.', (c) => c === 'radon.html');
    expect(segs).toEqual([
      { text: 'Open ', file: null },
      { text: 'radon.html', file: 'radon.html' },
      { text: '. Not other.html.', file: null },
    ]);
    expect(splitLinkedText('nothing here', () => true)).toEqual([{ text: 'nothing here', file: null }]);
  });
});

describe('file links: executables are never opened', () => {
  it.each(['setup.exe', 'run.bat', 'x.cmd', 'a.ps1', 'b.sh', 'i.msi', 'l.lnk', 'c.js', 'v.vbs', 'j.jar', 'Thing.app', 'x.py', 'y.desktop', 'z.AppImage', 'EVIL.EXE', 'trailing.exe.', 'p.hta', 's.scr', 'disk.iso', 'disk.img', 'disk.vhd', 'disk.VHDX', 'addin.xll', 'q.iqy', 's.slk', 'n.one', 'm.docm', 'm.xlsm', 'm.pptm', '/Applications/Evil.app'])('%s is executable', (n) => {
    expect(isExecutableName(n)).toBe(true);
  });
  it.each(['radon.html', 'notes.md', 'image.png', 'model.glb', 'data.csv', 'Makefile.txt'])('%s is a document', (n) => {
    expect(isExecutableName(n)).toBe(false);
  });
  it('treats an extension-less file with an execute bit as a program, but not a document with one', () => {
    expect(isExecutableName('build', 0o755)).toBe(true);
    expect(isExecutableName('build', 0o644)).toBe(false);
    expect(isExecutableName('photo.png', 0o755)).toBe(false);
  });
  it('reveals executables instead of opening them, and sends HTML to the browser', () => {
    expect(openActionFor({ executable: true, browser: false, kind: 'file' }, 'open')).toBe('reveal');
    expect(openActionFor({ executable: true, browser: false, kind: 'dir' }, 'open')).toBe('reveal');
    expect(openActionFor({ executable: false, browser: true, kind: 'file' }, 'open')).toBe('browser');
    expect(openActionFor({ executable: false, browser: false, kind: 'file' }, 'browser')).toBe('open');
    expect(openActionFor({ executable: false, browser: false, kind: 'file' }, 'open')).toBe('open');
  });
});

describe('file links: path resolution and the allow-list', () => {
  let tmp: string;
  let work: string;
  let outside: string;
  const scope = (touched: string[] = []): Scope => ({ view: localView(work, nodePath.join(tmp, 'home')), touched });

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(nodePath.join(os.tmpdir(), 'mp-filelinks-')));
    work = nodePath.join(tmp, 'work');
    outside = nodePath.join(tmp, 'outside');
    await fs.mkdir(nodePath.join(work, 'sub'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(nodePath.join(tmp, 'work-evil'), { recursive: true });
    await fs.writeFile(nodePath.join(work, 'radon.html'), '<h1>radon</h1>');
    await fs.writeFile(nodePath.join(work, 'sub', 'deep.txt'), 'x');
    await fs.writeFile(nodePath.join(work, 'tool.sh'), 'echo hi', { mode: 0o755 });
    await fs.writeFile(nodePath.join(outside, 'secret.txt'), 'secret');
    await fs.writeFile(nodePath.join(outside, 'made.html'), 'made by the agent');
    await fs.writeFile(nodePath.join(tmp, 'work-evil', 'x.txt'), 'x');
    await fs.symlink(nodePath.join(outside, 'secret.txt'), nodePath.join(work, 'link-out.txt'));
    await fs.symlink(outside, nodePath.join(work, 'dir-out'));
    await fs.symlink(nodePath.join(work, 'sub', 'deep.txt'), nodePath.join(work, 'link-in.txt'));
  });
  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('resolves names relative to the working folder', async () => {
    const f = await resolveCandidate(scope(), 'radon.html');
    expect(f).toMatchObject({ path: nodePath.join(work, 'radon.html'), rel: 'radon.html', name: 'radon.html', kind: 'file', remote: false, executable: false, browser: true });
    expect(await resolveCandidate(scope(), './sub/deep.txt')).toMatchObject({ rel: nodePath.join('sub', 'deep.txt') });
    expect(await resolveCandidate(scope(), 'sub')).toMatchObject({ kind: 'dir', rel: 'sub' });
    expect(await resolveCandidate(scope(), nodePath.join(work, 'radon.html'))).toMatchObject({ rel: 'radon.html' });
  });

  it('marks scripts as executable', async () => {
    expect(await resolveCandidate(scope(), 'tool.sh')).toMatchObject({ executable: true });
  });

  it('refuses names that do not exist', async () => {
    expect(await resolveCandidate(scope(), 'nope.html')).toBeNull();
  });

  it('refuses .. escapes and absolute paths outside the folder', async () => {
    expect(await resolveCandidate(scope(), '../outside/secret.txt')).toBeNull();
    expect(await resolveCandidate(scope(), 'sub/../../outside/secret.txt')).toBeNull();
    expect(await resolveCandidate(scope(), nodePath.join(outside, 'secret.txt'))).toBeNull();
    // A sibling folder whose name starts with the working folder's name is not inside it.
    expect(await resolveCandidate(scope(), nodePath.join(tmp, 'work-evil', 'x.txt'))).toBeNull();
    expect(await resolveCandidate(scope(), '~/anything.txt')).toBeNull();
  });

  it('refuses symlink escapes but follows links that stay inside', async () => {
    expect(await resolveCandidate(scope(), 'link-out.txt')).toBeNull();
    expect(await resolveCandidate(scope(), 'dir-out/secret.txt')).toBeNull();
    expect(await resolveCandidate(scope(), 'link-in.txt')).toMatchObject({ path: nodePath.join(work, 'sub', 'deep.txt') });
  });

  it('allows a file outside the folder only when the session touched exactly that file', async () => {
    const made = nodePath.join(outside, 'made.html');
    expect(await resolveCandidate(scope([made]), made)).toMatchObject({ path: made, rel: made });
    // Touching one file does not open its neighbours.
    expect(await resolveCandidate(scope([made]), nodePath.join(outside, 'secret.txt'))).toBeNull();
    // A bare name matches a single touched file of that name.
    expect(await resolveCandidate(scope([made]), 'made.html')).toMatchObject({ path: made });
    expect(await resolveCandidate(scope([made, nodePath.join(work, 'sub', 'made.html')]), 'made.html')).toBeNull();
  });

  it('isInside compares whole segments', () => {
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b', '/a/b/c')).toBe(true);
    expect(isInside('/a/b', '/a/bc')).toBe(false);
    expect(isInside('/a/b', '/a/b/../c')).toBe(false);
    expect(isInside('C:\\Work', 'c:\\work\\x.txt', nodePath.win32 as typeof nodePath.posix, true)).toBe(true);
    expect(isInside('C:\\Work', 'D:\\work\\x.txt', nodePath.win32 as typeof nodePath.posix, true)).toBe(false);
  });

  it('absoluteOf expands ~ only with a home and never accepts NUL', async () => {
    const v = localView(work, '/home/u');
    expect(absoluteOf(v, '~/x.txt')).toBe(nodePath.resolve('/home/u', 'x.txt'));
    expect(absoluteOf({ ...v, home: null }, '~/x.txt')).toBeNull();
    expect(absoluteOf(v, 'a\0b')).toBeNull();
    expect(await allowedPath(scope(), nodePath.join(work, 'missing.txt'))).toBeNull();
  });

  it('keeps downloaded copies inside their folder whatever the remote name', () => {
    const root = nodePath.join(tmp, 'dl');
    for (const rel of ['../../etc/passwd', '/abs/path/x.html', 'a/../../b.txt', '..', 'C:\\x\\y.exe', 'nul\0.txt']) {
      const target = downloadTarget(root, '../sess', rel);
      expect(isInside(root, target)).toBe(true);
    }
    expect(nodePath.basename(downloadTarget(root, 's1', 'site/radon.html'))).toBe('site__radon.html');
  });
});

describe('file links: files a turn touched', () => {
  it('reads write / edit / read / media results', () => {
    expect(filesOfTool('write', true, { path: '/w/a.html', created: true })).toEqual([{ path: '/w/a.html', change: 'created' }]);
    expect(filesOfTool('edit', true, { path: '/w/a.html' })).toEqual([{ path: '/w/a.html', change: 'edited' }]);
    expect(filesOfTool('read', true, { path: '/w/b.md' })).toEqual([{ path: '/w/b.md', change: 'read' }]);
    expect(filesOfTool('write', false, { path: '/w/a.html' })).toEqual([]);
    expect(filesOfTool('bash', true, { path: '/w/a.html' })).toEqual([]);
    expect(filesOfTool('generate_image', true, { media: { files: [{ path: 'media/image/x.png', abs_path: '/w/media/image/x.png' }] } })).toEqual([{ path: '/w/media/image/x.png', change: 'media' }]);
  });

  it('builds the allow-list from the event log', () => {
    const events = [
      ev({ type: 'tool_call_finished', toolCallId: 'a', name: 'write', ok: true, output: '', imageCount: 0, durationMs: 1, outcome: 'ok', meta: { path: '/w/radon.html', created: true } }),
      ev({ type: 'tool_call_finished', toolCallId: 'b', name: 'write', ok: false, output: '', imageCount: 0, durationMs: 1, outcome: 'error', meta: { path: '/w/failed.html' } }),
    ];
    expect(touchedFromEvents(events).map((f) => f.path)).toEqual(['/w/radon.html']);
  });

  it('puts the files row under the final answer of a finished turn', () => {
    const t = applyEvents(emptyTranscript(), [
      ev({ type: 'user_message', messageId: 'u1', text: 'make a chart', imageCount: 0 }),
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'write', args: { path: 'radon.html', content: 'x' }, summary: 'Write radon.html', risk: 'write' }),
      ev({ type: 'tool_call_finished', toolCallId: 'c1', name: 'write', ok: true, output: 'Created', imageCount: 0, durationMs: 3, outcome: 'ok', meta: { path: '/w/radon.html', created: true } }),
      ev({ type: 'tool_call_started', toolCallId: 'c2', name: 'read', args: { path: 'radon.html' }, summary: 'Read', risk: 'read' }),
      ev({ type: 'tool_call_finished', toolCallId: 'c2', name: 'read', ok: true, output: '', imageCount: 0, durationMs: 1, outcome: 'ok', meta: { path: '/w/radon.html' } }),
    ]);
    const withAnswer = { items: [...t.items, { kind: 'assistant' as const, id: 'a1', ts: 1, text: 'Done. Created `radon.html`.', thinking: '', streaming: false, interrupted: false, finishReason: 'stop', thinkingMs: null, thinkingStartedAt: null }] };
    const rows = changedFilesByTurn(withAnswer, false);
    expect(rows.get('a1')).toEqual([{ path: '/w/radon.html', change: 'created' }]);
    // While the turn still runs there is no row yet.
    expect(changedFilesByTurn(withAnswer, true).size).toBe(0);
    const tool = t.items.find((i) => i.kind === 'tool')!;
    expect(tool.kind === 'tool' && pathOfToolItem(tool)).toBe('/w/radon.html');
    expect(pathOfToolItem({ name: 'write', args: { file_path: 'x.txt' }, meta: null })).toBe('x.txt');
    expect(pathOfToolItem({ name: 'bash', args: { command: 'ls' }, meta: null })).toBeNull();
  });
});

describe('file links: IPC contract', () => {
  it('has the channels and validates their requests', () => {
    for (const c of ['files.resolve', 'files.open', 'files.menu']) expect(isChannel(c)).toBe(true);
    expect(api['files.open'].schema.safeParse({ sessionId: 's', path: 'radon.html', mode: 'open' }).success).toBe(true);
    expect(api['files.open'].schema.safeParse({ sessionId: 's', path: 'radon.html', mode: 'execute' }).success).toBe(false);
    expect(api['files.open'].schema.safeParse({ sessionId: 's', path: 'a\0b', mode: 'open' }).success).toBe(false);
    expect(api['files.resolve'].schema.safeParse({ sessionId: 's', candidates: Array.from({ length: 201 }, (_, i) => `f${i}.txt`) }).success).toBe(false);
    expect(revealLabel('win32')).toBe('Show in Explorer');
    expect(revealLabel('darwin')).toBe('Show in Finder');
    expect(revealLabel('linux')).toBe('Show in file manager');
  });
});

describe('file links: open is an allow-list (SEC-34)', () => {
  it.each(['t.dotm', 't.xltm', 'a.xlam', 'b.xlsb', 'p.ppam', 'page.mht', 'page.mhtml', 'r.rdp', 'u.msu', 'c.cab', 'z.pyzw', 's.wsb', 'x.code-workspace', 'p.mobileconfig', 'strange.zzz', 'old.doc', 'old.xls'])('%s is only revealed', (n) => {
    expect(isExecutableName(n)).toBe(true);
    expect(openActionFor({ executable: isExecutableName(n), browser: false, kind: 'file' }, 'open')).toBe('reveal');
  });
  it.each(['report.pdf', 'song.flac', 'clip.mkv', 'scene.glb', 'main.ts', 'README', 'src'])('%s opens', (n) => {
    expect(isExecutableName(n)).toBe(false);
  });
});

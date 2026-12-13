import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maskedTail, redact, redactString, tailOf } from '../src/shared/redact';
import { fuzzyRank, fuzzyScore } from '../src/main/fuzzy';
import { Debounced, JsonlWriter, readJson, readJsonl, safeFileName, writeFileAtomic, writeJson } from '../src/main/files';
import { IMPORT_LIMITS, isSafeRelativePath, planSkillImport, skillTemplate, slugify, validateSkillMd } from '../src/main/skill-import';
import { keyIdOf, llmBaseUrl, readSse, unwrapEvent } from '../src/main/server-api';
import { buildDiagnostics } from '../src/main/diagnostics';
import { defaultSettings } from '../src/shared/settings';

vi.mock('electron', () => ({
  app: {}, BrowserWindow: class {}, Menu: {}, nativeImage: {}, Notification: class {}, protocol: {}, screen: {}, session: {}, shell: {}, Tray: class {}, ipcMain: {},
}));

describe('redaction', () => {
  it('masks credentials inside strings', () => {
    const key = 'mp_ab12cd34_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg';
    expect(redactString(`key ${key} end`)).toBe('key mp_*** end');
    expect(redactString('Authorization: Bearer abc.def-ghi_jkl123')).toBe('Authorization: Bearer ***');
    expect(redactString('basic dXNlcjpwYXNzd29yZA==')).toBe('basic ***');
    expect(redactString('ghp_abcdefghijklmnop1234 and sk-abcdefghijklmnop')).toBe('ghp_*** and sk_***');
    expect(redactString('clone https://user:hunter2@git.example.com/x.git')).toBe('clone https://***:***@git.example.com/x.git');
    expect(redactString('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----')).toBe('[private key removed]');
    expect(redactString('/home/me/code and /home/me', '/home/me')).toBe('~/code and ~');
    expect(redactString('nothing secret here')).toBe('nothing secret here');
  });
  it('blanks secret-named fields but keeps flags and key-name lists', () => {
    const out = redact({
      apiKey: 'x', password: 'p', passphrase: 'q', Authorization: 'Bearer zzzzzzzzzzzz', token: 'abc', cookie: 'c', empty_secret: '',
      hasKey: true, keyTail: 'abcd', envKeys: ['GITHUB_TOKEN'], headerKeys: ['Authorization'],
      nested: [{ client_secret: 's', note: 'mp_ab12cd34_AAAAAAAAAAAAAAAAAAAAAAAA' }], path: '/home/me/x', n: 5, nil: null,
    }, '/home/me');
    expect(out).toEqual({
      apiKey: '***', password: '***', passphrase: '***', Authorization: '***', token: '***', cookie: '***', empty_secret: '',
      hasKey: true, keyTail: 'abcd', envKeys: ['GITHUB_TOKEN'], headerKeys: ['Authorization'],
      nested: [{ client_secret: '***', note: 'mp_***' }], path: '~/x', n: 5, nil: null,
    });
  });
  it('survives cycles and does not touch the input', () => {
    const a: Record<string, unknown> = { password: 'p' };
    a.self = a;
    expect(redact(a)).toEqual({ password: '***', self: '[circular]' });
    expect(a.password).toBe('p');
  });
  it('tails', () => {
    expect(tailOf('mp_ab12cd34_secretvalueWXYZ')).toBe('WXYZ');
    expect(tailOf('short')).toBe('');
    expect(maskedTail('')).toBe('');
    expect(maskedTail('abcdefghijkl')).toBe('••••ijkl');
    expect(maskedTail('abcde')).toBe('••••e');
  });
});

describe('fuzzy', () => {
  it('ranks basename and boundary matches first', () => {
    const files = ['src/main/index.ts', 'docs/main-ideas.md', 'src/renderer/main.tsx', 'README.md', 'src/domain/x.ts'];
    const ranked = fuzzyRank('main', files, 5);
    expect(ranked.slice(0, 2).sort()).toEqual(['docs/main-ideas.md', 'src/renderer/main.tsx']);
    expect(ranked.at(-1)).toBe('src/domain/x.ts');
    expect(ranked).not.toContain('README.md');
    expect(fuzzyRank('readme', files, 5)).toEqual(['README.md']);
    expect(fuzzyRank('', files, 2)).toEqual(files.slice(0, 2));
    expect(fuzzyRank('zzz', files, 5)).toEqual([]);
    expect(fuzzyScore('abc', 'a_b_c')).toBeGreaterThan(0);
    expect(fuzzyScore('abc', 'acb')).toBe(-1);
    expect(fuzzyScore('', 'x')).toBe(0);
  });
});

describe('files', () => {
  let dir: string;
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'mp-files-'))));
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('writes atomically, creating folders and leaving no temp file', async () => {
    const f = join(dir, 'a/b/c.json');
    await writeJson(f, { x: 1 });
    await writeJson(f, { x: 2 });
    expect(await readJson(f)).toEqual({ x: 2 });
    expect(await readdir(join(dir, 'a/b'))).toEqual(['c.json']);
    await writeFileAtomic(join(dir, 't.txt'), 'hi');
    expect(await readFile(join(dir, 't.txt'), 'utf8')).toBe('hi');
  });
  it('returns null for a missing file and sets a corrupt one aside', async () => {
    expect(await readJson(join(dir, 'missing.json'))).toBeNull();
    const f = join(dir, 'bad.json');
    await writeFile(f, '{"x": ');
    expect(await readJson(f)).toBeNull();
    const names = await readdir(dir);
    expect(names.some((n) => n.startsWith('bad.json.corrupt-'))).toBe(true);
    expect(names).not.toContain('bad.json');
  });
  it('appends JSON lines in order and skips a torn last line', async () => {
    const f = join(dir, 'log/x.jsonl');
    const w = new JsonlWriter(f);
    for (let i = 0; i < 50; i++) w.append({ i });
    await w.flush();
    await writeFile(f, `${await readFile(f, 'utf8')}{"i": 50, "tor`);
    const rows = await readJsonl<{ i: number }>(f);
    expect(rows.map((r) => r.i)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect((await readJsonl<{ i: number }>(f, 3)).map((r) => r.i)).toEqual([47, 48, 49]);
    expect(await readJsonl(join(dir, 'none.jsonl'))).toEqual([]);
  });
  it('debounces and flushes', async () => {
    let runs = 0;
    const d = new Debounced(async () => void runs++, 20);
    d.schedule();
    d.schedule();
    d.schedule();
    await d.flush();
    expect(runs).toBe(1);
    await d.flush();
    expect(runs).toBe(1);
  });
  it('makes safe file names', () => {
    const safe = safeFileName('../../etc/passwd');
    expect(safe).not.toMatch(/[\\/]/);
    expect(safe.startsWith('.')).toBe(false);
    expect(safeFileName('a b/c')).toBe('a_b_c');
    expect(safeFileName('')).toBe('_');
    expect(safeFileName('x'.repeat(300))).toHaveLength(120);
  });
});

describe('skill import planning', () => {
  const md = '---\nname: My Skill\ndescription: Does things\n---\n\nInstructions.\n';
  const read = (text: string | null) => () => text;

  it('accepts a plain folder', () => {
    const p = planSkillImport([{ path: 'SKILL.md', size: 60 }, { path: 'ref/notes.md', size: 10 }, { path: 'ref/', size: 0 }, { path: '.DS_Store', size: 1 }], read(md));
    expect(p).toMatchObject({ ok: true, name: 'My Skill', folder: 'my-skill', root: '', bytes: 70, errors: [], warnings: [] });
    expect(p.files.map((f) => f.path)).toEqual(['SKILL.md', 'ref/notes.md']);
  });
  it('accepts an archive with one top-level folder', () => {
    const asked: string[] = [];
    const p = planSkillImport([{ path: 'pack/SKILL.md', size: 60 }, { path: 'pack/a.txt', size: 1 }, { path: '__MACOSX/pack/._a', size: 1 }], (path) => (asked.push(path), md));
    expect(p.ok).toBe(true);
    expect(p.root).toBe('pack/');
    expect(p.files.map((f) => f.path)).toEqual(['SKILL.md', 'a.txt']);
    expect(asked).toEqual(['pack/SKILL.md']);
  });
  it('rejects when SKILL.md is missing, nested deeper, or among several top folders', () => {
    expect(planSkillImport([], read(md)).errors[0]).toMatch(/no files/);
    expect(planSkillImport([{ path: 'a/b/SKILL.md', size: 1 }], read(md)).ok).toBe(false);
    expect(planSkillImport([{ path: 'a/SKILL.md', size: 1 }, { path: 'b/x', size: 1 }], read(md)).errors[0]).toMatch(/No SKILL\.md/);
  });
  it('rejects traversal, absolute paths and Windows device names', () => {
    for (const path of ['../evil.sh', 'a/../../evil', '/etc/passwd', 'C:\\x', '\\\\server\\share', 'a\\..\\b', 'con.txt', 'sub/NUL', 'a//b', 'a/./b', 'x\0y', 'a:b', 'a'.repeat(401)]) {
      expect(isSafeRelativePath(path), path).toBe(false);
      const p = planSkillImport([{ path: 'SKILL.md', size: 1 }, { path, size: 1 }], read(md));
      expect(p.ok, path).toBe(false);
    }
    expect(isSafeRelativePath('ref/notes.md')).toBe(true);
    expect(isSafeRelativePath('a/b/c/d/e/f/g/h/i')).toBe(false);
  });
  it('enforces size and count limits', () => {
    const big = planSkillImport([{ path: 'SKILL.md', size: 1 }, { path: 'big.bin', size: IMPORT_LIMITS.maxFileBytes + 1 }], read(md));
    expect(big.errors.join(' ')).toMatch(/larger than 5 MB/);
    const many = planSkillImport([{ path: 'SKILL.md', size: 1 }, ...Array.from({ length: IMPORT_LIMITS.maxFiles }, (_, i) => ({ path: `f${i}.txt`, size: 1 }))], read(md));
    expect(many.errors.join(' ')).toMatch(/Too many files/);
    const heavy = planSkillImport([{ path: 'SKILL.md', size: 1 }, ...Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.bin`, size: IMPORT_LIMITS.maxFileBytes }))], read(md));
    expect(heavy.errors.join(' ')).toMatch(/Too large/);
  });
  it('warns about scripts without failing', () => {
    const p = planSkillImport([{ path: 'SKILL.md', size: 1 }, { path: 'run.sh', size: 1 }, { path: 'bin/tool.exe', size: 1 }, { path: 'x.py', size: 1 }], read(md));
    expect(p.ok).toBe(true);
    expect(p.warnings[0]).toMatch(/3 script or program files/);
    expect(p.warnings[0]).toMatch(/Nothing is run by importing/);
  });
  it('reports frontmatter problems', () => {
    expect(planSkillImport([{ path: 'SKILL.md', size: 1 }], read(null)).errors).toContain('SKILL.md could not be read.');
    expect(validateSkillMd('no frontmatter at all').errors.join(' ')).toMatch(/needs a "name"/);
    expect(validateSkillMd('---\nname: x\n---\nbody').errors.join(' ')).toMatch(/needs a "description"/);
    expect(validateSkillMd('---\nname: x\ndescription: d\n---\n   \n').errors.join(' ')).toMatch(/no instructions/);
    expect(validateSkillMd(`---\nname: ${'n'.repeat(81)}\ndescription: d\n---\nb`).errors.join(' ')).toMatch(/longer than 80/);
    expect(validateSkillMd(md)).toEqual({ name: 'My Skill', description: 'Does things', errors: [] });
    expect(planSkillImport([{ path: 'SKILL.md', size: 1 }], read('---\nname: "!!!"\ndescription: d\n---\nb')).errors.join(' ')).toMatch(/no letters or digits/);
  });
  it('slugs and templates', () => {
    expect(slugify('  My Skill: v2! ')).toBe('my-skill-v2');
    expect(slugify('../..')).toBe('');
    expect(slugify('Ünïcödé')).toBe('unicode');
    for (const t of ['blank', 'checklist', 'workflow', 'reference'] as const) {
      const text = skillTemplate(t, 'my-skill', 'Does\nthings');
      expect(validateSkillMd(text)).toEqual({ name: 'my-skill', description: 'Does things', errors: [] });
    }
  });
});

describe('shell helpers', () => {
  it('maps app URLs to files inside the renderer folder only', async () => {
    const { resolveAppFile, APP_ORIGIN } = await import('../src/main/shell');
    const root = '/opt/app/renderer';
    // resolve(): on Windows the folder gains the current drive letter (D:\opt\app\renderer\index.html).
    expect(resolveAppFile(root, `${APP_ORIGIN}/`)).toBe(resolve(root, 'index.html'));
    expect(resolveAppFile(root, `${APP_ORIGIN}/assets/a.js?x=1#h`)).toBe(resolve(root, 'assets/a.js'));
    for (const url of [
      `${APP_ORIGIN}/../secret`, `${APP_ORIGIN}/%2e%2e/%2e%2e/etc/passwd`, `${APP_ORIGIN}/..%2f..%2fetc/passwd`, `${APP_ORIGIN}/a/%00`, `${APP_ORIGIN}/%E0%A4%A`,
      'moonpie-app://other/index.html', 'file:///etc/passwd', 'https://app/index.html', 'not a url',
    ]) {
      const r = resolveAppFile(root, url);
      expect(r === null || r.startsWith(`${resolve(root)}${sep}`), url).toBe(true);
    }
    expect(resolveAppFile(root, 'moonpie-app://other/index.html')).toBeNull();
    expect(resolveAppFile(root, 'file:///etc/passwd')).toBeNull();
    expect(resolveAppFile(root, `${APP_ORIGIN}/..%2f..%2fetc/passwd`)).toBeNull();
    expect(resolveAppFile(root, `${APP_ORIGIN}/a/%00`)).toBeNull();
  });
  it('only hands http(s) and mailto links to the system', async () => {
    const { isAllowedExternal, CSP } = await import('../src/main/shell');
    for (const ok of ['https://example.com/x', 'http://localhost:3000', 'mailto:a@b.c']) expect(isAllowedExternal(ok), ok).toBe(true);
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'smb://host/share', 'vscode://x', 'data:text/html,x', 'https://user:pw@evil.com', 'ms-msdt:/id', '', 'nope']) expect(isAllowedExternal(bad), bad).toBe(false);
    expect(CSP).toContain("default-src 'none'");
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).not.toMatch(/script-src[^;]*unsafe/);
    // The renderer reaches no network: only blob: URLs of files main read (media cards, Studio).
    expect(CSP).toContain('connect-src blob:;');
    expect(CSP).not.toMatch(/connect-src[^;]*(https?:|\*|'self')/);
  });
  it('grants the microphone (audio only) to the app page and nothing else to anyone', async () => {
    const { allowPermissionRequest, allowPermissionCheck, APP_ORIGIN } = await import('../src/main/shell');
    const page = `${APP_ORIGIN}/index.html`;
    expect(allowPermissionRequest('media', { requestingUrl: page, mediaTypes: ['audio'] })).toBe(true);
    expect(allowPermissionRequest('media', { requestingUrl: page, mediaTypes: ['audio'], securityOrigin: APP_ORIGIN })).toBe(true);
    // The camera, the screen, or audio and video together: no.
    expect(allowPermissionRequest('media', { requestingUrl: page, mediaTypes: ['video'] })).toBe(false);
    expect(allowPermissionRequest('media', { requestingUrl: page, mediaTypes: ['audio', 'video'] })).toBe(false);
    expect(allowPermissionRequest('media', { requestingUrl: page, mediaTypes: [] })).toBe(false);
    // Another origin (a page that got in somehow, a look-alike scheme or host): no.
    for (const url of ['https://evil.example/', 'moonpie-app://other/index.html', 'moonpie-app://app.evil/x', 'file:///index.html', '']) {
      expect(allowPermissionRequest('media', { requestingUrl: url, mediaTypes: ['audio'] }), url).toBe(false);
    }
    expect(allowPermissionRequest('media', { requestingUrl: page, mediaTypes: ['audio'], securityOrigin: 'https://evil.example' })).toBe(false);
    for (const p of ['geolocation', 'notifications', 'display-capture', 'clipboard-read', 'openExternal', 'pointerLock', 'midi']) {
      expect(allowPermissionRequest(p, { requestingUrl: page, mediaTypes: ['audio'] }), p).toBe(false);
    }
    expect(allowPermissionCheck('clipboard-sanitized-write', 'https://x')).toBe(true);
    expect(allowPermissionCheck('media', APP_ORIGIN, { mediaType: 'audio' })).toBe(true);
    expect(allowPermissionCheck('media', APP_ORIGIN, { mediaType: 'video' })).toBe(false);
    expect(allowPermissionCheck('media', 'https://evil.example', { mediaType: 'audio' })).toBe(false);
    expect(allowPermissionCheck('geolocation', APP_ORIGIN)).toBe(false);
  });
});

describe('server-api helpers', () => {
  it('extracts the key id', () => {
    expect(keyIdOf('mp_ab12cd34_secretsecretsecret')).toBe('ab12cd34');
    expect(keyIdOf('strata_legacykey')).toBeNull();
    expect(keyIdOf(null)).toBeNull();
    expect(llmBaseUrl('https://a.b/')).toBe('https://a.b/v1');
  });
  it('unwraps harness events from plain and wrapped frames', () => {
    const e = { type: 'text_delta', agentId: 'a', rootAgentId: 'a', seq: 1, id: 'x', ts: 1, messageId: 'm', text: 'hi' };
    expect(unwrapEvent(JSON.stringify(e))).toEqual(e);
    expect(unwrapEvent(JSON.stringify({ type: 'pool_agent_event', taskId: 't', event: e }))).toEqual(e);
    expect(unwrapEvent(JSON.stringify({ event: e }))).toEqual(e);
    expect(unwrapEvent('{"type":"ping"}')).toBeNull();
    expect(unwrapEvent('not json')).toBeNull();
    expect(unwrapEvent('null')).toBeNull();
  });
  it('reads server-sent events across chunk boundaries', async () => {
    const chunks = [': queue 2\n\nid: 1\nevent: msg\ndata: {"a":', '1}\n\ndata: line1\r\ndata: line2\r\n\r\n', 'data: tail-without-blank-line\n'];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
        c.close();
      },
    });
    const got = [];
    for await (const f of readSse(body)) got.push(f);
    expect(got).toEqual([{ id: '1', event: 'msg', data: '{"a":1}' }, { id: '1', event: 'message', data: 'line1\nline2' }]);
  });
});

describe('diagnostics', () => {
  it('contains no secret and shortens home paths', () => {
    const settings = defaultSettings();
    settings.servers = [{ id: 's1', name: 'Studio', url: 'https://mp.example.com', keyTail: 'WXYZ', hasKey: true, scopes: ['llm'], lastOkAt: 1, updateUrl: null }];
    settings.recentFolders = ['/home/me/code/app'];
    const text = buildDiagnostics({
      app: { version: '0.1.0', electron: '45', chrome: '1', node: '24', platform: 'linux', arch: 'x64', dataDir: '/home/me/.config/Moon-Pie', defaultDataDir: '/home/me/.config/Moon-Pie', homeDir: '/home/me', packaged: true, secrets: { available: true, backend: 'gnome_libsecret', weak: false, persistent: true } },
      settings,
      sessions: { total: 3, running: 1, archived: 0 },
      fleets: { total: 0, running: 0 },
      ssh: [{ hostId: 'h', state: 'idle', connections: 0 }],
      mcp: [{ name: 'gh', headers: { Authorization: 'Bearer ghp_abcdefghijklmnop1234' } }],
      computer: {},
      update: {},
      secretNames: ['server:s1', 'ssh:h'],
      logTail: ['2026 INFO used key mp_ab12cd34_SECRETSECRETSECRETSECRET at /home/me/x'],
    });
    const report = JSON.parse(text);
    expect(text).not.toContain('SECRETSECRETSECRET');
    expect(text).not.toContain('ghp_abcdefghijklmnop1234');
    expect(text).not.toContain('/home/me');
    expect(report.settings.recentFolders).toEqual(['~/code/app']);
    expect(report.settings.servers[0]).toMatchObject({ name: 'Studio', keyTail: 'WXYZ', hasKey: true });
    expect(report.keychainEntries).toEqual(['server:s1', 'ssh:h']);
    expect(report.log[0]).toContain('mp_***');
    expect(report.sessions.total).toBe(3);
  });
});

import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalEnvironment } from '../src/env/local.js';
import { applyEdit, editTool, lsTool, multiEditTool, readTool, writeTool, globTool, grepTool } from '../src/tools/index.js';
import { makeCtx } from './helpers/ctx.js';
import { read, tmpDir, write } from './helpers/tmp.js';

describe('applyEdit', () => {
  it('replaces a unique match', () => {
    expect(applyEdit('a b c', { old_string: 'b', new_string: 'X' })).toEqual({ ok: true, content: 'a X c', replacements: 1 });
  });

  it('refuses ambiguous matches and lists the lines', () => {
    const r = applyEdit('x = 1\ny = 2\nx = 1\n', { old_string: 'x = 1', new_string: 'x = 3' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/matches 2 places \(lines 1, 3\).*replace_all/s);
  });

  it('replaces all with replace_all', () => {
    expect(applyEdit('a.a.a', { old_string: 'a', new_string: 'bb', replace_all: true })).toEqual({ ok: true, content: 'bb.bb.bb', replacements: 3 });
  });

  it('treats $ sequences in the replacement literally', () => {
    const r = applyEdit('price', { old_string: 'price', new_string: "$& $1 $$ $'" });
    expect(r).toMatchObject({ ok: true, content: "$& $1 $$ $'" });
    const all = applyEdit('p p', { old_string: 'p', new_string: '$&', replace_all: true });
    expect(all).toMatchObject({ ok: true, content: '$& $&' });
  });

  it('rejects identical old and new strings', () => {
    expect(applyEdit('abc', { old_string: 'b', new_string: 'b' })).toMatchObject({ ok: false });
  });

  it('rejects an empty old_string on a non-empty file but allows it on an empty one', () => {
    expect(applyEdit('content', { old_string: '', new_string: 'x' }).ok).toBe(false);
    expect(applyEdit('', { old_string: '', new_string: 'x' })).toMatchObject({ ok: true, content: 'x' });
  });

  it('edits CRLF files with LF input and keeps CRLF', () => {
    const r = applyEdit('one\r\ntwo\r\nthree\r\n', { old_string: 'one\ntwo', new_string: 'uno\ndos' });
    expect(r).toMatchObject({ ok: true, content: 'uno\r\ndos\r\nthree\r\n' });
  });

  it('edits LF files when the model sends CRLF', () => {
    expect(applyEdit('one\ntwo\n', { old_string: 'one\r\ntwo', new_string: 'x\r\ny' })).toMatchObject({ ok: true, content: 'x\ny\n' });
  });

  it('explains an indentation mismatch and shows the exact text to use', () => {
    const file = 'function f() {\n    if (a) {\n        return 1;\n    }\n}\n';
    const r = applyEdit(file, { old_string: 'if (a) {\n  return 1;\n}', new_string: 'return 2;' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('lines 2-4');
      expect(r.error).toContain('differs in whitespace or indentation');
      expect(r.error).toContain('    if (a) {\n        return 1;\n    }');
    }
  });

  it('detects pasted line-number prefixes', () => {
    const r = applyEdit('alpha\nbeta\n', { old_string: '1\talpha\n2\tbeta', new_string: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/line-number prefixes/);
  });

  it('points at a similar line when the rest differs', () => {
    const r = applyEdit('const total = sum(items);\nreturn total;\n', { old_string: 'const total = sum(items);\nreturn total * 2;', new_string: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/similar line is at line 1/);
  });

  it('tolerates trailing spaces at the end of old_string when the match is unique', () => {
    expect(applyEdit('foo(bar)\n', { old_string: 'foo(bar)  ', new_string: 'baz()' })).toMatchObject({ ok: true, content: 'baz()\n' });
  });

  it('handles multi-line unicode content', () => {
    expect(applyEdit('héllo wörld\n日本語\n', { old_string: '日本語', new_string: '中文' })).toMatchObject({ ok: true, content: 'héllo wörld\n中文\n' });
  });
});

describe('edit / multi_edit / write / read tools', () => {
  it('edits a file on disk and reports a diff', async () => {
    const dir = await tmpDir();
    await write(dir, 'a.txt', 'hello world\n');
    const env = new LocalEnvironment({ cwd: dir });
    const res = await editTool.execute({ path: 'a.txt', old_string: 'world', new_string: 'moon' }, makeCtx(env));
    expect(res.isError).toBeFalsy();
    expect(await read(dir, 'a.txt')).toBe('hello moon\n');
    expect(String(res.meta?.diff)).toContain('-hello world');
    expect(String(res.meta?.diff)).toContain('+hello moon');
    expect(res.content).toContain('1 replacement');
  });

  it('fails cleanly on a missing file and suggests similar names', async () => {
    const dir = await tmpDir();
    await write(dir, 'config.json', '{}');
    const env = new LocalEnvironment({ cwd: dir });
    const res = await editTool.execute({ path: 'config.js', old_string: 'a', new_string: 'b' }, makeCtx(env));
    expect(res.isError).toBe(true);
    expect(res.content).toContain('File not found');
    expect(res.content).toContain('config.json');
  });

  it('creates a file when old_string is empty and the file is missing', async () => {
    const dir = await tmpDir();
    const env = new LocalEnvironment({ cwd: dir });
    const res = await editTool.execute({ path: 'new/dir/file.txt', old_string: '', new_string: 'fresh' }, makeCtx(env));
    expect(res.isError).toBeFalsy();
    expect(await read(dir, 'new/dir/file.txt')).toBe('fresh');
  });

  it('preserves a BOM', async () => {
    const dir = await tmpDir();
    await write(dir, 'bom.txt', '﻿key=1\n');
    const env = new LocalEnvironment({ cwd: dir });
    await editTool.execute({ path: 'bom.txt', old_string: 'key=1', new_string: 'key=2' }, makeCtx(env));
    expect(await read(dir, 'bom.txt')).toBe('﻿key=2\n');
  });

  it('refuses to edit binary files and directories', async () => {
    const dir = await tmpDir();
    await write(dir, 'bin.dat', Buffer.from([0, 1, 2, 3, 0, 255]));
    const env = new LocalEnvironment({ cwd: dir });
    expect((await editTool.execute({ path: 'bin.dat', old_string: 'a', new_string: 'b' }, makeCtx(env))).content).toMatch(/binary/);
    expect((await editTool.execute({ path: '.', old_string: 'a', new_string: 'b' }, makeCtx(env))).content).toMatch(/directory/);
  });

  it('multi_edit is atomic: a failing edit leaves the file untouched', async () => {
    const dir = await tmpDir();
    await write(dir, 'm.txt', 'one two three\n');
    const env = new LocalEnvironment({ cwd: dir });
    const bad = await multiEditTool.execute({ path: 'm.txt', edits: [{ old_string: 'one', new_string: '1' }, { old_string: 'missing', new_string: 'x' }] }, makeCtx(env));
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('edit 2 of 2');
    expect(await read(dir, 'm.txt')).toBe('one two three\n');
    const good = await multiEditTool.execute({ path: 'm.txt', edits: [{ old_string: 'one', new_string: '1' }, { old_string: '1 two', new_string: '1 2' }] }, makeCtx(env));
    expect(good.isError).toBeFalsy();
    expect(await read(dir, 'm.txt')).toBe('1 2 three\n');
  });

  it('write creates parent directories and reports create vs overwrite', async () => {
    const dir = await tmpDir();
    const env = new LocalEnvironment({ cwd: dir });
    const a = await writeTool.execute({ path: 'deep/er/x.txt', content: 'a\nb\n' }, makeCtx(env));
    expect(a.content).toMatch(/^Created .*2 lines/);
    const b = await writeTool.execute({ path: 'deep/er/x.txt', content: 'c\n' }, makeCtx(env));
    expect(b.content).toMatch(/^Overwrote/);
    expect(String(b.meta?.diff)).toContain('+c');
  });

  it('read returns numbered lines, honours offset/limit and says how to continue', async () => {
    const dir = await tmpDir();
    await write(dir, 'n.txt', Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    const env = new LocalEnvironment({ cwd: dir });
    const all = await readTool.execute({ path: 'n.txt' }, makeCtx(env));
    expect(all.content.split('\n')[0]).toBe(' 1\tline 1');
    expect(all.content).not.toContain('Showing lines');
    const part = await readTool.execute({ path: 'n.txt', offset: 10, limit: 3 }, makeCtx(env));
    expect(part.content).toBe('10\tline 10\n11\tline 11\n12\tline 12\n[Showing lines 10-12 of 50. Call read again with offset=13 to continue.]');
    const past = await readTool.execute({ path: 'n.txt', offset: 99 }, makeCtx(env));
    expect(past.isError).toBe(true);
  });

  it('read cuts on a line boundary when the output cap is hit', async () => {
    const dir = await tmpDir();
    await write(dir, 'big.txt', Array.from({ length: 2000 }, (_, i) => `row ${i + 1} ${'x'.repeat(40)}`).join('\n'));
    const env = new LocalEnvironment({ cwd: dir });
    const res = await readTool.execute({ path: 'big.txt' }, makeCtx(env, { maxOutputChars: 3000 }));
    expect(res.content.length).toBeLessThan(3200);
    const m = /Showing lines 1-(\d+) of 2000\. Call read again with offset=(\d+)/.exec(res.content)!;
    expect(Number(m[2])).toBe(Number(m[1]) + 1);
    expect(res.content).toContain(`${m[1]}\trow ${m[1]} `);
  });

  it('read returns images as image parts and refuses other binaries', async () => {
    const dir = await tmpDir();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    await write(dir, 'pixel.png', png);
    await write(dir, 'blob.bin', Buffer.from([0, 159, 146, 150, 0, 0, 1]));
    const env = new LocalEnvironment({ cwd: dir });
    const img = await readTool.execute({ path: 'pixel.png' }, makeCtx(env));
    expect(img.images).toHaveLength(1);
    expect(img.images![0]).toMatchObject({ mimeType: 'image/png', data: png.toString('base64') });
    const bin = await readTool.execute({ path: 'blob.bin' }, makeCtx(env));
    expect(bin.isError).toBe(true);
    expect(bin.content).toMatch(/binary file/);
  });

  it('read handles empty files, directories and missing files', async () => {
    const dir = await tmpDir();
    await write(dir, 'empty.txt', '');
    const env = new LocalEnvironment({ cwd: dir });
    expect((await readTool.execute({ path: 'empty.txt' }, makeCtx(env))).content).toMatch(/is empty/);
    expect((await readTool.execute({ path: '.' }, makeCtx(env))).content).toMatch(/directory/);
    expect((await readTool.execute({ path: 'nope.txt' }, makeCtx(env))).isError).toBe(true);
  });

  it('ls, glob and grep format their output relative to the working directory', async () => {
    const dir = await tmpDir();
    await write(dir, 'src/a.ts', 'export const alpha = 1;\n// TODO: later\n');
    await write(dir, 'src/b.js', 'const beta = 2;\n');
    await write(dir, 'README.md', '# hi\nTODO list\n');
    const env = new LocalEnvironment({ cwd: dir });
    const ls = await lsTool.execute({}, makeCtx(env));
    expect(ls.content).toContain('src/');
    expect(ls.content).toMatch(/README\.md\s+\(\d+ B\)/);
    const glob = await globTool.execute({ pattern: '**/*.ts' }, makeCtx(env));
    expect(glob.content).toBe(nodePath.join('src', 'a.ts'));
    const grep = await grepTool.execute({ pattern: 'TODO' }, makeCtx(env));
    expect(grep.content.split('\n').sort()).toEqual(['README.md:2: TODO list', 'src/a.ts:2: // TODO: later']);
    const files = await grepTool.execute({ pattern: 'todo', ignore_case: true, output_mode: 'files', glob: '*.ts' }, makeCtx(env));
    expect(files.content).toBe('src/a.ts');
    const count = await grepTool.execute({ pattern: 'TODO', output_mode: 'count' }, makeCtx(env));
    expect(count.content).toContain('README.md: 1');
    const none = await grepTool.execute({ pattern: 'zzzz' }, makeCtx(env));
    expect(none.content).toMatch(/No matches/);
    await fs.rm(dir, { recursive: true });
  });
});

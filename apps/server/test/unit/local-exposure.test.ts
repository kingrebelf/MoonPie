// SEC-31: what another local user can see of the data directory and of the server's environment.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureLayout, pathsFor } from '../../src/config/paths.js';
import { Database } from '../../src/db/database.js';
import { runDoctor } from '../../src/doctor.js';
import { PythonDatasetTools } from '../../src/generators/training/library/tools.js';

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'moonpie-exposure-'));
  dirs.push(dir);
  return dir;
};

/** Run `fn` with the given umask, and put the old one back. */
function withUmask<T>(mask: number, fn: () => T): T {
  const before = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(before);
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('data directory modes (SEC-31)', () => {
  it('ensureLayout under umask 000 yields 0700 directories and a data directory nobody else can list', () => {
    const paths = pathsFor(join(temp(), 'home'));
    withUmask(0, () => ensureLayout(paths));
    for (const dir of [paths.secrets, paths.db, paths.projects, paths.outputs, paths.logs, paths.state]) {
      expect((statSync(dir).mode & 0o777).toString(8), dir).toBe('700');
    }
    expect(statSync(paths.home).mode & 0o066).toBe(0);
  });

  it('tightens an existing layout that was opened up, keeping the data directory traversable', () => {
    const paths = pathsFor(temp());
    ensureLayout(paths);
    chmodSync(paths.home, 0o755);
    chmodSync(paths.outputs, 0o755);
    ensureLayout(paths);
    expect((statSync(paths.outputs).mode & 0o777).toString(8)).toBe('700');
    expect((statSync(paths.home).mode & 0o777).toString(8)).toBe('711');
  });

  it('a database created under umask 000 is 0600, and so are its -wal and -shm files', () => {
    const dir = temp();
    const file = join(dir, 'db', 'moonpie.sqlite');
    const db = withUmask(0, () => {
      const opened = new Database(file);
      opened.migrate();
      return opened;
    });
    try {
      for (const name of [file, `${file}-wal`, `${file}-shm`]) expect((statSync(name).mode & 0o777).toString(8), name).toBe('600');
    } finally {
      db.close();
    }
  });

  it('doctor flags group or other bits on the data directory', async () => {
    const paths = pathsFor(temp());
    ensureLayout(paths);
    expect((await runDoctor({ home: paths.home, network: false })).findings.find((finding) => finding.what === 'data directory permissions')).toMatchObject({ level: 'ok' });
    chmodSync(paths.outputs, 0o755);
    const finding = (await runDoctor({ home: paths.home, network: false })).findings.find((item) => item.what === 'data directory permissions');
    expect(finding).toMatchObject({ level: 'warn' });
    expect(finding?.detail).toContain(paths.outputs);
  });
});

describe('child environments (SEC-31)', () => {
  it('the dataset tool does not see a variable of the server environment', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'workers', 'train'), { recursive: true });
    writeFileSync(join(dir, 'workers', 'train', 'dataset_tools.py'), '');
    const stub = join(dir, 'python');
    writeFileSync(stub, '#!/bin/sh\ncat >/dev/null\nprintf \'{"result":{"sentinel":"%s","named":"%s"}}\\n\' "${MOONPIE_TEST_SENTINEL:-}" "${NAMED:-}"\n', { mode: 0o755 });
    process.env.MOONPIE_TEST_SENTINEL = 'leaked';
    try {
      const tools = new PythonDatasetTools(() => ({ cmd: stub, env: { NAMED: 'given' }, repo: dir }));
      expect(await tools.run('probe', {})).toEqual({ sentinel: '', named: 'given' });
    } finally {
      delete process.env.MOONPIE_TEST_SENTINEL;
    }
  });
});

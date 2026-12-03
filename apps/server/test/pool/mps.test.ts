import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PoolConfigSchema, PoolModelConfigSchema } from '../../src/pool/config.js';
import { mpsEnv } from '../../src/pool/mps.js';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('CUDA MPS for workers (OPT-F02)', () => {
  it('is off by default: no setting, no environment', () => {
    expect(PoolConfigSchema.parse({}).mps_pipe_dirs).toEqual({});
    expect(PoolModelConfigSchema.parse({}).mps).toBeUndefined();
    expect(mpsEnv(false, [1], { 1: '/run/mps/1' }, () => true)).toEqual({ env: {}, skipped: null });
  });

  it('gives a one-GPU worker the pipe directory of its card while the daemon runs', () => {
    expect(mpsEnv(true, [1], { 1: '/run/mps/1', 2: '/run/mps/2' }, (path) => path === '/run/mps/1/control')).toEqual({ env: { CUDA_MPS_PIPE_DIRECTORY: '/run/mps/1' }, skipped: null });
  });

  it('starts the worker as today when the daemon is missing, the GPU has no entry, the path is relative, or the replica is a pair', () => {
    expect(mpsEnv(true, [2], { 2: '/run/mps/2' }, () => false).skipped).toMatch(/no MPS control daemon is running for GPU 2/);
    expect(mpsEnv(true, [3], { 1: '/run/mps/1' }, () => true).skipped).toMatch(/no entry for GPU 3/);
    expect(mpsEnv(true, [1], { 1: 'mps/1' }, () => true).skipped).toMatch(/absolute/);
    expect(mpsEnv(true, [2, 1], { 1: '/a', 2: '/b' }, () => true)).toEqual({ env: {}, skipped: 'MPS is only used for one-GPU replicas' });
    expect(mpsEnv(true, [], {}, () => true).env).toEqual({});
  });

  it('checks for a real socket, not just a file of that name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-mps-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'control'), 'not a socket');
    expect(mpsEnv(true, [0], { 0: dir }).skipped).toMatch(/no MPS control daemon/);
    rmSync(join(dir, 'control'));
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(dir, 'control'), resolve));
    try {
      expect(mpsEnv(true, [0], { 0: dir })).toEqual({ env: { CUDA_MPS_PIPE_DIRECTORY: dir }, skipped: null });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses GPU keys that are not indexes', () => {
    expect(() => PoolConfigSchema.parse({ mps_pipe_dirs: { gpu1: '/x' } })).toThrow();
  });
});

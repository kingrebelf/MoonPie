import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LogLine } from '@moonpie/shared';
import { classify, cleanLine, jobExcerpt, listLogs, logPath, redactLine, relevantExcerpt, searchLog, statedLevel, tailLog, workerLogCandidates } from '../../src/admin/logs.js';
import { captureFailedJobLogs } from '../../src/generators/log-excerpt.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moonpie-logs-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lines = (texts: string[]): LogLine[] => classify(texts);

describe('redaction', () => {
  it('removes keys, tokens, passwords and URL credentials', () => {
    const samples = [
      'auth with mp_ab12cd34_Qx9vT3kLm2NpR7sW8yZ1aB4cD5eF6gH7 failed',
      'Authorization: Bearer abcDEF1234567890ghiJKL',
      'HF_TOKEN=hf_AbCdEfGhIjKlMnOpQrStUvWx',
      'using sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      'password="hunter2hunter2"',
      'fetch https://user:s3cretpass@example.com/x',
      'ghp_1234567890abcdefghijABCDEFGHIJ0123',
      'cookie: moonpie_session=Zk3Lq9Xv2Ty7Wp1Rm8Ns4Bc6Df0Gh5Jk',
      'token Zk3Lq9Xv2Ty7Wp1Rm8Ns4Bc6Df0Gh5Jk',
      'random Zk3Lq9Xv2Ty7Wp1Rm8Ns4Bc6Df0Gh5JkAa in the middle',
      'deadbeefdeadbeefdeadbeefdeadbeef00112233',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'MOONPIE_ADMIN_TOKEN=hunter2hunter2',
      'export DB_PASSWORD=hunter2hunter2',
      'OPENAI_API_KEY="hunter2hunter2"',
      'client_secret: hunter2hunter2',
      'SECRET_KEY=hunter2hunter2',
    ];
    const secrets = ['Qx9vT3kLm2NpR7sW8yZ1aB4cD5eF6gH7', 'abcDEF1234567890ghiJKL', 'AbCdEfGhIjKlMnOpQrStUvWx', 'AbCdEfGhIjKlMnOpQrStUvWxYz012345', 'hunter2hunter2', 's3cretpass', 'abcdefghijABCDEFGHIJ0123', 'Zk3Lq9Xv2Ty7Wp1Rm8Ns4Bc6Df0Gh5Jk', 'deadbeefdeadbeef', 'dozjgNryP4J3jVmNHl0w5N'];
    for (const sample of samples) {
      const out = redactLine(sample);
      expect(out, sample).toContain('[redacted]');
      for (const secret of secrets) expect(out, sample).not.toContain(secret);
    }
  });

  it('leaves ordinary log text alone', () => {
    for (const text of [
      '2026-11-28 10:00:01,123 INFO [image] image loaded in 12.3s',
      'loading Qwen3-Coder-30B-A3B-Instruct-UD-Q4_K_XL.gguf on GPU 1',
      'token 12 of 40',
      'black-forest-labs/FLUX.2-klein-4B',
      '/home/someone/moonpie-data/outputs/image/img_abc123/image.png',
      'max_tokens=512 top_k=40',
      'tokenizer_config=tokenizer.json num_tokens: 77',
      '--session-dir /tmp/run',
    ]) expect(redactLine(text)).toBe(text);
  });
});

describe('levels', () => {
  it('reads the level of python, pino, llama.cpp and supervisor lines', () => {
    expect(statedLevel('2026-11-28 10:00:01,123 ERROR [image] job img_x failed: boom')).toBe('error');
    expect(statedLevel('2026-11-28 10:00:01,123 WARNING [image] slow')).toBe('warn');
    expect(statedLevel('2026-11-28 10:00:01,123 INFO [image] ok')).toBe('info');
    expect(statedLevel('2026-11-28 10:00:01,123 DEBUG [image] detail')).toBe('debug');
    expect(statedLevel('{"level":50,"time":"x","msg":"replica failed"}')).toBe('error');
    expect(statedLevel('{"level":40,"msg":"w"}')).toBe('warn');
    expect(statedLevel('{"level":30,"msg":"i"}')).toBe('info');
    expect(statedLevel('{"level":20,"msg":"d"}')).toBe('debug');
    expect(statedLevel('torch.OutOfMemoryError: CUDA out of memory.')).toBe('error');
    expect(statedLevel('[moonpie 2026-11-28T10:00:00.000Z] starting: python worker.py')).toBe('info');
    expect(statedLevel('100%|██████████| 30/30')).toBeNull();
  });

  it('gives a traceback the level of the record it continues', () => {
    const out = lines(['2026-11-28 10:00:01,000 ERROR [image] job img_1 failed: boom', 'Traceback (most recent call last):', '  File "x.py", line 1, in <module>', '    run()', 'ValueError: boom', '2026-11-28 10:00:02,000 INFO [image] next']);
    expect(out.map((line) => line.level)).toEqual(['error', 'error', 'error', 'error', 'error', 'info']);
  });

  it('cleans progress bars, colour codes and very long lines', () => {
    expect(cleanLine('10%|#\r50%|#####\r100%|##########')).toBe('100%|##########');
    expect(cleanLine('\x1b[31mred\x1b[0m')).toBe('red');
    expect(cleanLine('x'.repeat(5000))).toHaveLength(2001);
  });
});

describe('reading files', () => {
  it('lists logs with their rotated copies and refuses links', async () => {
    writeFileSync(join(dir, 'server.log'), 'a\n');
    writeFileSync(join(dir, 'worker-image-gpu2.log'), 'b\n');
    writeFileSync(join(dir, 'worker-image-gpu2.log.1'), 'old\n');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    writeFileSync(join(dir, '.hidden.log'), 'x');
    symlinkSync('/etc/passwd', join(dir, 'passwd.log'));
    mkdirSync(join(dir, 'sub.log'));
    const files = await listLogs(dir, [{ id: 'worker-image-gpu2', kind: 'worker:image', state: 'running' }]);
    expect(files.map((file) => file.id).sort()).toEqual(['server', 'worker-image-gpu2']);
    const worker = files.find((file) => file.id === 'worker-image-gpu2');
    expect(worker).toMatchObject({ source: 'worker', size: 2, rotated: [{ index: 1, size: 4 }], service: { id: 'worker-image-gpu2', state: 'running' } });
    await expect(tailLog(dir, 'passwd')).rejects.toMatchObject({ code: 'not_found' });
    await expect(tailLog(dir, 'sub')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses names that leave the directory', () => {
    for (const bad of ['../etc/passwd', '..', 'a/b', '.hidden', 'x..y', '', 'a\\b', 'a b']) expect(() => logPath(dir, bad), bad).toThrow();
    expect(() => logPath(dir, 'server', 21)).toThrow();
    expect(logPath(dir, 'server', 2)).toBe(join(dir, 'server.log.2'));
  });

  it('tails a bounded number of lines and bytes, and follows from an offset', async () => {
    const file = join(dir, 'worker-x-gpu0.log');
    writeFileSync(file, Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n') + '\n');
    const tail = await tailLog(dir, 'worker-x-gpu0', { lines: 10 });
    expect(tail.lines.map((line) => line.text)).toEqual(Array.from({ length: 10 }, (_, i) => `line ${990 + i}`));
    expect(tail.truncated).toBe(true);
    expect(tail.offset).toBe(tail.size);
    const small = await tailLog(dir, 'worker-x-gpu0', { bytes: 1024 });
    expect(small.lines.length).toBeLessThan(200);
    expect(small.lines[0]?.text).toMatch(/^line \d+$/); // the partial first line was dropped

    appendFileSync(file, 'new one\nhalf');
    const next = await tailLog(dir, 'worker-x-gpu0', { since: tail.offset });
    expect(next.lines.map((line) => line.text)).toEqual(['new one']);
    expect(next.reset).toBe(false);
    appendFileSync(file, ' done\n');
    const after = await tailLog(dir, 'worker-x-gpu0', { since: next.offset });
    expect(after.lines.map((line) => line.text)).toEqual(['half done']);

    // Rotated underneath the follower: a fresh tail, flagged.
    writeFileSync(file, 'fresh\n');
    const rotated = await tailLog(dir, 'worker-x-gpu0', { since: after.offset });
    expect(rotated).toMatchObject({ reset: true, lines: [{ text: 'fresh' }] });
  });

  it('filters by level', async () => {
    writeFileSync(join(dir, 'w.log'), ['2026-01-01 00:00:00,0 DEBUG [w] d', '2026-01-01 00:00:00,0 INFO [w] i', '2026-01-01 00:00:00,0 WARNING [w] w', '2026-01-01 00:00:00,0 ERROR [w] e', 'Traceback (most recent call last):', '  File "a"'].join('\n') + '\n');
    expect((await tailLog(dir, 'w', { level: 'warn' })).lines.map((line) => line.level)).toEqual(['warn', 'error', 'error', 'error']);
    expect((await tailLog(dir, 'w', { level: 'error' })).lines).toHaveLength(3);
  });

  it('searches the live and rotated files, case-insensitively, after redaction', async () => {
    writeFileSync(join(dir, 'w.log.1'), 'old Needle one\nnothing\n');
    writeFileSync(join(dir, 'w.log'), 'new needle two\napi_key=needleSECRET123456789\n');
    const live = await searchLog(dir, 'w', { query: 'needle' });
    expect(live.matches.map((match) => match.text)).toEqual(['new needle two']);
    const all = await searchLog(dir, 'w', { query: 'NEEDLE', rotated: true });
    expect(all.matches.map((match) => [match.rotation, match.text])).toEqual([[1, 'old Needle one'], [0, 'new needle two']]);
    // A secret cannot be found by guessing at it.
    expect((await searchLog(dir, 'w', { query: 'needleSECRET' })).matches).toEqual([]);
    const limited = await searchLog(dir, 'w', { query: 'needle', rotated: true, limit: 1 });
    expect(limited).toMatchObject({ truncated: true, matches: [{ text: 'new needle two' }] });
    await expect(searchLog(dir, 'w', { query: ' ' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(searchLog(dir, 'w', { query: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(searchLog(dir, 'missing', { query: 'x' })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('excerpts of failed jobs', () => {
  const workerLog = [
    '2026-11-28 10:00:00,000 INFO [image] job img_other started',
    ...Array.from({ length: 60 }, (_, i) => `step ${i}`),
    '2026-11-28 10:00:05,000 ERROR [image] job img_target failed: CUDA out of memory',
    'Traceback (most recent call last):',
    '  File "engine.py", line 10, in run',
    '    pipe(prompt)',
    'torch.OutOfMemoryError: CUDA out of memory.',
    '2026-11-28 10:00:06,000 INFO [image] job img_later done',
    '2026-11-28 10:00:07,000 INFO [image] idle',
  ];

  it('keeps the record naming the job with its traceback, and lines before it', () => {
    const out = relevantExcerpt(lines(workerLog), 'img_target', 40);
    expect(out).toHaveLength(40);
    expect(out[out.length - 1]?.text).toBe('torch.OutOfMemoryError: CUDA out of memory.');
    expect(out.some((line) => line.text.includes('img_later'))).toBe(false);
    expect(out[out.length - 5]).toMatchObject({ level: 'error', text: expect.stringContaining('img_target') });
  });

  it('falls back to the last error, then to the last lines', () => {
    const noId = relevantExcerpt(lines(workerLog), 'img_unknown', 10);
    expect(noId[noId.length - 1]?.text).toBe('torch.OutOfMemoryError: CUDA out of memory.');
    expect(noId).toHaveLength(10);
    const quiet = relevantExcerpt(lines(['a', '', 'b', 'c']), 'img_x', 2);
    expect(quiet.map((line) => line.text)).toEqual(['b', 'c']);
    expect(relevantExcerpt([], 'img_x')).toEqual([]);
  });

  it('finds the worker log from the replica, the companion, or the newest log of the worker', async () => {
    expect(workerLogCandidates('image', 'image@gpu2', null)).toEqual({ exact: ['worker-image-gpu2'], prefixes: ['worker-image-'] });
    expect(workerLogCandidates('video', 'video@gpu2+1', null).exact).toEqual(['worker-video-gpu2-1']);
    expect(workerLogCandidates('3d-post', '3d-post@cpu', null).exact).toEqual(['worker-3d-post-cpu']);
    expect(workerLogCandidates('avatar', 'avatar@gpu1', 'voice').exact).toEqual(['worker-avatar-gpu1', 'worker-voice-gpu1']);
    expect(workerLogCandidates('image', null, null).exact).toEqual([]);

    writeFileSync(join(dir, 'worker-image-gpu1.log'), 'other gpu\n');
    writeFileSync(join(dir, 'worker-image-gpu2.log'), workerLog.join('\n') + '\n');
    const exact = await jobExcerpt(dir, { id: 'img_target', model: 'image', replica: 'image@gpu2' });
    expect(exact?.log_id).toBe('worker-image-gpu2');
    // No replica: the log that names the job wins over a newer one that does not.
    const guessed = await jobExcerpt(dir, { id: 'img_target', model: 'image', replica: null });
    expect(guessed?.log_id).toBe('worker-image-gpu2');
    expect(await jobExcerpt(dir, { id: 'img_target', model: 'sound', replica: null })).toBeNull();
  });

  it('is kept with a failed job after a short wait, never for incognito jobs', async () => {
    writeFileSync(join(dir, 'worker-image-gpu2.log'), workerLog.join('\n') + '\n');
    const records = new Map<string, { id: string; model: string; state: string; replica: string | null; params: { meta: Record<string, unknown> } }>([
      ['img_target', { id: 'img_target', model: 'image', state: 'failed', replica: 'image@gpu2', params: { meta: {} } }],
      ['img_secret', { id: 'img_secret', model: 'image', state: 'failed', replica: 'image@gpu2', params: { meta: {} } }],
      ['img_ok', { id: 'img_ok', model: 'image', state: 'succeeded', replica: 'image@gpu2', params: { meta: {} } }],
    ]);
    const jobs = Object.assign(new EventEmitter(), {
      get: (id: string) => records.get(id) ?? null,
      isIncognito: (id: string) => id === 'img_secret',
      patchMeta: (record: { params: { meta: Record<string, unknown> } }, patch: Record<string, unknown>) => Object.assign(record.params.meta, patch),
    });
    const ctx = { paths: { logs: dir }, log: { warn: () => undefined } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stop = captureFailedJobLogs(ctx as any, jobs as any, 10);
    for (const id of records.keys()) jobs.emit('event', id, { type: 'done', job: { id, state: records.get(id)?.state } });
    await new Promise((resolve) => setTimeout(resolve, 120));
    stop();
    const kept = records.get('img_target')?.params.meta.log_excerpt as { log_id: string; lines: LogLine[]; captured_at: number };
    expect(kept.log_id).toBe('worker-image-gpu2');
    expect(kept.lines.some((line) => line.text.includes('img_target'))).toBe(true);
    expect(kept.captured_at).toBeGreaterThan(0);
    expect(records.get('img_secret')?.params.meta.log_excerpt).toBeUndefined();
    expect(records.get('img_ok')?.params.meta.log_excerpt).toBeUndefined();
  });
});

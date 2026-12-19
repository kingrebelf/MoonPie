/**
 * Model install health: disk inspection, the CPU-only self-check runner, the doctor findings and the
 * `/api/pool/install-health*` routes, against a temporary workers directory whose "Python" is a shell script.
 * No real worker, model or GPU is involved.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InstallHealthReport, InstallHealthWorker } from '@moonpie/shared';
import { workerFindings } from '../../src/install-health/doctor.js';
import { createInstallHealthExtension, describeWorkers, discoverWorkerIds, inspectInstall, parseSelfCheckOutput, runSelfCheck } from '../../src/install-health/index.js';
import { parsePoolConfig } from '../../src/pool/config.js';
import { startTestServer, type TestServer } from '../helpers.js';

const REPORT_OK = { ok: true, worker: 'x', python: '3.11.9', executable: '/x/python', checks: [{ name: 'import:torch', ok: true, detail: '2.9.1', required: true }, { name: 'cuda', ok: false, detail: 'CUDA is not available', required: false }] };
const REPORT_BAD = { ok: false, worker: 'x', python: '3.11.9', executable: '/x/python', checks: [{ name: 'path:/w/model.pt', ok: false, detail: 'missing', required: true }] };

/** A fake interpreter: records argv and the GPU variables, then behaves by the worker script's name. */
const FAKE_PYTHON = `#!/bin/sh
script="$1"
printf '%s\\n' "$@" > "$(dirname "$0")/argv.txt"
printf 'CUDA=[%s] TOKEN=[%s] ROOT=[%s]\\n' "\${CUDA_VISIBLE_DEVICES-unset}" "\${MOONPIE_WORKER_TOKEN-unset}" "\${MOONPIE_RUNTIME-unset}" > "$(dirname "$0")/env.txt"
case "$script" in
  *good*) cat <<'EOF'
${JSON.stringify(REPORT_OK, null, 2)}
EOF
  exit 0 ;;
  *noisy*) echo "[SPARSE] some library talks on stdout"; cat <<'EOF'
${JSON.stringify(REPORT_OK, null, 2)}
EOF
  exit 0 ;;
  *bad*) echo "Traceback: something" >&2; cat <<'EOF'
${JSON.stringify(REPORT_BAD, null, 2)}
EOF
  exit 1 ;;
  *helper*) sleep 30 & cat <<'EOF'
${JSON.stringify(REPORT_OK, null, 2)}
EOF
  exit 0 ;;
  *slow*) sleep 30; exit 0 ;;
  *silent*) echo "ImportError: no module named torch" >&2; exit 1 ;;
esac
exit 3
`;

let root: string;
let workersDir: string;
let envDir: string;

function manifest(id: string, extra: Record<string, unknown> = {}): void {
  const dir = join(workersDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'worker.py'), '# fake\n');
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ id, kind: 'sound', title: `Fake ${id}`, entry: `workers/${id}/worker.py`, python_env: envDir, ...extra }));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'moonpie-ih-'));
  workersDir = join(root, 'workers');
  envDir = join(root, 'env');
  mkdirSync(join(envDir, 'bin'), { recursive: true });
  writeFileSync(join(envDir, 'bin', 'python'), FAKE_PYTHON);
  chmodSync(join(envDir, 'bin', 'python'), 0o755);
  writeFileSync(join(root, 'weights.bin'), 'w');
  manifest('good', { model_paths: [join(root, 'weights.bin'), { path: join(root, 'absent.bin'), required: false, note: 'extra voice' }], downloads: [{ size_bytes: 1000 }, { size_bytes: 24 }] });
  manifest('noisy');
  manifest('bad');
  manifest('slow');
  manifest('silent');
  mkdirSync(join(root, 'moved', 'repo'), { recursive: true });
  writeFileSync(join(root, 'moved', 'repo', 'model.bin'), 'm');
  manifest('moved', { model_paths: [join(root, 'default', 'repo', 'model.bin')], spawn: { env: { MOVED_SOURCE_DIR: join(root, 'default', 'repo') } } });
  manifest('voice-cosyvoice', { python_env: '${MOONPIE_VOICE_ENVS}/voice-cosyvoice', model_paths: ['${MOONPIE_VOICE_MODELS}/cosyvoice/llm.pt'], self_check: { binaries: ['definitely-not-a-real-binary-xyz'] } });
  // A variant manifest beside another: `good-post`.
  writeFileSync(join(workersDir, 'good', 'manifest.post.json'), JSON.stringify({ id: 'good-post', kind: '3d', entry: 'workers/good/post.py', python_env: envDir }));
  mkdirSync(join(workersDir, 'common'));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const pool = (models: Record<string, unknown> = {}) => parsePoolConfig({ workers_dir: workersDir, models });
const defOf = (id: string) => {
  const item = describeWorkers(pool(), workersDir, { home: join(root, 'home'), env: {} }).find((candidate) => candidate.id === id);
  if (!item?.def) throw new Error(`no def for ${id}: ${item?.problem}`);
  return item.def;
};

describe('discovery and disk inspection', () => {
  it('finds one id per manifest, variants included, and skips folders without one', () => {
    expect(discoverWorkerIds(workersDir)).toEqual(['bad', 'good', 'good-post', 'moved', 'noisy', 'silent', 'slow', 'voice-cosyvoice']);
    expect(discoverWorkerIds(join(root, 'nope'))).toEqual([]);
  });

  it('reports an installed worker, its optional files and its download size', () => {
    const install = inspectInstall(defOf('good'), root);
    expect(install).toMatchObject({ python_found: true, entry_found: true, required_paths: 1, required_paths_missing: 0, optional_paths_missing: 1, download_bytes: 1024, installed: true });
    expect(install.missing).toEqual([expect.stringMatching(/^Optional file: absent\.bin \(extra voice\)/)]);
  });

  it('follows a folder that config.pool.models.<id>.spawn.env moved, as the worker does', () => {
    const at = (env?: Record<string, string>) => {
      const models = env ? { moved: { kind: 'sound', spawn: { env } } } : {};
      const item = describeWorkers(pool(models), workersDir, { home: join(root, 'home'), env: {} }).find((candidate) => candidate.id === 'moved');
      return inspectInstall(item!.def!, root);
    };
    expect(at().installed).toBe(false);
    expect(at().missing).toContain(`Weight file: model.bin at ${join(root, 'default', 'repo', 'model.bin')}`);
    expect(at({ MOVED_SOURCE_DIR: join(root, 'moved', 'repo') })).toMatchObject({ installed: true, required_paths_missing: 0 });
  });

  it('names what an uninstalled optional worker lacks, in plain English', () => {
    const install = inspectInstall(defOf('voice-cosyvoice'), root);
    expect(install.installed).toBe(false);
    expect(install.missing[0]).toMatch(/^Python environment: .*voice-cosyvoice\/bin\/python was not found/);
    expect(install.missing.some((line) => /^Weight file: llm\.pt at /.test(line))).toBe(true);
    expect(install.missing).toContain('Tool: definitely-not-a-real-binary-xyz is not on PATH');
    expect(install.download_bytes).toBeNull();
  });
});

describe('parseSelfCheckOutput', () => {
  it('reads the report alone, or after other output on stdout', () => {
    expect(parseSelfCheckOutput(JSON.stringify(REPORT_OK, null, 2))).toMatchObject({ ok: true, python: '3.11.9' });
    expect(parseSelfCheckOutput(`loading...\n{not json\n${JSON.stringify(REPORT_BAD, null, 2)}\n`)?.checks).toEqual([{ name: 'path:/w/model.pt', ok: false, required: true, detail: 'missing' }]);
  });

  it('returns null for anything that is not a report', () => {
    expect(parseSelfCheckOutput('')).toBeNull();
    expect(parseSelfCheckOutput('{"hello": 1}')).toBeNull();
    expect(parseSelfCheckOutput('Traceback ...')).toBeNull();
  });
});

describe('runSelfCheck', () => {
  it('runs CPU only, with --self-check --allow-no-cuda and no worker token', async () => {
    process.env.MOONPIE_WORKER_TOKEN = 'must-not-leak-0123456789';
    try {
      const run = await runSelfCheck(defOf('good'), { timeoutMs: 10_000 });
      expect(run).toMatchObject({ outcome: 'pass', exit_code: 0, python: '3.11.9', error: null });
      expect(run.checks).toHaveLength(2);
    } finally {
      delete process.env.MOONPIE_WORKER_TOKEN;
    }
    const argv = readFileSync(join(envDir, 'bin', 'argv.txt'), 'utf8').trim().split('\n');
    expect(argv.slice(-2)).toEqual(['--self-check', '--allow-no-cuda']);
    expect(argv[0]).toMatch(/workers\/good\/worker\.py$/);
    const env = readFileSync(join(envDir, 'bin', 'env.txt'), 'utf8');
    expect(env).toContain('CUDA=[]');
    expect(env).toContain('TOKEN=[unset]');
    // The path roots reach the worker, as when the pool starts it.
    expect(env).toMatch(/ROOT=\[.+\/runtime\]/);
  });

  it('finds the report after other stdout output', async () => {
    expect((await runSelfCheck(defOf('noisy'), { timeoutMs: 10_000 })).outcome).toBe('pass');
  });

  it('reports a failed check with its stderr', async () => {
    const run = await runSelfCheck(defOf('bad'), { timeoutMs: 10_000 });
    expect(run).toMatchObject({ outcome: 'fail', exit_code: 1 });
    expect(run.checks[0]).toMatchObject({ ok: false, required: true });
    expect(run.stderr_tail).toContain('Traceback');
  });

  it('stops a self-check that takes too long', async () => {
    const run = await runSelfCheck(defOf('slow'), { timeoutMs: 300 });
    expect(run.outcome).toBe('timeout');
    expect(run.duration_ms).toBeLessThan(5000);
  });

  it('does not wait for a helper the worker left behind holding its output open', async () => {
    const def = defOf('good');
    const run = await runSelfCheck({ ...def, args: [join(workersDir, 'good', 'helper.py')] }, { timeoutMs: 20_000 });
    expect(run.outcome).toBe('pass');
    expect(run.duration_ms).toBeLessThan(10_000);
  });

  it('kills a running self-check when the server shuts down', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const run = await runSelfCheck(defOf('slow'), { timeoutMs: 20_000, signal: abort.signal });
    expect(run).toMatchObject({ outcome: 'error', error: expect.stringMatching(/shutting down/) });
    expect(run.duration_ms).toBeLessThan(5000);
    expect((await runSelfCheck(defOf('good'), { signal: abort.signal })).error).toMatch(/shutting down/);
  });

  it('says so when the worker prints no report, or its Python is missing', async () => {
    const silent = await runSelfCheck(defOf('silent'), { timeoutMs: 10_000 });
    expect(silent).toMatchObject({ outcome: 'error', exit_code: 1 });
    expect(silent.stderr_tail).toContain('ImportError');
    const missing = await runSelfCheck(defOf('voice-cosyvoice'), { timeoutMs: 10_000 });
    expect(missing.outcome).toBe('error');
    expect(missing.error).toMatch(/not installed/);
  });
});

describe('doctor findings', () => {
  it('inspects only by default: an enabled worker that is not installed fails, optional ones are information', async () => {
    const raw = { workers_dir: workersDir, models: { good: { enabled: true }, 'voice-indextts': { enabled: true } } };
    const findings = await workerFindings(raw, { home: join(root, 'home'), mode: 'inspect', env: {} });
    expect(findings.find((f) => f.what === 'worker good')).toMatchObject({ level: 'ok', detail: expect.stringMatching(/^installed \(1 optional file/) });
    expect(findings.find((f) => f.what === 'worker voice-indextts')).toMatchObject({ level: 'fail', detail: expect.stringMatching(/not fully installed: Manifest:/) });
    expect(findings.find((f) => f.what.startsWith('optional worker voice-cosyvoice'))).toMatchObject({ level: 'ok', detail: expect.stringMatching(/^not set up \(Moon-Pie works without it\): Python environment/) });
    expect(findings.some((f) => f.what.endsWith('self-check'))).toBe(false);
    expect(await workerFindings(raw, { home: root, mode: 'off' })).toEqual([]);
  });

  it('runs the self-checks of enabled workers with --workers', async () => {
    const raw = { workers_dir: workersDir, models: { good: { enabled: true }, bad: { enabled: true }, slow: { enabled: false } } };
    const findings = await workerFindings(raw, { home: join(root, 'home'), mode: 'self-check', env: {}, timeoutS: 10 });
    expect(findings.find((f) => f.what === 'worker good: self-check')).toMatchObject({ level: 'ok', detail: expect.stringMatching(/^passed in/) });
    expect(findings.find((f) => f.what === 'worker bad: self-check')).toMatchObject({ level: 'fail', detail: expect.stringContaining('path:/w/model.pt: missing') });
    expect(findings.find((f) => f.what === 'worker slow')).toMatchObject({ level: 'ok', detail: 'disabled in config.pool.models' });
    expect(findings.some((f) => f.what === 'worker slow: self-check')).toBe(false);
  });
});

describe('/api/pool/install-health routes', () => {
  let server: TestServer;
  let admin: string;
  let viewer: string;
  const extension = createInstallHealthExtension({ timeoutS: 2, concurrency: 2 });

  beforeAll(async () => {
    server = await startTestServer({ config: { pool: { workers_dir: workersDir, models: { good: { enabled: true } } } } as never, app: { extensions: [extension] } });
    admin = server.createKey({ name: 'admin', scopes: ['admin', 'monitor:read'] }).key;
    viewer = server.createKey({ name: 'viewer', scopes: ['monitor:read', 'llm'] }).key;
  }, 30_000);
  afterAll(async () => server?.close());

  it('lists every worker for an admin, configured ones first, and nobody else', async () => {
    const res = await server.call('/api/pool/install-health', { key: admin });
    expect(res.status).toBe(200);
    const report = res.json as InstallHealthReport;
    expect(report).toMatchObject({ timeout_s: 2, concurrency: 2 });
    expect(report.workers[0]).toMatchObject({ id: 'good', configured: true, enabled: true, last: null, running: false });
    expect(report.workers.find((w) => w.id === 'voice-cosyvoice')).toMatchObject({ optional: true, adds: expect.any(String), configured: false });
    expect(report.workers.at(-1)?.optional).toBe(true);
    expect((await server.call('/api/pool/install-health', { key: viewer })).status).toBe(403);
    expect((await server.call('/api/pool/install-health')).status).toBe(401);
    expect((await server.call('/api/pool/install-health/good/check', { key: viewer, method: 'POST', body: {} })).status).toBe(403);
    expect((await server.call('/api/pool/install-health', { key: admin, port: server.publicPort })).status).toBe(404);
  });

  it('runs one self-check on demand and keeps the result', async () => {
    const res = await server.call('/api/pool/install-health/good/check', { key: admin, method: 'POST', body: {} });
    expect(res.status).toBe(200);
    expect((res.json as InstallHealthWorker).last).toMatchObject({ outcome: 'pass' });
    const again = (await server.call('/api/pool/install-health', { key: admin })).json as InstallHealthReport;
    expect(again.workers.find((w) => w.id === 'good')?.last?.outcome).toBe('pass');
    const audit = server.app.ctx.db.all<{ action: string; target: string | null }>("SELECT action, target FROM audit_log WHERE action LIKE 'pool.install_health%'");
    expect(audit).toEqual([{ action: 'pool.install_health.check', target: 'good' }]);
  });

  it('refuses a bad or unknown worker id', async () => {
    expect((await server.call('/api/pool/install-health/..%2Fetc/check', { key: admin, method: 'POST', body: {} })).status).toBe(400);
    expect((await server.call('/api/pool/install-health/nope/check', { key: admin, method: 'POST', body: {} })).status).toBe(404);
  });

  it('starts every installed worker at once and answers 202 without waiting', async () => {
    const res = await server.call('/api/pool/install-health/check', { key: admin, method: 'POST', body: {} });
    expect(res.status).toBe(202);
    const report = res.json as InstallHealthReport;
    expect(report.workers.filter((w) => w.running).map((w) => w.id).sort()).toEqual(expect.arrayContaining(['bad', 'slow']));
    expect(report.workers.find((w) => w.id === 'voice-cosyvoice')?.running).toBe(false);
    await extension.service().settle();
    const after = (await server.call('/api/pool/install-health', { key: admin })).json as InstallHealthReport;
    const outcome = (id: string) => after.workers.find((w) => w.id === id)?.last?.outcome;
    expect([outcome('good'), outcome('noisy'), outcome('bad'), outcome('slow'), outcome('silent')]).toEqual(['pass', 'pass', 'fail', 'timeout', 'error']);
  }, 20_000);
});


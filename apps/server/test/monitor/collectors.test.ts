import { describe, expect, it } from 'vitest';
import { GPU_QUERY_FIELDS, NvidiaSmiCollector, decodeThrottle, parseGpuApps, parseGpuEcc, parseGpuLine, parseGpuPowerLine, parseSlowdownTemps } from '../../src/monitor/collectors/gpu.js';
import { FakeProcFs, ProcHostCollector, ProcessTable, cpuPct, mountOf, parseDiskstats, parseMeminfo, parseMounts, parseNetDev, parsePidStat, parsePidStatus, parseProcStat, ramFromMeminfo } from '../../src/monitor/collectors/host.js';
import { LlamaScraper, parseLlamaMetrics, parseLlamaSlots } from '../../src/monitor/collectors/llama.js';
import { PowerCollector, parseLegacyPowerFile, parseSensorsFile, type EnergyState } from '../../src/monitor/collectors/power.js';
import { RateLimitCounter, RouteStats } from '../../src/monitor/collectors/routes-stats.js';
import { percentile } from '../../src/monitor/collectors/types.js';
import { recentRequests } from '../../src/monitor/collectors/internals.js';
import type { CommandResult, LineProcessHandlers } from '../../src/monitor/exec.js';
import { runCommand, singleFlight } from '../../src/monitor/exec.js';
import { fixture } from './helpers.js';

describe('nvidia-smi parsing (recorded on the 4 x V100 host)', () => {
  const lines = fixture('nvidia-gpu.csv').trim().split('\n');

  it('reads every GPU of the recorded query', () => {
    const gpus = lines.map((line) => parseGpuLine(line, 1000));
    expect(gpus).toHaveLength(4);
    expect(gpus[0]).toMatchObject({ index: 0, name: 'Tesla V100-PCIE-32GB', util_pct: 0, vram_used_mb: 30701, vram_total_mb: 32768, temp_c: 44, power_w: null, power_limit_w: 185, throttled: false, throttle_reasons: [], sampled_at: 1000 });
    expect(gpus[0]?.uuid).toMatch(/^GPU-/);
    // These cards are passively cooled: nvidia-smi prints [N/A] for the fan, which must stay "unknown", not 0.
    expect(gpus.every((gpu) => gpu?.fan_pct === null)).toBe(true);
    expect(gpus[0]?.pcie).toEqual({ gen: 3, gen_max: 3, width: 8 });
    expect(gpus[3]).toMatchObject({ index: 3, util_pct: 0, vram_used_mb: 29965 });
    // power comes from its own loop
    expect(fixture('nvidia-power.csv').trim().split('\n').map(parseGpuPowerLine)[0]).toEqual({ index: 0, power_w: 42.38 });
    expect(parseGpuPowerLine('1, [N/A]')).toEqual({ index: 1, power_w: null });
    expect(parseGpuPowerLine('Unable to determine the device handle')).toBeNull();
  });

  it('rejects lines that are not a reading', () => {
    expect(parseGpuLine('', 0)).toBeNull();
    expect(parseGpuLine('Unable to determine the device handle for GPU 0000:04:00.0: Unknown Error', 0)).toBeNull();
    expect(parseGpuLine('x, y', 0)).toBeNull();
    expect(parseGpuLine(new Array(GPU_QUERY_FIELDS.length).fill('[N/A]').join(', '), 0)).toBeNull();
  });

  it('keeps unreadable cells as null', () => {
    const cells = (lines[0] as string).split(', ');
    cells[6] = '[N/A]';
    cells[7] = '[Unknown Error]';
    cells[3] = '37';
    expect(parseGpuLine(cells.join(', '), 0)).toMatchObject({ temp_c: null, power_limit_w: null, util_pct: 37 });
  });

  it('decodes throttle reasons', () => {
    expect(decodeThrottle('0x0000000000000000')).toEqual({ reasons: [], throttled: false });
    expect(decodeThrottle('0x0000000000000001')).toEqual({ reasons: [], throttled: false }); // idle clocks
    expect(decodeThrottle('0x0000000000000004')).toEqual({ reasons: ['sw_power_cap'], throttled: false });
    expect(decodeThrottle('0x0000000000000060')).toEqual({ reasons: ['sw_thermal_slowdown', 'hw_thermal_slowdown'], throttled: true });
    expect(decodeThrottle('0x0000000000000008').throttled).toBe(true);
    expect(decodeThrottle('[N/A]')).toEqual({ reasons: [], throttled: false });
  });

  it('reads per-process memory, ECC counters and slowdown thresholds', () => {
    const apps = parseGpuApps(fixture('nvidia-apps.csv'));
    expect(apps.length).toBeGreaterThan(10);
    expect(apps[1]).toEqual({ gpu_uuid: 'GPU-00000000-0000-0000-0000-000000000000', pid: 3484, name: '/home/alice/engine/strata', vram_mb: 28858 });
    expect(parseGpuApps('GPU-x, 12, /opt/a, b/bin, 77\n')).toEqual([{ gpu_uuid: 'GPU-x', pid: 12, name: '/opt/a, b/bin', vram_mb: 77 }]);
    expect(parseGpuEcc(fixture('nvidia-ecc.csv')).get(2)).toEqual({ uncorrected: 0, corrected: 0 });
    expect(parseSlowdownTemps(fixture('nvidia-temperature.txt'))).toEqual([87, 87, 87, 87]);
  });
});

describe('NvidiaSmiCollector', () => {
  const every = { fast: 2, power: 5, apps: 10 };

  function harness() {
    let now = 100;
    const spawned: { args: string[]; handlers: LineProcessHandlers; stopped: boolean }[] = [];
    const commands: string[][] = [];
    const collector = new NvidiaSmiCollector({
      binary: 'nvidia-smi',
      now: () => now,
      restartMs: 5,
      maxRestartMs: 10,
      spawn: (_cmd, args, handlers) => {
        const entry = { args, handlers, stopped: false };
        spawned.push(entry);
        return { stop: () => (entry.stopped = true) };
      },
      run: async (_cmd, args): Promise<CommandResult> => {
        commands.push(args);
        if (args[0] === '-q') return { ok: true, stdout: fixture('nvidia-temperature.txt'), error: null };
        return { ok: true, stdout: fixture('nvidia-ecc.csv'), error: null };
      },
    });
    const loop = (kind: 'fast' | 'power' | 'apps') => {
      const wanted = kind === 'fast' ? 'utilization.gpu' : kind === 'power' ? 'index,power.draw' : 'query-compute-apps';
      return spawned.filter((entry) => !entry.stopped && (entry.args[0] ?? '').includes(wanted)).at(-1);
    };
    const feed = (kind: 'fast' | 'power' | 'apps', name: string): void => {
      for (const line of fixture(name).trim().split('\n')) loop(kind)?.handlers.onLine(line);
    };
    return { collector, spawned, commands, loop, feed, setNow: (value: number) => (now = value) };
  }

  it('switches to another binary while running, and off and on again', () => {
    const cmds: string[] = [];
    const spawned: { cmd: string; stopped: boolean }[] = [];
    const collector = new NvidiaSmiCollector({
      binary: 'nvidia-smi',
      now: () => 100,
      spawn: (cmd, _args, _handlers) => {
        const entry = { cmd, stopped: false };
        spawned.push(entry);
        cmds.push(cmd);
        return { stop: () => (entry.stopped = true) };
      },
      run: async (cmd): Promise<CommandResult> => {
        cmds.push(`run:${cmd}`);
        return { ok: false, stdout: '', error: 'x' };
      },
    });
    const live = (): string[] => spawned.filter((entry) => !entry.stopped).map((entry) => entry.cmd);
    collector.setBinary('/a/nvidia-smi'); // before start: remembered, nothing launched
    expect(spawned).toHaveLength(0);
    collector.start(every);
    expect(live()).toEqual(['/a/nvidia-smi', '/a/nvidia-smi', '/a/nvidia-smi']);
    collector.setBinary('/a/nvidia-smi'); // unchanged: the loops are left alone
    expect(spawned).toHaveLength(3);
    collector.setBinary('/b/nvidia-smi');
    expect(live()).toEqual(['/b/nvidia-smi', '/b/nvidia-smi', '/b/nvidia-smi']);
    expect(collector.read(100).gpus).toEqual([]);
    expect(collector.health()).toMatchObject({ ok: false, note: 'waiting for the first GPU reading' });
    collector.setBinary('');
    expect(live()).toEqual([]);
    collector.read(101);
    expect(collector.health()).toMatchObject({ ok: true, note: 'GPU sampling is disabled (monitor.nvidia_smi is empty)' });
    collector.setBinary('/c/nvidia-smi'); // sampling was wanted all along: it comes back
    expect(live()).toEqual(['/c/nvidia-smi', '/c/nvidia-smi', '/c/nvidia-smi']);
    collector.stop();
    collector.setBinary('/d/nvidia-smi'); // stopped: stays stopped
    expect(live()).toEqual([]);
  });

  it('runs three loop processes and merges what they print', async () => {
    const { collector, spawned, commands, loop, feed } = harness();
    collector.start(every);
    collector.start(every); // same intervals: no new processes
    expect(spawned).toHaveLength(3);
    expect(loop('fast')?.args.slice(-2)).toEqual(['-lms', '2000']);
    expect(loop('power')?.args.slice(-2)).toEqual(['-lms', '5000']);
    expect(loop('apps')?.args.slice(-2)).toEqual(['-lms', '10000']);
    expect(collector.read(100).gpus).toEqual([]);
    expect(collector.health()).toMatchObject({ ok: false, note: 'waiting for the first GPU reading' });
    feed('fast', 'nvidia-gpu.csv');
    loop('fast')?.handlers.onLine('garbage');
    // no power reading yet: unknown, not zero
    expect(collector.read(101).gpus.map((gpu) => [gpu.index, gpu.power_w])).toEqual([[0, null], [1, null], [2, null], [3, null]]);
    feed('power', 'nvidia-power.csv');
    feed('apps', 'nvidia-apps.csv');
    const read = collector.read(101);
    expect(read.gpus.every((gpu) => typeof gpu.power_w === 'number' && gpu.power_w > 10)).toBe(true);
    expect(read.apps.length).toBeGreaterThan(10);
    expect(collector.health()).toMatchObject({ ok: true, note: null });
    await collector.refreshRare(101);
    await collector.refreshRare(102);
    expect(collector.read(101).slowdown).toEqual([87, 87, 87, 87]);
    expect(collector.read(101).ecc.get(0)).toEqual({ uncorrected: 0, corrected: 0 });
    // thresholds do not change: they are read once
    expect(commands.filter((args) => args[0] === '-q')).toHaveLength(1);
    collector.stop();
    expect(spawned.every((entry) => entry.stopped)).toBe(true);
  });

  it('a new round of per-process rows replaces the last one, and silence means no processes', () => {
    const { collector, loop, feed, setNow } = harness();
    collector.start(every);
    feed('fast', 'nvidia-gpu.csv');
    feed('apps', 'nvidia-apps.csv');
    const first = collector.read(100).apps.length;
    setNow(110);
    feed('fast', 'nvidia-gpu.csv');
    loop('apps')?.handlers.onLine('GPU-x, 42, /usr/bin/python3, 512');
    loop('apps')?.handlers.onLine('GPU-x, 43, /usr/bin/python3, 256');
    expect(first).toBeGreaterThan(2);
    expect(collector.read(110).apps.map((app) => app.pid)).toEqual([42, 43]);
    setNow(140); // three rounds without a row: every process has gone
    feed('fast', 'nvidia-gpu.csv');
    expect(collector.read(140).apps).toEqual([]);
    collector.stop();
  });

  it('changing the tick interval restarts only the fast loop', () => {
    const { collector, spawned, loop } = harness();
    collector.start({ ...every, fast: 5 });
    const before = loop('fast');
    collector.start(every);
    expect(spawned).toHaveLength(4);
    expect(before?.stopped).toBe(true);
    expect(loop('fast')?.args.slice(-2)).toEqual(['-lms', '2000']);
    // the old process exiting must not trigger a restart or a health note
    before?.handlers.onExit('killed by SIGTERM');
    before?.handlers.onLine('0, GPU-old, late line, 1, 1, 1, 1, 1, 1, 0x0, 3, 3, 16');
    expect(collector.read(100).gpus).toEqual([]);
    expect(collector.health().note ?? '').not.toContain('SIGTERM');
    collector.stop();
  });

  it('a dead nvidia-smi is a health note and is restarted; stale readings are dropped', async () => {
    const { collector, spawned, loop, feed, setNow } = harness();
    collector.start(every);
    feed('fast', 'nvidia-gpu.csv');
    feed('power', 'nvidia-power.csv');
    expect(collector.read(100).gpus).toHaveLength(4);
    // the power loop dies: readings stay, power goes stale, and health says why
    loop('power')?.handlers.onExit('exit 9');
    expect(collector.read(101).gpus[0]?.power_w).toBeGreaterThan(10);
    expect(collector.health()).toMatchObject({ ok: true, note: 'power loop: nvidia-smi exit 9' });
    setNow(120);
    feed('fast', 'nvidia-gpu.csv');
    expect(collector.read(120).gpus[0]?.power_w).toBeNull();
    // the fast loop dies
    loop('fast')?.handlers.onExit('not found');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(spawned.length).toBeGreaterThanOrEqual(5);
    setNow(200);
    expect(collector.read(200).gpus).toEqual([]);
    expect(collector.read(200).apps).toEqual([]);
    expect(collector.health().ok).toBe(false);
    collector.stop();
  });

  it('reports why there is no data when the binary is missing', () => {
    const { collector, loop } = harness();
    collector.start(every);
    loop('fast')?.handlers.onExit('not found');
    collector.read(100);
    expect(collector.health()).toMatchObject({ ok: false, note: 'nvidia-smi not found' });
    collector.stop();
  });

  it('an empty binary disables sampling without throwing', () => {
    const collector = new NvidiaSmiCollector({ binary: '', spawn: () => { throw new Error('must not spawn'); }, run: async () => ({ ok: false, stdout: '', error: 'x' }) });
    collector.start(every);
    expect(collector.read(1).gpus).toEqual([]);
    expect(collector.health()).toMatchObject({ ok: true, note: 'GPU sampling is disabled (monitor.nvidia_smi is empty)' });
  });
});

describe('command runner', () => {
  it('reports a missing binary and a timeout instead of throwing', async () => {
    expect(await runCommand('/nonexistent/binary-xyz', [], 1000)).toMatchObject({ ok: false, error: 'not found' });
    expect(await runCommand('sleep', ['5'], 100)).toMatchObject({ ok: false, error: 'timed out' });
    expect(await runCommand('echo', ['hi'], 1000)).toEqual({ ok: true, stdout: 'hi\n', error: null });
  });

  it('never runs the same command twice at once', async () => {
    let running = 0;
    let max = 0;
    let calls = 0;
    const run = singleFlight(async () => {
      calls += 1;
      running += 1;
      max = Math.max(max, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return { ok: true, stdout: '', error: null };
    });
    await Promise.all([run('a', ['1'], 10), run('a', ['1'], 10), run('a', ['1'], 10)]);
    expect([calls, max]).toEqual([1, 1]);
    await run('a', ['1'], 10);
    expect(calls).toBe(2);
  });
});

function procFixture(step: 1 | 2): FakeProcFs {
  const fs = new FakeProcFs();
  fs.files.set('/proc/stat', fixture(`proc-stat-${step}.txt`));
  fs.files.set('/proc/meminfo', fixture('proc-meminfo.txt'));
  fs.files.set('/proc/loadavg', fixture('proc-loadavg.txt'));
  fs.files.set('/proc/diskstats', fixture(`proc-diskstats-${step}.txt`));
  fs.files.set('/proc/net/dev', fixture(`proc-net-dev-${step}.txt`));
  fs.files.set('/proc/uptime', fixture('proc-uptime.txt'));
  fs.files.set('/proc/cpuinfo', 'processor\t: 0\nmodel name\t: Intel(R) Xeon(R) CPU E5-2699 v3 @ 2.30GHz\n');
  fs.files.set('/proc/mounts', '/dev/sde2 / ext4 rw 0 0\n/dev/sdc1 /mnt/raid-a xfs rw 0 0\ntmpfs /run tmpfs rw 0 0\n');
  // 72 threads on two sockets, as on the recorded host: cpus 0-17 and 36-53 are socket 0.
  const cpus: string[] = [];
  for (let cpu = 0; cpu < 72; cpu += 1) {
    cpus.push(`cpu${cpu}`);
    const socket = cpu % 36 < 18 ? 0 : 1;
    fs.files.set(`/sys/devices/system/cpu/cpu${cpu}/topology/physical_package_id`, `${socket}\n`);
    fs.files.set(`/sys/devices/system/cpu/cpu${cpu}/topology/core_id`, `${cpu % 18}\n`);
  }
  fs.dirs.set('/sys/devices/system/cpu', [...cpus, 'cpufreq', 'online']);
  fs.dirs.set('/sys/block', ['loop0', 'sda', 'sdb', 'sdc', 'sdd', 'sde', 'sdf', 'sdg', 'sdh']);
  fs.dirs.set('/sys/class/hwmon', ['hwmon1', 'hwmon2', 'hwmon3']);
  fs.dirs.set('/sys/class/hwmon/hwmon1', ['name', 'temp1_input', 'temp1_label', 'temp1_crit', 'temp2_input', 'temp2_label']);
  fs.files.set('/sys/class/hwmon/hwmon1/name', 'coretemp\n');
  fs.files.set('/sys/class/hwmon/hwmon1/temp1_input', '39000\n');
  fs.files.set('/sys/class/hwmon/hwmon1/temp1_label', 'Package id 0\n');
  fs.files.set('/sys/class/hwmon/hwmon1/temp1_crit', '88000\n');
  fs.files.set('/sys/class/hwmon/hwmon1/temp2_input', '36000\n');
  fs.files.set('/sys/class/hwmon/hwmon1/temp2_label', 'Core 0\n');
  fs.dirs.set('/sys/class/hwmon/hwmon2', ['name', 'temp1_input', 'temp1_label']);
  fs.files.set('/sys/class/hwmon/hwmon2/name', 'coretemp\n');
  fs.files.set('/sys/class/hwmon/hwmon2/temp1_input', '44000\n');
  fs.files.set('/sys/class/hwmon/hwmon2/temp1_label', 'Package id 1\n');
  fs.dirs.set('/sys/class/hwmon/hwmon3', ['name']); // a chip with no temperature
  fs.files.set('/sys/class/hwmon/hwmon3/name', 'power_meter\n');
  fs.stat.set('/', { total: 1000 * 1024 ** 3, free: 300 * 1024 ** 3, available: 250 * 1024 ** 3 });
  fs.stat.set('/mnt/raid-a', { total: 400 * 1024 ** 3, free: 20 * 1024 ** 3, available: 20 * 1024 ** 3 });
  return fs;
}

describe('host collector (recorded /proc of the same host)', () => {
  it('parses /proc/meminfo the way free(1) reports it', () => {
    const ram = ramFromMeminfo(parseMeminfo(fixture('proc-meminfo.txt')));
    // MemTotal 263959252 kB, MemAvailable 144453288 kB, Cached 76430316, Buffers 440960, Shmem 1312864, Swap 524284/16 free
    expect(ram).toEqual({ total_mb: 257773, used_mb: 116705, free_mb: 67373, available_mb: 141068, page_cache_mb: 73788, shared_mb: 1282, pinned_mb: 11, swap_total_mb: 512, swap_used_mb: 512 });
    expect(ramFromMeminfo({})).toMatchObject({ total_mb: null, used_mb: null, page_cache_mb: null, swap_used_mb: null });
  });

  it('computes CPU percentages from two /proc/stat readings', () => {
    const a = parseProcStat(fixture('proc-stat-1.txt'));
    const b = parseProcStat(fixture('proc-stat-2.txt'));
    expect(a.cpus.size).toBe(72);
    const total = cpuPct(a.total, b.total);
    expect(total.util).toBeGreaterThanOrEqual(0);
    expect(total.util).toBeLessThanOrEqual(100);
    // The total is the mean of the per-CPU figures.
    const mean = [...b.cpus.keys()].map((cpu) => cpuPct(a.cpus.get(cpu), b.cpus.get(cpu)).util ?? 0).reduce((x, y) => x + y, 0) / 72;
    expect(Math.abs((total.util as number) - mean)).toBeLessThan(1.5);
    expect(cpuPct(null, b.total)).toEqual({ util: null, iowait: null });
    expect(cpuPct(b.total, b.total)).toEqual({ util: null, iowait: null });
    expect(cpuPct({ busy: 0, iowait: 0, total: 0 }, { busy: 50, iowait: 10, total: 200 })).toEqual({ util: 25, iowait: 5 });
  });

  it('parses disk, network and mount tables', () => {
    const disks = parseDiskstats(fixture('proc-diskstats-1.txt'));
    expect(disks.get('sde')?.read).toBeGreaterThan(0);
    expect(disks.has('sde2')).toBe(true);
    const net = parseNetDev(fixture('proc-net-dev-1.txt'));
    expect(net.has('lo')).toBe(true);
    expect([...net.values()].every((entry) => Number.isFinite(entry.rx) && Number.isFinite(entry.tx))).toBe(true);
    const mounts = parseMounts('/dev/sde2 / ext4 rw 0 0\n/dev/sdc1 /mnt/raid-a xfs rw 0 0\n/dev/x /mnt/with\\040space ext4 rw 0 0\n');
    expect(mountOf('/home/user/moonpie-data/db', mounts)?.mount).toBe('/');
    expect(mountOf('/mnt/raid-a/models/a.gguf', mounts)?.device).toBe('/dev/sdc1');
    expect(mountOf('/mnt/raid-a2/x', mounts)?.mount).toBe('/');
    expect(mounts[2]?.mount).toBe('/mnt/with space');
  });

  it('builds the host section, with rates only once two readings exist', () => {
    const fs = procFixture(1);
    const host = new ProcHostCollector(fs);
    host.setWatchedPaths({ home: '/home/u/moonpie-data', models: '/mnt/raid-a/models', logs: '/home/u/moonpie-data/logs' });
    host.refreshSlow(1000);
    const first = host.collect(1000);
    expect(first.cpu).toMatchObject({ model: 'Intel(R) Xeon(R) CPU E5-2699 v3 @ 2.30GHz', cores: 36, threads: 72, util_pct: null });
    expect(first.cpu.sockets).toEqual([
      { socket: 0, threads: 36, util_pct: null, temp_c: 39 },
      { socket: 1, threads: 36, util_pct: null, temp_c: 44 },
    ]);
    expect(first.io).toEqual({ read_bps: null, write_bps: null });
    expect(first.net.rx_bps).toBeNull();
    expect(first.ram.total_mb).toBe(257773);
    expect(first.cpu.load).toHaveLength(3);
    expect(first.uptime_s).toBeGreaterThan(0);
    expect(first.temps[0]).toEqual({ chip: 'coretemp', label: 'Package id 1', temp_c: 44, crit_c: null });
    expect(first.disks.map((disk) => [disk.mount, disk.holds, disk.used_pct, disk.free_gb])).toEqual([
      ['/', ['home', 'logs'], 73.7, 250],
      ['/mnt/raid-a', ['models'], 95, 20],
    ]);

    // second reading, two seconds later (the fixtures were recorded 2 s apart)
    for (const [path, text] of procFixture(2).files) fs.files.set(path, text);
    const second = host.collect(1002);
    expect(second.cpu.util_pct).toBeGreaterThanOrEqual(0);
    expect(second.cpu.sockets.every((socket) => socket.util_pct !== null && socket.util_pct <= 100)).toBe(true);
    expect(second.io.read_bps).toBeGreaterThanOrEqual(0);
    expect(second.io.write_bps).toBeGreaterThanOrEqual(0);
    expect(second.net.rx_bps).toBeGreaterThanOrEqual(0);
    expect(second.net.interfaces.every((nic) => nic.name !== 'lo')).toBe(true);
    // whole-disk totals do not double count partitions: sde2 writes are inside sde's
    const a = parseDiskstats(fixture('proc-diskstats-1.txt'));
    const b = parseDiskstats(fixture('proc-diskstats-2.txt'));
    const written = ['sda', 'sdb', 'sdc', 'sdd', 'sde', 'sdf', 'sdg', 'sdh'].reduce((sum, name) => sum + ((b.get(name)?.written ?? 0) - (a.get(name)?.written ?? 0)), 0);
    expect(second.io.write_bps).toBe(Math.round(written / 2));
    expect(second.disks[0]?.write_bps).toBe(Math.round(((b.get('sde2')?.written ?? 0) - (a.get('sde2')?.written ?? 0)) / 2));
    expect(host.health().ok).toBe(true);
  });

  it('an unreadable /proc is a health note, not an exception', () => {
    const host = new ProcHostCollector(new FakeProcFs());
    host.refreshSlow(1);
    const sample = host.collect(1);
    expect(sample.cpu.util_pct).toBeNull();
    expect(sample.ram.total_mb).toBeNull();
    expect(sample.disks).toEqual([]);
    expect(host.health()).toMatchObject({ ok: false, note: 'cannot read /proc/stat, /proc/meminfo' });
  });
});

describe('process table', () => {
  it('parses the recorded stat and status of a llama-server', () => {
    const stat = parsePidStat(fixture('proc-pid-stat.txt'));
    expect(stat?.ppid).toBeGreaterThan(0);
    expect(stat?.cpu_ticks).toBeGreaterThan(0);
    const status = parsePidStatus(fixture('proc-pid-status.txt'));
    expect(status?.anon_mb).toBeGreaterThan(100);
    expect(status?.shared_mb).toBeGreaterThan(0);
    expect(parsePidStat('12 (a b) c) S 7 1 1 0 -1 0 0 0 0 0 5 6 0 0')).toEqual({ ppid: 7, cpu_ticks: 11 });
    expect(parsePidStatus('Name:\tkthreadd\nState:\tS\n')).toBeNull();
  });

  it('attributes descendants to their supervised root and counts shared pages once', () => {
    const fs = new FakeProcFs();
    const proc = (pid: number, ppid: number, anonKb: number, fileKb: number, ticks: number): void => {
      fs.files.set(`/proc/${pid}/stat`, `${pid} (python worker) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 ${ticks} 0 0 0`);
      fs.files.set(`/proc/${pid}/status`, `Name:\tx\nVmRSS:\t${anonKb + fileKb} kB\nRssAnon:\t${anonKb} kB\nRssFile:\t${fileKb} kB\nRssShmem:\t0 kB\nVmLck:\t0 kB\nVmPin:\t1024 kB\n`);
    };
    proc(1, 0, 10, 10, 0);
    proc(100, 1, 1024 * 100, 1024 * 10, 100); // the server
    proc(200, 100, 1024 * 1000, 1024 * 3000, 500); // worker rank 0
    proc(201, 200, 1024 * 500, 1024 * 3000, 500); // worker rank 1 maps the same 3 GB
    proc(300, 1, 1024 * 50, 0, 0); // somebody else's
    fs.dirs.set('/proc', ['1', '100', '200', '201', '300', 'meminfo', 'self']);
    const table = new ProcessTable(fs);
    const roots = new Set([100, 200]);
    expect(table.ownerOf(201, roots)).toBe(200);
    expect(table.ownerOf(200, roots)).toBe(200);
    expect(table.ownerOf(300, roots)).toBeNull();
    expect(table.ownerOf(99999, roots)).toBeNull();
    table.scan(roots);
    const first = table.usage(roots, 10);
    expect(first.get(200)).toEqual({ processes: 2, rss_mb: 4500, pinned_mb: 2, cpu_pct: null });
    expect(first.get(100)).toMatchObject({ processes: 1, rss_mb: 110 });
    proc(200, 100, 1024 * 1000, 1024 * 3000, 700); // 200 ticks in 10 s = 20 % of a core
    proc(201, 200, 1024 * 500, 1024 * 3000, 600);
    expect(table.usage(roots, 20).get(200)?.cpu_pct).toBe(30);
    // a tree that died simply has no entry
    fs.files.delete('/proc/200/status');
    fs.files.delete('/proc/201/status');
    expect(table.usage(new Set([200]), 30).has(200)).toBe(false);
  });
});

describe('power collector', () => {
  const sensors = JSON.parse(fixture('sensors.json')) as { time: number };
  const energy = (): EnergyState => ({ kwh: 0, since: 0, day: '1970-01-01', day_kwh: 0 });
  const options = { sensorsFile: '/state/sensors.json', legacyFile: null, staleS: 30, pricePerKwh: 0.12, currency: 'USD' };
  // Four boards drawing 286.5 W together.
  const watts = [41.7, 47.4, 47.2, 150.2];
  const gpus = fixture('nvidia-gpu.csv').trim().split('\n').map((line) => parseGpuLine(line, 0)).filter((gpu) => gpu !== null).map((gpu, index) => ({ ...gpu, power_w: watts[index] ?? null }));

  it('reads the real output of moonpie-sensors', () => {
    const reading = parseSensorsFile(sensors, sensors.time + 2, 30);
    expect(reading?.wall).toMatchObject({ watts: 459, avg_w: 402, min_w: 351, max_w: 566, period_s: 300 });
    expect(reading?.cpu_packages_w).toEqual({ '0': 56.3, '1': 58.7 });
    expect(reading?.dram_sockets_w).toEqual({ '0': 14.6, '1': 13.6 });
    expect(reading?.psus).toEqual([{ psu: 1, output_w: 6, status: 'ok' }, { psu: 2, output_w: 255, status: 'ok' }]);
    expect(reading?.fans).toHaveLength(8);
    // board temperatures from the BMC sensor records, in the BMC's order
    expect(reading?.bmc_temps.slice(0, 3)).toEqual([{ name: '01-Inlet Ambient', temp_c: 22 }, { name: '02-CPU 1', temp_c: 40 }, { name: '03-CPU 2', temp_c: 40 }]);
    expect(reading?.bmc_temps.length).toBeGreaterThan(10);
    expect(parseSensorsFile({ schema: 2, time: 1 }, 1, 30)).toBeNull();
    expect(parseSensorsFile('nope', 1, 30)).toBeNull();
  });

  it('breaks wall power down and prices it', () => {
    const collector = new PowerCollector(options, energy(), () => sensors);
    const power = collector.collect(sensors.time + 1, gpus, 30);
    expect(power).toMatchObject({ basis: 'wall', total_w: 459, wall_w: 459, gpus_w: 286.5, cpu_w: 115, dram_w: 28.2, other_w: 29.3, gpu_power_limit_w: 740, currency: 'USD', price_per_kwh: 0.12 });
    expect(power.cost_per_hour).toBeCloseTo(0.0551, 4);
    expect(power.sources).toEqual({ wall: 'BMC power meter (IPMI DCMI, AC input)', cpu: 'Intel RAPL energy counters (powercap)', dram: 'Intel RAPL energy counters (powercap)', gpu: 'nvidia-smi board power' });
    expect(power.sensors).toMatchObject({ present: true, stale: false, age_s: 1 });
    expect(collector.health()).toMatchObject({ ok: true, note: null });
  });

  it('puts BMC temperatures in the snapshot and drops stale, failed or impossible ones', () => {
    const doc = sensors as unknown as { time: number; temps: { status: string; time: number; units: { name: unknown; temp_c: unknown }[] } };
    const power = new PowerCollector(options, energy(), () => sensors).collect(sensors.time + 1, gpus, 30);
    expect(power.bmc_temps).toContainEqual({ name: '11-P/S 2', temp_c: 49 });
    expect(power.bmc_temps).toHaveLength(doc.temps.units.length);
    // the slow IPMI cycle may be a couple of minutes old while the file itself is fresh
    const aged = { ...doc, temps: { ...doc.temps, time: doc.time - 150 } };
    expect(parseSensorsFile(aged, doc.time + 1, 30)?.bmc_temps).toHaveLength(doc.temps.units.length);
    expect(parseSensorsFile({ ...doc, temps: { ...doc.temps, time: doc.time - 400 } }, doc.time + 1, 30)?.bmc_temps).toEqual([]);
    expect(parseSensorsFile({ ...doc, temps: { status: 'unavailable', note: 'disabled with --no-temps', time: doc.time, units: [] } }, doc.time + 1, 30)?.bmc_temps).toEqual([]);
    const odd = { ...doc, temps: { ...doc.temps, units: [{ name: 'ok', temp_c: 31.26 }, { name: 'glitch', temp_c: 255 }, { name: '', temp_c: 30 }, { name: 'text', temp_c: 'hot' }, { name: 7, temp_c: 30 }, null] } };
    expect(parseSensorsFile(odd, doc.time + 1, 30)?.bmc_temps).toEqual([{ name: 'ok', temp_c: 31.3 }]);
    // no helper, or the legacy power file: an empty list, never undefined
    expect(new PowerCollector(options, energy(), () => null).collect(1000, gpus, 30).bmc_temps).toEqual([]);
  });

  it('falls back to GPU board power without a sensors file, and says so', () => {
    const collector = new PowerCollector(options, energy(), () => null);
    const power = collector.collect(1000, gpus, 30);
    expect(power).toMatchObject({ basis: 'gpus', total_w: 286.5, wall_w: null, cpu_w: null, dram_w: null, other_w: null, psus: [] });
    expect(power.sources).toEqual({ wall: null, cpu: null, dram: null, gpu: 'nvidia-smi board power' });
    expect(power.sensors).toMatchObject({ present: false, stale: false, age_s: null });
    expect(collector.health()).toMatchObject({ ok: true });
    expect(new PowerCollector(options, energy(), () => null).collect(1, [], 30)).toMatchObject({ basis: 'none', total_w: null, cost_per_hour: null });
  });

  it('reads the file of the systemd unit when the data directory has none', () => {
    const collector = new PowerCollector({ ...options, fallbackSensorsFile: '/run/moonpie-sensors/sensors.json' }, energy(), (file) => (file.startsWith('/run/') ? sensors : null));
    const power = collector.collect(sensors.time + 1, gpus, 30);
    expect(power).toMatchObject({ basis: 'wall', wall_w: 459 });
    expect(power.sensors.file).toBe('/run/moonpie-sensors/sensors.json');
  });

  it('ignores a stale file and a failed source on its own', () => {
    const collector = new PowerCollector(options, energy(), () => sensors);
    const stale = collector.collect(sensors.time + 120, gpus, 30);
    expect(stale).toMatchObject({ basis: 'gpus', wall_w: null });
    expect(stale.sensors).toMatchObject({ present: true, stale: true });
    expect(collector.health()).toMatchObject({ ok: false });
    expect(collector.health().note).toContain('stale');
    // wall meter failed, RAPL fine: the total becomes the sum of the parts
    const broken = { ...sensors, wall: { status: 'error', note: 'timed out', time: sensors.time } };
    const parts = new PowerCollector(options, energy(), () => broken).collect(sensors.time + 1, gpus, 30);
    expect(parts).toMatchObject({ basis: 'components', wall_w: null, other_w: null, total_w: 429.7 });
  });

  it('can read the legacy power.json before cutover', () => {
    const legacy = { now: { time: 500, wall_w: 573, wall_avg_w: 495, wall_min_w: 363, wall_max_w: 964, wall_period_s: 300, psus: [{ psu: 1, output_w: 6, status: 'ok' }], cpu_packages_w: { '0': 56.5, '1': 51.3 }, dram_sockets_w: { '0': 13.3, '1': 11.4 }, sources: { wall: 'HPE iLO power meter (IPMI DCMI, AC input)', cpu: 'Intel RAPL package counters' } } };
    expect(parseLegacyPowerFile(legacy, 520, 30)?.wall?.watts).toBe(573);
    expect(parseLegacyPowerFile(legacy, 600, 30)).toBeNull();
    const collector = new PowerCollector({ ...options, legacyFile: '/legacy.json' }, energy(), (file) => (file === '/legacy.json' ? legacy : null));
    expect(collector.collect(505, gpus, 30)).toMatchObject({ basis: 'wall', wall_w: 573, cpu_w: 107.8, dram_w: 24.7 });
    expect(collector.health()).toMatchObject({ ok: true, note: 'using the legacy power file' });
  });

  it('integrates energy and skips gaps', () => {
    const collector = new PowerCollector(options, energy(), () => null);
    const flat = [{ ...gpus[0]!, power_w: 3600 }];
    const day = 86400 * 20000;
    collector.collect(day + 0, flat, 30);
    collector.collect(day + 5, flat, 30);
    collector.collect(day + 10, flat, 30);
    expect(collector.energyState().kwh).toBeCloseTo(0.01, 6); // 3.6 kW for 10 s
    collector.collect(day + 1000, flat, 30); // the server was away: not counted
    expect(collector.energyState().kwh).toBeCloseTo(0.01, 6);
    collector.collect(day + 1005, [], 30); // no reading: nothing added
    expect(collector.energyState().kwh).toBeCloseTo(0.01, 6);
    collector.collect(day + 1010, flat, 30); // a reading again: the 5 s that led up to it count
    expect(collector.energyState().kwh).toBeCloseTo(0.015, 6);
    collector.collect(day + 1015, flat, 30);
    expect(collector.energyState()).toMatchObject({ day: new Date(day * 1000).toISOString().slice(0, 10) });
    expect(collector.energyState().day_kwh).toBeCloseTo(0.02, 6);
    // a new day starts its own counter
    collector.collect(day + 86400 + 1, flat, 1e9);
    expect(collector.energyState().day_kwh).toBeLessThan(collector.energyState().kwh);
  });
});

describe('llama-server scraping (recorded from a running llama-server)', () => {
  it('parses /metrics and /slots, and nothing but counts leaves /slots', () => {
    const metrics = parseLlamaMetrics(fixture('llama-metrics.txt'));
    expect(metrics).toMatchObject({ prompt_tokens_total: 33148, prompt_tokens_cached_total: 223280, tokens_predicted_total: 11533, requests_processing: 1 });
    const slots = parseLlamaSlots(fixture('llama-slots.json'));
    expect(slots).toHaveLength(4);
    expect(slots?.[0]).toEqual({ id: 0, state: 'idle', ctx_used: 4827, ctx_max: 16384 });
    expect(Object.keys(slots?.[0] ?? {})).toEqual(['id', 'state', 'ctx_used', 'ctx_max']);
    expect(parseLlamaSlots('{"error":"x"}')).toBeNull();
    expect(parseLlamaSlots('not json')).toBeNull();
    expect(parseLlamaSlots(JSON.stringify([{ id: 1, n_ctx: 100, is_processing: true, n_prompt_tokens: 40, next_token: [{ n_decoded: 10 }] }, { id: 2, n_ctx: 100, is_processing: true, n_prompt_tokens: 7, next_token: [{ n_decoded: 0 }] }]))).toEqual([
      { id: 1, state: 'generating', ctx_used: 50, ctx_max: 100 },
      { id: 2, state: 'reading', ctx_used: 7, ctx_max: 100 },
    ]);
  });

  it('turns counter deltas into rates and survives a restart of the upstream', async () => {
    let prompt = 1000;
    let cached = 5000;
    let predicted = 200;
    let slotsOk = true;
    const scraper = new LlamaScraper(async (url) => {
      if (url.endsWith('/slots')) return slotsOk ? fixture('llama-slots.json') : null;
      return `llamacpp:prompt_tokens_total ${prompt}\nllamacpp:prompt_tokens_cached_total ${cached}\nllamacpp:tokens_predicted_total ${predicted}\n`;
    });
    const targets = [{ id: 'm@gpu0', url: 'http://127.0.0.1:1/' }];
    await scraper.poll(targets, 100);
    expect(scraper.get('m@gpu0')).toMatchObject({ tokens_in_per_s: null, tokens_out_per_s: null, metrics_age_s: 0 });
    prompt += 300;
    cached += 900;
    predicted += 100;
    await scraper.poll(targets, 102);
    expect(scraper.get('m@gpu0')).toMatchObject({ tokens_in_per_s: 150, tokens_out_per_s: 50, window_prompt: 300, window_cached: 900 });
    expect(scraper.get('m@gpu0')?.slots).toHaveLength(4);
    // restart: counters fall back to zero
    prompt = 10;
    cached = 0;
    predicted = 5;
    slotsOk = false;
    await scraper.poll(targets, 104);
    expect(scraper.get('m@gpu0')).toMatchObject({ tokens_in_per_s: null, tokens_out_per_s: null, slots: null, window_prompt: 0 });
    await scraper.poll([], 106);
    expect(scraper.get('m@gpu0')).toBeNull();
  });

  it('an upstream that does not answer has no stats and does not throw', async () => {
    const scraper = new LlamaScraper(async () => null);
    await scraper.poll([{ id: 'x', url: 'http://127.0.0.1:1' }], 1);
    expect(scraper.get('x')).toMatchObject({ tokens_in_per_s: null, slots: null, metrics_age_s: null });
  });
});

describe('request counters', () => {
  it('counts by route and status class over five minutes', () => {
    let now = 6000;
    const stats = new RouteStats(() => now);
    for (const status of [200, 200, 404, 429, 500]) stats.record('GET /a', status);
    stats.record('GET /b', 200);
    expect(stats.window()).toEqual({ errors: { by_route: [{ route: 'GET /a', requests: 5, errors_4xx: 2, errors_5xx: 1 }], requests_5m: 6, errors_5m: 3 }, rateLimited: 1 });
    now += 400;
    stats.record('GET /b', 503);
    expect(stats.window().errors).toEqual({ by_route: [{ route: 'GET /b', requests: 1, errors_4xx: 0, errors_5xx: 1 }], requests_5m: 1, errors_5m: 1 });
    expect(stats.totals.get('GET /a')?.requests).toBe(5);
  });

  it('counts 429s thrown by a limiter without changing it', () => {
    class Limits {
      calls = 0;
      checkIp(ip: string): string {
        this.calls += 1;
        if (ip === 'bad') throw Object.assign(new Error('slow down'), { status: 429 });
        if (ip === 'odd') throw new Error('other');
        return `ok ${ip}`;
      }
    }
    const limits = new Limits();
    const counter = new RateLimitCounter(() => 100);
    const undo = counter.instrument(limits);
    expect(limits.checkIp('good')).toBe('ok good');
    expect(() => limits.checkIp('bad')).toThrow('slow down');
    expect(() => limits.checkIp('odd')).toThrow('other');
    expect([counter.total, counter.last5m(), limits.calls]).toEqual([1, 1, 3]);
    undo();
    expect(() => limits.checkIp('bad')).toThrow('slow down');
    expect(counter.total).toBe(1);
  });

  it('uncached prompt tokens per LLM call (OPT-08): successful calls with a prompt only', () => {
    const rows = [
      { time: 990, model: 'q', status: 200, queue_wait_ms: 0, ttft_ms: 300, prompt_tokens: 120, cached_tokens: 8000, output_tokens: 50 },
      { time: 991, model: 'q', status: 200, queue_wait_ms: 0, ttft_ms: 9000, prompt_tokens: 6600, cached_tokens: 0, output_tokens: 50 },
      { time: 992, model: 'q', status: 503, queue_wait_ms: 0, ttft_ms: null, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0 },
      { time: 993, model: 'image', status: 200, queue_wait_ms: 0, ttft_ms: null, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0 },
      { time: 994, model: 'q', status: 200, queue_wait_ms: 0, ttft_ms: 200, prompt_tokens: 0, cached_tokens: 500, output_tokens: 5 },
    ];
    const recent = recentRequests({ db: { all: () => rows } } as unknown as Parameters<typeof recentRequests>[0], 1000);
    expect(recent.uncached).toEqual([120, 6600, 0]);
    expect(percentile(recent.uncached, 90)).toBe(6600);
  });

  it('percentile is nearest rank', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([10, 1, 2, 3, 4, 5, 6, 7, 8, 9], 95)).toBe(10);
  });
});

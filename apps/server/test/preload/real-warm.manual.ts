// Manual check (not part of the suite): warm one real file with the preloader and report mincore before/after.
//   npx vite-node test/preload/real-warm.manual.ts <file> [mb_per_s]
import { ConfigSchema, type Config } from '@moonpie/shared';
import { PreloadService } from '../../src/preload/service.js';
import { diskOf, fincoreProbe, readMeminfo, readPsi } from '../../src/preload/system.js';

const file = process.argv[2] as string;
const rate = Number(process.argv[3] ?? 200);
const config = ConfigSchema.parse({}) as Config;
(config as unknown as { preload: unknown }).preload = { default_mode: 'warm', throttle: { mb_per_s: rate, max_streams: 1 }, pin: { dir: '/nonexistent-moonpie-preload-check' } };
const svc = new PreloadService(
  {
    config: () => config,
    models: () => [{ id: 'check', label: 'check', kind: 'llm', isLlm: true, isDefault: false, home: false, files: [file], pinSupported: false }],
    spec: () => undefined,
    replicas: () => [],
    waitingForRam: () => [],
    reserveMb: () => 4096,
    schedule: () => undefined,
    patchConfig: () => undefined,
    audit: () => undefined,
    log: { info: (_o, m) => console.log('  note:', m), warn: (_o, m) => console.log('  warn:', m) },
  },
  { stateFile: null },
);
const pct = async (): Promise<number> => {
  const res = (await fincoreProbe([file])).get(file) ?? 0;
  const st = (await import('node:fs')).statSync(file);
  return Math.round((res / st.size) * 1000) / 10;
};
console.log('disk:', diskOf(file), 'mem available MiB:', readMeminfo()?.availableMb, 'psi:', readPsi());
console.log('cached before:', await pct(), '%');
const t0 = Date.now();
svc.run('check', 'manual check');
for (;;) {
  await new Promise((r) => setTimeout(r, 1000));
  const s = (await svc.status()).models[0]!;
  if (s.progress) console.log(`  ${s.state} ${(s.progress.done_bytes / 1e9).toFixed(2)}/${(s.progress.total_bytes / 1e9).toFixed(2)} GB ${s.progress.mb_per_s} MB/s eta ${s.progress.eta_s}s`);
  if (!['queued', 'warming', 'pinning'].includes(s.state)) {
    console.log('state:', s.state, s.last_error ?? '', 'est load cold/warm s:', s.est_load_s);
    break;
  }
}
console.log('took', ((Date.now() - t0) / 1000).toFixed(1), 's; cached after:', await pct(), '%');

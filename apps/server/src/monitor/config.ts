import { z } from 'zod';
import type { MonitorPrices } from '@moonpie/shared';

/** Price basis of the savings estimate: the legacy stack's defaults. */
export const DEFAULT_PRICES: MonitorPrices = {
  currency: 'USD',
  llm_model: 'Qwen3.8-Flash (Alibaba Model Studio)',
  llm_input_per_m: 0.15,
  llm_cached_input_per_m: 0.016,
  llm_output_per_m: 0.47,
  image_each: 0.012,
  image_basis: 'FLUX.2 [dev] on fal.ai, ~1 MP',
  asset_3d_each: 0.1,
  asset_3d_basis: 'TRELLIS.2 hosted APIs (~$0.10 per model)',
  sound_each: 0.02,
  sound_basis: 'rough estimate for a hosted SFX clip',
  video_per_second: 0.04,
  video_basis: 'Wan 2.2 A14B on fal.ai, 480p',
  electricity_per_kwh: 0.12,
};

const ruleOverride = z.object({
  enabled: z.boolean().optional(),
  threshold: z.number().optional(),
  for_s: z.number().min(0).optional(),
});

/** `config.monitor`. Every field has a default; the section is re-read on every config change. */
export const MonitorConfigSchema = z.object({
  enabled: z.boolean().default(true).describe('Run the sampler. Off keeps the routes but they report no live data.'),
  fast_interval_s: z.number().min(1).max(60).default(2).describe('Seconds between samples while someone watches the live stream.'),
  idle_interval_s: z.number().min(1).max(300).default(5).describe('Seconds between samples while nobody watches.'),
  slow_interval_s: z.number().min(2).max(600).default(10).describe('Seconds between slow collections (processes, disks, services, pool, alerts).'),
  store_interval_s: z.number().min(1).max(300).default(5).describe('Seconds between stored raw samples of fast metrics.'),
  slow_store_interval_s: z.number().min(5).max(3600).default(30).describe('Seconds between stored raw samples of slow metrics.'),
  gpu_power_interval_s: z.number().min(1).max(300).default(10).describe('Seconds between GPU power readings while nobody watches (the one costly nvidia-smi field).'),
  gpu_power_watched_interval_s: z.number().min(1).max(300).default(5).describe('Seconds between GPU power readings while someone watches the live stream.'),
  process_scan_interval_s: z.number().min(5).max(600).default(30).describe('Seconds between scans of /proc for descendants of supervised children.'),
  retention: z
    .object({
      raw_hours: z.number().min(1).max(24 * 14).default(24),
      rollup_1m_days: z.number().min(1).max(365).default(30),
      rollup_1h_days: z.number().min(1).max(3650).default(365),
    })
    .prefault({}),
  nvidia_smi: z.string().default('nvidia-smi').describe('nvidia-smi binary. Empty disables GPU sampling.'),
  sensors_file: z.string().nullable().default(null).describe('JSON written by moonpie-sensors. Default: <MOONPIE_HOME>/state/sensors.json, then /run/moonpie-sensors/sensors.json.'),
  sensors_stale_s: z.number().min(5).default(30).describe('A sensors file older than this is ignored.'),
  legacy_power_file: z.string().nullable().default(null).describe('Optional: the legacy power.json, read when no sensors file exists (before cutover).'),
  disks: z.array(z.string()).default([]).describe('Extra paths whose mounts are watched, besides the data directory and model files.'),
  storage_scan_hours: z.number().min(0).max(8760).default(24).describe('Opening the Monitor starts a new folder scan (what fills each disk) when the last one is older than this many hours. 0: only the Scan button does.'),
  price_per_kwh: z.number().min(0).nullable().default(null).describe('Electricity price. Default: prices.electricity_per_kwh.'),
  prices: z
    .object({
      currency: z.string().default(DEFAULT_PRICES.currency),
      llm_model: z.string().default(DEFAULT_PRICES.llm_model),
      llm_input_per_m: z.number().min(0).default(DEFAULT_PRICES.llm_input_per_m),
      llm_cached_input_per_m: z.number().min(0).default(DEFAULT_PRICES.llm_cached_input_per_m),
      llm_output_per_m: z.number().min(0).default(DEFAULT_PRICES.llm_output_per_m),
      image_each: z.number().min(0).default(DEFAULT_PRICES.image_each),
      image_basis: z.string().default(DEFAULT_PRICES.image_basis),
      asset_3d_each: z.number().min(0).default(DEFAULT_PRICES.asset_3d_each),
      asset_3d_basis: z.string().default(DEFAULT_PRICES.asset_3d_basis),
      sound_each: z.number().min(0).default(DEFAULT_PRICES.sound_each),
      sound_basis: z.string().default(DEFAULT_PRICES.sound_basis),
      video_per_second: z.number().min(0).default(DEFAULT_PRICES.video_per_second),
      video_basis: z.string().default(DEFAULT_PRICES.video_basis),
      electricity_per_kwh: z.number().min(0).default(DEFAULT_PRICES.electricity_per_kwh),
    })
    .prefault({})
    .describe('What a comparable hosted API would charge: the basis of the savings estimate.'),
  tunnel_check: z
    .object({
      enabled: z.boolean().default(false).describe('Fetch each tunnel hostname from the server now and then to see whether it answers.'),
      interval_s: z.number().min(60).default(300),
      path: z.string().default('/health'),
    })
    .prefault({}),
  alerts: z
    .object({
      enabled: z.boolean().default(true),
      security: z.boolean().default(false).describe('Alerts for security events (SEC-F09): an owner signing in from a new address, an API key created or changed with `admin` or `downloads:publish`, a dangerous setting turned on, repeated CSRF failures (a flood of recovery requests has its own rule, `recovery_flood`, on by default). Off: none of these rules runs (each can still be switched on alone in `rules`).'),
      webhook_url: z.string().nullable().default(null).describe('POST every alert transition here as JSON. Public http(s) URLs only.'),
      rules: z.record(z.string(), ruleOverride).default({}).describe('Per-rule overrides: { "<rule id>": { enabled, threshold, for_s } }.'),
    })
    .prefault({}),
});
export type MonitorConfig = z.infer<typeof MonitorConfigSchema>;

export const DEFAULT_MONITOR_CONFIG: MonitorConfig = MonitorConfigSchema.parse({});

/** Parse `config.monitor`; an invalid section falls back to the defaults and reports why. */
export function parseMonitorConfig(raw: unknown): { config: MonitorConfig; error: string | null } {
  const result = MonitorConfigSchema.safeParse(raw ?? {});
  if (result.success) return { config: result.data, error: null };
  const issue = result.error.issues[0];
  return { config: DEFAULT_MONITOR_CONFIG, error: `monitor.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}` };
}

/** The prices the lifetime report uses: `price_per_kwh`, when set, is the electricity price everywhere. */
export function pricesOf(config: MonitorConfig): MonitorPrices {
  return { ...config.prices, electricity_per_kwh: electricityPrice(config) };
}

export function electricityPrice(config: MonitorConfig): number {
  return config.price_per_kwh ?? config.prices.electricity_per_kwh;
}

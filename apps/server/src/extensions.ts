import type { ServerExtension } from './context.js';
import type { SchedulerPolicy } from './llm/policy.js';
import { agentsExtension } from './agents/index.js';
import { createBackupsExtension } from './backups/index.js';
import { channelsExtension } from './channels/index.js';
import { GeneratorsConfigSchema, createGenerators } from './generators/index.js';
import { createMonitorExtension } from './monitor/index.js';
import { createPool, type Pool } from './pool/index.js';
import { createPoolScenesExtension } from './pool/scenes-routes.js';
import { createPreloadExtension } from './preload/index.js';
import { schedulesExtension } from './schedules/index.js';
import { webhooksExtension } from './webhooks/index.js';
import { sharesExtension } from './shares/index.js';
import { propShopExtension } from './propshop/index.js';
import { createThermalExtension } from './thermal/index.js';
import { createInstallHealthExtension } from './install-health/index.js';
import { createWatchdogExtension } from './watchdog/index.js';
import { castExtension } from './cast/index.js';
import { showrunnerExtension } from './showrunner/index.js';
import { radioExtension } from './radio/index.js';
import { sliceExtension } from './slice/index.js';
import { recipesExtension } from './recipes/index.js';
import { moonlightExtension } from './moonlight/index.js';
import { frontierExtension } from './frontier/index.js';

/** One pool per process: it is both an extension and the scheduler policy, and the generators run on it. */
let poolInstance: Pool | null = null;
const pool = (): Pool => (poolInstance ??= createPool());

/**
 * Where the other feature areas plug into the server core. `moonpie-server start` passes these to `createApp`.
 *
 * Each team owns one directory and exports a `ServerExtension` from it:
 *   src/pool/        GPU scheduler and model-worker supervisor  (also provides `schedulerPolicy`)
 *   src/generators/  image, 3D, sound, video, avatar and voice job APIs, and the `studio:*` adapters
 *   src/monitor/     sampler, rollups, `/api/monitor/*`, `/metrics`
 *   src/agents/      projects, sessions, fleets, the remote-workspace WebSocket
 *   src/schedules/   scheduled agent tasks: triggers, the runner, notifications (docs/SCHEDULES.md)
 *   src/webhooks/    incoming webhooks: secret URLs that start agent runs and jobs (docs/WEBHOOKS.md)
 *   src/channels/    Telegram, Discord, Slack and Matrix connectors: chat with your agents (docs/CHANNELS.md)
 *   src/thermal/     GPU thermal governor profiles, quiet hours, BIOS fan profile (docs/OPERATIONS.md)
 *   src/install-health/  model worker install state and on-demand `--self-check` runs (docs/OPERATIONS.md)
 *   src/backups/     backups kept on the server: the daily / weekly schedule, list, download, delete (docs/OPERATIONS.md)
 *   src/watchdog/    health checks, incidents and notifications (email, webhook, push, chat, desktop) (docs/WATCHDOG.md)
 *   src/cast/        Cast: characters with a look and a voice, used in every studio (docs/CAST.md)
 *   src/showrunner/  Showrunner: a premise becomes a storyboard and then a narrated film (docs/SHOWRUNNER.md)
 *   src/recipes/     saved chains of studio jobs with blanks, and their runner (docs/RECIPES.md)
 *   src/moonlight/   the wish list the idle GPUs work through at night, and the breakfast tray (docs/MOONLIGHT.md)
 *   src/frontier/    Claude Code, Codex and Antigravity CLIs signed in per account, offered as models (docs/FRONTIER-CLIS.md)
 *
 * Add the extension to the list below; order is registration order (and reverse stop order).
 * See apps/server/README.md, "Plugging in", for the interfaces.
 */
export function extensions(): ServerExtension[] {
  const generators = createGenerators(pool().scheduler);
  // The generators module exports its schema; the core attaches it so `/api/settings/schema` has every section.
  generators.configSchema ??= { section: 'generators', schema: GeneratorsConfigSchema };
  // Server-side agent sessions get the media tools through the generators' job system.
  const agents = agentsExtension({ generators });
  // Chat connectors (Telegram, Discord, Slack, Matrix) drive agents and generators in process: register them last.
  const channels = channelsExtension({ agents, generators });
  // Model memory and preloading (src/preload/): keeps model files in RAM beside the pool, within its RAM budget.
  const preload = createPreloadExtension(pool().scheduler);
  // Scheduled agent tasks (src/schedules/, docs/SCHEDULES.md) run through the agents module's sessions.
  const schedules = schedulesExtension({ agents });
  // Incoming webhooks (src/webhooks/, docs/WEBHOOKS.md): outside systems start agent runs and jobs set up in advance.
  const webhooks = webhooksExtension({ agents, generators });
  // Thermals (src/thermal/, docs/OPERATIONS.md "Thermals, fans and quiet hours"): profiles for the root GPU governor,
  // quiet hours, temperature hints for the pool, thermal alerts.
  const thermal = createThermalExtension(pool().scheduler);
  // Pool scenes (src/pool/scenes.ts): named presets of pinned models and preferred GPUs, by hand or on a timetable.
  const scenes = createPoolScenesExtension(pool().scheduler);
  // Model install health (src/install-health/): what is installed per worker, self-checks on demand (CPU only).
  const installHealth = createInstallHealthExtension();
  return [pool().extension, scenes, preload, generators, createMonitorExtension(), agents, channels, schedules, webhooks, thermal, installHealth,
    // Backups kept on the server (src/backups/, docs/OPERATIONS.md "Scheduled backups").
    createBackupsExtension(),
    // The health watchdog (src/watchdog/, docs/WATCHDOG.md): its rules run in the monitor's alert engine.
    createWatchdogExtension(),
    // Cast and Showrunner (src/cast/, src/showrunner/): workflows built on the generators' jobs.
    ...castAndShowrunner(generators),
    // Pie Radio (src/radio/, docs/PIE-RADIO.md) and Daily Slice (src/slice/, docs/DAILY-SLICE.md), from the Workflows hub.
    radioExtension({ generators }), sliceExtension({ generators }),
    // Share Slices (src/shares/, docs/SHARE-SLICES.md): read-only links to results; off until settings.shares.enabled.
    sharesExtension({ generators }),
    // Prop Shop (src/propshop/, docs/PROP-SHOP.md): packs of game-ready 3D props; builds run in the batch class.
    propShopExtension({ generators }),
    // Recipes (src/recipes/, docs/RECIPES.md) and Moonlight Shift (src/moonlight/, docs/MOONLIGHT.md): after the
    // generators they run on; schedules, webhooks, channels and agents reach them through hooks.
    recipesExtension({ generators }), moonlightExtension({ generators }),
    // The frontier CLIs (src/frontier/, docs/FRONTIER-CLIS.md): virtual models in the LLM gateway, approvals, terminals.
    frontierExtension()];
}

function castAndShowrunner(generators: ReturnType<typeof createGenerators>): ServerExtension[] {
  const cast = castExtension({ generators });
  return [cast, showrunnerExtension({ generators, cast })];
}

/**
 * The policy that decides which GPU gets an LLM replica and when. `undefined` keeps the built-in
 * `DefaultSchedulerPolicy`; the pool team returns its scheduler here.
 */
export function schedulerPolicy(): SchedulerPolicy | undefined {
  return pool().scheduler;
}

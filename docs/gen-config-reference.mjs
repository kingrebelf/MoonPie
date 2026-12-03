#!/usr/bin/env node
// Generates docs/CONFIGURATION.md from the zod schemas the server validates config.json with.
//
//   node docs/gen-config-reference.mjs            write docs/CONFIGURATION.md
//   node docs/gen-config-reference.mjs --check    exit 1 if the file on disk differs (for CI)
//   node docs/gen-config-reference.mjs --missing  list keys that have no description, then exit
//
// Needs the built packages: npm run build -w @moonpie/shared -w @moonpie/harness -w @moonpie/server
//
// Everything in CONFIGURATION.md comes from this file and the schemas: types, defaults and constraints from the
// schemas, descriptions from `.describe()` where the schema has one, otherwise from DESCRIPTIONS below (copied by
// hand from the source comments), and the section introductions from SECTIONS below.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const target = join(here, 'CONFIGURATION.md');

async function load(relative) {
  const file = join(repo, relative);
  if (!existsSync(file)) {
    console.error(`missing ${relative}: build first (npm run build -w @moonpie/shared -w @moonpie/harness -w @moonpie/server)`);
    process.exit(2);
  }
  return import(pathToFileURL(file).href);
}

const { z } = await import('zod');
const shared = await load('packages/shared/dist/index.js');
const pool = await load('apps/server/dist/pool/config.js');
const monitor = await load('apps/server/dist/monitor/config.js');
const generators = await load('apps/server/dist/generators/files.js');

// The same conversion `GET /api/settings/schema` uses (apps/server/src/admin/system-routes.ts).
const toJson = (schema) => z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });

const core = toJson(shared.ConfigSchema);
const RESTART = [...shared.RESTART_REQUIRED_SECTIONS];
/** Single settings read once at start, with the reason (packages/shared/src/help/restart.ts). */
const RESTART_SETTINGS = shared.RESTART_REQUIRED_SETTINGS;

/**
 * Descriptions for keys whose schema has no `.describe()`. Taken from the comments beside the key in
 * packages/shared/src/config.ts, packages/shared/src/agents.ts, apps/server/src/pool/config.ts,
 * apps/server/src/generators/files.ts and apps/server/src/monitor/config.ts, or from apps/server/README.md.
 */
const DESCRIPTIONS = {
  // ---- core (packages/shared/src/config.ts)
  'listeners': 'The sockets the server binds. At least one.',
  'listeners[].name': 'Name used in logs and in `/api/system`.',
  'listeners[].host': 'Address to bind. Keep `127.0.0.1` unless the port is meant to be reached from other machines.',
  'listeners[].port': 'TCP port.',
  'listeners[].profile': 'What the listener serves: `full`, `public-api`, or `studio:images`, `studio:3d`, `studio:sound`, `studio:video`.',
  'web.dir': 'Directory of the built web UI (`apps/web/dist`), served on `full` listeners with SPA fallback. `null` = no UI.',
  'models.llm': 'The LLM models. Each entry is a `llama-server` model (started and stopped by the server) or an `external` upstream.',
  'models.llm[].label': 'Display name.',
  'models.llm[].enabled': 'A disabled model is not served and not listed.',
  'models.llm[].type': 'Entry type (the discriminator).',
  'models.llm[].gguf': 'Path of the GGUF weights.',
  'models.llm[].mmproj': 'Path of the multimodal projector. Set it to enable vision.',
  'models.llm[].draft': 'Speculative decoding: a draft / MTP model and the `--spec-type` to use with it.',
  'models.llm[].draft.enabled': 'Speculative decoding on or off. Off: no `--spec-*` flags and no draft VRAM; the drafter stays configured.',
  'models.llm[].draft.model': 'Path of the draft model.',
  'models.llm[].draft.spec_type': 'Value of llama-server `--spec-type`.',
  'models.llm[].draft.n_max': 'Most draft tokens per step.',
  'models.llm[].draft.gpu_layers': 'GPU layers of the draft model.',
  'models.llm[].vram_mb': 'VRAM one replica needs. The scheduler reserves this much on the GPU.',
  'models.llm[].host_ram_mb': 'Host RAM one replica needs. Checked against `pool.host_ram_reserve_mb` before a start.',
  'models.llm[].min_replicas': 'Replicas kept on the home GPU.',
  'models.llm[].max_replicas': 'Most replicas at once (home plus borrowed GPUs).',
  'models.llm[].extra_args': 'Extra llama-server arguments, appended as given.',
  'models.llm[].url': 'Base URL of the OpenAI-compatible upstream.',
  'settings.queue.max_wait_s.interactive': 'Seconds, for the `interactive` class.',
  'settings.queue.max_wait_s.standard': 'Seconds, for the `standard` class.',
  'settings.queue.max_wait_s.batch': 'Seconds, for the `batch` class.',
  'settings.queue.aging_s.interactive': 'Seconds, for the `interactive` class (it is already the highest; 0).',
  'settings.queue.aging_s.standard': 'Seconds before a `standard` request is treated as `interactive`.',
  'settings.queue.aging_s.batch': 'Seconds before a `batch` request is treated as `standard`.',
  'settings.auth.session_ttl_s': 'Lifetime of a sign-in session in seconds.',
  'settings.auth.lockout_s': 'How long a locked username stays locked.',
  'settings.logging.level': 'Log level of the server log.',
  'settings.batches.max_items': 'Most requests in one batch.',
  'settings.batches.result_retention_days': 'Days a finished batch and its results are kept.',
  'settings.web_tools.enabled': 'Turn on `/v1/tools/web-search` and `/v1/tools/web-fetch`, and the web tools of server-side agents.',
  'settings.web_tools.search_provider': 'Name of the search backend.',
  'settings.web_tools.max_fetch_bytes': 'Largest page a fetch reads.',
  'settings.web_tools.timeout_s': 'Timeout of one fetch or search.',
  'settings.tunnel.enabled': 'Start `cloudflared` with the server (needs `secrets/tunnel-token`).',
  'settings.tunnel.binary': '`cloudflared` binary.',

  // ---- pool (apps/server/src/pool/config.ts)
  'pool.enabled': 'Off = the scheduler places LLM replicas only and no generator worker is ever started.',
  'pool.gpus': 'GPU sizes. With `simulate` they are the machine; otherwise they fill in for a GPU `nvidia-smi` does not report.',
  'pool.gpus[].index': 'GPU index as `nvidia-smi` numbers it.',
  'pool.gpus[].vram_mb': 'Total VRAM of the GPU in MiB.',
  'pool.gpus[].name': 'Display name.',
  'pool.simulate': 'Do not call `nvidia-smi`: take `gpus` as the inventory and assume nothing else uses them (development, tests).',
  'pool.nvidia_smi': '`nvidia-smi` binary.',
  'pool.tick_ms': 'How often the scheduler re-evaluates when nothing else wakes it.',
  'pool.probe_ttl_ms': 'How long a GPU reading is reused.',
  'pool.min_residency_s': 'Hysteresis: a freshly loaded replica is not evicted for this long unless a higher class waits or it has nothing left to do.',
  'pool.max_service_s': 'Rotation: longest a model keeps a GPU another model is waiting for.',
  'pool.host_ram_reserve_mb': 'A model is not started when available host RAM minus its `host_ram_mb` would fall below this.',
  'pool.scale_in_idle_s': 'An extra LLM replica goes back after this long idle with an empty queue.',
  'pool.scale_out_wait_s': 'A queue must stay deeper than the free slots this long before a replica is added.',
  'pool.min_yield_idle_s': 'A model\'s minimum replica on its home GPU yields the card to a waiting model that has no other GPU once it has been idle this long; busy, it yields by rotation after `max_service_s`.',
  'pool.min_return_idle_s': 'A model visiting another model\'s home GPU keeps the card this long after its last use when the home model only wants its minimum replica back (a request for the home model still takes it back at once). 0 = at once (once idle and past `min_residency_s`).',
  'pool.warm_start_delay_s': 'Warm starts (`models.<id>.warm_start`) begin this long after the scheduler\'s first decision.',
  'pool.idle_ttl_follows_use': 'Idle TTL that follows use: a replica past its `idle_ttl_s` (or `scale_in_idle_s`) stays loaded while no other model wants one of its GPUs and host RAM is above `idle_follow_ram_floor_mb` beyond the reserve. Default false (the fixed TTL).',
  'pool.idle_follow_ram_floor_mb': 'With `idle_ttl_follows_use`: idle replicas past their TTL are unloaded while admissible host RAM is below `host_ram_reserve_mb` + this.',
  'pool.wait_free_s': 'After an unload, wait this long for the VRAM to really be free before loading.',
  'pool.vram_slack_mb': 'Free VRAM may be this much below the model\'s need and still count (allocator slack).',
  'pool.load_retry.max_failures': 'Consecutive failed loads before the model is marked unhealthy.',
  'pool.load_retry.backoff_s': 'First retry delay; doubles each time.',
  'pool.load_retry.avoid_gpu_s': 'The GPU is avoided for this model this long after a failed load.',
  'pool.load_retry.unhealthy_retry_s': 'An unhealthy model is tried again after this long (0 = only when an admin asks).',
  'pool.park_ttl_s': 'A parked process (weights in RAM, no VRAM) is ended after this long.',
  'pool.worker_port_base': 'First loopback port for workers; 100 ports are used.',
  'pool.workers_dir': 'Where `workers/<id>/manifest.json` live. Default: the `workers` directory of this checkout.',
  'pool.mps_pipe_dirs': 'GPU index -> pipe directory (absolute) of a CUDA MPS control daemon the owner runs for that card. Used only by models with `mps: true`; Moon-Pie never starts or stops a daemon. Default {} (no MPS).',
  'pool.externals': 'VRAM held by processes Moon-Pie never starts or stops (pinned to one GPU). A program the pool may start, stop and move is better run as a service worker (see `openjev`, OPERATIONS.md).',
  'pool.externals[].id': 'Name of the reservation.',
  'pool.externals[].gpu': 'GPU the process lives on.',
  'pool.externals[].vram_mb': 'VRAM to keep reserved for it.',
  'pool.externals[].note': 'Free text.',
  'pool.models': 'Generator models, by worker id (`image`, `cutout`, `3d`, `3d-post`, `sound`, `sound-sa3`, `sound-post`, `video`, `avatar`, `voice`). Every field defaults to the worker\'s `manifest.json`.',
  'pool.models.<id>.enabled': 'A disabled model is not registered; its routes answer that the model is not available.',
  'pool.models.<id>.manifest': '`manifest.json` of the worker (absolute, or relative to `workers_dir`). Default `<workers_dir>/<id>/manifest.json`.',
  'pool.models.<id>.kind': 'Model kind. Default: the manifest\'s.',
  'pool.models.<id>.home': 'Home GPUs, in order. Default: the manifest\'s `home_gpu_default`. `[]` = no home (loaded on demand, always borrowed).',
  'pool.models.<id>.eligible': 'Every GPU the model may use, in order of preference. Default: home, then the manifest\'s `eligible_gpus_default`.',
  'pool.models.<id>.vram_mb': 'VRAM one replica needs.',
  'pool.models.<id>.vram_mb_by_gpu': 'Per-GPU override of `vram_mb` (GPU index -> MiB).',
  'pool.models.<id>.host_ram_mb': 'Host RAM one replica needs.',
  'pool.models.<id>.gpus_per_replica': '0 = CPU worker, 1, or 2 (a pair).',
  'pool.models.<id>.pairs': '`[primary, partner]` pairs for a two-GPU model.',
  'pool.models.<id>.solo_after_s': 'A two-GPU model runs on one GPU after a job waited this long; -1 = never.',
  'pool.models.<id>.quads': 'Groups of four GPUs (primary first) a model that can run on four (video) takes instead of a pair when `quad_when` allows. Default: its first four eligible GPUs.',
  'pool.models.<id>.quad_when': 'When a group of four is taken: `free` (default; all four have the room now), `idle` (idle models may be unloaded for it) or `never`. Otherwise the model gets or waits for a pair.',
  'pool.models.<id>.min_replicas': 'Replicas kept loaded.',
  'pool.models.<id>.max_replicas': 'Most replicas at once.',
  'pool.models.<id>.placement': 'Which GPU wins among equally cheap ones: `order` = the eligible list\'s order, `most_free` = the most VRAM left after the load (always-on services such as `openjev`). Default: the manifest\'s `placement_default`, else `order`.',
  'pool.models.<id>.idle_ttl_s': 'Unload an idle borrowed replica after this long; 0 = keep until the GPU is needed.',
  'pool.models.<id>.priority': 'Higher wins a tie and is evicted later. Default: 100 - 10 x the manifest\'s legacy priority.',
  'pool.models.<id>.capacity': 'Concurrent jobs per replica.',
  'pool.models.<id>.copies': 'Copies of the model one replica runs on its GPU, for a worker whose manifest declares `copies` (voice: English Chatterbox). Default 1. Adds the manifest\'s VRAM and host RAM per extra copy unless `vram_mb`/`host_ram_mb` are set, and raises `capacity` to at least the count.',
  'pool.models.<id>.load_timeout_s': 'Seconds allowed for `/load`. Default: the manifest\'s `startup_timeout_s`.',
  'pool.models.<id>.return_idle_s': 'On another model\'s home GPU: how long after its last use it keeps the card when the home model only wants its minimum replica back. Default `pool.min_return_idle_s`; capped by `idle_ttl_s` when that is above 0.',
  'pool.models.<id>.warm_start': 'Load one replica on free VRAM of its home GPU after a server start, without waiting for a job (never evicts or drains; one such load at a time). Only a one-GPU model with a home GPU and no idle TTL.',
  'pool.models.<id>.mps': 'Join the CUDA MPS daemon of the replica\'s GPU (`pool.mps_pipe_dirs`) when its control socket exists: the worker gets `CUDA_MPS_PIPE_DIRECTORY`. Otherwise it starts as usual. One-GPU replicas only. Default false.',
  'pool.models.<id>.park': 'Keep the process with its weights in host RAM when the model leaves a GPU (only workers that support it).',
  'pool.models.<id>.spawn.cmd': 'Interpreter or program. Default `<python_env>/bin/python` of the manifest.',
  'pool.models.<id>.spawn.args': 'Extra arguments after the worker\'s own.',
  'pool.models.<id>.spawn.env': 'Extra environment variables for the worker.',
  'pool.models.<id>.spawn.cwd': 'Working directory. Default: the manifest\'s.',
  'pool.models.<id>.load_options': '`/load` options (model-specific).',
  'pool.models.<id>.ops': 'Per-op GPU constraints; an entry replaces what the worker manifest declares for that op (`ops.<op>.gpu`).',
  'pool.models.<id>.ops.<id>.gpu.exclude_gpus': 'GPUs a job of this op must not run on.',
  'pool.models.<id>.ops.<id>.gpu.vram_mb': 'VRAM a job of this op needs on its GPU in all (model included).',
  'pool.models.<id>.ops.<id>.gpu.min_free_vram_mb': 'Unreserved VRAM a job of this op needs beside the model.',
  'pool.models.<id>.ops.<id>.gpu.rules': 'Constraints that apply only to large jobs: a rule applies when the job\'s cost (a number the generators compute for the op) is above `over`.',
  'pool.models.<id>.ops.<id>.gpu.rules[].over': 'The rule applies to jobs whose cost is above this.',
  'pool.models.<id>.ops.<id>.gpu.rules[].exclude_gpus': 'As `exclude_gpus` above, for jobs the rule applies to.',
  'pool.models.<id>.ops.<id>.gpu.rules[].vram_mb': 'As `vram_mb` above, for jobs the rule applies to.',
  'pool.models.<id>.ops.<id>.gpu.rules[].min_free_vram_mb': 'As `min_free_vram_mb` above, for jobs the rule applies to.',
  'pool.models.<id>.dev_spec': 'Development only: send this object to the worker as the job spec instead of the real one. Lets `workers/dev/fake_worker.py` stand in for any model.',
  'pool.llm': 'Per-LLM-model scheduling extras (the model itself is in `models.llm`).',
  'pool.llm.<id>.eligible': 'GPUs the LLM may add replicas on, in order. Default: its `home`.',
  'pool.llm.<id>.priority': 'Scheduler priority. Default: 60 + `models.llm[].priority`.',
  'pool.drained': 'GPUs an admin drained (`POST /api/pool/gpus/{n}/drain`); kept across restarts.',
  'pool.paths': 'Roots the worker manifests name as `${MOONPIE_RUNTIME}`, `${MOONPIE_HF_HOME}`, ... Unset roots come from the environment, `<workers_dir>/paths.local.json`, then defaults under MOONPIE_HOME.',
  'pool.pinned': 'Models an admin asked to keep loaded (`POST /api/pool/models/{id}/load`).',

  // ---- generators (apps/server/src/generators/files.ts)
  'generators.max_attempts': 'Attempts per job: a job whose worker died (or that a server restart interrupted) is run again this many times in all.',
  'generators.cancel_grace_s': 'After a cancel, how long a worker may take to stop the job before the stream is cut and the worker recycled.',
  'generators.max_active': 'Most queued + running jobs per kind (429 above it). 0 = no limit.',
  'generators.retention.succeeded_days': 'Delete finished jobs and their files after this many days. 0 = keep (the library).',
  'generators.retention.failed_days': 'Delete failed jobs after this many days.',
  'generators.retention.utility_hours': 'Lifetime of exports, previews, format conversions and other derived files.',
  'generators.retention.sweep_interval_s': 'Seconds between retention sweeps.',
  'generators.gpu_constraint_wait_s': 'Fallback only: how long a job keeps giving back slots its GPU constraint forbids before it fails. The pool normally never grants one.',
  'generators.ffmpeg': 'The ffmpeg binary: pixel checks of 3D inputs, avatar look posters and voice samples.',
  'generators.studio_3d_url': 'Legacy `to-3d` answer: where the 3D Studio lives.',
  'generators.avatar.idle_off_s': 'Turn the avatar off after this long without a turn.',
  'generators.avatar.llm_model': 'LLM model for the avatar\'s replies; null = the default model.',
  'generators.voice_model': 'Model id serving `/v1/audio/speech`.',
  'generators.voice_split_helpers': 'Helper jobs one long Chatterbox speech request may share its parts with, on other voice replicas. 0 = one replica per request.',
  'generators.music_engine': 'Song model for `POST /v1/music` requests that name none: `ace` (ACE-Step 1.5 XL, commercial use allowed) or `levo` (LeVo 2, non-commercial).',
  'generators.batch_variations': 'Model id -> how many variations of one request one worker call may make, for workers whose manifest declares `batch` (image: up to 4, text-to-image only). Absent or 1 = one call per variation. Measure the VRAM peak before raising it.',
  'generators.music_variations': 'Takes (full songs) one music request makes when it does not say.',
  'generators.music_lyrics_model': 'LLM model that writes lyrics (`POST /v1/music/lyrics`); null = the default model.',
  'generators.render': 'Render ([RENDER.md](RENDER.md)): Blender scenes rendered by Cycles, a still in strips and an animation in runs of frames, on several GPUs at once.',
  'generators.render.enabled': 'Offer rendering (`POST /v1/renders`, the Render workflow, the agents\' `render_scene` tool).',
  'generators.render.max_gpus': 'Most GPUs one render may use at once. Also capped by `pool.models.render.max_replicas` and the GPUs the model may use.',
  'generators.render.default_gpus': 'GPUs an animation uses when the request does not say (a still uses 1 unless asked).',
  'generators.render.allow_gpu0': 'Let render pieces run on GPU 0. Off: every piece carries `exclude_gpus: [0]`, so the language model pinned there is never disturbed.',
  'generators.render.queue_class': 'Queue class of the pieces (`batch`: anyone waiting goes first between two pieces).',
  'generators.render.sandbox': '`required`: Blender runs in bubblewrap with no network and only the job\'s folders. `off`: no sandbox (only where bwrap cannot run, with trusted users).',
  'generators.render.allow_scripts': 'Accept a Python scene script. Off: only `.blend` files (their own scripts never run).',
  'generators.render.piece_timeout_s': 'Longest one piece (a strip or a run of frames) may take before it is stopped.',
  'generators.render.max_frames': 'Most frames in one animation.',
  'generators.render.device': 'Cycles GPU backend: `CUDA` or `OPTIX` (RTX cards).',
  'generators.recast': 'Recast ([RECAST.md](RECAST.md)): a video made again with another character who moves the same way.',
  'generators.recast.enabled': 'Offer Recast (`POST /v1/videos/recast`, the Recast mode of the Video studio).',
  'generators.recast.max_seconds': 'Longest source video in seconds; a longer one is cut here. Every 5 s is one pass of the video model.',
  'generators.recast.overlap_frames': 'Frames each 5 s piece takes over from the end of the piece before it (the join between pieces).',
  'generators.recast.engine': 'The video model: `vace` (Wan 2.2 VACE-Fun, installed) or `animate` (Wan 2.2 Animate; needs the `video-animate` worker).',
  'generators.recast.queue_class': 'Queue class of a recast\'s steps. `batch`: they run when nobody is waiting for anything else.',
  'generators.recast.mask_grow': 'How far the person\'s mask is grown before the new character is painted, as a share of the longer side.',
  'generators.music_covers': 'Song cover art ([MUSIC.md](MUSIC.md)): a fast draft for every new song, and the quality of upgrades.',
  'generators.music_covers.auto': 'Paint a draft cover as soon as a song is requested (a request may still say `cover: false`).',
  'generators.music_covers.draft_quality': 'Draft quality: `tiny` (384 px, 2 steps), `fast` (512 px, 2 steps) or `better` (768 px, 3 steps).',
  'generators.music_covers.upgrade_quality': 'Quality of "Upgrade cover": `standard` (1024 px, 4 steps) or `high` (1536 px, 6 steps).',
  'generators.music_covers.llm_prompt': 'Let the language model turn the title, style and lyrics into the picture prompt (else a built-in template).',
  'generators.music_covers.prompt_model': 'LLM model that writes the picture prompt; null = the default model.',
  'generators.music_covers.prompt_timeout_s': 'How long a draft waits for the language model before it uses the template, in seconds.',
  'generators.voice_engines.cosyvoice': 'Pool model that runs the CosyVoice engine (default `voice-cosyvoice`).',
  'generators.voice_engines.indextts': 'Pool model that runs the IndexTTS engine (default `voice-indextts`).',
  'generators.voices.max_per_owner': 'Most cloned voices and blends one key or user may keep.',
  'generators.voices.creates_per_hour': 'Most new voices one key or user may make in an hour.',
  'generators.voices.min_seconds': 'A clone needs at least this many seconds of speech once silences are removed.',
  'generators.voices.max_seconds': 'Seconds of speech kept as the reference sample (Chatterbox reads the first 10 s).',
  'generators.voices.max_upload_mb': 'Largest upload of a voice sample, in MB.',
  'generators.voices.profiles': 'Voice profiles: many checked recordings per voice (docs/VOICE-PROFILES.md).',
  'generators.voices.profiles.max_samples': 'Most recordings one voice profile may hold.',
  'generators.voices.profiles.samples_per_hour': 'Most recordings one key or user may add in an hour.',
  'generators.voices.profiles.train_min_seconds': 'Kept seconds of recordings a voice needs before a voice model can be trained.',
  'generators.voices.profiles.train_steps': 'Training steps of a voice model when the request names none; null = about 20 passes over the recordings (100 to 1500 steps).',
  'generators.voices.profiles.reference_seconds': 'Seconds of the best speech joined into the voice\'s single reference file.',
  'generators.voices.profiles.max_upload_mb': 'Largest recording that may be added to a voice profile, in MiB.',
  'generators.voices.profiles.speech_engine': '`auto`: a voice profile speaks with CosyVoice 3 when its worker is installed (the closest clone measured), else Chatterbox; `chatterbox`: always Chatterbox.',
  'generators.training.model': 'Pool model id of the training worker (docs/TRAINING.md).',
  'generators.training.upload_max_mb': 'Largest dataset file the Training studio accepts, in MiB.',
  'generators.training.log_lines': 'Worker log lines kept in memory per training run (all are appended to the run\'s worker.log).',
  'generators.training.synth_max_rows': 'Most rows one dataset synthesis may write.',
  'generators.callbacks.allow_private': 'Let job webhooks (`callback_url`) reach private and loopback addresses. Link-local (cloud metadata) stays refused.',
  'generators.callbacks.timeout_s': 'Seconds one job webhook delivery attempt may take.',
  'generators.callbacks.max_attempts': 'Job webhook delivery attempts in all before it is given up.',
  'generators.callbacks.retry_base_s': 'Wait before the first job webhook retry; each later retry waits four times longer (at most 6 hours).',

  // ---- monitor (apps/server/src/monitor/config.ts, monitor/README.md)
  'monitor.retention.raw_hours': 'Hours raw samples are kept.',
  'monitor.retention.rollup_1m_days': 'Days 1-minute rollups are kept.',
  'monitor.retention.rollup_1h_days': 'Days 1-hour rollups are kept.',
  'monitor.tunnel_check.interval_s': 'Seconds between reachability checks.',
  'monitor.tunnel_check.path': 'Path fetched on each hostname.',
  'monitor.alerts.enabled': 'Evaluate alert rules.',
  'monitor.alerts.rules.<id>.enabled': 'Switch one rule off.',
  'monitor.alerts.rules.<id>.threshold': 'Replace the rule\'s threshold.',
  'monitor.alerts.rules.<id>.for_s': 'Seconds the condition must hold before the alert fires.',
  'monitor.prices.currency': 'Currency of every price.',
  'monitor.prices.llm_model': 'Name of the hosted model the LLM prices belong to.',
  'monitor.prices.llm_input_per_m': 'Price per million fresh input tokens.',
  'monitor.prices.llm_cached_input_per_m': 'Price per million cached input tokens.',
  'monitor.prices.llm_output_per_m': 'Price per million output tokens.',
  'monitor.prices.image_each': 'Price per image.',
  'monitor.prices.image_basis': 'What the image price is based on (shown in the UI).',
  'monitor.prices.asset_3d_each': 'Price per 3D asset.',
  'monitor.prices.asset_3d_basis': 'What the 3D price is based on.',
  'monitor.prices.sound_each': 'Price per sound.',
  'monitor.prices.sound_basis': 'What the sound price is based on.',
  'monitor.prices.video_per_second': 'Price per second of video.',
  'monitor.prices.video_basis': 'What the video price is based on.',
  'monitor.prices.electricity_per_kwh': 'Electricity price per kWh.',

  // ---- agents (packages/shared/src/agents.ts)
  'agents.enabled': 'Turn the whole module off (routes answer 404).',
  'agents.expose_public_api': 'Also serve `/api/projects*`, `/api/sessions*`, `/api/fleets*` and `/api/agents/info` on `public-api` listeners. Needs a restart.',
  'agents.allow_unsandboxed': 'Without bubblewrap, run agent commands unconfined as the server user. Insecure; off by default, in which case server-side command execution is refused.',
  'agents.sandbox.backend': '`auto` uses bubblewrap when it works on this machine.',
  'agents.sandbox.bwrap_path': '`bwrap` binary.',
  'agents.sandbox.default_network': 'Network of a project that does not choose one: `none`, `egress` (public addresses only, through the server\'s proxy) or `host`.',
  'agents.sandbox.allow_host_network': 'Lets a project choose `network: "host"` (sandboxed commands then reach loopback services).',
  'agents.sandbox.extra_ro_binds': 'Extra host directories mounted read-only at the same path (toolchains outside /usr).',
  'agents.sandbox.bind_node': 'Mount the directory of the server\'s own Node.js read-only so `node` works in the sandbox.',
  'agents.sandbox.cgroup': '`auto` uses a systemd user scope for memory, pid and CPU quotas when one can be created.',
  'agents.sandbox.limits.exec_timeout_s': 'Wall clock per command, and the cap on a tool\'s own timeout.',
  'agents.sandbox.limits.background_timeout_s': 'Wall clock of one background process.',
  'agents.sandbox.limits.background_max': 'Background processes one session may have.',
  'agents.sandbox.limits.cpu_seconds': 'CPU seconds per process (rlimit).',
  'agents.sandbox.limits.max_processes': 'Processes per sandbox (rlimit, counted per user namespace).',
  'agents.sandbox.limits.open_files': 'Open files per process (rlimit).',
  'agents.sandbox.limits.max_file_mb': 'Largest file a command may write. Also capped by the project\'s remaining quota.',
  'agents.sandbox.limits.memory_mb': 'cgroup memory limit (only with `cgroup_limits`).',
  'agents.sandbox.limits.cpu_percent': 'cgroup CPU quota in percent of one core (only with `cgroup_limits`). 0 = no quota.',
  'agents.sandbox.limits.tmp_mb': 'Size of the private /tmp and home of one command.',
  'agents.projects.max_per_key': 'Projects one key (or user) may own. 0 = unlimited.',
  'agents.projects.max_bytes': 'Bytes one project may hold.',
  'agents.projects.max_files': 'Files one project may hold.',
  'agents.projects.max_file_bytes': 'Largest single file through the file API and the workspace protocol.',
  'agents.projects.max_inline_bytes': 'Largest text file returned inline by `GET /files/*` before `truncated` is set.',
  'agents.projects.trash_retention_days': 'Days a deleted project stays in `projects-trash/`.',
  'agents.projects.quota_check_interval_s': 'How often projects with running commands or recent writes are measured. A project found over its quota has its running commands killed and new ones refused until files are removed.',
  'agents.projects.git.enabled': 'Allow creating a project from a git URL.',
  'agents.projects.git.timeout_s': 'Timeout of one clone.',
  'agents.projects.git.allowed_hosts': 'Hosts a clone may use. Empty = any public host.',
  'agents.sessions.max_mode': 'Highest permission mode any key may use. `bypass` only when the owner sets it here.',
  'agents.sessions.key_max_mode': 'Per-key cap (key id -> mode). Wins over `max_mode` in either direction.',
  'agents.sessions.default_mode': 'Mode of a session created without one.',
  'agents.sessions.default_max_turns': 'Turn limit of a run whose session asked for none. 0 = no limit.',
  'agents.sessions.max_turns': 'Highest turn limit a run may use. 0 = no cap. Both are applied at the start of every run.',
  'agents.sessions.max_concurrent': 'Agents running at once on the whole server (sessions and fleet tasks together).',
  'agents.sessions.max_concurrent_per_key': 'Agents running at once for one key or user.',
  'agents.sessions.max_per_project': 'Sessions kept per project (archived ones count).',
  'agents.sessions.awaiting_timeout_s': 'A run that waits this long for an approval or an answer is interrupted (it holds an agent slot).',
  'agents.sessions.idle_unload_s': 'A session with no run and no subscriber for this long is unloaded from memory.',
  'agents.sessions.event_buffer': 'Recent events (deltas included) kept in memory per loaded session for `Last-Event-ID` replay.',
  'agents.sessions.event_log.segment_bytes': 'The persisted event log of a session: the active file is sealed into a segment at this size.',
  'agents.sessions.event_log.max_segments': 'Sealed event-log segments kept per session (0 = keep all).',
  'agents.sessions.default_context_window': 'Context window assumed for a model with no `ctx_per_slot`.',
  'agents.sessions.context_windows': 'Context window per model id, for models whose config does not say (external upstreams).',
  'agents.sessions.extra_body': 'Request fields added to every LLM call an agent makes (for example `chat_template_kwargs`).',
  'agents.fleets.max_tasks': 'Most tasks in one fleet.',
  'agents.fleets.max_concurrency': 'Most tasks of one fleet running at once.',
  'agents.fleets.retention_days': 'Days a finished fleet is kept.',
  'agents.workspace.enabled': 'The remote-workspace endpoint for desktop agents.',
  'agents.workspace.max_connections_per_project': 'Sockets one project may have open.',
  'agents.memory.save_before_compaction': 'Before compaction, one turn with only the memory tool saves durable facts from the part being summarised.',
  'agents.memory.session_recall': "Agents may search the words of their owner's own past sessions of the project (memory tool, action `recall`).",
  'agents.memory.embeddings': 'Embedding model for memory search and recall: `off`, or a local embedding model this server serves at `/v1/embeddings`.',
  'agents.memory.embeddings_weight': 'Weight of embedding similarity against the keyword score (only with `embeddings` on).',
  'agents.mcp.allow_stdio': 'stdio MCP servers run inside the sandbox; refused when there is no secure sandbox.',
  'agents.mcp.allow_http': 'Allow http MCP servers (the URL must resolve to a public address).',
  'agents.mcp.max_servers_per_project': 'MCP servers one project may configure.',
};

/** Hand-written introductions. `schema` is the JSON Schema of the section; `prefix` its path in config.json. */
const SECTIONS = [
  {
    title: '`listeners`',
    prefix: 'listeners',
    schema: core.properties.listeners,
    intro: [
      'One server process binds several sockets. Each listener has a profile that decides which routes exist on it:',
      '`full` (web UI, admin API and every `/v1` API), `public-api` (`/v1/*`, `/health` and `GET /api/auth/whoami` only) or',
      '`studio:<kind>` (the legacy single-service surface of the old image, 3D, sound or video service).',
      'A route that is not part of a profile is a 404 there. See [API.md](API.md#listener-profiles).',
      '',
      'Bind to `127.0.0.1` and put a tunnel or reverse proxy in front. A listener on `0.0.0.0` is reachable by',
      'every host on the network: see [SECURITY.md](SECURITY.md#listeners-and-profiles).',
    ],
  },
  {
    title: '`hosts`',
    prefix: 'hosts',
    schema: core.properties.hosts,
    intro: [
      'Maps a `Host` header to a profile, so one port can serve `api.example.com` as `public-api` and',
      '`ai.example.com` as `full`. A mapping can only narrow what the listener serves: it never widens a',
      '`public-api` listener to `full`.',
      '',
      '```json',
      '"hosts": { "api.example.com": "public-api" }',
      '```',
    ],
  },
  {
    title: '`web`',
    prefix: 'web',
    schema: core.properties.web,
    intro: ['Where the built web UI lives.'],
  },
  {
    title: '`models`',
    prefix: 'models',
    schema: core.properties.models,
    intro: [
      'The LLM models. Adding a model is a config entry plus a GGUF file; no code changes. Generator models (image,',
      '3D, sound, video, avatar, voice) are not here: they are in [`pool.models`](#pool). [MODELS.md](MODELS.md) lists',
      'the models the installer knows.',
      '',
      'An entry has `type: "llama-server"` (the server starts and stops `llama-server` for it) or `type: "external"`',
      '(an OpenAI-compatible server that is already running; Moon-Pie only queues and forwards).',
    ],
  },
  {
    title: '`pool`',
    prefix: 'pool',
    schema: toJson(pool.PoolConfigSchema),
    intro: [
      'The GPU scheduler: which GPUs exist, which generator models may run and where, and the timing rules.',
      '[GPU-POOL.md](GPU-POOL.md) explains what each tunable does and when to change it. The pool admin routes',
      '(`PATCH /api/pool`, `PATCH /api/pool/models/{id}`, drain, pin) write this section.',
      '',
      'The section is an open object: unknown keys are kept, not rejected.',
    ],
  },
  {
    title: '`generators`',
    prefix: 'generators',
    schema: toJson(generators.GeneratorsConfigSchema),
    intro: [
      'The job system behind the image, 3D, sound, video, avatar and voice APIs: retries, queue caps, retention.',
    ],
  },
  {
    title: '`monitor`',
    prefix: 'monitor',
    schema: toJson(monitor.MonitorConfigSchema),
    intro: [
      'The sampler, sample retention, the price basis of the savings estimate and the alert rules.',
      'The alert rule ids and their defaults are in [OPERATIONS.md](OPERATIONS.md#alerts). An invalid `monitor`',
      'section falls back to the defaults as a whole; the reason is logged.',
    ],
  },
  {
    title: '`agents`',
    prefix: 'agents',
    schema: toJson(shared.AgentsConfigSchema),
    intro: [
      'Server-side projects, agent sessions, fleets, the remote workspace and the sandbox. See [AGENTS.md](AGENTS.md).',
      'An invalid `agents` section falls back to the defaults as a whole; the reason is logged.',
      'Sandbox settings are probed once per configuration: a change applies to sessions loaded after it.',
    ],
  },
  {
    title: '`preload`',
    prefix: 'preload',
    schema: toJson(shared.PreloadConfigSchema),
    intro: [
      'Model memory and preloading: keep model files warm in the page cache or pinned as RAM copies on tmpfs, so loads',
      'and swaps read memory instead of disk. Settings → Memory writes `models`; everything applies without a restart',
      'except `pin.dir`, which is read at start. Modes, the RAM budget and recommended values:',
      '[OPERATIONS.md](OPERATIONS.md#model-memory-and-preloading).',
    ],
  },
  {
    title: '`watchdog`',
    prefix: 'watchdog',
    schema: toJson(shared.WatchdogConfigSchema),
    intro: [
      'Health checks on a schedule, incidents and notifications (email, webhooks, the push topic, linked chats, the',
      'desktop app and the web UI), quiet hours, mutes and the digest. See [WATCHDOG.md](WATCHDOG.md). Everything',
      'applies at once. An invalid `watchdog` section falls back to the defaults as a whole; the reason is logged.',
    ],
  },
  {
    title: '`radio`',
    prefix: 'radio',
    schema: toJson(shared.RadioConfigSchema),
    intro: [
      'Pie Radio: stations over the music Library, a host voice and songs composed in the background at `batch` class.',
      'See [PIE-RADIO.md](PIE-RADIO.md). Everything applies at once. An invalid `radio` section falls back to the',
      'defaults as a whole; the reason is logged.',
    ],
  },
  {
    title: '`daily_slice`',
    prefix: 'daily_slice',
    schema: toJson(shared.SliceConfigSchema),
    intro: [
      'Daily Slice: each user\'s briefing at a set time, spoken and sent to their linked chats. See',
      '[DAILY-SLICE.md](DAILY-SLICE.md). Everything applies at once. An invalid `daily_slice` section falls back to',
      'the defaults as a whole; the reason is logged.',
    ],
  },
  {
    title: '`moonlight`',
    prefix: 'moonlight',
    schema: toJson(shared.MoonlightConfigSchema),
    intro: [
      'Moonlight Shift: the night window in which the idle GPUs work through the wish list, its budgets, the judge and',
      'the expiry of results nobody kept. See [MOONLIGHT.md](MOONLIGHT.md). The Moonlight Shift page writes these;',
      'everything applies at once. An invalid `moonlight` section falls back to the defaults as a whole.',
    ],
  },
  {
    title: '`frontier`',
    prefix: 'frontier',
    schema: toJson(shared.FrontierConfigSchema),
    intro: [
      'The frontier CLIs: Claude Code, Codex and Antigravity on the server, signed in per account with each',
      'person\'s own subscription, offered as models. See [FRONTIER-CLIS.md](FRONTIER-CLIS.md). Everything applies at',
      'once (a running CLI process keeps its settings until it closes).',
    ],
  },
  {
    title: '`settings`',
    prefix: 'settings',
    schema: core.properties.settings,
    intro: [
      'Limits, the queue, sign-in, CORS, logging, the LLM runtime, batches, web tools and the tunnel.',
      'Everything here applies at once.',
    ],
    splitTop: true,
  },
];

// ---------------------------------------------------------------------------------------------------------------

const SAFE = 9007199254740991;
const missing = [];
const undescribed = [];

function typeOf(node) {
  if (!node || typeof node !== 'object') return 'any';
  if (node.const !== undefined) return `\`${JSON.stringify(node.const)}\``;
  if (node.enum) return node.enum.map((value) => `\`${JSON.stringify(value)}\``).join(' \\| ');
  const variants = node.anyOf ?? node.oneOf;
  if (variants) {
    const parts = variants.map((variant) => (variant.type === 'null' ? 'null' : variant.pattern ? `string matching \`${variant.pattern}\`` : typeOf(variant)));
    return [...new Set(parts)].join(' \\| ');
  }
  if (node.type === 'array') {
    if (node.prefixItems) return `[${node.prefixItems.map(typeOf).join(', ')}]`;
    return `array of ${typeOf(node.items)}`;
  }
  if (node.type === 'object') {
    if (node.properties && Object.keys(node.properties).length) return 'object';
    if (node.additionalProperties && typeof node.additionalProperties === 'object' && Object.keys(node.additionalProperties).length) return `map of ${typeOf(node.additionalProperties)}`;
    return 'object';
  }
  if (Array.isArray(node.type)) return node.type.join(' \\| ');
  return node.type ?? 'any';
}

function constraints(node, required) {
  const out = [];
  if (required) out.push('required');
  const base = node.anyOf?.find((variant) => variant.type !== 'null' && !variant.const) ?? node;
  if (typeof base.minimum === 'number' && base.minimum > -SAFE) out.push(`min ${base.minimum}`);
  if (typeof base.maximum === 'number' && base.maximum < SAFE) out.push(`max ${base.maximum}`);
  if (typeof base.exclusiveMinimum === 'number') out.push(`> ${base.exclusiveMinimum}`);
  if (typeof base.minLength === 'number' && base.minLength > 0) out.push(base.minLength === 1 ? 'not empty' : `min length ${base.minLength}`);
  if (typeof base.maxLength === 'number') out.push(`max length ${base.maxLength}`);
  if (base.pattern && base.type === 'string') out.push(`pattern \`${base.pattern}\``);
  if (base.format) out.push(`format ${base.format}`);
  if (typeof base.minItems === 'number' && base.minItems > 0) out.push(`at least ${base.minItems} item${base.minItems === 1 ? '' : 's'}`);
  if (typeof base.maxItems === 'number') out.push(`at most ${base.maxItems} items`);
  return out.join(', ');
}

function defaultOf(node, required) {
  if (node.default === undefined) return required ? '' : 'unset';
  const text = JSON.stringify(node.default);
  return `\`${text.length > 70 ? `${text.slice(0, 67)}...` : text}\``;
}

const cell = (text) => String(text).replace(/\|/g, (match, offset, whole) => (whole[offset - 1] === '\\' ? match : '\\|')).replace(/\n/g, ' ');

function describe(path, node) {
  const restart = RESTART_SETTINGS[path] ? ` **Needs a restart:** ${RESTART_SETTINGS[path]}` : '';
  return `${describeOnly(path, node)}${restart}`;
}

function describeOnly(path, node) {
  if (node.description) return node.description;
  undescribed.push(path);
  const own = DESCRIPTIONS[path];
  if (own) return own;
  missing.push(path);
  return '';
}

const isObject = (node) => node && node.type === 'object' && node.properties && Object.keys(node.properties).length > 0;
const isRecord = (node) => node && node.type === 'object' && !isObject(node) && node.additionalProperties && typeof node.additionalProperties === 'object' && Object.keys(node.additionalProperties).length > 0;

/** Flatten a schema into rows. Containers with children get a row of their own only when they carry information. */
function rows(node, path, required, out, idName = '<id>') {
  const variants = node.oneOf;
  if (variants && variants.every(isObject)) {
    // A discriminated union is rendered by the caller (models.llm[]).
    out.push({ path, node, required, union: variants });
    return;
  }
  if (isObject(node)) {
    if (node.description || DESCRIPTIONS[path]) out.push({ path, node, required, container: true });
    const needed = new Set(node.required ?? []);
    for (const [key, child] of Object.entries(node.properties)) rows(child, `${path}.${key}`, needed.has(key), out, idName);
    return;
  }
  out.push({ path, node, required });
  if (node.type === 'array' && node.items) {
    if (isObject(node.items) || node.items.oneOf) rows(node.items, `${path}[]`, false, out, idName);
  } else if (isRecord(node) && isObject(node.additionalProperties)) {
    rows(node.additionalProperties, `${path}.${idName}`, false, out, idName);
  }
}

function table(list) {
  const lines = ['| Key | Type | Default | Constraints | Description |', '|---|---|---|---|---|'];
  for (const row of list) {
    if (row.union) continue;
    const type = row.container ? 'object' : typeOf(row.node);
    const fallback = row.container ? '' : defaultOf(row.node, row.required);
    lines.push(`| \`${row.path}\` | ${cell(type)} | ${cell(fallback)} | ${cell(row.container ? '' : constraints(row.node, row.required))} | ${cell(describe(row.path, row.node))} |`);
  }
  return lines;
}

function renderSection(section) {
  const lines = [`## ${section.title}`, ''];
  const restart = RESTART.includes(section.prefix);
  lines.push(restart ? '**Needs a restart.**' : '**Applies at once.**', '');
  lines.push(...section.intro, '');

  if (section.splitTop) {
    for (const [key, child] of Object.entries(section.schema.properties)) {
      const list = [];
      rows(child, `${section.prefix}.${key}`, false, list);
      lines.push(`### \`${section.prefix}.${key}\``, '', ...table(list.filter((row) => !row.container)), '');
    }
    return lines;
  }

  const list = [];
  // Root of the section: its properties (or the array / record itself).
  if (isObject(section.schema)) {
    const needed = new Set(section.schema.required ?? []);
    for (const [key, child] of Object.entries(section.schema.properties)) rows(child, `${section.prefix}.${key}`, needed.has(key), list);
  } else {
    rows(section.schema, section.prefix, false, list, '<host>');
  }

  const unions = list.filter((row) => row.union);
  const plain = list.filter((row) => !row.union);
  // Group nested maps of objects (pool.models.<id>.*) under their own heading so the main table stays readable.
  const groups = new Map();
  const main = [];
  for (const row of plain) {
    const match = /^(.*?\.<id>)\./.exec(row.path);
    if (match) {
      if (!groups.has(match[1])) groups.set(match[1], []);
      groups.get(match[1]).push(row);
    } else main.push(row);
  }
  lines.push(...table(main), '');
  for (const [name, members] of groups) {
    lines.push(`### \`${name}\``, '', ...table(members), '');
  }
  for (const row of unions) {
    for (const variant of row.union) {
      const kind = variant.properties?.type?.const ?? 'variant';
      const needed = new Set(variant.required ?? []);
      const members = [];
      for (const [key, child] of Object.entries(variant.properties)) rows(child, `${row.path}.${key}`, needed.has(key), members);
      lines.push(`### \`${row.path}\` with \`type: "${kind}"\``, '', ...table(members), '');
    }
  }
  return lines;
}

function render() {
  const lines = [
    '# Configuration reference',
    '',
    '<!-- Generated by docs/gen-config-reference.mjs — do not edit by hand. -->',
    '',
    '> Generated by `docs/gen-config-reference.mjs` — do not edit by hand. Change the schema (or the script) and run',
    '> `node docs/gen-config-reference.mjs`.',
    '',
    'Moon-Pie reads one settings file: `config.json` in the data directory (`MOONPIE_HOME`, default',
    '`~/moonpie-data`). It holds no secrets; those live in `secrets/` beside it (see [SECURITY.md](SECURITY.md#secrets-at-rest)).',
    '',
    '- A first start with no `config.json` writes one with every default.',
    '- The file is validated against the schemas this page is generated from. Every key is optional unless the',
    '  table says `required`.',
    '- It can be changed in three ways: the web UI, `PATCH /api/settings` (a JSON Merge Patch: objects merge, arrays',
    '  replace, `null` removes a key; send the `revision` of `GET /api/settings` as `If-Match` to be refused with 409',
    '  instead of overwriting a newer save), or an editor. The server watches the file; a valid edit applies at once',
    '  and an invalid edit is ignored and logged.',
    '- `GET /api/settings/schema` serves the core schema as JSON Schema (scope `admin`).',
    '',
    '## What needs a restart',
    '',
    `These top-level sections only take effect after a restart: ${RESTART.map((name) => `\`${name}\``).join(', ')}`,
    '(`RESTART_REQUIRED_SECTIONS` in `packages/shared/src/config.ts`). `PATCH /api/settings` names them in',
    '`restart_required` when a change touches one. Everything else is applied live, except these single settings,',
    'which are read once at start (`RESTART_REQUIRED_SETTINGS` in `packages/shared/src/help/restart.ts`; a change is',
    'named by its path in `restart_required`, and the web UI marks them with a Restart badge):',
    '',
    ...Object.entries(RESTART_SETTINGS).map(([path, reason]) => `- \`${path}\`: ${reason}`),
    '',
    'Sandbox settings are probed once per configuration; they apply to sessions loaded after the change.',
    '',
    '## Sections',
    '',
    '| Section | Holds | Restart |',
    '|---|---|---|',
    ...SECTIONS.map((section) => `| [${section.title}](#${section.prefix}) | ${cell(firstSentence(section.intro))} | ${RESTART.includes(section.prefix) ? 'yes' : 'no'} |`),
    '',
    'Reading the tables: **Default** `unset` means the key is optional and has no default (the behaviour without it',
    'is in the description). Sizes ending in `_mb` are MiB; times ending in `_s` are seconds, `_ms` milliseconds.',
    '',
  ];
  for (const section of SECTIONS) lines.push(...renderSection(section));
  lines.push(
    '## A small complete example',
    '',
    'One loopback listener, one external LLM upstream, a simulated single GPU (what the examples in',
    '[API.md](API.md) were run against):',
    '',
    '```json',
    '{',
    '  "listeners": [{ "name": "main", "host": "127.0.0.1", "port": 7700, "profile": "full" }],',
    '  "models": {',
    '    "default_llm": "small",',
    '    "llm": [{ "id": "small", "type": "external", "url": "http://127.0.0.1:18500", "slots": 4, "upstream_model": "moonpie-dev" }]',
    '  },',
    '  "pool": { "simulate": true, "gpus": [{ "index": 0, "vram_mb": 32768 }] }',
    '}',
    '```',
    '',
  );
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}`;
}

function firstSentence(intro) {
  const text = intro.join(' ');
  const end = text.search(/[.:](\s|$)/);
  return end > 0 ? text.slice(0, end + 1).replace(/:$/, '.') : text;
}

const output = render();

if (process.argv.includes('--missing')) {
  console.log(`keys without .describe() in the schema: ${undescribed.length}`);
  for (const path of undescribed) console.log(`  ${DESCRIPTIONS[path] ? 'map  ' : 'BLANK'} ${path}`);
  console.log(`keys with no description at all: ${missing.length}`);
  process.exit(0);
}

if (process.argv.includes('--check')) {
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (current !== output) {
    console.error('docs/CONFIGURATION.md is out of date: run node docs/gen-config-reference.mjs');
    process.exit(1);
  }
  console.log('docs/CONFIGURATION.md is up to date');
} else {
  writeFileSync(target, output);
  console.log(`wrote ${target} (${output.split('\n').length} lines; ${missing.length} keys without a description)`);
  if (missing.length) console.log(missing.map((path) => `  ${path}`).join('\n'));
}

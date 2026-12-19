import type { ServerExtension } from '../context.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import { Api, type Studio } from './api.js';
import { avatarRoutes, AvatarService } from './avatar.js';
import { ovenRoutes } from './oven.js';
import { GeneratorsConfigSchema, type GeneratorsConfig } from './files.js';
import { JobService } from './jobs.js';
import { setFfmpeg } from './media.js';
import { Generators } from './kinds.js';
import { legacyRoutes, studioPageRoutes, unifiedRoutes } from './routes.js';
import { VoiceLibrary, engineModel, voiceRoutes } from './voices.js';
import { VoiceProfiles } from './voice-profiles.js';
import { MIX_PREPARER } from './music-mix.js';
import { videoExtendRoutes } from './video-extend.js';
import { FOLEY_PREPARER, FoleyService, foleyRoutes } from './foley.js';
import { LYRIC_VIDEO_PREPARER, LyricVideoService, lyricVideoRoutes } from './lyric-video.js';
import { NARRATION_PREPARER, SpeechPro, speechProRoutes } from './speech-pro.js';
import { Capabilities, capabilitiesRoutes } from './capabilities.js';
import { JobCallbacks, callbackRoutes, withJobCallbacks } from './callbacks.js';
import { decisionsService } from '../decisions/service.js';
import { chainStems } from './stems.js';
import { MusicCovers, coverRoutes } from './covers.js';
import { AVATAR_RENDER_PREPARER, AVATAR_WAIT_PREPARER, AvatarStudio, avatarStudioRoutes } from './avatar-studio.js';
import { AVATAR_TRANSLATE_PREPARER, AvatarTranslate, avatarTranslateRoutes } from './avatar-translate.js';
import { AdminQueue, adminQueueRoutes } from './admin-queue.js';
import { SweepService, studioSweepRoutes, sweepRoutes } from './sweep.js';
import { libraryRoutes, MediaLibrary, studioLibraryRoutes } from './library.js';
import { captureFailedJobLogs } from './log-excerpt.js';
import { createTraining, type Training } from './training/index.js';
import { TRANSLATE_PREPARER, TranslateService, translateRoutes } from './translate.js';
import { TasteService, tasteRoutes } from './taste.js';
import { LibraryBrain, brainRoutes } from './brain.js';
import { RECAST_PREPARER, RecastService, recastRoutes } from './recast.js';
import { RENDER_PREPARER, RenderService, renderRoutes } from './render.js';

export { JobService } from './jobs.js';
export type { JobRecord, JobParams, SubmitInput } from './jobs.js';
export { Api } from './api.js';
export { Generators } from './kinds.js';
export { Capabilities } from './capabilities.js';
export { MediaLibrary } from './library.js';
export { JobCallbacks } from './callbacks.js';
export { GeneratorsConfigSchema } from './files.js';
export type { GeneratorsConfig } from './files.js';
export { legacyDocs } from './routes.js';
export { importLegacyOutputs } from './import-legacy.js';
export type { ImportOptions, ImportReport } from './import-legacy.js';

const STUDIOS: Studio[] = ['images', '3d', 'sound', 'video'];
/** Legacy pre-bake after every 3D generation: the two texture sizes the viewer asks for first. */
const PREBAKE: [number, number][] = [
  [100_000, 2048],
  [100_000, 4096],
];

export interface GeneratorsExtension extends ServerExtension {
  /** Set once registered: tests and other extensions reach the job system through these. */
  jobs: JobService | null;
  api: Api | null;
  avatar: AvatarService | null;
  /** `GET /v1/capabilities` (also used by the agents' in-process media provider). */
  capabilities: Capabilities | null;
  /** The media library: bulk actions, collections and tags (docs/LIBRARY.md). */
  library: MediaLibrary | null;
  /** Job webhooks (`callback_url` on create requests). */
  callbacks: JobCallbacks | null;
  /** The Training studio (`/v1/training/*`, docs/TRAINING.md). */
  training: Training | null;
  /** The translation step (generators/translate.ts, `translateSource`); also `api.translator`. */
  translate: TranslateService | null;
  /** Taste Test: blind tastings and each person's leaderboard (taste.ts, docs/TASTE-TEST.md). */
  taste: TasteService | null;
  /** Library Brain: descriptions, tags and search by description (brain.ts, docs/LIBRARY-BRAIN.md). */
  brain: LibraryBrain | null;
  /** Foley: sound for a video (generators/foley.ts). */
  foley: FoleyService | null;
  /** Lyric videos of songs (generators/lyric-video.ts). */
  lyricVideo: LyricVideoService | null;
  /** The Avatar studio (profiles, talking videos): Daily Slice renders its video briefing through it. */
  avatarStudio: AvatarStudio | null;
  /** Blender + Cycles renders (generators/render.ts, docs/RENDER.md). */
  render: RenderService | null;
}

/**
 * The generator APIs (ARCHITECTURE section 9): the durable job system, the unified `/v1` routes on the `full` and
 * `public-api` listeners, the legacy surfaces on the `studio:*` listeners, and the avatar. Needs the pool for its
 * queue and worker slots; register it after the pool extension.
 */
export function createGenerators(pool: PoolScheduler): GeneratorsExtension {
  let stopLogCapture: (() => void) | null = null;
  let adminQueue: AdminQueue | null = null;
  const extension: GeneratorsExtension = {
    name: 'generators',
    jobs: null,
    api: null,
    avatar: null,
    capabilities: null,
    library: null,
    callbacks: null,
    training: null,
    translate: null,
    taste: null,
    brain: null,
    foley: null,
    render: null,
    lyricVideo: null,
    avatarStudio: null,
    register(ctx) {
      let parsed: GeneratorsConfig = GeneratorsConfigSchema.parse(ctx.config.value.generators ?? {});
      setFfmpeg(parsed.ffmpeg);
      ctx.config.on('change', () => {
        try {
          parsed = GeneratorsConfigSchema.parse(ctx.config.value.generators ?? {});
          setFfmpeg(parsed.ffmpeg);
        } catch (error) {
          ctx.log.error({ err: error }, 'config.generators is not valid; keeping the previous settings');
        }
      });
      const config = (): GeneratorsConfig => parsed;
      const jobs = new JobService(ctx, pool, config);
      // A deleted account's waiting and running jobs stop with it (docs/ACCOUNTS.md).
      ctx.accountWork?.set('jobs', {
        count: (userId, keyIds) => jobs.activeOfAccount(userId, keyIds).length,
        cancel: (userId, keyIds) => {
          const records = jobs.activeOfAccount(userId, keyIds);
          for (const record of records) void jobs.cancel(record.id).catch(() => undefined);
          return records.length;
        },
      });
      const gen = new Generators(pool, jobs);
      const api = new Api(ctx, pool, jobs, gen, config);
      const avatar = new AvatarService(ctx, pool, jobs, config);
      api.avatar = avatar;
      // One voice library for the Voice studio and the avatar (outputs/avatar/voices, where the avatar kept it).
      const voices = new VoiceLibrary(ctx, avatar.voicesDir, () => config().voices);
      avatar.library = voices;
      api.voices = voices;
      const profiles = new VoiceProfiles(api, () => voices, () => config().voices.profiles);
      voices.profileEngine = () => {
        if (config().voices.profiles.speech_engine !== 'auto') return null;
        const model = engineModel('cosyvoice', config().voice_model, config().voice_engines);
        return pool.hasGenerator(model) && !pool.unhealthyReason(model) ? 'cosyvoice' : null;
      };
      api.voiceProfiles = profiles;
      jobs.preparers.set('pbr_bake', (record) => api.preparePbr(record));
      // Scripts, long narrations and streamed speech.
      const speechPro = new SpeechPro(api, () => voices, () => api.voiceCompanion());
      api.speechPro = speechPro;
      jobs.preparers.set(NARRATION_PREPARER, (record) => speechPro.prepare(record));
      jobs.preparers.set(MIX_PREPARER, (record) => api.mixer.prepare(record));
      // Song cover art: drafts on new songs, upgrades, edits, uploads and albums (covers.ts).
      const covers = new MusicCovers(api);
      api.covers = covers;
      // The Avatar studio: profiles from a person's footage, training, talking videos (docs/AVATAR-STUDIO.md).
      const avatarStudio = new AvatarStudio(api);
      extension.avatarStudio = avatarStudio;
      jobs.preparers.set(AVATAR_RENDER_PREPARER, (record) => avatarStudio.prepareRender(record));
      jobs.preparers.set(AVATAR_WAIT_PREPARER, (record) => avatarStudio.prepareWait(record));
      // Translating a talking video: transcribe, translate, speak each line, lip-sync again (avatar-translate.ts).
      const avatarTranslate = new AvatarTranslate(api, avatarStudio);
      jobs.preparers.set(AVATAR_TRANSLATE_PREPARER, (record) => avatarTranslate.prepare(record));
      jobs.on('event', (_id, event) => {
        // A song asked to be sung in a library voice: start that step now it is done.
        if (event.type === 'done' && event.job.kind === 'music' && event.job.state === 'succeeded') {
          const song = jobs.get(event.job.id);
          if (song?.params.meta.voice_swap) api.chainVoiceSwap(song);
          // An ACE song asked for stems: split it into vocals and backing track now it is done.
          if (song?.params.meta.stems_split) chainStems(api, song);
          return;
        }
        // A voice model finished training: keep it with the voice (or its error).
        if (event.type === 'done' && event.job.kind === 'voice') {
          const record = jobs.get(event.job.id);
          if (record?.params.meta.logical_op === 'voice_train' || record?.params.meta.logical_op === 'voice_train_speech') profiles.finishTraining(record);
          return;
        }
        // A finished avatar training run: its profile uses the new weights.
        if (event.type === 'done' && event.job.kind === 'avatar' && event.job.state === 'succeeded') {
          const run = jobs.get(event.job.id);
          if (run?.params.meta.logical_op === 'train') avatarStudio.onTrained(run);
          return;
        }
        if (event.type !== 'done' || event.job.kind !== '3d' || event.job.state !== 'succeeded') return;
        const record = jobs.get(event.job.id);
        if (record && (record.params.meta.logical_op === 'generate' || record.params.meta.logical_op === 'generate_pixal')) api.prebake(record, PREBAKE);
      });
      // The owner sees the worker's last log lines in a failed job's details (GET /api/logs/jobs/:id).
      stopLogCapture = captureFailedJobLogs(ctx, jobs);
      extension.jobs = jobs;
      extension.api = api;
      extension.avatar = avatar;
      const callbacks = new JobCallbacks(ctx, jobs, api, config);
      extension.callbacks = callbacks;
      ctx.routes.addAll(withJobCallbacks(unifiedRoutes(api), callbacks));
      ctx.routes.addAll(coverRoutes(api, covers));
      ctx.routes.addAll(callbackRoutes(api, callbacks));
      adminQueue = new AdminQueue(ctx, jobs);
      ctx.routes.addAll(adminQueueRoutes(ctx, adminQueue));
      const sweeps = new SweepService(api);
      ctx.routes.addAll(sweepRoutes(sweeps));
      ctx.routes.addAll(studioSweepRoutes(sweeps));
      const library = new MediaLibrary(ctx, api);
      extension.library = library;
      ctx.routes.addAll(libraryRoutes(library));
      ctx.routes.addAll(studioLibraryRoutes(library));
      extension.capabilities = new Capabilities(pool, ctx.version, () => config().voice_model, decisionsService(ctx), () => config().music_engine);
      ctx.routes.addAll(capabilitiesRoutes(extension.capabilities));
      for (const studio of STUDIOS) ctx.routes.addAll(legacyRoutes(api, studio));
      ctx.routes.addAll(withJobCallbacks(studioPageRoutes(api, ctx.version), callbacks));
      ctx.routes.addAll(avatarRoutes(api, avatar));
      ctx.routes.addAll(videoExtendRoutes(api));
      ctx.routes.addAll(voiceRoutes(api, () => voices, (principal, session) => avatar.callAudio(principal, session), () => profiles));
      ctx.routes.addAll(speechProRoutes(speechPro));
      // Translate a clip or song into another language: a new job, prepared (transcribed, translated) then made.
      const translate = new TranslateService(api);
      api.translator = translate;
      extension.translate = translate;
      jobs.preparers.set(TRANSLATE_PREPARER, (record) => translate.prepare(record));
      ctx.routes.addAll(withJobCallbacks(translateRoutes(api, translate), callbacks));
      ctx.routes.addAll(avatarStudioRoutes(api, avatarStudio));
      // Foley ("Add sound" on a video) and Lyric Video ("Make video" on a song): new videos next to their source.
      const foley = new FoleyService(api);
      extension.foley = foley;
      jobs.preparers.set(FOLEY_PREPARER, (record) => foley.prepare(record));
      ctx.routes.addAll(withJobCallbacks(foleyRoutes(api, foley), callbacks));
      const lyricVideo = new LyricVideoService(api);
      extension.lyricVideo = lyricVideo;
      jobs.preparers.set(LYRIC_VIDEO_PREPARER, (record) => lyricVideo.prepare(record));
      ctx.routes.addAll(withJobCallbacks(lyricVideoRoutes(api, lyricVideo), callbacks));
      // Recast: a video made again with another character (generators/recast.ts).
      const recast = new RecastService(api);
      recast.profilePicture = (principal, id) => avatarStudio.referencePicture(principal, id);
      jobs.preparers.set(RECAST_PREPARER, (record) => recast.prepare(record));
      ctx.routes.addAll(withJobCallbacks(recastRoutes(api, recast), callbacks));
      // Render: Blender + Cycles scenes split over up to N GPUs (generators/render.ts).
      const render = new RenderService(api);
      extension.render = render;
      jobs.preparers.set(RENDER_PREPARER, (record) => render.prepare(record));
      extension.capabilities.renderInfo = () => render.info();
      ctx.routes.addAll(withJobCallbacks(renderRoutes(api, render), callbacks));
      ctx.routes.addAll(avatarTranslateRoutes(avatarTranslate));
      // Oven Window (`/oven`): the read-only wall view of the GPUs and their jobs.
      ctx.routes.addAll(ovenRoutes(api));
      extension.training = createTraining(ctx, jobs, gen, pool, config);
      // Taste Test and Library Brain (the Explore workflows): tables of their own, made on first use.
      extension.taste = new TasteService(api, config);
      ctx.routes.addAll(tasteRoutes(extension.taste));
      extension.brain = new LibraryBrain(api, library, config);
      ctx.routes.addAll(brainRoutes(extension.brain));
    },
    start(ctx) {
      const jobs = extension.jobs;
      if (!jobs) return;
      const recovered = jobs.recover();
      if (recovered.requeued || recovered.failed) ctx.log.info(recovered, 'picked up generator jobs from the previous run');
      // Songs that finished while the server was down and still wait for their library voice.
      for (const song of jobs.pendingFollowUps('music', 'voice_swap', 'voice_swap_job')) extension.api?.chainVoiceSwap(song);
      for (const song of jobs.pendingFollowUps('music', 'stems_split', 'stems_job')) if (extension.api) chainStems(extension.api, song);
      jobs.startSweeper();
      void extension.training?.start().catch((error: unknown) => ctx.log.warn({ err: error }, 'could not pick up training jobs from the previous run'));
      const resumed = extension.callbacks?.resume() ?? 0;
      if (resumed) ctx.log.info({ resumed }, 'resumed job webhook deliveries from the previous run');
      extension.avatar?.start();
      extension.taste?.start();
      extension.brain?.start();
    },
    async stop() {
      stopLogCapture?.();
      extension.taste?.stop();
      await extension.brain?.stop();
      // A "cancel all waiting" still inside its Undo window cancels nothing once the server stops.
      adminQueue?.stop();
      extension.callbacks?.stop();
      extension.training?.stop();
      await extension.avatar?.stop();
      extension.jobs?.stop();
    },
  };
  return extension;
}

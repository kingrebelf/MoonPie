import type { HelpTable } from '../types.js';

/** The Scenes card of Settings > GPU pool (apps/web/src/pages/settings/sections/PoolScenes.tsx). */
export const POOL_SCENES_UI_HELP: HelpTable = {
  'ui.pool.scenes': {
    title: 'Scenes',
    summary: 'Named presets of which models stay loaded and which GPUs they prefer, such as "Music session" or "Agent day".',
    details:
      'A scene lists models to keep loaded (pinned) and, optionally, preferred GPUs for some of them. Applying it pins those models, writes their preferred GPUs as their home, and releases the rest. Scenes are stored in the database, not in config.json, and act on the live pool through the same controls as Keep loaded and Release. Admin only; every change is in the audit log.',
    when: 'When the machine is used in a few recurring ways and you want to switch between them with one click, or on a timetable.',
    risk: 'safe',
    recommended: 'Make one scene per way you use the machine; keep "Release other models" on so a scene really frees the cards it does not need.',
    related: [{ label: 'Keep loaded', setting: 'ui.pool.pin' }, { label: 'Apply a scene', setting: 'ui.pool.scenes.apply' }],
    keywords: ['preset', 'profile', 'pin', 'session', 'mode'],
  },
  'ui.pool.scenes.apply': {
    title: 'Apply a scene',
    summary: 'Pins the scene\'s models and releases the others. Nothing that is working is interrupted.',
    details:
      'Models the scene keeps are loaded and pinned at once. Other models are unpinned; the idle ones unload now, while models with running or waiting jobs (or still loading) are queued and unload as soon as they go idle. Always-on services (a minimum replica count) are left alone. The preview shows each step before you confirm. `POST /api/pool/scenes/{id}/apply`.',
    when: 'When you start the kind of work the scene is for.',
    risk: 'caution',
    risks: ['Pinned models hold their VRAM until something releases them; on a small machine other models may wait.'],
    examples: ['You apply "Music session" during an agent run: the language model keeps serving the run and unloads only when the run is over.'],
    recommended: 'Look at the preview first the first few times.',
    related: [{ label: 'Scenes', setting: 'ui.pool.scenes' }],
  },
  'ui.pool.scenes.release_others': {
    title: 'Release other models',
    summary: 'On: every model the scene does not list is unpinned and unloaded once idle. Off: the scene only adds pins and GPU preferences.',
    details: 'Busy models are never cut off: their unload waits until their jobs are done. A model that is pinned again in the meantime (by hand or by another scene) is not unloaded.',
    when: 'Turn it off for a small "add-on" scene, such as keeping the voice model warm for a call.',
    risk: 'safe',
    recommended: 'On.',
  },
  'ui.pool.scenes.timetable': {
    title: 'Timetable',
    summary: 'Applies the scene by itself at a time of day on chosen weekdays, and can put the pool back as it was at an end time.',
    details:
      'Checked every 15 seconds, in the server\'s time zone unless the scene names one. With an end time, the pool goes back to the models that were pinned (and the preferred GPUs they had) before the scene started, but only if no other scene was applied in between. A start missed while the server was down is applied if it is less than an hour old.',
    when: 'For a routine, such as language models for agents on weekdays from 09:00 to 18:00.',
    risk: 'safe',
    recommended: 'Give a timetabled scene an end time, so the pool does not stay in that scene by accident.',
    related: [{ label: 'Quiet hours', setting: 'thermal.quiet_hours' }],
  },
};

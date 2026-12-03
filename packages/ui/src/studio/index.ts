// Studio pieces shared by the web UI and the desktop app (UI-30): the voice recorder and its level meter, the Voice
// tab's model, and the stem mixer (its model, its CSS and the dialog behind a `MixerHost`). The 3D form's
// "side and back views" styles are `@moonpie/ui/studio/multiview.css`.
export * from './recorder';
export * from './LevelMeter';
export * from './voice-model';
// The mixer's `applyPreset` is `applyMixPreset` here (the voice model has its own `applyPreset`).
export { applyPreset as applyMixPreset, formatDb, formatPan, formatTime, nodeValues, presetOf, sameMix, setStem } from './music-mixer-model';
export type { StemNodeValues } from './music-mixer-model';
export * from './MixerDialog';
// Recording quality of life (UI-F07): device choice, the local level check, the last takes.
export * from './take-check';
export * from './devices';
export * from './RecordingKit';
// The mixer's undo/redo, loop and snapshots (UI-F08).
export * from './mixer-tools';

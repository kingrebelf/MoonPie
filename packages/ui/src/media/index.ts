/**
 * `@moonpie/ui/media`: media viewers and the result / progress cards of the media tools.
 *
 * three.js is NOT pulled in by this entry: `LazyGlbViewer` (and the 3D view of `MediaResultCard`) load
 * `./GlbViewer` with a dynamic import. Import `@moonpie/ui/media/glb` directly only where three may be in the chunk.
 * CSS is imported by each component module (bundlers skip side-effect-free barrels).
 */
export type { MediaFile, MediaLicense, MediaProgressData, MediaQuickAction, MediaResultKind, MediaResultMeta, MediaUrlResolver } from './types';
export type { GlbViewerProps } from './GlbViewer';
export { WaveformPlayer, formatClock, resamplePeaks, type WaveformPlayerProps } from './WaveformPlayer';
export { TrimEditor, type TrimEditorProps } from './TrimEditor';
export {
  TRIM_LIMITS, clampTrim, describeTrim, envelopeAt, formatGain, formatTrimTime, initialTrim, isUntouched, keptLength, moveHandle, outputTimeAt, playSegments,
  sourceTimeAt, trimRequest, type TrimMode, type TrimRequest, type TrimSettings,
} from './trim';
export { VideoPlayer, type VideoPlayerProps } from './VideoPlayer';
export { SyncedLyrics, type SyncedLyricsProps } from './SyncedLyrics';
export { activeLine, hasSyncedWords, lineProgress, parseLrc, type Lrc, type LrcLine } from './lrc';
export { LazyGlbViewer, type LazyGlbViewerProps } from './LazyGlbViewer';
export { ImageLightbox, type ImageLightboxProps, type LightboxImage } from './ImageLightbox';
export { MediaResultCard, type MediaResultCardProps } from './MediaResultCard';
export { MediaProgressCard, type MediaProgressCardProps } from './MediaProgressCard';
export { useResolvedUrl, type ResolvedUrl } from './useResolvedUrl';
export { AspectGlyph, ImageEditor, OrientationGlyph, type ImageEditFormat, type ImageEditSave, type ImageEditorProps } from './ImageEditor';
export { AsciiArtDialog, type AsciiArtDialogProps } from './AsciiArtDialog';
export {
  ASPECTS as IMAGE_EDIT_ASPECTS, EMPTY_EDIT as EMPTY_IMAGE_EDIT, body as imageEditBody, describe as describeImageEdit, outputSize as imageEditOutputSize,
  problem as imageEditProblem, type AspectPreset, type DeriveBody, type EditState as ImageEditState,
} from './image-edit';
export { MediaToolIcon, hasMediaToolIcon } from './MediaToolIcon';
export {
  MEDIA_KIND_LABEL, MEDIA_TOOL_LABEL, QUICK_ACTION_LABEL, badgeKind, fileActionsFor, fileFacts, fileName, formatSeconds, mainFiles, pictureFor,
  progressFacts, quickActionPrompt, quickActionsFor, singerOf, stageLabel, toolKind,
} from './model';

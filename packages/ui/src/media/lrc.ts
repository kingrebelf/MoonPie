/** LRC ("timed lyrics") parsing lives in `@moonpie/shared` (the server reads the same files for lyric videos). */
export { parseLrc, activeLine, lineProgress, hasSyncedWords, type Lrc, type LrcLine } from '@moonpie/shared';

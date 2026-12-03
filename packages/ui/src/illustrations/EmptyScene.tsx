import type { ReactElement } from 'react';
import { EmptyChat, EmptyFleet, EmptyGallery, EmptyKeys, EmptyProjects, EmptyQueue, EmptySearch } from './empties';
import { DownloadRocket, ErrorCrumbs, NotFoundCrater, OfflineSatellite, SetupOven, SuccessSlice } from './states';
import { Empty3d, EmptyAgents, EmptyImage, EmptyMusic, EmptySessions, EmptyTools, EmptyVideo, EmptyVoice } from './topics';
import type { Illustration, IllustrationProps } from './shared';

/**
 * Empty-state scenes by situation, for `<EmptyScene name="music" />` or `illustration={<EmptyScene name="offline" />}`.
 * Pick by what the user is looking at, not by the component name.
 */
export const emptyScenes = {
  'no-media': EmptyGallery,
  'no-results': EmptySearch,
  'all-done': SuccessSlice,
  error: ErrorCrumbs,
  offline: OfflineSatellite,
  'not-found': NotFoundCrater,
  'queue-empty': EmptyQueue,
  'no-sessions': EmptySessions,
  chat: EmptyChat,
  agents: EmptyAgents,
  projects: EmptyProjects,
  fleet: EmptyFleet,
  keys: EmptyKeys,
  tools: EmptyTools,
  image: EmptyImage,
  music: EmptyMusic,
  voice: EmptyVoice,
  '3d': Empty3d,
  video: EmptyVideo,
  setup: SetupOven,
  download: DownloadRocket,
} as const satisfies Record<string, Illustration>;

export type EmptySceneName = keyof typeof emptyScenes;
export const emptySceneNames = /*#__PURE__*/ Object.keys(emptyScenes) as EmptySceneName[];

export type EmptySceneProps = IllustrationProps & { name: EmptySceneName };

/** The spot scene for a situation (see `emptyScenes`). Decorative unless `title` is given. */
export function EmptyScene({ name, ...rest }: EmptySceneProps): ReactElement {
  const Scene: Illustration = Object.hasOwn(emptyScenes, name) ? emptyScenes[name] : emptyScenes['no-media'];
  return <Scene {...rest} />;
}

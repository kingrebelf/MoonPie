import { HeroMoonlitBakery, HeroOrbit } from './heroes';
import { EmptyChat, EmptyFleet, EmptyGallery, EmptyKeys, EmptyProjects, EmptyQueue, EmptySearch } from './empties';
import { DownloadRocket, ErrorCrumbs, NotFoundCrater, OfflineSatellite, SetupOven, SuccessSlice, TunnelWormhole } from './states';
import { Empty3d, EmptyAgents, EmptyImage, EmptyMusic, EmptySessions, EmptyTools, EmptyVideo, EmptyVoice } from './topics';
import type { Illustration } from './shared';

export {
  HeroMoonlitBakery,
  HeroOrbit,
  EmptyChat,
  EmptyQueue,
  EmptyProjects,
  EmptyGallery,
  EmptyKeys,
  EmptyFleet,
  EmptySearch,
  ErrorCrumbs,
  OfflineSatellite,
  NotFoundCrater,
  SetupOven,
  DownloadRocket,
  SuccessSlice,
  TunnelWormhole,
  EmptyMusic,
  EmptyVoice,
  Empty3d,
  EmptyVideo,
  EmptyImage,
  EmptyAgents,
  EmptyTools,
  EmptySessions,
};
export type { Illustration, IllustrationProps } from './shared';
export { EmptyScene, emptyScenes, emptySceneNames, type EmptySceneName, type EmptySceneProps } from './EmptyScene';

/** Every scene by name, for the gallery page. */
export const illustrations = {
  HeroMoonlitBakery,
  HeroOrbit,
  EmptyChat,
  EmptyQueue,
  EmptyProjects,
  EmptyGallery,
  EmptyKeys,
  EmptyFleet,
  EmptySearch,
  ErrorCrumbs,
  OfflineSatellite,
  NotFoundCrater,
  SetupOven,
  DownloadRocket,
  SuccessSlice,
  TunnelWormhole,
  EmptyMusic,
  EmptyVoice,
  Empty3d,
  EmptyVideo,
  EmptyImage,
  EmptyAgents,
  EmptyTools,
  EmptySessions,
} as const satisfies Record<string, Illustration>;

export type IllustrationName = keyof typeof illustrations;

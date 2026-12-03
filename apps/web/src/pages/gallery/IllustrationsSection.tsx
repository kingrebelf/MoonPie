import { useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { Button, illustrations, type IllustrationName } from '@moonpie/ui';
import { SpecGrid, Specimen, Sub } from './kit';

const USE: Record<IllustrationName, string> = {
  HeroMoonlitBakery: 'Login and setup hero',
  HeroOrbit: 'Landing and about hero',
  EmptyChat: 'No conversation yet',
  EmptyQueue: 'Nothing waiting',
  EmptyProjects: 'No agent projects',
  EmptyGallery: 'No generated assets',
  EmptyKeys: 'No API keys',
  EmptyFleet: 'No fleets running',
  EmptySearch: 'No matches',
  ErrorCrumbs: 'Something broke',
  OfflineSatellite: 'Server unreachable',
  NotFoundCrater: 'Page not found',
  SetupOven: 'First-run setup',
  DownloadRocket: 'Downloads and updates',
  SuccessSlice: 'Done, saved, shipped',
  TunnelWormhole: 'Tunnel and remote access',
  EmptyMusic: 'No songs yet',
  EmptyVoice: 'No voice clips yet',
  Empty3d: 'No 3D models yet',
  EmptyVideo: 'No videos yet',
  EmptyImage: 'No images yet',
  EmptyAgents: 'No agents yet',
  EmptyTools: 'Tools and settings',
  EmptySessions: 'No sessions yet',
};

const names = Object.keys(illustrations) as IllustrationName[];
const heroes = names.filter((n) => n.startsWith('Hero'));
const spots = names.filter((n) => !n.startsWith('Hero'));

export function IllustrationsSection() {
  const [animated, setAnimated] = useState(true);
  return (
    <>
      <Sub title="Heroes" note="Wide scenes; light always falls from the top left">
        <Button size="sm" aria-pressed={!animated} icon={animated ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />} onClick={() => setAnimated((a) => !a)}>
          {animated ? 'Pause animation' : 'Play animation'}
        </Button>
      </Sub>
      <SpecGrid min={420}>
        {heroes.map((n) => {
          const Scene = illustrations[n];
          return (
            <Specimen key={n} name={n} note={USE[n]} layout="flush" className="gal-illus gal-illus--hero">
              <Scene animated={animated} title={`${n} illustration`} />
            </Specimen>
          );
        })}
      </SpecGrid>
      <Sub title="Spots" note={`${spots.length} scenes for empty, error and progress states. Pass animated={false} for a still`} />
      <SpecGrid min={260}>
        {spots.map((n) => {
          const Scene = illustrations[n];
          return (
            <Specimen key={n} name={n} note={USE[n]} layout="center" className="gal-illus">
              <Scene animated={animated} title={`${n} illustration`} width={220} />
            </Specimen>
          );
        })}
      </SpecGrid>
    </>
  );
}

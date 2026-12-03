import { useState } from 'react';
import { Activity, Clock, Cpu, Images, Layers, Pause, Play, Plus, Sparkles, Zap } from 'lucide-react';
import {
  Button,
  Decor,
  EmptyScene,
  EmptyState,
  GlowBlobs,
  IconTile,
  JobStateIcon,
  JobStateTag,
  KindIcon,
  KindTag,
  MoonAccent,
  OrbitAccent,
  PieAccent,
  SectionHeader,
  SparkleAccent,
  StatTile,
  accentToneNames,
  emptySceneNames,
  visualKinds,
  type EmptySceneName,
  type IconTileSize,
} from '@moonpie/ui';
import { Cell, Row, SpecGrid, Specimen, Sub } from './kit';

const SIZES: IconTileSize[] = ['xs', 'sm', 'md', 'lg', 'xl'];
const STATES = ['queued', 'waiting', 'loading', 'running', 'succeeded', 'failed', 'cancelled', 'paused'];

const SCENE_TITLES: Record<EmptySceneName, string> = {
  'no-media': 'No media yet',
  'no-results': 'Nothing matches',
  'all-done': 'All done',
  error: 'Something broke',
  offline: 'Server unreachable',
  'not-found': 'Not found',
  'queue-empty': 'Queue is empty',
  'no-sessions': 'No sessions yet',
  chat: 'Start a conversation',
  agents: 'No agents yet',
  projects: 'No projects yet',
  fleet: 'No fleets running',
  keys: 'No API keys',
  tools: 'Nothing configured',
  image: 'No images yet',
  music: 'No songs yet',
  voice: 'No voice clips yet',
  '3d': 'No models yet',
  video: 'No videos yet',
  setup: 'Setting up',
  download: 'Downloading',
};

export function VisualKitSection() {
  const [animated, setAnimated] = useState(true);
  return (
    <>
      <Sub title="Icon tiles" note="IconTile: a tinted rounded square for card heads, nav and list rows. Any lucide or product icon, any tone" />
      <SpecGrid min={320}>
        <Specimen name="IconTile tones" note="tone=" span={2} layout="stack">
          <div className="gal-kit-tiles">
            {accentToneNames.map((t) => (
              <Cell key={t} label={t}>
                <IconTile icon={Sparkles} tone={t} size="lg" />
              </Cell>
            ))}
          </div>
        </Specimen>
        <Specimen name="IconTile sizes and variants" note="size= variant=" layout="stack">
          <Row label="soft">
            {SIZES.map((s) => <IconTile key={s} icon={Layers} size={s} />)}
          </Row>
          <Row label="solid">
            {SIZES.map((s) => <IconTile key={s} icon={Zap} size={s} variant="solid" tone="gold" />)}
          </Row>
          <Row label="outline / round">
            <IconTile icon={Cpu} variant="outline" tone="mint" size="lg" />
            <IconTile icon={Cpu} variant="ghost" tone="ice" size="lg" />
            <IconTile icon={Cpu} round tone="rose" size="lg" />
            <IconTile icon={Cpu} round variant="solid" tone="orchid" size="lg" />
          </Row>
        </Specimen>
      </SpecGrid>

      <Sub title="Kinds and job states" note="KindIcon / KindTag and JobStateIcon / JobStateTag: one icon and colour per media kind and per state" />
      <SpecGrid min={320}>
        <Specimen name="KindIcon" note={`${visualKinds.length} kinds`} span={2} layout="stack">
          <div className="gal-kit-tiles">
            {visualKinds.map((k) => (
              <Cell key={k} label={k}>
                <KindIcon kind={k} size="lg" />
              </Cell>
            ))}
          </div>
        </Specimen>
        <Specimen name="KindTag" layout="row">
          {visualKinds.map((k) => <KindTag key={k} kind={k} />)}
        </Specimen>
        <Specimen name="JobStateTag" note="spinners stop under reduced motion" layout="stack">
          <Row label="tag">
            {STATES.map((s) => <JobStateTag key={s} state={s} />)}
          </Row>
          <Row label="icon">
            {STATES.map((s) => <JobStateIcon key={s} state={s} size="md" label={s} />)}
          </Row>
          <Row label="tile">
            {STATES.map((s) => <JobStateIcon key={s} state={s} tile size="md" label={s} />)}
          </Row>
        </Specimen>
      </SpecGrid>

      <Sub title="Headers and stats" note="SectionHeader and StatTile" />
      <SpecGrid min={320}>
        <Specimen name="SectionHeader" note="size lg, md, sm" span={2} layout="stack">
          <SectionHeader size="lg" icon={Images} tone="rose" eyebrow="Studio" title="Library" subtitle="Every image, song, clip and model you made, in one place." actions={<Button size="sm" icon={<Plus size={14} aria-hidden />}>New collection</Button>} />
          <SectionHeader icon={Activity} tone="mint" title="Workers" subtitle="Health of every model worker" />
          <SectionHeader size="sm" icon={Clock} tone="gold" title="Recent jobs" subtitle="Last 24 hours" />
        </Specimen>
        <Specimen name="StatTile" span="full" layout="flush">
          <div className="gal-kit-stats">
            <StatTile label="Jobs today" value="128" icon={Zap} tone="gold" trend={{ direction: 'up', label: '+14%' }} sub="vs yesterday" />
            <StatTile label="Queue" value="3" unit="waiting" icon={Clock} tone="ice" sub="oldest 1m 20s" />
            <StatTile label="Failures" value="2" icon={Activity} tone="danger" trend={{ direction: 'up', label: '+2', good: false }} />
            <StatTile label="Library" value="4.2" unit="GiB" icon={Images} tone="rose" trend={{ direction: 'flat', label: 'steady' }} />
          </div>
        </Specimen>
      </SpecGrid>

      <Sub title="Accents" note="Decor, GlowBlobs and the motifs: decorative, aria-hidden, behind content in a .mp-decor-host" />
      <SpecGrid min={260}>
        <Specimen name="GlowBlobs" layout="flush">
          <div className="gal-kit-decor mp-decor-host">
            <GlowBlobs tone="violet" tone2="gold" />
            <strong>Page or hero background</strong>
          </div>
        </Specimen>
        <Specimen name='Decor variant="moon"' layout="flush">
          <div className="gal-kit-decor mp-decor-host">
            <Decor variant="moon" size={110} />
            <strong>Card corner</strong>
          </div>
        </Specimen>
        <Specimen name='Decor variant="pie"' layout="flush">
          <div className="gal-kit-decor mp-decor-host">
            <Decor variant="pie" tone="gold" placement="bottom-right" size={110} />
            <strong>Brand moment</strong>
          </div>
        </Specimen>
        <Specimen name='Decor "orbit" + "sparkles"' layout="flush">
          <div className="gal-kit-decor mp-decor-host">
            <Decor variant="orbit" tone="mint" placement="top-right" size={130} opacity={0.7} />
            <Decor variant="sparkles" tone="orchid" placement="bottom-left" size={90} />
            <strong>Quiet texture</strong>
          </div>
        </Specimen>
        <Specimen name="Motifs" note="MoonAccent PieAccent OrbitAccent SparkleAccent" span={2} layout="row">
          <div className="gal-kit-motifs">
            <MoonAccent />
            <PieAccent />
            <OrbitAccent />
            <SparkleAccent />
          </div>
        </Specimen>
      </SpecGrid>

      <Sub title="Empty states" note={`EmptyScene by situation (${emptySceneNames.length}), or a compact icon tile`}>
        <Button size="sm" aria-pressed={!animated} icon={animated ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />} onClick={() => setAnimated((a) => !a)}>
          {animated ? 'Pause animation' : 'Play animation'}
        </Button>
      </Sub>
      <SpecGrid min={250}>
        {emptySceneNames.map((n) => (
          <Specimen key={n} name={`"${n}"`} note="EmptyScene name" layout="center" className="gal-illus">
            <EmptyState compact artWidth={200} illustration={<EmptyScene name={n} animated={animated} />} title={SCENE_TITLES[n]} />
          </Specimen>
        ))}
        <Specimen name="EmptyState icon=" note="inside cards" layout="center">
          <EmptyState compact icon={Images} tone="rose" title="No images in this collection" description="Drag results here from the library." />
        </Specimen>
      </SpecGrid>
    </>
  );
}

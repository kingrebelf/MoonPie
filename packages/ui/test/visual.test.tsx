import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Music } from 'lucide-react';
import { EmptyState } from '../src/components/core';
import { EmptyScene, emptySceneNames, emptyScenes, illustrations } from '../src/illustrations';
import {
  ACCENT_TONES,
  Decor,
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
  jobStateVisual,
  kindVisual,
  kindVisuals,
  toneColor,
  visualKinds,
} from '../src/visual';
import * as ui from '../src/index';

const html = (node: React.ReactElement): string => renderToStaticMarkup(node);

describe('tones', () => {
  it('maps names to theme tokens and passes CSS colours through', () => {
    expect(toneColor('violet')).toBe('var(--mp-violet)');
    expect(toneColor('mint')).toBe('var(--mp-aurora-1)');
    expect(toneColor('var(--mp-x)')).toBe('var(--mp-x)');
    for (const v of Object.values(ACCENT_TONES)) expect(v).toMatch(/^var\(--mp-[a-z0-9-]+\)$/);
  });
});

describe('IconTile', () => {
  it('renders a component icon, sized for the tile, decorative by default', () => {
    const out = html(<IconTile icon={Music} tone="gold" size="lg" />);
    expect(out).toContain('class="mp-tile mp-tile--lg mp-tile--soft"');
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('--_tone:var(--mp-gold)');
    expect(out).toMatch(/<svg[^>]*width="22"/);
  });

  it('accepts an element and a label', () => {
    const out = html(<IconTile icon={<Music size={10} />} label="Music" variant="solid" round />);
    expect(out).toContain('role="img"');
    expect(out).toContain('aria-label="Music"');
    expect(out).not.toMatch(/^<span[^>]*aria-hidden/);
    expect(out).toContain('mp-tile--solid');
    expect(out).toContain('mp-tile--round');
  });
});

describe('kinds and states', () => {
  it('gives every kind a label, an icon and a tone', () => {
    for (const k of visualKinds) {
      const v = kindVisuals[k];
      expect(v.label, k).toBeTruthy();
      expect(v.icon, k).toBeTruthy();
      expect(v.tone, k).toBeTruthy();
    }
  });

  it('resolves aliases and plurals, and falls back to a file', () => {
    expect(kindVisual('images')).toBe(kindVisuals.image);
    expect(kindVisual('Song')).toBe(kindVisuals.music);
    expect(kindVisual('tts')).toBe(kindVisuals.voice);
    expect(kindVisual('constructor')).toBe(kindVisuals.file);
    expect(kindVisual('nope')).toBe(kindVisuals.file);
  });

  it('colours job states like StatusPill and spins only running states', () => {
    expect(jobStateVisual('failed').tone).toBe('danger');
    expect(jobStateVisual('succeeded').tone).toBe('ok');
    expect(jobStateVisual('queued').tone).toBe('gold');
    expect(jobStateVisual('running').tone).toBe('violet');
    expect(jobStateVisual('running').spin).toBe(true);
    expect(jobStateVisual('failed').spin).toBeFalsy();
    expect(jobStateVisual('whatever').tone).toBe('neutral');
  });

  it('renders KindIcon, KindTag, JobStateIcon and JobStateTag', () => {
    expect(html(<KindIcon kind="music" />)).toContain('mp-tile');
    expect(html(<KindIcon kind="music" bare label="Song" />)).toContain('aria-label="Song"');
    expect(html(<KindTag kind="3d" />)).toContain('>3D</span>');
    expect(html(<JobStateIcon state="running" />)).toContain('mp-spin-soft');
    expect(html(<JobStateIcon state="failed" tile />)).toContain('--_tone:var(--mp-danger)');
    expect(html(<JobStateTag state="waiting_permission" />)).toContain('Waiting permission');
  });
});

describe('SectionHeader and StatTile', () => {
  it('SectionHeader puts the title in the chosen heading with the subtitle and actions', () => {
    const out = html(<SectionHeader title="Songs" subtitle="Your music" icon={Music} as="h3" id="songs" actions={<button>New</button>} />);
    expect(out).toContain('<h3 class="mp-sechead__title" id="songs">Songs</h3>');
    expect(out).toContain('mp-sechead__sub');
    expect(out).toContain('mp-tile');
    expect(out).toContain('<button>New</button>');
  });

  it('StatTile shows value, unit and a coloured trend, and is a button when clickable', () => {
    const out = html(<StatTile label="Jobs" value={12} unit="today" icon={Music} trend={{ direction: 'down', label: '-3', good: true }} data-testid="st" />);
    expect(out).toContain('mp-stattile__value">12<span class="mp-stattile__unit">today</span>');
    expect(out).toContain('mp-stattile__trend--good');
    expect(out).toContain('data-testid="st"');
    expect(out.startsWith('<div')).toBe(true);
    const bad = html(<StatTile label="Errors" value={3} trend={{ direction: 'up', label: '+2', good: false }} />);
    expect(bad).toContain('mp-stattile__trend--bad');
    expect(html(<StatTile label="x" value={1} onClick={() => {}} />).startsWith('<button type="button"')).toBe(true);
  });
});

describe('decor', () => {
  it('is always hidden from assistive tech', () => {
    for (const node of [<MoonAccent />, <PieAccent />, <OrbitAccent />, <SparkleAccent />, <GlowBlobs />, <Decor variant="moon" />, <Decor />]) {
      expect(html(node)).toMatch(/^<[a-z]+[^>]*aria-hidden="true"/);
    }
  });

  it('places a motif in a corner with the tone', () => {
    const out = html(<Decor variant="pie" placement="bottom-left" tone="gold" size={90} />);
    expect(out).toContain('mp-decor--bottom-left');
    expect(out).toContain('--_tone:var(--mp-gold)');
    expect(out).toContain('width:90px');
  });
});

describe('empty scenes', () => {
  it('covers every situation the app needs', () => {
    for (const n of ['no-media', 'no-results', 'all-done', 'error', 'offline', 'queue-empty', 'no-sessions', 'music', 'voice', '3d', 'video', 'image', 'chat', 'agents', 'tools'] as const) {
      expect(emptyScenes[n], n).toBeTypeOf('function');
    }
  });

  it('every scene renders a decorative svg, or a labelled one with a title', () => {
    for (const n of emptySceneNames) {
      const out = html(<EmptyScene name={n} />);
      expect(out, n).toMatch(/^<svg[^>]*aria-hidden="true"/);
    }
    const titled = html(<EmptyScene name="music" title="No songs" animated={false} />);
    expect(titled).toContain('role="img"');
    expect(titled).toContain('<title>No songs</title>');
    expect(titled).not.toContain('mp-illus--animated');
  });

  it('new topic scenes are listed in the gallery registry', () => {
    for (const n of ['EmptyMusic', 'EmptyVoice', 'Empty3d', 'EmptyVideo', 'EmptyImage', 'EmptyAgents', 'EmptyTools', 'EmptySessions']) expect(n in illustrations, n).toBe(true);
  });

  it('EmptyState takes an icon tile instead of a scene', () => {
    const out = html(<EmptyState icon={Music} tone="rose" title="No songs yet" />);
    expect(out).toContain('mp-empty__icon');
    expect(out).toContain('mp-tile--xl');
    expect(out).toContain('--_tone:var(--mp-rose)');
    expect(html(<EmptyState title="x" />)).toBe('<div class="mp-empty"><h3 class="mp-empty__title">x</h3></div>');
  });
});

describe('package entry', () => {
  it('exports the kit', () => {
    for (const name of ['IconTile', 'KindIcon', 'KindTag', 'JobStateIcon', 'JobStateTag', 'SectionHeader', 'StatTile', 'Decor', 'GlowBlobs', 'MoonAccent', 'PieAccent', 'OrbitAccent', 'SparkleAccent', 'EmptyScene', 'emptyScenes', 'EmptyState']) {
      expect(ui, name).toHaveProperty(name);
    }
  });
});

import { useState, type CSSProperties } from 'react';
import {
  Activity, AlertTriangle, ArrowDown, ArrowUp, BookOpen, Box, Check, CheckCircle2, ChevronDown, Copy, CornerDownLeft, Download, Fan, Info,
  KeyRound, LayoutGrid, Loader2, LogOut, Maximize2, Menu as MenuIcon, MessageCircle, Minimize2, Moon, MoreHorizontal, Palette, Pause, Play,
  RefreshCw, Repeat, RotateCcw, RotateCw, Search, Settings, Sun, Thermometer, Volume2, VolumeX, WifiOff, X, XCircle, Zap, type LucideIcon,
} from 'lucide-react';
import { KindBadge, ProductIcon, Segmented, kindMeta, modelKinds, productIconIds, productIcons, type ProductIconId } from '@moonpie/ui';
import { Cell, SpecGrid, Specimen, Sub } from './kit';

const SIZES = ['16', '20', '24', '32'] as const;
type SizeOpt = (typeof SIZES)[number];
const ACCENTS = [
  { value: 'gold', label: 'Gold', css: undefined },
  { value: 'violet', label: 'Violet', css: 'var(--mp-violet)' },
  { value: 'mint', label: 'Mint', css: 'var(--mp-aurora-1)' },
  { value: 'ice', label: 'Ice', css: 'var(--mp-aurora-2)' },
  { value: 'rose', label: 'Rose', css: 'var(--mp-rose)' },
] as const;
type AccentOpt = (typeof ACCENTS)[number]['value'];

const GROUPS: { title: string; ids: ProductIconId[] }[] = [
  { title: 'Model kinds', ids: ['llm', 'image', 'cutout', '3d', 'sound', 'video', 'avatar', 'voice', 'external'] },
  { title: 'Brand', ids: ['moonpie', 'orbit'] },
  { title: 'Server and pool', ids: ['gpu', 'queue', 'swap', 'memory', 'power', 'tunnel', 'shield', 'key'] },
  { title: 'Agents and work', ids: ['agent', 'fleet', 'project', 'tokens', 'thinking', 'tool'] },
];
const grouped = new Set(GROUPS.flatMap((g) => g.ids));
const rest = productIconIds.filter((id) => !grouped.has(id));
if (rest.length) GROUPS.push({ title: 'More', ids: rest });

const exportName = (id: ProductIconId): string => (productIcons[id] as { displayName?: string }).displayName ?? id;

const LUCIDE: [string, LucideIcon][] = [
  ['Activity', Activity], ['AlertTriangle', AlertTriangle], ['ArrowDown', ArrowDown], ['ArrowUp', ArrowUp], ['BookOpen', BookOpen], ['Box', Box],
  ['Check', Check], ['CheckCircle2', CheckCircle2], ['ChevronDown', ChevronDown], ['Copy', Copy], ['CornerDownLeft', CornerDownLeft],
  ['Download', Download], ['Fan', Fan], ['Info', Info], ['KeyRound', KeyRound], ['LayoutGrid', LayoutGrid], ['Loader2', Loader2], ['LogOut', LogOut],
  ['Maximize2', Maximize2], ['Menu', MenuIcon], ['MessageCircle', MessageCircle], ['Minimize2', Minimize2], ['Moon', Moon],
  ['MoreHorizontal', MoreHorizontal], ['Palette', Palette], ['Pause', Pause], ['Play', Play], ['RefreshCw', RefreshCw], ['Repeat', Repeat],
  ['RotateCcw', RotateCcw], ['RotateCw', RotateCw], ['Search', Search], ['Settings', Settings], ['Sun', Sun], ['Thermometer', Thermometer],
  ['Volume2', Volume2], ['VolumeX', VolumeX], ['WifiOff', WifiOff], ['X', X], ['XCircle', XCircle], ['Zap', Zap],
];

export function IconsSection() {
  const [size, setSize] = useState<SizeOpt>('24');
  const [accent, setAccent] = useState<AccentOpt>('gold');
  const accentCss = ACCENTS.find((a) => a.value === accent)?.css;
  return (
    <>
      <Sub title="Product icons" note={`${productIconIds.length} glyphs on a 24 px grid: 1.6 px round strokes in currentColor plus one accent shape`}>
        <Segmented size="sm" aria-label="Icon size" value={size} onChange={setSize} options={SIZES.map((s) => ({ value: s, label: s }))} />
        <Segmented size="sm" aria-label="Accent colour" value={accent} onChange={setAccent}
          options={ACCENTS.map((a) => ({ value: a.value, label: <span className="gal-accent-opt"><i style={{ background: a.css ?? 'var(--mp-gold)' }} />{a.label}</span> }))} />
      </Sub>
      <SpecGrid min={300}>
        {GROUPS.map((g) => (
          <Specimen key={g.title} name={g.title} note={`${g.ids.length} icons`} span={g.ids.length > 6 ? 2 : 1} layout="flush">
            <div className="gal-icons" style={accentCss ? ({ '--mp-icon-accent': accentCss } as CSSProperties) : undefined}>
              {g.ids.map((id) => (
                <div key={id} className="gal-icon" title={`<${exportName(id)} /> or <ProductIcon id="${id}" />`}>
                  <span className="gal-icon__art"><ProductIcon id={id} size={Number(size)} /></span>
                  <code>{exportName(id)}</code>
                </div>
              ))}
            </div>
          </Specimen>
        ))}
        <Specimen name="IconProps" note="size · color · accent" span="full" layout="stack">
          <div className="gal-icon-matrix">
            {SIZES.map((s) => (
              <Cell key={s} label={<span className="mp-num">{s} px</span>}>
                <ProductIcon id="gpu" size={Number(s)} />
              </Cell>
            ))}
            <span className="gal-icon-matrix__sep" aria-hidden />
            {ACCENTS.map((a) => (
              <Cell key={a.value} label={a.label} sub={<code>{a.css ? a.css.replace('var(--mp-', '').replace(')', '') : 'default'}</code>}>
                <ProductIcon id="agent" size={32} accent={a.css} />
              </Cell>
            ))}
            <span className="gal-icon-matrix__sep" aria-hidden />
            <Cell label="ink 3"><ProductIcon id="queue" size={32} style={{ color: 'var(--mp-ink-3)' }} /></Cell>
            <Cell label="violet"><ProductIcon id="queue" size={32} style={{ color: 'var(--mp-violet)' }} accent="var(--mp-gold)" /></Cell>
            <Cell label="titled" sub="role=img"><ProductIcon id="shield" size={32} title="Protected" /></Cell>
          </div>
        </Specimen>
      </SpecGrid>

      <Sub title="Kind badges" note="One fixed hue per model kind, everywhere: nav, model cards, chart legends" />
      <SpecGrid min={300}>
        <Specimen name="KindBadge" note="every kind · kindMeta" span="full" layout="row">
          <div className="gal-kinds">
            {modelKinds.map((k) => (
              <div key={k} className="gal-kind">
                <KindBadge kind={k} size={48} />
                <div className="gal-kind__meta">
                  <b>{kindMeta[k].label}</b>
                  <code>{`kind="${k}"`}</code>
                  <span className="gal-kind__hex"><i style={{ background: kindMeta[k].color }} />{kindMeta[k].color.toUpperCase()}</span>
                </div>
              </div>
            ))}
          </div>
        </Specimen>
        <Specimen name="KindBadge" note="size 20 · 24 · 32 · 40 · 56" span={2} layout="row">
          <div className="gal-kind-sizes">
            {[20, 24, 32, 40, 56].map((s) => <KindBadge key={s} kind="llm" size={s} />)}
            {[20, 24, 32, 40, 56].map((s) => <KindBadge key={`v${s}`} kind="video" size={s} />)}
          </div>
        </Specimen>
        <Specimen name="In context" layout="stack">
          <div className="gal-kind-row"><KindBadge kind="3d" size={32} /><span><b>TRELLIS.2</b><i>3D · GPU 1 · ready</i></span></div>
          <div className="gal-kind-row"><KindBadge kind="voice" size={32} /><span><b>MOSS-TTS</b><i>Voice · GPU 3 · loading</i></span></div>
          <div className="gal-kind-row"><KindBadge kind="external" size={32} /><span><b>OpenJev</b><i>External tenant · 2.4 GiB</i></span></div>
        </Specimen>
      </SpecGrid>

      <Sub title="Lucide" note="Generic interface glyphs come from lucide-react at 14 to 18 px. Reach for a product icon first when the thing has a name in Moon-Pie" />
      <SpecGrid min={300}>
        <Specimen name="lucide-react" note={`${LUCIDE.length} of the glyphs used across the app`} span="full" layout="flush">
          <div className="gal-icons gal-icons--lucide">
            {LUCIDE.map(([name, Icon]) => (
              <div key={name} className="gal-icon">
                <span className="gal-icon__art"><Icon size={20} aria-hidden /></span>
                <code>{name}</code>
              </div>
            ))}
          </div>
        </Specimen>
      </SpecGrid>
    </>
  );
}

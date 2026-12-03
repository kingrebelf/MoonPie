import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button, Logo, LogoArt, LogoLoader, Segmented, Wordmark, type LogoProps, type MarkTone } from '@moonpie/ui';
import { Cell, Row, SpecGrid, Specimen, Sub } from './kit';

const SIZES = [16, 24, 32, 48, 64, 96, 128, 160] as const;
const STATES: NonNullable<LogoProps['state']>[] = ['idle', 'loading', 'still'];
const TONES: { tone: MarkTone; palettes: string }[] = [
  { tone: 'amber', palettes: 'Moon-Pie, Salted Caramel, Sunset, Graphite; the app icon' },
  { tone: 'cyan', palettes: 'Ocean, Blueberry, Aurora, Midnight' },
  { tone: 'magenta', palettes: 'Strawberry, Red Velvet, Lavender Haze' },
  { tone: 'green', palettes: 'Mint Chip, Matcha' },
  { tone: 'glitch', palettes: 'Neon Circuit' },
  { tone: 'white', palettes: 'High Contrast' },
];
const ASSETS = [
  { src: '/favicon.svg', name: 'favicon.svg', use: 'Browser tab, any size', w: 96 },
  { src: '/icon-512.png', name: 'icon-512.png', use: 'Installed app icon', w: 96 },
  { src: '/icon-maskable-512.png', name: 'icon-maskable-512.png', use: 'Android adaptive icon; art stays inside the safe circle', w: 96, mask: true },
  { src: '/apple-touch-icon.png', name: 'apple-touch-icon.png', use: 'iOS home screen', w: 96 },
] as const;

export function BrandSection() {
  const [variant, setVariant] = useState<NonNullable<LogoProps['variant']>>('tile');
  const [replay, setReplay] = useState(0);
  return (
    <>
      <SpecGrid min={340}>
        <Specimen name="Logo" note="state" span={2} layout="center" stage="sky"
          actions={
            <Segmented size="sm" aria-label="Logo variant" value={variant} onChange={setVariant} options={[{ value: 'tile', label: 'Tile' }, { value: 'bare', label: 'Bare' }]} />
          }>
          <div className="gal-logo-states">
            {STATES.map((s) => (
              <Cell key={s} label={<code>{`state="${s}"`}</code>} sub={s === 'idle' ? 'The neon hums softly' : s === 'loading' ? 'A spark runs along the tube' : 'No motion; print, favicons'}>
                <Logo size={112} variant={variant} state={s} title={`Moon-Pie logo, ${s}`} />
              </Cell>
            ))}
          </div>
        </Specimen>

        <Specimen name="LogoLoader" note="full-area loading state" layout="center"
          actions={<Button size="sm" variant="ghost" icon={<RotateCcw size={13} aria-hidden />} onClick={() => setReplay((n) => n + 1)}>Replay</Button>}>
          <LogoLoader key={replay} label="Warming the oven…" size={84} />
        </Specimen>

        <Specimen name="Logo" note="tone: follows the palette; custom themes take their accent" span="full" layout="row">
          <div className="gal-logo-sizes">
            {TONES.map(({ tone, palettes }) => (
              <Cell key={tone} label={<code>{`tone="${tone}"`}</code>} sub={palettes}>
                <Logo size={72} variant={variant} tone={tone} state="still" title="" />
              </Cell>
            ))}
            <Cell label={<code>LogoArt</code>} sub="The painted artwork of the active palette (About page)">
              <LogoArt size={72} title="" />
            </Cell>
          </div>
        </Specimen>

        <Specimen name="Logo" note="size, 16 to 160 px" span="full" layout="row">
          <div className="gal-logo-sizes">
            {SIZES.map((n) => (
              <Cell key={n} label={<span className="mp-num">{n}</span>}>
                <Logo size={n} variant={variant} state="still" title="" />
              </Cell>
            ))}
          </div>
        </Specimen>

        <Specimen name="Wordmark" note="with mark, bare, with tagline" span={2} layout="stack">
          <div className="gal-wordmarks">
            <Row label="tagline"><Wordmark size={40} tagline="Self-hosted AI server" /></Row>
            <Row label="size 30"><Wordmark size={30} /><Wordmark size={30} withMark={false} /></Row>
            <Row label="size 22"><Wordmark size={22} /><Wordmark size={22} withMark={false} /></Row>
            <Row label="size 16"><Wordmark size={16} state="still" /><Wordmark size={16} withMark={false} /></Row>
            <Row label="size 14"><Wordmark size={14} state="still" /><Wordmark size={14} withMark={false} /></Row>
          </div>
        </Specimen>

        <Specimen name="Clear space and minimum size" layout="stack">
          <div className="gal-clear">
            <div className="gal-clear__box">
              <Logo size={72} state="still" title="" />
            </div>
          </div>
          <ul className="gal-notes">
            <li>Keep a quarter of the mark's width clear on every side (the dashed frame).</li>
            <li>Smallest tile: <b>16 px</b>. Smallest wordmark: <b>14 px</b> type. Below 24 px use <code>state="still"</code>.</li>
            <li>The neon takes the palette's colour by itself; do not tint it by hand. Below 40 px the mark drops the glow and the fine lines, and the tile's circuit traces start at 56 px.</li>
            <li>Use <code>bare</code> on the night-sky backdrop, <code>tile</code> everywhere else. On light paper the bare mark is drawn in a deeper ink.</li>
          </ul>
        </Specimen>
      </SpecGrid>

      <Sub title="Static assets" note="Served from the web root" />
      <SpecGrid min={340}>
        <Specimen name="/favicon.svg · /icon-*.png" span={2} layout="row">
          <div className="gal-assets">
            {ASSETS.map((a) => (
              <Cell key={a.name} label={<code>{a.name}</code>} sub={a.use}>
                <span className={'mask' in a ? 'gal-asset gal-asset--mask' : 'gal-asset'}>
                  <img src={a.src} width={a.w} height={a.w} alt="" loading="lazy" />
                </span>
              </Cell>
            ))}
          </div>
        </Specimen>
        <Specimen name="/og-image.png" note="1200 × 630 link preview" layout="flush">
          <img className="gal-og" src="/og-image.png" alt="Moon-Pie link preview card" loading="lazy" />
        </Specimen>
      </SpecGrid>
    </>
  );
}

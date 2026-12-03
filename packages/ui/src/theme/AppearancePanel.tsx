import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import { Check, Download, Monitor, Moon, Pencil, Plus, Sun, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Callout, Card, Field, Input, Segmented, Slider, Switch } from '../components/core';
import {
  FONT_SCALE_MAX, FONT_SCALE_MIN, MAX_CUSTOM_THEMES, cleanName, customPaletteId, customVariants, exportTheme, importTheme, newCustomId, themeFileName,
  type BackgroundEffects, type CornerRadius, type CustomTheme, type Density, type MotionPref, type ThemeMode,
} from './choice';
import { normalizeHex } from './color';
import { readContrast, type PaletteInput, type PaletteTokens, type ResolvedMode } from './generate';
import type { PaletteInfo } from './palettes';
import { PaletteSwatch, useTheme } from './react';
import { validateSeries } from './series';
import { tokensToStyle } from './store';
import './appearance.css';

/* ---------------- miniature ---------------- */

export interface ThemePreviewProps {
  /** A built-in palette id (styled by palettes.css), or… */
  palette?: string;
  /** …explicit tokens (custom palettes). */
  tokens?: PaletteTokens;
  mode: ResolvedMode;
  className?: string;
}

const LINES = ['M2 30 L14 24 L26 27 L38 15 L50 19 L62 9 L74 13 L86 5', 'M2 36 L14 33 L26 35 L38 27 L50 30 L62 22 L74 25 L86 18', 'M2 41 L14 40 L26 38 L38 39 L50 34 L62 36 L74 31 L86 32'];
const BARS = [14, 22, 10, 18, 26];

/**
 * A miniature of real interface drawn with one palette's tokens, scoped to this element: sky, a card with a stat,
 * a small chart in the series colours, two chat bubbles, a primary button, a status pill and a link.
 */
export function ThemePreview({ palette, tokens, mode, className }: ThemePreviewProps) {
  const scope = tokens ? { style: tokensToStyle(tokens) as CSSProperties } : { 'data-palette-scope': palette ?? 'moonpie', 'data-theme-scope': mode };
  return (
    <div className={clsx('mp-tprev', `mp-tprev--${mode}`, className)} aria-hidden {...scope}>
      <i className="mp-tprev__aurora mp-tprev__aurora--a" />
      <i className="mp-tprev__aurora mp-tprev__aurora--b" />
      <div className="mp-tprev__card">
        <div className="mp-tprev__top">
          <div className="mp-tprev__stat">
            <span>Tokens / s</span>
            <b>128</b>
          </div>
          <svg className="mp-tprev__chart" viewBox="0 0 132 46" preserveAspectRatio="none">
            <rect width="132" height="46" rx="5" fill="var(--mp-chart-surface)" />
            <path d="M0 15.500H132M0 30.500H132" stroke="var(--mp-chart-grid)" strokeWidth="1" />
            {LINES.map((d, i) => (
              <path key={i} d={d} fill="none" stroke={`var(--mp-series-${i + 1})`} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            ))}
            {BARS.map((h, i) => (
              <rect key={i} x={94 + i * 7.4} y={42 - h} width="5.400" height={h} rx="1.500" fill={`var(--mp-series-${i + 4})`} />
            ))}
          </svg>
        </div>
        <div className="mp-tprev__chat">
          <span className="mp-tprev__bubble mp-tprev__bubble--me">How is the queue?</span>
          <span className="mp-tprev__bubble">Two jobs, both running.</span>
        </div>
        <div className="mp-tprev__foot">
          <span className="mp-tprev__btn">Run</span>
          <span className="mp-tprev__pill"><i />Ready</span>
          <span className="mp-tprev__link">Details</span>
        </div>
      </div>
    </div>
  );
}

/* ---------------- pieces ---------------- */

function Section({ title, hint, children, actions }: { title: string; hint?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="mp-appear__section">
      <div className="mp-appear__head">
        <div>
          <h3>{title}</h3>
          {hint && <p>{hint}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

function Option({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="mp-appear__option">
      <div className="mp-appear__option-text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

function PaletteCard({ info, mode, active, tokens, onPick }: { info: PaletteInfo; mode: ResolvedMode; active: boolean; tokens?: PaletteTokens; onPick: () => void }) {
  const other: ResolvedMode = mode === 'dark' ? 'light' : 'dark';
  return (
    <button type="button" role="radio" aria-checked={active} className={clsx('mp-appear__card', active && 'mp-appear__card--active')} onClick={onPick}>
      <ThemePreview palette={tokens ? undefined : info.id} tokens={tokens} mode={mode} />
      <span className="mp-appear__card-text">
        <span className="mp-appear__card-name">
          {info.name}
          {info.contrast === 'aaa' && <Badge size="sm" tone="info">AAA</Badge>}
          {info.custom && <Badge size="sm">Custom</Badge>}
          {active && <Check size={15} className="mp-appear__card-check" aria-hidden />}
        </span>
        <span className="mp-appear__card-desc">{info.description}</span>
        <span className="mp-appear__card-other" title={`In ${other} mode`}>
          <PaletteSwatch colors={info.swatches[other]} size={10} />
          <small>{other} mode</small>
        </span>
      </span>
    </button>
  );
}

function ColorField({ label, hint, value, onChange, auto, onAuto }: { label: string; hint?: string; value: string; onChange: (hex: string) => void; auto?: boolean; onAuto?: (auto: boolean) => void }) {
  const id = useId();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = (raw: string): void => {
    const hex = normalizeHex(raw.startsWith('#') ? raw : `#${raw}`);
    if (hex) onChange(hex);
    else setText(value);
  };
  return (
    <Field label={label} hint={hint} htmlFor={id} action={onAuto && (
      <label className="mp-appear__auto">
        <input type="checkbox" checked={!!auto} onChange={(e) => onAuto(e.target.checked)} /> Automatic
      </label>
    )}>
      <div className={clsx('mp-appear__color', auto && 'mp-appear__color--auto')}>
        <input type="color" aria-label={`${label}: pick a colour`} value={value} disabled={auto} onChange={(e) => onChange(e.target.value)} />
        <Input id={id} value={auto ? 'Automatic' : text} disabled={auto} spellCheck={false} maxLength={7} className="mp-mono" onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') commit((e.target as HTMLInputElement).value); }} />
      </div>
    </Field>
  );
}

function Readout({ mode, tokens }: { mode: ResolvedMode; tokens: PaletteTokens }) {
  const rows = readContrast(tokens).filter((r) => ['ink-1/surface-1', 'ink-3/surface-1', 'ink-3/bg', 'accent/surface-1', 'on-accent/accent', 'gold/surface-1'].includes(r.id));
  const series = validateSeries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => tokens[`series-${i}` as keyof PaletteTokens] as string), tokens['chart-surface']);
  const cvd = Math.min(series.minPair.deuteranopia, series.minPair.protanopia, series.minPair.tritanopia);
  return (
    <div className="mp-appear__readout">
      <div className="mp-eyebrow">{mode} mode</div>
      <ul>
        {rows.map((r) => (
          <li key={r.id}>
            <span className="mp-appear__chip" style={{ background: r.bg, color: r.fg }} aria-hidden>Aa</span>
            <span className="mp-grow">{r.label}</span>
            <span className="mp-num">{r.ratio.toFixed(1)}:1</span>
            <Badge size="sm" tone={r.pass ? 'ok' : 'danger'}>{r.pass ? 'Pass' : 'Low'}</Badge>
          </li>
        ))}
        <li>
          <span className="mp-appear__chip mp-appear__chip--series" aria-hidden>
            {[1, 2, 3, 4].map((i) => <i key={i} style={{ background: tokens[`series-${i}` as keyof PaletteTokens] }} />)}
          </span>
          <span className="mp-grow">Chart colours (lowest contrast {series.minContrast.toFixed(1)}:1, colour-blind separation {cvd.toFixed(1)})</span>
          <Badge size="sm" tone={series.ok ? 'ok' : 'danger'}>{series.ok ? 'Pass' : 'Low'}</Badge>
        </li>
      </ul>
    </div>
  );
}

/* ---------------- the panel ---------------- */

interface Draft extends PaletteInput {
  name: string;
  /** Set while editing a saved theme. */
  id: string | null;
}

const NEW_DRAFT: Draft = { id: null, name: 'My theme', accent: '#3ddbc0' };

function saveFile(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface AppearancePanelProps {
  className?: string;
  /** Replace the browser download (the desktop app shows a native save dialog instead). */
  onExport?: (fileName: string, text: string) => void;
  /** Shown under the mode switch, e.g. "Saved to your account" or "Saved on this computer". */
  savedNote?: ReactNode;
}

/**
 * The whole Appearance settings page as one component: mode, palette cards with live miniatures, the extra options,
 * the custom-theme builder with contrast read-outs, and saved custom themes (rename, delete, export, import).
 * It reads and writes the theme store of the nearest `ThemeProvider` (or the page's own store) and calls no API.
 */
export function AppearancePanel({ className, onExport = saveFile, savedNote }: AppearancePanelProps) {
  const { choice, theme, mode, palette, palettes, setTheme, store, reducedMotion } = useTheme();
  const [draft, setDraft] = useState<Draft>(NEW_DRAFT);
  const [importError, setImportError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const slow = useDeferredValue(draft);
  const draftVariants = useMemo(() => customVariants({ accent: slow.accent, accent2: slow.accent2, tint: slow.tint }), [slow.accent, slow.accent2, slow.tint]);
  const custom = choice.custom;
  const full = custom.length >= MAX_CUSTOM_THEMES && !draft.id;
  const systemReduced = reducedMotion && choice.motion === 'system';

  const saveDraft = (): void => {
    const id = draft.id ?? newCustomId(custom);
    const entry: CustomTheme = { id, name: cleanName(draft.name), accent: draft.accent, ...(draft.accent2 ? { accent2: draft.accent2 } : {}), ...(draft.tint ? { tint: draft.tint } : {}) };
    const next = draft.id ? custom.map((c) => (c.id === id ? entry : c)) : [...custom, entry];
    setTheme({ custom: next, palette: customPaletteId(id) });
    setDraft({ ...draft, id, name: entry.name });
  };
  const rename = (id: string, name: string): void => {
    const clean = cleanName(name);
    if (custom.some((c) => c.id === id && c.name !== clean)) setTheme({ custom: custom.map((c) => (c.id === id ? { ...c, name: clean } : c)) }, { transition: false });
    if (draft.id === id) setDraft((d) => ({ ...d, name: clean }));
  };
  const remove = (id: string): void => {
    setTheme({ custom: custom.filter((c) => c.id !== id) });
    setConfirmDelete(null);
    if (draft.id === id) setDraft((d) => ({ ...d, id: null }));
  };
  const onFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setImportError(null);
    let text: string;
    try {
      if (file.size > 64 * 1024) throw new Error('too large');
      text = await file.text();
    } catch {
      setImportError('That file could not be read as a theme.');
      return;
    }
    const result = importTheme(text);
    if (!result.ok) return setImportError(result.error);
    if (custom.length >= MAX_CUSTOM_THEMES) return setImportError(`You already have ${MAX_CUSTOM_THEMES} custom themes. Delete one first.`);
    const id = newCustomId(custom);
    setTheme({ custom: [...custom, { id, ...result.theme }], palette: customPaletteId(id) });
    setDraft({ id, ...result.theme });
  };

  return (
    <div className={clsx('mp-appear', className)}>
      <Section title="Mode" hint={savedNote}>
        <Segmented<ThemeMode>
          aria-label="Mode"
          value={mode}
          onChange={(m) => setTheme({ mode: m })}
          options={[
            { value: 'system', label: 'System', icon: <Monitor size={15} />, title: 'Follow the light or dark setting of this device' },
            { value: 'light', label: 'Light', icon: <Sun size={15} /> },
            { value: 'dark', label: 'Dark', icon: <Moon size={15} /> },
          ]}
        />
      </Section>

      <Section title="Palette" hint="Every palette has a dark and a light side. Pick one and it applies at once.">
        <div className="mp-appear__grid" role="radiogroup" aria-label="Palette">
          {palettes.map((p) => {
            const mine = p.custom ? custom.find((c) => customPaletteId(c.id) === p.id) : undefined;
            return <PaletteCard key={p.id} info={p} mode={theme} active={p.id === palette} tokens={mine ? customVariants(mine)[theme] : undefined} onPick={() => setTheme({ palette: p.id })} />;
          })}
        </div>
      </Section>

      <Section title="Options">
        <Card variant="flat" className="mp-appear__options">
          <Option label="Background effects" hint="The starfield and the drifting aurora behind the pages.">
            <Segmented<BackgroundEffects> aria-label="Background effects" size="sm" value={choice.background} onChange={(background) => setTheme({ background })} options={[{ value: 'full', label: 'Full' }, { value: 'subtle', label: 'Subtle' }, { value: 'off', label: 'Off' }]} />
          </Option>
          <Option label="Circuit traces" hint="Faint circuit-board lines at the edges of the background, in the colour of the logo. Never shown in High Contrast.">
            <Switch aria-label="Circuit traces" checked={(choice.circuit ?? 'on') === 'on'} onChange={(on) => setTheme({ circuit: on ? 'on' : 'off' }, { transition: false })} />
          </Option>
          <Option label="Motion" hint={systemReduced ? 'This device asks for reduced motion, so animation is cut back.' : 'System follows the reduced-motion setting of this device.'}>
            <Segmented<MotionPref> aria-label="Motion" size="sm" value={choice.motion} onChange={(motion) => setTheme({ motion }, { transition: false })} options={[{ value: 'system', label: 'System' }, { value: 'full', label: 'Full' }, { value: 'reduced', label: 'Reduced' }]} />
          </Option>
          <Option label="Density" hint="Compact fits more on screen: shorter controls, tighter cards and tables.">
            <Segmented<Density> aria-label="Density" size="sm" value={choice.density} onChange={(density) => setTheme({ density }, { transition: false })} options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]} />
          </Option>
          <Option label="Corners">
            <Segmented<CornerRadius> aria-label="Corners" size="sm" value={choice.radius} onChange={(radius) => setTheme({ radius }, { transition: false })} options={[{ value: 'soft', label: 'Soft' }, { value: 'round', label: 'Round' }, { value: 'sharp', label: 'Sharp' }]} />
          </Option>
          <Option label="Text size">
            <Slider className="mp-appear__slider" label="Interface text" min={FONT_SCALE_MIN} max={FONT_SCALE_MAX} step={5} value={choice.fontScale} format={(v) => `${v}%`} onChange={(fontScale) => store.set({ fontScale })} />
          </Option>
        </Card>
      </Section>

      <Section
        title="Make your own"
        hint="Pick an accent. The rest of the palette is built from it for both modes, and text contrast is corrected for you."
        actions={
          <span className="mp-row">
            <input ref={fileInput} type="file" accept=".json,application/json" className="mp-sr-only" tabIndex={-1} aria-hidden onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
            <Button size="sm" icon={<Upload size={14} />} onClick={() => fileInput.current?.click()}>Import a theme</Button>
          </span>
        }
      >
        {importError && <Callout tone="danger" title="That theme was not imported">{importError}</Callout>}
        <Card variant="flat" className="mp-appear__builder">
          <div className="mp-appear__fields">
            <Field label="Name">
              <Input value={draft.name} maxLength={40} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </Field>
            <ColorField label="Accent" hint="Buttons, links, focus and selection." value={draft.accent} onChange={(accent) => setDraft({ ...draft, accent })} />
            <ColorField
              label="Second accent"
              hint="Highlights, stars and the far end of gradients."
              value={draft.accent2 ?? draftVariants.dark.gold}
              auto={!draft.accent2}
              onAuto={(auto) => setDraft({ ...draft, accent2: auto ? undefined : draftVariants.dark.gold })}
              onChange={(accent2) => setDraft({ ...draft, accent2 })}
            />
            <ColorField
              label="Surface tint"
              hint="Colours the page, cards and borders. Grey gives neutral surfaces."
              value={draft.tint ?? draftVariants.dark['surface-3']}
              auto={!draft.tint}
              onAuto={(auto) => setDraft({ ...draft, tint: auto ? undefined : draftVariants.dark['surface-3'] })}
              onChange={(tint) => setDraft({ ...draft, tint })}
            />
            <div className="mp-row mp-row--wrap">
              <Button variant="primary" icon={draft.id ? <Check size={15} /> : <Plus size={15} />} disabled={full} title={full ? `You can keep ${MAX_CUSTOM_THEMES} custom themes. Delete one first.` : undefined} onClick={saveDraft}>
                {draft.id ? 'Save changes and use' : 'Save and use'}
              </Button>
              {draft.id && <Button onClick={() => setDraft({ ...draft, id: null, name: `${draft.name} copy`.slice(0, 40) })}>Start a new one from this</Button>}
            </div>
          </div>
          <div className="mp-appear__live">
            <div className="mp-appear__live-pair">
              <ThemePreview tokens={draftVariants.dark} mode="dark" />
              <ThemePreview tokens={draftVariants.light} mode="light" />
            </div>
            <div className="mp-appear__readouts" aria-label="Contrast read-outs" aria-live="polite">
              <Readout mode="dark" tokens={draftVariants.dark} />
              <Readout mode="light" tokens={draftVariants.light} />
            </div>
          </div>
        </Card>
      </Section>

      <Section title="Your themes" hint={custom.length ? `${custom.length} of ${MAX_CUSTOM_THEMES}. They follow your account to other browsers.` : undefined}>
        {custom.length === 0 ? (
          <p className="mp-appear__empty">No custom themes yet. Build one above, or import a theme file someone shared with you.</p>
        ) : (
          <ul className="mp-appear__saved">
            {custom.map((c) => {
              const v = customVariants(c);
              const active = palette === customPaletteId(c.id);
              return (
                <li key={c.id} className={clsx(active && 'mp-appear__saved--active')}>
                  <PaletteSwatch colors={[v[theme].bg, v[theme]['surface-1'], v[theme].accent, v[theme].gold, v[theme]['ink-1']]} size={18} />
                  <Input key={c.name} size="sm" aria-label={`Name of ${c.name}`} defaultValue={c.name} maxLength={40} className="mp-appear__saved-name" onBlur={(e) => rename(c.id, e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
                  <span className="mp-row mp-row--wrap mp-appear__saved-actions">
                    <Button size="sm" variant={active ? 'outline' : 'default'} disabled={active} onClick={() => setTheme({ palette: customPaletteId(c.id) })}>{active ? 'In use' : 'Use'}</Button>
                    <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setDraft({ id: c.id, name: c.name, accent: c.accent, accent2: c.accent2, tint: c.tint })}>Edit</Button>
                    <Button size="sm" variant="ghost" icon={<Download size={13} />} onClick={() => onExport(themeFileName(c.name), exportTheme(c))}>Export</Button>
                    {confirmDelete === c.id ? (
                      <>
                        <Button size="sm" variant="danger" onClick={() => remove(c.id)}>Delete for good</Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>Keep</Button>
                      </>
                    ) : (
                      <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={() => setConfirmDelete(c.id)}>Delete</Button>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}

export default AppearancePanel;

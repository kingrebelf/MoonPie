# @moonpie/ui

The Moon-Pie design system: tokens, the logo, bespoke icons, animated illustrations, motion helpers, React
primitives, a live-telemetry chart kit and a streaming markdown renderer. The web UI (`apps/web`) and the Electron
desktop app (`apps/desktop`) both consume it.

A living style guide for everything below runs inside the web app at `/gallery` (owner role): every token is read
from the page, every component is interactive, and it has a theme toggle and a reduced-motion preview.

## Using it

### Vite apps in this monorepo (web, desktop renderer)

The package exports TypeScript source; Vite compiles it with the app, so there is no build step.

```ts
// app entry, once
import '@moonpie/ui/styles.css';
import { initTheme } from '@moonpie/ui';

initTheme(); // before the first render (and load theme-boot.js in <head>, see Theming)
```

```tsx
import { Button, Card, StatusPill, KindBadge, EmptyState, EmptyQueue } from '@moonpie/ui';
import { TimeSeries, GpuCard, createColorMap } from '@moonpie/ui/charts';
import { Markdown, CodeBlock } from '@moonpie/ui/markdown';
import { formatTokens } from '@moonpie/ui/format';
```

| Entry | What it holds | Notes |
| :-- | :-- | :-- |
| `@moonpie/ui` | Primitives, overlays, data components, brand, icons, illustrations, motion, theme helpers, formatters | Tree-shakeable; an import of `Button` does not pull the illustrations in |
| `@moonpie/ui/charts` | Chart kit, `seriesColor`, `createColorMap`, chart maths | Brings its own CSS; load it from a lazy route |
| `@moonpie/ui/appearance` | `AppearancePanel`, `ThemePreview` | The Appearance settings page; brings its own CSS; load it from a lazy route |
| `@moonpie/ui/markdown` | `Markdown`, `CodeBlock`, `CopyButton`, `DiffView`, `InlineCode`, `highlight` | Pulls `marked` and `highlight.js`; keep it in a lazy chunk |
| `@moonpie/ui/format` | Number, byte, duration, time and currency formatters | No React, no DOM; safe in Node and workers |
| `@moonpie/ui/math` | Scales, ticks, downsampling, paths, `RingBuffer` | No React, no DOM |
| `@moonpie/ui/styles.css` | Fonts, tokens, base, component, brand and motion styles | Import once |

Peer dependencies: `react` and `react-dom` 19. The package depends on `motion`, `lucide-react`, `clsx`, `marked`,
`highlight.js` and three `@fontsource-variable` font packages.

The chart, markdown, icon and illustration modules import their own stylesheet, so their CSS travels with the code
split. Everything else is styled by `styles.css`.

### Anything that is not Vite

`npm run build -w @moonpie/ui` writes a prebuilt ESM library to `dist/`:

- `dist/index.js`, `dist/charts.js`, `dist/markdown.js` (plus one shared chunk for the formatters)
- `dist/ui.css`: every stylesheet in one file, fonts included as embedded `woff2` data, so it works from any path
- `dist/styles.js`: an empty module that exists only so the build collects the global CSS

```ts
import '@moonpie/ui/dist/ui.css';
import { Button } from '@moonpie/ui/dist/index.js';
```

React, React DOM, motion, lucide-react, marked, highlight.js and clsx stay external. No `.d.ts` files are emitted;
types come from the source entries.

## Theming

The theme has two independent axes on `<html>`, plus a few options. Everything is expressed through the `--mp-*`
tokens, so components need no changes to follow a palette.

| On `<html>` | Values | Meaning |
| :-- | :-- | :-- |
| `data-theme` | `dark`, `light` | The resolved mode (what the stylesheets have always keyed on) |
| `data-mode` | `dark`, `light`, `system` | The chosen mode; `system` follows the OS live through `matchMedia` |
| `data-palette` | a built-in id, or `custom` | Built-ins are styled by `src/theme/palettes.css`; a custom palette is inline `--mp-*` variables |
| `data-mp-bg` | `full`, `subtle`, `off` | Starfield and aurora (`NightSky`) |
| `data-mp-motion` | `reduce` (or absent) | Set when Motion is "Reduced"; same effect as the OS media query |
| `data-mp-density` | `comfortable`, `compact` | Control heights, card and table padding, base text size |
| `data-mp-radius` | `soft`, `round`, `sharp` | The `--mp-r-*` scale |
| `style="--mp-font-scale: 1.1"` | 0.9 to 1.2 | Interface text size (every `--mp-text-*` token is in rem) |

Built-in palettes (each has a dark and a light variant): `moonpie` (the original and the default; its values are
`tokens.css` itself, untouched), `aurora`, `strawberry`, `blueberry`, `mint-chip`, `salted-caramel`, `red-velvet`,
`lavender-haze`, `matcha`, `ocean`, `sunset`, `graphite`, `midnight` (true black at night, near-white by day) and
`high-contrast` (WCAG AAA: 7:1 text in both modes).

### Framework-free API (`@moonpie/ui`)

```ts
import {
  getTheme, setTheme, subscribe, getResolvedMode, initTheme,          // the page's own store
  listPalettes, listBuiltInPalettes, builtInVariants,                  // palette definitions
  applyTheme, createThemeStore, localStorageAdapter, memoryStorage,    // runtime
  generatePalette, readContrast, validateSeries, tuneSeries,           // generator and validators
  exportTheme, importTheme, themeFileName,                             // theme files
} from '@moonpie/ui';

getTheme();                               // ThemeChoice: { v, mode, palette, background, motion, density, radius, fontScale, custom, updated_at }
setTheme({ palette: 'aurora' });          // merge, apply, save
setTheme('light');                        // the old two-theme call still works
setTheme({ mode: 'system' }, { transition: true }); // cross-fade (View Transitions, else a colour transition; none when motion is reduced)
const off = subscribe(() => console.log(getTheme().palette, getResolvedMode()));
listPalettes(getTheme().custom);          // [{ id, name, description, swatches: { dark, light }, contrast, custom? }]
applyTheme(element, theme);               // stamp any element; scoped elements get the tokens inline
generatePalette({ accent: '#14b8a6', accent2: '#f97316', tint: '#64748b' }); // { dark: tokens, light: tokens }
```

`generatePalette` builds the ramp in OKLCH on Moon-Pie's lightness ladder, maps it into sRGB (chroma reduction, the
CSS Color 4 way) and emits hex and `rgba()` only, so old Chromium and Electron builds read it. It then corrects
contrast: `ink-1…3` reach 4.5:1 on the page, cards and raised surfaces; the accent reaches 4.5:1 as text; text on
a filled accent reaches 4.5:1; status colours reach 3:1; the chart series are re-tuned for the palette's chart
surface. `src/theme/color.ts` has the maths (OKLab/OKLCH, gamut mapping, WCAG contrast, ΔE, Machado colour-vision
simulation) with no dependencies and no DOM.

A theme file (export/import) is a small versioned JSON object: `{ "kind": "moonpie-theme", "version": 1, "name",
"accent", "accent2"?, "tint"? }`. `importTheme(text)` returns `{ ok, theme }` or `{ ok: false, error }`; it rejects
anything that is not that shape and uses nothing from the file except the cleaned name and the normalised colours.

### React

```tsx
import { ThemeProvider, useTheme, ThemeQuickSwitch } from '@moonpie/ui';
import { AppearancePanel } from '@moonpie/ui/appearance'; // its own entry: keep it in a lazy route

<ThemeProvider>{app}</ThemeProvider>     // provides the store and wires the Motion setting into motion/react (MotionConfig)
const { theme, mode, palette, palettes, choice, setTheme, setMode, setPalette, toggle, reducedMotion, motionConfig } = useTheme();
<ThemeQuickSwitch onOpenSettings={() => navigate('/settings/appearance')} /> // top-bar palette and mode menu
<AppearancePanel />                      // the whole settings page: mode, palette cards, options, builder, saved themes
```

`useTheme()` works without a provider (it uses the page's store); `theme` is still `'dark' | 'light'` and `toggle`
still flips it, so code written for the two-theme system keeps working. An app that has its own `MotionConfig`
passes it `useTheme().motionConfig`.

### Persistence is pluggable

```ts
const store = createThemeStore({
  storage,   // { read(): string | null; write(json: string): void; subscribe?(cb): () => void }  synchronous, this machine
  remote,    // { load(): Promise<unknown>; save(theme: ThemeChoice): Promise<void> }             optional, follows the person
});
```

`storage` is written at once on every change. `remote` is written after an 800 ms debounce; when it is connected
(`store.setRemote(remote)`, also `store.sync()`), whichever side has the newer `updated_at` wins, and an untouched
default never overwrites a saved choice. Every remote failure is swallowed: the local choice stands. The web app
uses `localStorageAdapter()` (key `moonpie.ui.theme`, one versioned JSON value) and the account preferences route.

### The desktop app (Electron)

```tsx
// renderer entry, before the first render
import '@moonpie/ui/styles.css';
import { ThemeProvider, createThemeStore, setThemeStore, localStorageAdapter } from '@moonpie/ui';
import { AppearancePanel } from '@moonpie/ui/appearance';

const store = createThemeStore({
  storage: localStorageAdapter(),                       // fast first paint; or your own synchronous adapter
  remote: {                                             // the app's settings file, through your preload bridge
    load: () => window.moonpie.settings.get('theme'),
    save: (theme) => window.moonpie.settings.set('theme', theme),
  },
});
setThemeStore(store);                                   // getTheme/setTheme/useTheme now use it
void store.sync();

root.render(<ThemeProvider store={store}><App /></ThemeProvider>);
// in the settings window:
<AppearancePanel onExport={(fileName, text) => window.moonpie.saveFile(fileName, text)} savedNote="Saved on this computer." />
```

### The cross-fade

`setTheme(patch, { transition: true })` (what `useTheme().setTheme` does) cross-fades the whole page with the View
Transitions API where the browser has it (Chromium 111+, so every current Electron). Where it does not, the fallback
is **a 240 ms CSS transition on colours** (class `mp-theme-fade` on `<html>`), not a snapshot overlay: a faithful
snapshot needs the browser's own compositor, and a cloned-DOM overlay loses canvases and scroll positions. Canvas
content (charts, the starfield) therefore switches at once in the fallback. With reduced motion there is no
transition at all.

### No flash: the boot script

`src/theme/theme-boot.js` (also exported as `@moonpie/ui/theme-boot.js`) is a dependency-free classic script of
about 2 KB. Copy it next to the app's HTML and load it synchronously in `<head>`, before the stylesheet and the
bundle: `<script src="/theme-boot.js"></script>`. It is an external file on purpose: the server's CSP has
`script-src 'self'` and no inline scripts. It reads the localStorage key, resolves `system`, and stamps the
attributes above; for a custom palette it also applies the variables the store cached for it, so it never needs
the generator. It honours `?theme=dark|light|system` and `?palette=<built-in id>` for one page load (as the store
does), which the screenshot scripts use. `apps/web/public/theme-boot.js` is a copy; a test keeps the two equal.

### What a palette must define

A palette is two sets (dark, light) of these colour tokens; `TOKEN_NAMES` lists them and `PaletteTokens` types them:
`sky-0…3`, `bg`, `surface-1…3`, `surface-glass`, `surface-inset`, `overlay`, `line-1…3`, `ink-1…4`,
`ink-on-accent`, `violet`, `violet-strong`, `violet-soft` (the main accent under its brand name), `gold`,
`gold-strong`, `gold-soft` (the second accent), `aurora-1…3`, `rose`, `accent`, `accent-strong`, `accent-soft`,
`focus`, `ok`, `warn`, `danger`, `info`, `idle` (each with `-soft`), `chart-surface`, `series-1…8`, `series-other`,
`chart-grid`, `chart-axis`, `chart-cross`, `heat-0…4`, `shadow-1…3`, `glow-violet`, `glow-gold`, `grad-brand`,
`grad-aurora`, `grad-card`, `grad-sky`, `star`, `aurora-opacity`. Optional extras (components fall back to the
Moon-Pie literals when they are absent): `logo-ring-a/b/c`, `logo-glow-a/b`, `logo-moon` (the orbit ring, moon and
glow of the logo; the pie itself keeps the brand colours), `code-surface`, `gold-fill-a/b`, `gold-fill-hover-a/b`
and `on-gold` (the gold button), `on-strong` (marks on a strong accent fill: switch thumb, checkbox tick),
`on-brand` (text on the brand gradient: avatars) and `on-series` (text on a chart-series fill).
`cream`, `choc*` and the non-colour tokens are not part of a palette.

To add a built-in palette, add a recipe to `src/theme/palettes.ts` (accent, second accent, and per-mode knobs: tint
hue and strength, ink hue, aurora colours, sky glow, explicit surfaces) and run
`UPDATE_PALETTES=1 npm test -w @moonpie/ui`, which rewrites `palettes.css` and `palettes.generated.ts`; the test
run then checks contrast and chart-series separation for it in both modes. Write app CSS against the tokens
(`color-mix()` on tokens is fine) and every palette follows for free.

## Tokens

All tokens are prefixed `--mp-`.

| Group | Tokens | Use |
| :-- | :-- | :-- |
| Sky | `sky-0…3`, `grad-sky`, `star`, `aurora-opacity` | Page backdrop (`NightSky`) |
| Surfaces | `bg`, `surface-1…3`, `surface-glass`, `surface-inset`, `overlay` | Page, cards, raised controls, popovers, wells, scrims |
| Lines | `line-1…3` | Hairlines, borders, strong borders |
| Ink | `ink-1…4`, `ink-on-accent` | Text. `ink-1…3` reach 4.5:1 on `surface-1` and `bg`; `ink-4` is for decoration and disabled text only |
| Brand | `violet`, `violet-strong`, `violet-soft`, `gold`, `gold-strong`, `gold-soft`, `cream`, `cream-2`, `choc`, `choc-deep`, `choc-dark`, `aurora-1…3`, `rose` | Identity colours |
| Accent | `accent`, `accent-strong`, `accent-soft`, `focus` | Interactive emphasis and the focus ring |
| Status | `ok`, `warn`, `danger`, `info`, `idle`, each with `-soft` | State only, always with an icon or a word |
| Charts | `chart-surface`, `series-1…8`, `series-other`, `chart-grid`, `chart-axis`, `chart-cross`, `heat-0…4` | See the chart rules below |
| Depth | `shadow-1…3`, `glow-violet`, `glow-gold`, `grad-brand`, `grad-aurora`, `grad-card` | Elevation, emphasis, gradients |
| Type | `font-display` (Fraunces, soft), `font-ui` (Figtree), `font-mono` (JetBrains Mono), `text-2xs…6xl` | 14 px (`text-md`) is the interface default |
| Space | `s-1…6`, `s-8`, `s-10`, `s-12`, `s-16` | 4 px grid |
| Radius | `r-xs`, `r-sm`, `r-md`, `r-lg`, `r-xl`, `r-2xl`, `r-pill` | Soft corners |
| Motion | `ease-out`, `ease-in-out`, `ease-spring`, `dur-1…4` (120, 200, 320, 520 ms) | CSS transitions and animations |
| Layers | `z-nav` 40, `z-drawer` 60, `z-dialog` 70, `z-popover` 80, `z-toast` 90 | Stacking order |
| Controls | `control-h-sm` 30, `control-h` 36, `control-h-lg` 44 | Heights of buttons and inputs |

Utility classes from `base.css`: `.mp-row`, `.mp-row--wrap`, `.mp-row--between`, `.mp-col`, `.mp-grow`, `.mp-muted`,
`.mp-dim`, `.mp-num` (tabular figures), `.mp-mono`, `.mp-eyebrow`, `.mp-truncate`, `.mp-display`, `.mp-grad-text`,
`.mp-sr-only`.

`test/contrast.test.ts` parses `tokens.css` and fails the test run if `ink-1…3` drop below 4.5:1 on `surface-1` or
`bg`, or a status colour drops below 3:1, in either theme. `test/theme.test.ts` does the same, and checks the chart
series, for every built-in palette in both modes and for generated palettes from awkward inputs.

## Components

- `components/core.tsx`: `Button`, `IconButton`, `Field`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`,
  `Slider`, `Segmented`, `ChipInput`, `Badge`, `StatusPill` (+ `statusTone`), `Kbd`, `Card`, `Stat`, `Skeleton`,
  `Spinner`, `Divider`, `Avatar`, `Meter`, `Callout`, `EmptyState`, `DescriptionList`
- `components/overlays.tsx`: `Dialog`, `ConfirmDialog`, `Drawer`, `Tooltip`, `Menu`, `ToastProvider` / `useToast()`
- `components/data.tsx`: `Tabs`, `DataTable`, `CommandPalette` (+ `fuzzyScore`), `AnimatedNumber`, `Ticker`
- `brand/`: `Logo` (the neon moon-pie; variants `tile` and `bare`; states `idle`, `loading`, `still`; colour follows the
  palette, or pin it with `tone`), `LogoArt` (the painted artwork of the active palette), `Wordmark`, `LogoLoader`.
  Geometry in `brand/mark.ts`; the static SVG masters are written by `apps/web/scripts/build-mark.mjs`
- `motion/`: `PageTransition`, `Stagger` / `StaggerItem`, `Reveal`, `NightSky` (sky, aurora, stars and the faint
  circuit traces of `circuit.svg`), `springs`

`StatusPill` derives its tone from the status word (`statusTone`), so "running" looks the same on every screen. Use
it instead of a hand-coloured `Badge` for anything that is a state.

`useToast()` needs a `ToastProvider` above it. `Dialog`, `Drawer`, `Menu`, `Tooltip`, the toasts and the command
palette render into `document.body` through a portal.

## Motion principles

- Animate `transform` and `opacity` only. Nothing re-renders through React state at 60 fps: `AnimatedNumber` writes
  text directly, `Ticker` rolls with a CSS transform, the charts draw on canvas or animate with CSS.
- Motion has a job: it shows where something came from (page and list entrances), what changed (numbers, meters,
  sliding pills), or that work is in progress (the logo taking bites, shimmer, pulsing status dots).
- Entrances use `ease-out`; ambient loops use `ease-in-out`; small pops use `ease-spring`. The `springs` export has
  the three `motion/react` transitions used across the system: `snappy`, `soft`, `bouncy`.
- `prefers-reduced-motion: reduce` is honoured everywhere: `base.css` collapses CSS animation and transition
  durations, the duration tokens become 0 ms, illustrations and the logo stop, `NightSky` draws one still frame,
  and the `motion/react` components fall back to plain fades.
- For an in-app "reduce motion" setting, set `<html data-mp-motion="reduce">` (same CSS effect as the media query)
  and wrap the app in `<MotionConfig reducedMotion="always">` from `motion/react`. The gallery's preview toggle does
  exactly this.

## Chart palette rules

- There are eight categorical colours, `--mp-series-1` to `--mp-series-8`, plus `--mp-series-other`. Their **order
  is fixed**: it was validated for colour-vision deficiency in that order, so adjacent slots stay distinguishable.
  Do not reorder them, do not cycle past eight; a ninth series folds into "Other".
- Colour follows the entity, never its rank. Build one mapper per page with `createColorMap(knownIds)` and pass it
  to every chart as `colorFor`, so a model has the same colour in the GPU cards, the queue lanes and the swap
  timeline. `seriesColor(i)` returns the CSS variable for slot `i` (0-based).
- **Never use dual y axes.** One chart, one scale; put a second measure in its own chart or a `Sparkline`.
- Text is set in ink tokens, not series colours. Legends show the value in ink next to a colour swatch.
- Colour is never the only signal: stacked segments have 2 px surface gaps, queue classes carry a shape and a
  letter, borrowed spans are hatched, status always has an icon or a word.
- Magnitude uses the one-hue ramp `--mp-heat-0…4` (`heatColor(t)`), not the categorical slots.
- In the Moon-Pie light theme, slots 5, 6 and 7 sit below 3:1 against the chart surface (the contrast test
  documents them). Keep marks from those slots at least 2 px thick and labelled.
- Every other palette (built-in or custom) gets the same eight hues in the same order, re-tuned for its own chart
  surface by `tuneSeries` and checked by `validateSeries` against `SERIES_RULES`: 3:1 against the chart surface
  (4.5:1 in High Contrast), ΔE of at least 7 between any two slots and 15 between neighbours for normal vision, and
  at least 4.5 between any two slots and 6 between neighbours under simulated deuteranopia, protanopia and
  tritanopia (ΔE is OKLab distance times 100). The original Moon-Pie set predates the all-pairs check and is held
  to `LEGACY_SERIES_RULES`, because the default look must not change.
- Kind colours (`kindMeta[kind].color`) are a separate fixed set for model kinds; they are not chart series.

Charts in the kit: `Sparkline`, `TimeSeries` (line, area, stacked; live scrolling, crosshair, brush), `StackedBars`,
`StackedBar`, `HeatStrip`, `RadialGauge`, `ProgressRing`, `GpuCard`, `QueueLanes`, `SwapTimeline`, `MemoryStack`,
with `ChartFrame`, `ChartLegend` and `ChartTooltip` as furniture. Live charts take arrays that are mutated in place
plus a `version` number to redraw.

## Icons

Product icons are a bespoke duotone family on a 24 px grid: 1.6 px round strokes in `currentColor` plus one accent
shape painted with `--mp-icon-accent` (graham gold by default).

```tsx
<IconGpu size={20} />
<IconAgent size={24} accent="var(--mp-aurora-1)" />
<ProductIcon id="queue" title="Queue" />   {/* by id; `title` makes it role="img" */}
```

| Group | Components (`ProductIcon` id) |
| :-- | :-- |
| Model kinds | `IconLlm` (llm), `IconImage` (image), `IconCutout` (cutout), `Icon3d` (3d), `IconSound` (sound), `IconVideo` (video), `IconAvatar` (avatar), `IconVoice` (voice), `IconExternal` (external) |
| Server and pool | `IconGpu` (gpu), `IconQueue` (queue), `IconSwap` (swap), `IconMemory` (memory), `IconPower` (power), `IconTunnel` (tunnel), `IconShield` (shield), `IconKey` (key) |
| Agents and work | `IconAgent` (agent), `IconFleet` (fleet), `IconProject` (project), `IconTokens` (tokens), `IconThinking` (thinking), `IconTool` (tool) |
| Brand | `IconMoonPie` (moonpie), `IconOrbit` (orbit) |

`productIcons` is the id-to-component record and `productIconIds` its keys. `KindBadge` draws a gradient tile with
the kind's icon in the kind's fixed hue; `kindMeta` holds the label and colours and `modelKinds` lists the nine
kinds. Generic interface glyphs (arrows, close, search) come from `lucide-react` at 14 to 18 px.

Import icons by name where you can. `ProductIcon` and `productIcons` reference all 25 glyphs, so they keep the
whole set in the bundle; a named import or a `KindBadge` does not.

## Illustrations

Sixteen animated SVG scenes. Each takes `width`, `animated` (default `true`; pass `false` for a still), `title`
(without it the scene is decorative and hidden from assistive tech) and `className`.

| Scene | Meant for |
| :-- | :-- |
| `HeroMoonlitBakery`, `HeroOrbit` | Wide heroes: login, setup, about |
| `EmptyChat`, `EmptyQueue`, `EmptyProjects`, `EmptyGallery`, `EmptyKeys`, `EmptyFleet`, `EmptySearch` | Empty states (pass one to `EmptyState illustration`) |
| `ErrorCrumbs`, `OfflineSatellite`, `NotFoundCrater` | Errors, lost connection, 404 |
| `SetupOven`, `DownloadRocket`, `SuccessSlice`, `TunnelWormhole` | First run, downloads, success, tunnel |

The scenes follow the palette. Their night-sky colours (about fifty violet and indigo literals) are written as
`var(--mp-il-<hex>, #<hex>)`: Moon-Pie defines none of those variables, so its scenes are exactly the original
drawing; under any other palette (built-in or custom) `illustrations.css` sets each one to the same lightness and
proportional chroma on the hue of that palette's accent (`oklch(from var(--mp-accent-strong) L calc(c * k) h)`, behind
`@supports`; an older browser keeps the Moon-Pie colours). The pie, the marshmallow, the bakery lights and the mint,
ice and rose cast keep their brand colours. `src/illustrations/paint.ts` holds the list; `test/illustrations.test.ts`
keeps the stylesheet block equal to it (`UPDATE_ILLUSTRATIONS=1 npm test -w @moonpie/ui` rewrites it) and fails on a
violet literal that bypasses it.

`illustrations` is a record of every scene by name (the gallery uses it); importing it pulls all sixteen, so apps
should import scenes by name.

## Accessibility notes

- Focus is always visible: a 2 px ring in `--mp-focus` from `base.css`; custom controls draw the same ring, and text
  fields (which drop the outline) draw a 1 px `--mp-focus` ring around their accent border. `--mp-focus` reaches 3:1
  on the page and on every surface in every built-in palette, dark and light (`test/a11y.test.tsx`).
- `Field` wires a single child control: the label points at it, the hint or error is its `aria-describedby`, and an
  error sets `aria-invalid` on a form control.
- Overlays stack: of the open dialogs, drawers and menus only the newest answers Escape and traps Tab, so Escape in
  a menu inside a dialog closes the menu. A `Dialog` or `Drawer` without a visible title takes a `label`.
- `announce(message, 'polite' | 'assertive')` speaks through one page-wide live region (created by
  `initAnnouncer()`), for things that happen without the focus moving: a job that finished, a route that changed.
- Reduced motion follows the Appearance setting as well as the OS: CSS through `data-mp-motion="reduce"`,
  components through `useReducedMotionConfig()` (which reads the `MotionConfig` that `ThemeProvider` sets).
- `IconButton` requires a `label`, which becomes the accessible name and the native tooltip.
- `Dialog`, `ConfirmDialog` and `Drawer` trap Tab, close on Escape, lock page scroll and return focus to the
  element that opened them. Put `data-autofocus` on the control that should receive focus first.
- `Menu`: Down or Up on the trigger opens it (Up on the last item); inside, Up and Down move, Home and End jump, a
  letter jumps to the next item starting with it, Enter selects, Escape or Tab closes and returns focus to the trigger.
- `Tabs`: Left and Right move and select, Home and End jump; one tab stop. With an `id`, tabs get ids and the
  selected one `aria-controls` its panel: spread `tabPanelProps(id, value)` on the panel.
- `Segmented` is a radio group: one tab stop, arrow keys move and select, Home and End jump.
- `CommandPalette`: Up, Down, Enter, Escape; focus stays on the search field while it is open.
- `Tooltip` shows on hover and focus, links itself with `aria-describedby`, and closes on Escape.
- Toasts announce through one polite live region (the container); a danger toast is a `role="alert"` of its own.
  The countdown of a toast waits while the pointer or the focus is on it.
- `Meter` is a `progressbar`; `Spinner` and `LogoLoader` are `role="status"`.
- State is never colour alone: `StatusPill` is a dot plus a word, `Callout` has an icon, charts add shapes, letters
  and hatching.
- `DataTable` headers that sort are real buttons and set `aria-sort`; clickable rows are focusable and open on
  Enter.

## Developing

```sh
npm run typecheck -w @moonpie/ui   # tsc --noEmit
npm test -w @moonpie/ui            # vitest: math, format, markdown, helpers, token contrast, theme (generator, palettes, store, boot script)
npm run build -w @moonpie/ui       # library build to dist/
```

Rules for changes: add, do not rename (apps import these names directly); keep modules free of top-level side
effects so tree-shaking keeps working (`sideEffects` in `package.json` lists only the stylesheets); every colour
goes through a token; check both themes and 390 px width in `/gallery` before shipping.

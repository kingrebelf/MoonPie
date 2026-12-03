# Visual kit

Small, themed building blocks for icons, colour and illustration. Everything is exported from `@moonpie/ui` and works
in the web app and the desktop renderer: the desktop already imports `@moonpie/ui` and its `styles.css`, so there is no
separate desktop copy. See them live on the web design gallery, section **Visual kit** (`/gallery`).

Rules that come with the kit:

- **Icons are lucide-react** (or the bespoke product icons such as `IconAgent`). Pass the component (`icon={Music}`) or an
  element (`icon={<Music size={18} />}`); tiles size the glyph themselves.
- **Colour comes from tones**, never from hex literals: `violet` `gold` `mint` `ice` `orchid` `rose` `ok` `warn`
  `danger` `info` `neutral` `brand`. Each maps to a theme token, so it follows the palette and the light theme. A raw
  CSS colour (`var(--mp-x)`) is accepted for one-offs. `test/no-hardcoded-colours` still applies.
- **Decorative by default.** Tiles, glyphs, accents and scenes are `aria-hidden` unless you pass `label` / `title`. An
  icon-only *button* still needs its own `aria-label` (use `IconButton`).
- **Motion respects reduced motion** (OS setting and `data-mp-motion="reduce"`). Scenes also take `animated={false}`.
- **Phone width:** headers wrap their actions under the title; stat tiles and grids shrink to one column.

## Components

| Component | Use it for | Example |
| --- | --- | --- |
| `IconTile` | A tinted rounded square with an icon: card heads, list rows, nav, settings sections. `size` xs/sm/md/lg/xl, `variant` soft (default) / solid (selected, primary) / outline / ghost, `round`. | `<IconTile icon={Music} tone="rose" size="md" />` |
| `KindIcon` | The icon of a media kind in its identity colour (same hues as `KindBadge`). Kinds: llm, chat, agent, image, cutout, 3d, sound, music, video, avatar, voice, decisions, train, external, text, file; aliases such as `images`, `song`, `tts`, `glb` resolve too. `bare` draws only the glyph. | `<KindIcon kind={item.kind} size="sm" />` |
| `KindTag` | A pill with kind icon + name, for result cards, library rows, filters. | `<KindTag kind="video" />` |
| `JobStateIcon` / `JobStateTag` | One icon + tone per job or run state (queued, waiting, loading, running, succeeded, failed, cancelled, paused ...). Tones match `StatusPill`; running states spin (still under reduced motion). Use the tag in tables and lists; `StatusPill` stays fine where a dot is enough. | `<JobStateTag state={job.state} />` |
| `SectionHeader` | Icon tile + title + subtitle (+ eyebrow, + actions) at the top of a page section, panel or card. `size` lg (page section) / md / sm (inside a card). `as` sets the heading level. | `<SectionHeader icon={Images} tone="rose" title="Library" subtitle="..." actions={...} />` |
| `StatTile` | A number with an icon tile, unit, sub line and optional trend (`{direction, label, good}`). Dashboards, overview rows, admin summaries. Becomes a button with `onClick`. Children go under the value (a sparkline, a meter). | `<StatTile label="Queue" value={3} unit="waiting" icon={Clock} tone="ice" />` |
| `EmptyState` | Empty, error and "all done" moments. Give it a scene (`illustration={<EmptyScene name="music" />}`) for a page or a big panel, or `icon` + `tone` for a compact state inside a card. | `<EmptyState illustration={<EmptyScene name="queue-empty" />} title="Nothing waiting" />` |
| `EmptyScene` | The themed 480x320 scene for a situation. Names: `no-media`, `no-results`, `all-done`, `error`, `offline`, `not-found`, `queue-empty`, `no-sessions`, `chat`, `agents`, `projects`, `fleet`, `keys`, `tools`, `image`, `music`, `voice`, `3d`, `video`, `setup`, `download`. The scene components (`EmptyMusic`, `Empty3d`, `OfflineSatellite` ...) are exported too. | `<EmptyScene name="offline" />` |
| `Decor` | One decorative accent in a corner of a card or page head: `variant` blobs / moon / pie / orbit / sparkles, `placement` top-right / top-left / bottom-right / bottom-left / center / fill, `size`, `opacity`, `tone`. The parent needs the `mp-decor-host` class (position, isolation, clipping). Keep it to one accent per card and lower `opacity` behind dense content. | `<div className="mp-card mp-decor-host"><Decor variant="moon" />...</div>` |
| `GlowBlobs` | Soft blurred gradient blobs filling the host: behind a hero, a page header, a feature card. `tone`, `tone2`, `intensity` 0..1. | `<GlowBlobs tone="violet" tone2="gold" intensity={0.7} />` |
| `MoonAccent` `PieAccent` `OrbitAccent` `SparkleAccent` | The raw brand motifs as inline SVG (size with CSS width). Use through `Decor` unless you need custom placement. | `<MoonAccent style={{ width: 96 }} />` |

Helpers: `toneColor(tone)`, `toneStyle(tone)` (sets `--_tone` for your own CSS), `kindVisual(kind)` and
`jobStateVisual(state)` (icon + tone, for your own rendering), `emptyScenes`, `accentToneNames`, `visualKinds`.

## Picking a tone

Keep one meaning per colour on a page:

- **violet / brand** – default, the product itself, chat and language models.
- **gold** – queues, waiting, money and keys.
- **mint / ok** – healthy, monitor, logs, success.
- **ice / info** – library, docs, informational.
- **orchid** – agents, models, advanced tools.
- **rose** – studio and creative media.
- **warn / danger** – only for real warnings and failures.
- **neutral** – settings and secondary items.

The web side nav uses these per page (`tone` on each item in `apps/web/src/app/nav.tsx`); the active page's tile turns solid.

## Do and don't

- Do put a `SectionHeader` or a `Card` `icon={<IconTile ... size="sm" />}` on panels that are only a title today.
- Do replace a plain "No items" line with an `EmptyState` (scene on full pages, `icon` inside cards).
- Do use `KindIcon` / `KindTag` wherever a media kind is shown as text only.
- Don't stack several accents or blobs on one card, and don't put decor behind tables or code.
- Don't change behaviour, data flow or `data-testid`s while adding visuals.

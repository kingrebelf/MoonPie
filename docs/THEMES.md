# Themes

The web UI and the desktop app share one theme system. It lives in `packages/ui` (`@moonpie/ui`). This page
says what you can choose, where the choice is kept, and how to add a palette or use the system in another app.

It is written from `packages/ui/README.md` ("Theming"), `packages/ui/src/theme/`, `apps/web/src/app/themeSync.ts`,
the server's preferences routes in `apps/server/src/admin/auth-routes.ts`, and `apps/desktop/src/renderer/lib/theme.ts`.

Status: nothing on this page was looked at in a browser or in the desktop app for this document. The contrast
figures are the ones the package's tests assert (`packages/ui/test/`); those tests were not run for this page.

## What you can choose

A theme is one **choice** with these parts:

| Part | Values | Default |
|---|---|---|
| Mode | `dark`, `light`, `system` (follows the operating system, live) | `dark` |
| Palette | One of the 15 built-in palettes, or a custom one | `moonpie` |
| Background effects | `full`, `subtle`, `off` (the starfield and aurora behind the page) | `full` |
| Circuit traces | `on`, `off` (faint circuit-board lines at the edges of the background, in the logo's colour; never shown in `high-contrast` or when the system asks for more contrast or less transparency) | `on` |
| Motion | `system` (follows the OS "reduce motion" setting), `full`, `reduced` | `system` |
| Density | `comfortable`, `compact` (control heights, card and table padding, base text size) | `comfortable` |
| Corner radius | `soft`, `round`, `sharp` | `soft` |
| Text size | 90 % to 120 % | 100 % |
| Custom themes | Up to 24 palettes you built | none |

Every palette has a dark and a light variant, so mode and palette are independent.

| Palette id | Name and description (from `src/theme/palettes.ts`) |
|---|---|
| `moonpie` | Moon-Pie. The original: night-sky indigo, marshmallow cream and graham gold |
| `aurora` | Northern lights: teal and spring green over a deep polar night |
| `strawberry` | Strawberry pink on whipped cream, with a berry-jam night |
| `blueberry` | Deep blueberry blue with a lilac bloom |
| `mint-chip` | Cool mint with dark chocolate chips |
| `salted-caramel` | Warm amber, toffee and burnt sugar |
| `red-velvet` | Deep cocoa red under cream-cheese frosting |
| `lavender-haze` | Soft lavender and dusk pink in a light mist |
| `matcha` | Stone-ground green tea with roasted hojicha |
| `ocean` | Clear cyan water over the deep, with a coral reef |
| `sunset` | Burning orange into magenta over a dusky violet sky |
| `graphite` | Neutral greys and a quiet steel accent. No colour cast |
| `midnight` | True black for OLED screens; a crisp near-white by day |
| `neon-circuit` | Cyan and magenta neon on a near-black circuit board, with the glitch logo. Best at night |
| `high-contrast` | Maximum legibility: WCAG AAA (7:1) text in both modes, strong borders |

**Custom palettes.** The builder asks for an accent colour and, optionally, a second accent and a tint. The
rest of the palette is generated from them for both modes, and text contrast is corrected automatically. Only
the name and the three colours are stored; the full palette is regenerated from them.

**Theme files.** A custom palette can be exported and imported as a small JSON file:
`{"kind": "moonpie-theme", "version": 1, "name", "accent", "accent2"?, "tint"?}`. Import rejects anything that
is not that shape and uses nothing from the file but the cleaned name and the normalised colours.

## Where to change it

**Web UI**

- Settings, "Appearance" (`/settings/appearance`): mode, palette cards, the options above, the builder, and
  saved custom themes (rename, delete, export, import). Open to every role.
- The palette and mode menu in the top bar.
- The command palette (Ctrl + K or Cmd + K): every palette is listed as "Theme: <name>", and so are the modes.
- For one page load, the address can carry `?theme=dark|light|system` and `?palette=<built-in id>`. The
  screenshot scripts use this.

**Desktop app**

- Settings, "Appearance" (the same panel), and the command palette (Ctrl + K). See
  [DESKTOP.md](DESKTOP.md#settings).

Changing a theme cross-fades the page where the browser supports view transitions, and otherwise fades the
colours over 240 ms. With reduced motion there is no transition.

## Where the choice is kept

The choice is one small versioned JSON object. It has an `updated_at` time; when two copies differ, the newer
one wins, and an untouched default never overwrites a saved choice.

| App | Fast copy (this machine) | Durable copy |
|---|---|---|
| Web UI | The browser's `localStorage`, key `moonpie.ui.theme` | Your account on the server: the key `theme` of your preferences object |
| Desktop app | The window's `localStorage`, the same key | `settings.json` in the app's data folder (`appearance.theme`, and the page colours in `appearance.bg`) |

The fast copy is written at once on every change. The durable copy is written after a short pause (800 ms). If
writing the durable copy fails (offline, an older server, signed out), the local choice simply stands.

**Web UI: the account.** While you are signed in, the web UI keeps the theme in your account, so it follows
you to other browsers. It uses the server's per-user preferences routes:

| Route | What |
|---|---|
| `GET /api/auth/preferences` | `{"preferences": {...}}`: your own preferences object, `{}` if you never saved one |
| `PUT /api/auth/preferences` | Body `{"preferences": {...}}`. Replaces the whole object and returns it |

Both need a signed-in **session** (any role); an API key cannot use them. They are on `full` listeners. The
server stores the object as it is and never interprets it. The object may be at most 16 KiB of JSON; a larger
one is refused with 413. Because `PUT` replaces everything, the web UI reads the object, changes only the key
`theme`, and writes it back. The route list is in [API.md](API.md).

The web UI checks the account again when its tab becomes visible. If the last person signed in on this browser
was someone else, the account's saved choice wins whatever its age, so one person's local choice does not leak
into another account.

**Desktop app: no account sync.** The desktop app signs in to servers with API keys, not with a session, so it
cannot use the preferences routes. Its choice stays on the computer. To carry a custom palette between the web
UI and the app, export it in one and import it in the other.

**No flash at start.** A small script, `theme-boot.js`, runs before the stylesheet and the app. It reads the
fast copy and sets the theme on the page before the first paint. It is a separate file, not an inline script,
because the server's content security policy allows scripts only from the server itself. In the desktop app the
main process also creates the window in the palette's page colour.

## For developers

### How a theme reaches the page

The theme is a set of attributes on `<html>`. Stylesheets key on them.

| On `<html>` | Values | Meaning |
|---|---|---|
| `data-theme` | `dark`, `light` | The resolved mode |
| `data-mode` | `dark`, `light`, `system` | The chosen mode |
| `data-palette` | A built-in id, or `custom` | Built-ins are styled by `src/theme/palettes.css`; a custom palette is inline `--mp-*` variables |
| `data-mp-bg` | `full`, `subtle`, `off` | Background effects |
| `data-mp-circuit` | `on`, `off` | Circuit traces |
| `data-mp-motion` | `reduce`, or absent | Set when Motion is "Reduced"; same effect as the OS media query |
| `data-mp-density` | `comfortable`, `compact` | Density |
| `data-mp-radius` | `soft`, `round`, `sharp` | The radius scale |
| `style="--mp-font-scale: 1.1"` | 0.9 to 1.2 | Text size; every text-size token is in rem |

### Tokens

Everything a component draws with is a CSS custom property prefixed `--mp-`. Write app CSS against the tokens
(`color-mix()` on tokens is fine) and every palette follows without further work. The groups:

| Group | Tokens | Use |
|---|---|---|
| Sky | `sky-0…3`, `grad-sky`, `star`, `aurora-opacity` | The page backdrop |
| Surfaces | `bg`, `surface-1…3`, `surface-glass`, `surface-inset`, `overlay` | Page, cards, raised controls, popovers, wells, scrims |
| Lines | `line-1…3` | Hairlines, borders, strong borders |
| Ink | `ink-1…4`, `ink-on-accent` | Text. `ink-4` is for decoration and disabled text only |
| Brand | `violet`, `gold` (each with `-strong`, `-soft`), `aurora-1…3`, `rose`, `cream`, `choc*` | Identity colours. `violet` is the palette's main accent under its brand name, `gold` the second accent |
| Accent | `accent`, `accent-strong`, `accent-soft`, `focus` | Interactive emphasis and the focus ring |
| Status | `ok`, `warn`, `danger`, `info`, `idle`, each with `-soft` | State only, always with an icon or a word |
| Charts | `chart-surface`, `series-1…8`, `series-other`, `chart-grid`, `chart-axis`, `chart-cross`, `heat-0…4` | Charts |
| Depth | `shadow-1…3`, `glow-violet`, `glow-gold`, `grad-brand`, `grad-aurora`, `grad-card` | Elevation and gradients |
| Type, space, radius, motion, layers, controls | `font-*`, `text-*`, `s-*`, `r-*`, `ease-*`, `dur-*`, `z-*`, `control-h*` | Not part of a palette; the same in every theme (density, radius and text size adjust some of them) |

A palette defines the colour tokens for both modes. The exact list is `TOKEN_NAMES` in the package, typed as
`PaletteTokens`; `packages/ui/README.md`, "What a palette must define", spells it out, including the optional
extras (logo colours, the gold button, text on filled accents).

A living style guide runs inside the web app at `/gallery` (owner role): every token is read from the page.

### Use it in an app

```ts
// app entry, once
import '@moonpie/ui/styles.css';
import { initTheme } from '@moonpie/ui';

initTheme(); // before the first render; also load theme-boot.js in <head>
```

```ts
import { getTheme, setTheme, subscribe, listPalettes } from '@moonpie/ui';

setTheme({ palette: 'aurora' });                       // merge, apply, save
setTheme({ mode: 'system' }, { transition: true });    // with the cross-fade
```

In React: `ThemeProvider`, `useTheme()`, `ThemeQuickSwitch` (the top-bar menu) from `@moonpie/ui`, and
`AppearancePanel` (the whole settings page) from `@moonpie/ui/appearance`. Copy `theme-boot.js`
(`@moonpie/ui/theme-boot.js`) next to the app's HTML and load it with a plain `<script src>` in `<head>`.
`apps/web/public/theme-boot.js` is such a copy; a test keeps it equal to the source.

Persistence is pluggable. A store takes a synchronous `storage` for this machine and an optional `remote` that
follows the person:

```ts
const store = createThemeStore({
  storage,   // { read(): string | null; write(json: string): void; subscribe?(cb): () => void }
  remote,    // { load(): Promise<unknown>; save(theme: ThemeChoice): Promise<void> }
});
```

The web app's `remote` is the preferences route above; the desktop app's is its settings file through IPC.
The full API, the generator and the colour maths are described in `packages/ui/README.md`.

### Add a built-in palette

1. Add a recipe to `packages/ui/src/theme/palettes.ts`: an id, a name, a description, the accent and second
   accent, and the per-mode knobs (tint hue and strength, ink hue, aurora colours, sky glow, explicit surfaces).
2. Run `UPDATE_PALETTES=1 npm test -w @moonpie/ui`. This rewrites the generated files `palettes.css` and
   `palettes.generated.ts`. Do not edit those by hand.
3. The same test run checks the new palette's text contrast and chart-series separation in both modes. Fix the
   recipe until it passes.

The palette then appears in the Appearance panel, the top-bar menu and the command palette of both apps.
`moonpie` is the exception to the recipe rule: its values are `tokens.css` itself.

### The logo in each palette

The mark (`Logo`, geometry in `packages/ui/src/brand/mark.ts`) is a neon tube whose colour follows the palette
through the `--mp-logo-neon*` variables in `packages/ui/src/brand/brand.css`:

| Logo colour | Palettes |
|---|---|
| Amber (the app icon) | `moonpie`, `salted-caramel`, `sunset`, `graphite` |
| Cyan | `ocean`, `blueberry`, `aurora`, `midnight` |
| Magenta | `strawberry`, `red-velvet`, `lavender-haze` |
| Green | `mint-chip`, `matcha` |
| Red/cyan glitch | `neon-circuit` |
| Plain white line, no glow (black on paper) | `high-contrast` |
| The theme's own accent | custom palettes |

A new palette gets amber unless it is added to one of those blocks. The circuit traces behind the pages use the
same colour.

## Accessibility

- **Text contrast.** In every built-in palette, in both modes, `ink-1` to `ink-3` reach 4.5:1 on the page and
  on cards, and status colours reach 3:1. `high-contrast` reaches 7:1 for text (WCAG AAA) and is marked "AAA"
  on its card. The package's tests fail when a palette drops below these (`test/contrast.test.ts`,
  `test/theme.test.ts`).
- **Custom palettes** are corrected by the generator to the same targets: text 4.5:1 on the page, cards and
  raised surfaces; the accent 4.5:1 as text; text on a filled accent 4.5:1; status colours 3:1. The builder
  shows the contrast it measured, and the lowest contrast and colour-blind separation of the chart colours.
- **Focus** is always visible: a 2 px ring in `--mp-focus`, which reaches 3:1 on the page and on every surface
  in every built-in palette (`test/a11y.test.tsx`).
- **Reduced motion** follows the Motion setting as well as the operating system. With it there is no theme
  cross-fade, and components stop their animations.
- **Status is never colour alone**: status colours come with an icon or a word.
- **Text size** scales the whole interface from 90 % to 120 %; **density** `comfortable` gives larger targets.
- **`midnight`** uses true black in dark mode, which some people find harder to read for long text; `graphite`
  has no colour cast. These are choices, not accessibility guarantees beyond the contrast floor above.

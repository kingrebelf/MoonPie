# Fonts of the lyric video renderer

The web UI's own typefaces, in the same files it uses (the Latin subsets of the variable fonts from
`@fontsource-variable/fraunces`, `figtree` and `jetbrains-mono`), so a rendered video looks like its preview. libass
(through ffmpeg's `ass` filter, `fontsdir`) reads them as they are; letters they do not have fall back to the system's
fonts.

| File | Family name inside | Licence |
|---|---|---|
| `fraunces-latin-wght-normal.woff2` | Fraunces | SIL Open Font License 1.1 |
| `figtree-latin-wght-normal.woff2` | Figtree Light | SIL Open Font License 1.1 |
| `jetbrains-mono-latin-wght-normal.woff2` | JetBrains Mono | SIL Open Font License 1.1 |

Used by `apps/server/src/generators/lyric-video.ts` (`LYRIC_FONTS_DIR`).

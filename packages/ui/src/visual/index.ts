// Visual kit: icon tiles, kind / state icons, section headers, stat tiles and decorative accents (docs/VISUAL-KIT.md).
export { ACCENT_TONES, accentToneNames, isAccentTone, toneColor, toneStyle, fromStatusTone } from './tones';
export type { AccentTone, ToneValue } from './tones';
export { IconTile, ICON_TILE_PX, renderIcon } from './IconTile';
export type { IconLike, IconTileProps, IconTileSize } from './IconTile';
export { KindIcon, KindTag, JobStateIcon, JobStateTag, kindVisual, kindVisuals, visualKinds, jobStateVisual } from './kinds';
export type { VisualKind, KindVisual, KindIconProps, KindTagProps, StateVisual, JobStateIconProps } from './kinds';
export { SectionHeader } from './SectionHeader';
export type { SectionHeaderProps } from './SectionHeader';
export { StatTile } from './StatTile';
export type { StatTileProps, StatTrend } from './StatTile';
export { Decor, GlowBlobs, MoonAccent, PieAccent, OrbitAccent, SparkleAccent } from './decor';
export type { DecorProps, DecorVariant, DecorPlacement, GlowBlobsProps } from './decor';

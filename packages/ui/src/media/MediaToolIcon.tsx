import { AudioWaveform, Box, Clapperboard, ImagePlus, LayoutGrid, LibraryBig, Maximize2, MicVocal, Music, Scissors, Sparkles, Speech, WandSparkles, type LucideIcon } from 'lucide-react';

/** A picture for each media tool, so a transcript shows at a glance what an agent made. */
const ICONS: Record<string, LucideIcon> = {
  list_media_capabilities: LayoutGrid,
  generate_image: ImagePlus,
  edit_image: WandSparkles,
  remove_background: Scissors,
  upscale_image: Maximize2,
  image_to_3d: Box,
  generate_sound: AudioWaveform,
  generate_music: Music,
  generate_speech: Speech,
  generate_video: Clapperboard,
  list_voices: LibraryBig,
  voice_swap: MicVocal,
};

/** Whether `name` is a media tool with its own icon. */
export const hasMediaToolIcon = (name: string): boolean => name in ICONS;

/** The icon of a media tool (a sparkle for one it does not know). */
export function MediaToolIcon({ name, size = 15, className }: { name: string; size?: number; className?: string }) {
  const Icon = ICONS[name] ?? Sparkles;
  return <Icon size={size} className={className} aria-hidden />;
}

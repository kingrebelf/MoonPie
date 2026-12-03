import {
  Activity, Archive, AudioLines, Bot, Box, Boxes, Braces, CalendarClock, Clapperboard, Code2, Compass, Cpu, EyeOff, Globe, Image, KeyRound, Layers, MemoryStick,
  MessageSquare, MessagesSquare, Music, Scale, Scroll, Settings, ShieldCheck, Sparkles, Thermometer, TriangleAlert, UserRound, Wrench, type LucideIcon,
} from 'lucide-react';
import type { AccentTone } from '@moonpie/ui';

/**
 * A picture and an accent for each section of the API reference, chosen from its title. The sections come from
 * docs/API.md, so this matches words rather than ids: a new section gets the closest picture, or a plain brace.
 * Tones follow docs/VISUAL-KIT.md (violet language, rose media, orchid agents and models, gold keys and queues, mint
 * health, ice docs and system).
 */
const RULES: [RegExp, LucideIcon, AccentTone][] = [
  [/overview/i, Compass, 'ice'],
  [/basics/i, Wrench, 'ice'],
  [/error/i, TriangleAlert, 'warn'],
  [/sdk|example/i, Code2, 'violet'],
  [/decision/i, Scale, 'violet'],
  [/incognito/i, EyeOff, 'neutral'],
  [/batch/i, Layers, 'gold'],
  [/web tool|tunnel|network/i, Globe, 'ice'],
  [/schedul/i, CalendarClock, 'orchid'],
  [/channel/i, MessagesSquare, 'violet'],
  [/agent|session|fleet|project/i, Bot, 'orchid'],
  [/memory|preload/i, MemoryStick, 'ice'],
  [/thermal/i, Thermometer, 'gold'],
  [/pool/i, Cpu, 'mint'],
  [/monitor|health/i, Activity, 'mint'],
  [/auth|user|key/i, KeyRound, 'gold'],
  [/secur/i, ShieldCheck, 'ok'],
  [/backup/i, Archive, 'gold'],
  [/log|audit/i, Scroll, 'mint'],
  [/settings/i, Settings, 'neutral'],
  [/licen|model/i, Boxes, 'orchid'],
  [/voice|speech/i, AudioLines, 'rose'],
  [/music|song/i, Music, 'rose'],
  [/video/i, Clapperboard, 'rose'],
  [/avatar/i, UserRound, 'rose'],
  [/3d/i, Box, 'rose'],
  [/image/i, Image, 'rose'],
  [/generator|studio/i, Sparkles, 'rose'],
  [/llm|chat|completion/i, MessageSquare, 'violet'],
];

export function sectionVisual(title: string): { icon: LucideIcon; tone: AccentTone } {
  for (const [re, icon, tone] of RULES) if (re.test(title)) return { icon, tone };
  return { icon: Braces, tone: 'neutral' };
}

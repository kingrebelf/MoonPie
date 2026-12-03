import type { ReactNode } from 'react';
import {
  Activity, AudioLines, Bot, Boxes, Braces, CalendarClock, Cpu, EyeOff, Globe, HeartPulse, KeyRound, Layers, Lock, Mail, MemoryStick, MessageSquare,
  MessagesSquare, Music, Palette, Radio, Scale, Server, ShieldCheck, Sparkles, Thermometer, UserCheck, UserRound, Users, WandSparkles,
} from 'lucide-react';
import type { AccentTone } from '@moonpie/ui';
import type { MoonPieAuth } from './openapi';

/** One picture per section of the API (the tags of the OpenAPI document). */
const TAG_ICONS: Record<string, (size: number) => ReactNode> = {
  Health: (s) => <HeartPulse size={s} />,
  LLM: (s) => <MessageSquare size={s} />,
  Decisions: (s) => <Scale size={s} />,
  Batches: (s) => <Layers size={s} />,
  'Web tools': (s) => <Globe size={s} />,
  Voice: (s) => <AudioLines size={s} />,
  Avatar: (s) => <UserRound size={s} />,
  Music: (s) => <Music size={s} />,
  Generators: (s) => <Sparkles size={s} />,
  'Studio page': (s) => <Palette size={s} />,
  Users: (s) => <Users size={s} />,
  Auth: (s) => <ShieldCheck size={s} />,
  Keys: (s) => <KeyRound size={s} />,
  Models: (s) => <Boxes size={s} />,
  Pool: (s) => <Cpu size={s} />,
  Preload: (s) => <MemoryStick size={s} />,
  Thermals: (s) => <Thermometer size={s} />,
  Monitor: (s) => <Activity size={s} />,
  Agents: (s) => <Bot size={s} />,
  Schedules: (s) => <CalendarClock size={s} />,
  Channels: (s) => <MessagesSquare size={s} />,
  Incognito: (s) => <EyeOff size={s} />,
  Mail: (s) => <Mail size={s} />,
  Setup: (s) => <WandSparkles size={s} />,
  System: (s) => <Server size={s} />,
};

/** One accent per section, following the kit's meanings: violet language, rose creative media, orchid agents and models, gold keys and queues, mint health and monitoring, ice docs and system. */
const TAG_TONES: Record<string, AccentTone> = {
  Health: 'mint', LLM: 'violet', Decisions: 'violet', Batches: 'gold', 'Web tools': 'ice', Voice: 'rose', Avatar: 'rose', Music: 'rose', Generators: 'rose',
  'Studio page': 'rose', Users: 'violet', Auth: 'ok', Keys: 'gold', Models: 'orchid', Pool: 'mint', Preload: 'ice', Thermals: 'gold', Monitor: 'mint',
  Agents: 'orchid', Schedules: 'orchid', Channels: 'violet', Incognito: 'neutral', Mail: 'info', Setup: 'gold', System: 'ice',
};

export const tagTone = (tag: string): AccentTone => TAG_TONES[tag] ?? 'neutral';

export function TagIcon({ tag, size = 16 }: { tag: string; size?: number }) {
  return <>{(TAG_ICONS[tag] ?? ((s: number) => <Braces size={s} />))(size)}</>;
}

/** Who may call: open globe, session person, setup wand, key, or the scope lock. */
export function AuthIcon({ auth, size = 12 }: { auth: MoonPieAuth | undefined; size?: number }) {
  switch (auth?.kind) {
    case 'public':
      return <Globe size={size} />;
    case 'session':
      return <UserCheck size={size} />;
    case 'setup':
      return <WandSparkles size={size} />;
    case 'authenticated':
      return <KeyRound size={size} />;
    default:
      return <Lock size={size} />;
  }
}

export { Radio as StreamIcon, Sparkles as GenerationIcon };

/**
 * Pool scenes on the desktop Server screen (`GET /api/pool/scenes`, admin keys): one tile per scene with its icon, what
 * it keeps loaded and its timetable, and an Apply button. Scenes are made and edited in the web app's Settings > GPU pool.
 */
import type { ComponentType } from 'react';
import {
  Bot, Box, Brain, Briefcase, CalendarClock, Clapperboard, Gamepad2, Hourglass, Image as ImageIcon, Layers, Mic, Moon, Music, Play, Sparkles, Sun, Video, Zap,
} from 'lucide-react';
import { Badge, Button } from '@moonpie/ui';
import { describeTimetable, type PoolScene, type PoolSceneIcon, type PoolScenesStatus } from '@moonpie/shared';

type IconC = ComponentType<{ size?: number }>;
const ICONS: Record<PoolSceneIcon, IconC> = {
  layers: Layers, music: Music, bot: Bot, image: ImageIcon, video: Video, mic: Mic, box: Box, moon: Moon, sun: Sun, sparkles: Sparkles, gamepad: Gamepad2, briefcase: Briefcase, brain: Brain, zap: Zap,
};

/** The scenes of a `GET /api/pool/scenes` answer that look like scenes (the overview carries it untyped). */
export function scenesOf(status: Record<string, unknown>): PoolScene[] {
  const list = Array.isArray(status.scenes) ? (status.scenes as Partial<PoolScene>[]) : [];
  return list.filter((s): s is PoolScene => typeof s?.id === 'string' && typeof s.name === 'string' && Array.isArray(s.keep_loaded));
}

export function ServerScenes({ status, onApply }: { status: Record<string, unknown>; onApply: (scene: PoolScene) => void }) {
  const scenes = scenesOf(status);
  const s = status as Partial<PoolScenesStatus>;
  const active = s.active?.source !== 'restore' ? s.active?.scene : undefined;
  const pending = Array.isArray(s.pending) ? s.pending : [];
  return (
    <div className="scard" data-testid="server-scenes">
      <div className="scard__head">
        <span className="scard__icon"><Clapperboard size={17} /></span>
        <div className="grow">
          <h3>Scenes</h3>
          <div className="muted small">Presets of which models stay loaded. Running jobs are never interrupted. Make and edit them in the web app under Settings &gt; GPU pool.</div>
        </div>
      </div>
      {pending.length > 0 && (
        <div className="muted small row" style={{ gap: 6 }}>
          <Hourglass size={13} /> Unloading when idle: {pending.map((p) => p.model).join(', ')}
        </div>
      )}
      {scenes.length === 0 ? (
        <p className="muted small">No scenes on this server yet.</p>
      ) : (
        <div className="srv-scenes">
          {scenes.map((scene) => {
            const Icon = ICONS[scene.icon] ?? Layers;
            return (
              <div key={scene.id} className="srv-scene" data-active={active === scene.id || undefined} data-testid={`server-scene-${scene.id}`}>
                <span className="srv-scene__icon"><Icon size={18} /></span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 6 }}>
                    <strong className="truncate">{scene.name}</strong>
                    {active === scene.id && <Badge size="sm" tone="ok" dot>In force</Badge>}
                  </div>
                  <div className="muted small truncate">{scene.keep_loaded.length ? scene.keep_loaded.join(', ') : 'Releases every model'}</div>
                  {scene.timetable && (
                    <div className="dim small row" style={{ gap: 4 }}>
                      <CalendarClock size={11} /> {describeTimetable(scene.timetable)}
                    </div>
                  )}
                </div>
                <Button size="sm" icon={<Play size={13} />} onClick={() => onApply(scene)}>
                  Apply
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

import { lazy, Suspense, useMemo, useState } from 'react';
import { AVATAR_TIERS, type AvatarLiveLook } from '@moonpie/shared';
import { Segmented, Skeleton, useToast } from '@moonpie/ui';
import type { AvatarStudioHost } from '@moonpie/ui/avatar-studio';
import { api } from '../../api';
import { errorText } from './util';
import type { OwnerView } from '../../api';
import { useOwnerView } from '../../app/ownerView';
import { OwnerToggle } from '../../components/OwnerToggle';
import { invalidateQueries } from '../../api';
import { CastPicker } from '../workflows/cast/CastPicker';
import { castFace } from '../workflows/cast/logic';

// The conversation (microphone, frame stream, playback) is its own chunk: the other studios never load it.
const AvatarExperience = lazy(() => import('../avatar/AvatarExperience').then((m) => ({ default: m.AvatarExperience })));
// So is the Avatar studio (recorder, video maker).
const AvatarStudio = lazy(() => import('@moonpie/ui/avatar-studio').then((m) => ({ default: m.AvatarStudio })));

type Mode = 'videos' | 'live';
const MODE_KEY = 'moonpie.studio.avatar.mode';

/** Every call of the Avatar studio through the web client; errors become sentences a person can read. */
export function webAvatarStudioHost(owner?: OwnerView): AvatarStudioHost {
  const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    try {
      return await fn(...a);
    } catch (e) {
      throw new Error(errorText(e));
    }
  };
  const s = api.avatarStudio;
  return {
    profiles: {
      list: wrap(() => s.profiles.list()),
      get: wrap((id) => s.profiles.get(id)),
      create: wrap((body) => s.profiles.create(body)),
      update: wrap((id, patch) => s.profiles.update(id, patch)),
      remove: wrap((id) => s.profiles.remove(id)),
      uploadClip: wrap((id, file, { signal, ...opts }) => s.profiles.uploadClip(id, file, opts, signal ? { signal } : undefined)),
      removeClip: wrap((id, clip) => s.profiles.removeClip(id, clip)),
      prepare: wrap((id, force) => s.profiles.prepare(id, force)),
      train: wrap((id, body) => s.profiles.train(id, body)),
      liveLook: wrap((id, source) => s.profiles.liveLook(id, source)),
    },
    videos: {
      list: wrap((profile) => s.videos.list(profile, undefined, owner)),
      create: wrap((body) => s.videos.create(body)),
      cancel: wrap((id) => s.videos.cancel(id)),
      remove: wrap((id) => s.videos.remove(id)),
    },
    translate: {
      options: wrap((id) => s.videos.translateOptions(id)),
      preview: wrap((id, req) => s.videos.translatePreview(id, req)),
      translate: wrap((id, req) => s.videos.translate(id, req)),
    },
    voices: wrap(async () => {
      const list = await api.studio.voices.list();
      return [
        ...(list.library ?? []).map((v) => ({ id: v.id, name: `${v.name} (${v.type === 'blend' ? 'blend' : 'your voice'})`, group: 'library' })),
        ...(list.data ?? []).filter((v) => !v.alias_of && (v.type ?? 'builtin') === 'builtin').map((v) => ({ id: v.id, name: v.name ?? v.id, group: 'built-in' })),
      ];
    }),
    // Same origin, the session cookie goes along: a server path is a URL the page can load.
    mediaUrl: async (path) => path,
    canRecord: typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined',
  };
}

function readMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === 'videos' ? 'videos' : 'live';
  } catch {
    return 'live';
  }
}

/** Apply a live look made from a profile to the live avatar's saved settings (the page reads them when it opens). */
function applyLive(live: AvatarLiveLook): void {
  try {
    const key = 'moonpie.avatar.settings';
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...saved, ...live.settings }));
    localStorage.setItem('moonpie.avatar.preset', JSON.stringify(''));
  } catch {
    /* storage is off: the look is still there to pick */
  }
}

/**
 * The Avatar tab of the studio, in two tiers. Live: the face you talk to in real time (MuseTalk, cheap, streamed; the
 * same experience as the page at `/avatar`). Prerecorded: the Avatar studio (profiles from your footage, training,
 * talking videos from a script, quality first; docs/AVATAR-STUDIO.md). `legacyPage` is kept for the studio host's sake.
 */
export function AvatarPanel({ canUse, incognito = null }: { canUse: boolean; legacyPage: boolean; incognito?: string | null }) {
  const [mode, setMode] = useState<Mode>(readMode);
  // Remounts the live experience after a look was applied, so it reads the new settings.
  const [liveKey, setLiveKey] = useState(0);
  const toast = useToast();
  // The finished videos follow the page's "Only mine" / "Everyone" choice (a new host reloads them).
  const owner = useOwnerView('avatar');
  const host = useMemo(() => webAvatarStudioHost(owner.view), [owner.view]);
  if (!canUse) return null;
  const choose = (next: Mode): void => {
    setMode(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      /* storage is off */
    }
  };
  const tier = mode === 'live' ? AVATAR_TIERS.live : AVATAR_TIERS.prerecorded;
  return (
    <div className="st-av-modes">
      <div className="cast-inline">
        <Segmented<Mode> value={mode} onChange={choose} aria-label="Avatar tier" options={[{ value: 'live', label: `${AVATAR_TIERS.live.label}: real time` }, { value: 'videos', label: `${AVATAR_TIERS.prerecorded.label}: talking videos` }]} />
        {!incognito && (
          <CastPicker action="Add a character's face as a look" filter={(c) => castFace(c) !== null} hint={() => 'Its portrait becomes a look to talk to'} onPick={(c) => {
            // A cast character gets a face here: its portrait is uploaded as a look of the live avatar.
            void (async () => {
              try {
                await api.studio.avatar.addLook(await api.jobs.blob(castFace(c) as string), `${c.name.replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || 'character'}.png`, c.name.slice(0, 40));
                invalidateQueries('avatar');
                setLiveKey((k) => k + 1);
                toast.toast({ tone: 'ok', title: `${c.name} is now a look`, description: `Pick it under Look${c.voice?.usable ? `; its voice is ${c.voice.name ?? c.voice.voice}` : ''}.` });
              } catch (e) {
                toast.toast({ tone: 'danger', title: 'Could not add the look', description: errorText(e) });
              }
            })();
          }} />
        )}
      </div>
      {mode === 'live' && <p className="st-muted st-av-tier">{tier.summary}</p>}
      <Suspense fallback={<div className="st-av"><Skeleton height={420} radius={18} /></div>}>
        {mode === 'live' ? (
          <AvatarExperience key={liveKey} canUse={canUse} incognito={incognito} />
        ) : incognito ? (
          <p className="st-muted">Avatar profiles and videos are stored by design, so they are not available in incognito. Leave incognito to make talking videos.</p>
        ) : (
          <AvatarStudio host={host} videosToolbar={<OwnerToggle value={owner.view} canSeeAll={owner.canSeeAll} onChange={owner.setView} />} onUseLive={(live) => {
            applyLive(live);
            setLiveKey((k) => k + 1);
            choose('live');
          }} />
        )}
      </Suspense>
    </div>
  );
}

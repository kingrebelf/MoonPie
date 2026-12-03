/**
 * Cover art for songs (docs/MUSIC.md "Cover art"). A song gets a fast, low-quality draft cover as soon as it is
 * requested; the owner can then upgrade it (same picture, more detail and pixels), paint a new one, change it with a
 * sentence, or upload their own. Songs can share one cover as an album, with the album title and artist drawn on it.
 */

/** How a draft cover is made: small and quick, so it is on the card within seconds. */
export const COVER_DRAFT_QUALITIES = ['tiny', 'fast', 'better'] as const;
export type CoverDraftQuality = (typeof COVER_DRAFT_QUALITIES)[number];
/** How "Upgrade cover", "New cover" and "Modify" paint: larger and with more steps. */
export const COVER_UPGRADE_QUALITIES = ['standard', 'high'] as const;
export type CoverUpgradeQuality = (typeof COVER_UPGRADE_QUALITIES)[number];
export type CoverQuality = CoverDraftQuality | CoverUpgradeQuality;

/** Square size in pixels and diffusion steps of each quality (FLUX.2 Klein 4B is distilled for 4 steps). */
export const COVER_QUALITY_SETTINGS: Record<CoverQuality, { size: number; steps: number; label: string }> = {
  tiny: { size: 384, steps: 2, label: 'Tiny (384 px, 2 steps)' },
  fast: { size: 512, steps: 2, label: 'Fast (512 px, 2 steps)' },
  better: { size: 768, steps: 3, label: 'Better (768 px, 3 steps)' },
  standard: { size: 1024, steps: 4, label: 'Standard (1024 px, 4 steps)' },
  high: { size: 1536, steps: 6, label: 'High (1536 px, 6 steps)' },
};

/** What made a cover version. */
export const COVER_ROLES = ['draft', 'upgrade', 'new', 'modify', 'upload', 'album'] as const;
export type CoverRole = (typeof COVER_ROLES)[number];

/** `POST /v1/music/{id}/cover` and `POST /v1/music/albums/{id}/cover`: what to do. */
export const COVER_ACTIONS = ['draft', 'upgrade', 'new', 'modify', 'upload', 'select'] as const;
export type CoverAction = (typeof COVER_ACTIONS)[number];

export interface CoverVersion {
  /** The version id: the image job's id, or `cup_…` for an upload. */
  id: string;
  role: CoverRole;
  /** The picture prompt (for an edit: the instruction). Empty for an upload. */
  prompt: string;
  /** queued, running, succeeded, failed. An upload is succeeded at once. */
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  width: number | null;
  height: number | null;
  /** Unix seconds. */
  created_at: number;
  /** Whether the prompt came from the language model or the built-in template (generated covers only). */
  prompt_by?: 'llm' | 'template' | 'user' | null;
  /** The version it was made from (upgrade and modify). */
  from?: string | null;
  url: string;
  thumb_url: string;
}

/** `cover` on a song job, and the answer of `GET /v1/music/{id}/cover/versions`. */
export interface SongCover {
  /** The version on show (the newest finished one unless another was picked); null until the first is painted. */
  current: string | null;
  /** The newest version that is still being painted, if any. */
  pending: string | null;
  url: string | null;
  thumb_url: string | null;
  versions_count: number;
  versions?: CoverVersion[];
  album?: SongAlbum | null;
}

export interface SongAlbum {
  id: string;
  title: string;
  artist: string;
  /** Draw the title and artist on the album's cover. */
  overlay: boolean;
}

export interface CoverRequest {
  action: CoverAction;
  /** `modify`: what to change ("make it night time"). `new`: an optional prompt of your own. */
  instruction?: string;
  prompt?: string;
  /** `upload`: the picture (base64, data: URL or multipart). */
  image?: string;
  /** `select`: the version to show. `upgrade` / `modify`: the version to start from (default: the current one). */
  version?: string;
  quality?: CoverQuality;
  seed?: number;
}

/** Limits the server checks. */
export const COVER_LIMITS = { maxUploadBytes: 16 * 1024 * 1024, maxInstruction: 500, maxPrompt: 1500, maxVersions: 40 } as const;

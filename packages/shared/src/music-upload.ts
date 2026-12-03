/**
 * `POST /v1/music/voice` with an uploaded song instead of `job_id` ("Sing my upload in a library voice"). Sent as
 * multipart (field `song`, the file) or as JSON with `song` in base64 or a data: URL. The result's licence is
 * "user upload"; it is marked for commercial use only when `commercial_use` is true.
 */
export interface MusicVoiceUploadRequest {
  /** A cloned voice of your voice library (`v` + 8 hex digits). */
  voice: string;
  /** Shown in the gallery; never used as a path. */
  filename?: string;
  /** The new song's title (at most 80 characters); default "<file name> (<voice>)". */
  name?: string;
  /** True only when you have the rights to use the recording commercially. Default false. */
  commercial_use?: boolean;
  similarity?: number;
  pitch?: 'auto' | number;
  quality?: 'fast' | 'high';
  /** With a voice profile's range (pitch `auto`): as `MusicVoiceRequest.key_match`. */
  key_match?: 'auto' | 'octave' | 'song' | 'off';
}

/** Limits of an uploaded song (the server checks them too). */
export const MUSIC_UPLOAD_LIMITS = {
  /** 90 MiB. */
  maxBytes: 90 * 1024 * 1024,
  maxSeconds: 600,
  minSeconds: 3,
  /** File extensions the voice-swap worker reads. */
  types: ['wav', 'flac', 'mp3', 'ogg'] as const,
} as const;

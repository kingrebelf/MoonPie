import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { JobRecord, JobService } from '../generators/index.js';

/** Chat platforms take files up to about 50 MB (Telegram bots) / 25 MB (Discord without boosts). */
export const CHAT_FILE_MAX = 24 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.flac': 'audio/flac', '.aac': 'audio/aac', '.mp4': 'video/mp4',
};
const PREFERRED: Record<string, string[]> = {
  image: ['image.png'], cutout: ['image.png'], video: ['video.mp4'], sound: ['audio.wav'], music: ['audio.wav'], '3d': ['thumb.jpg'],
  voice: ['speech.mp3', 'speech.wav', 'speech.opus', 'speech.flac', 'speech.aac'],
};

export interface ChatFile {
  kind: 'photo' | 'audio' | 'video' | 'document';
  name: string;
  mime: string;
  data: Buffer;
  caption?: string;
}

/** A finished job's main file as a chat attachment (a 3D model: its preview picture), or null when it has none or it is too large. */
export function chatFileOf(jobs: JobService, record: JobRecord, caption?: string, maxBytes = CHAT_FILE_MAX): ChatFile | null {
  if (record.state !== 'succeeded') return null;
  for (const name of PREFERRED[record.kind] ?? []) {
    const path = jobs.file(record, name);
    if (!path) continue;
    try {
      if (statSync(path).size > maxBytes) return null;
      const mime = MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';
      const kind: ChatFile['kind'] = mime.startsWith('image/') ? 'photo' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'document';
      return { kind, name, mime, data: readFileSync(path), ...(caption ? { caption } : {}) };
    } catch {
      return null;
    }
  }
  return null;
}

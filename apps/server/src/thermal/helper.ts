/**
 * The server's side of the root helper `moonpie-thermal` (sensors/moonpie-thermal.py): its state file, read only after
 * checking it is root's and nobody else can write it, and its Unix socket, one JSON line each way.
 */
import { lstat, readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import type { ThermalHelperProfile, ThermalHelperState } from '@moonpie/shared';

export type HelperFileStatus = 'ok' | 'missing' | 'untrusted' | 'error';

export interface StateRead {
  status: HelperFileStatus;
  note: string | null;
  state: ThermalHelperState | null;
}

/** File facts the trust check needs; replaced in tests. */
export interface FileProbe {
  lstat(path: string): Promise<{ uid: number; mode: number; isFile: boolean; isDir: boolean; isSocket: boolean } | null>;
  read(path: string): Promise<string>;
}

export const realProbe: FileProbe = {
  async lstat(path) {
    try {
      const s = await lstat(path);
      return { uid: s.uid, mode: s.mode, isFile: s.isFile(), isDir: s.isDirectory(), isSocket: s.isSocket() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  read: (path) => readFile(path, 'utf8'),
};

/**
 * Why `path` (and its directory) cannot be trusted as the helper's, or null when it can: owned by root, not a symlink,
 * not writable by group or others. A file anyone could write could feed the pool and the alerts false temperatures.
 */
export async function untrustedReason(path: string, kind: 'file' | 'socket', probe: FileProbe = realProbe, rootUid = 0): Promise<string | null> {
  const dir = await probe.lstat(dirname(path));
  if (!dir) return `${dirname(path)} does not exist`;
  if (!dir.isDir) return `${dirname(path)} is not a directory`;
  if (dir.uid !== rootUid) return `${dirname(path)} is not owned by root`;
  if (dir.mode & 0o022) return `${dirname(path)} is writable by group or others`;
  const entry = await probe.lstat(path);
  if (!entry) return null;
  if (kind === 'file' && !entry.isFile) return `${path} is not a regular file`;
  if (kind === 'socket' && !entry.isSocket) return `${path} is not a socket`;
  if (entry.uid !== rootUid) return `${path} is not owned by root`;
  // The socket is 0666 on purpose: the helper checks the caller's uid itself (SO_PEERCRED).
  if (kind === 'file' && entry.mode & 0o022) return `${path} is writable by group or others`;
  return null;
}

function isState(value: unknown): value is ThermalHelperState {
  const v = value as Partial<ThermalHelperState> | null;
  return !!v && typeof v === 'object' && v.helper === 'moonpie-thermal' && v.schema === 1 && typeof v.time === 'number' && Array.isArray(v.gpus) && Array.isArray(v.actions) && !!v.limits;
}

export async function readHelperState(path: string, probe: FileProbe = realProbe, rootUid = 0): Promise<StateRead> {
  try {
    const entry = await probe.lstat(path);
    if (!entry) return { status: 'missing', note: `${path} does not exist: the moonpie-thermal helper is not installed or not running`, state: null };
    const why = await untrustedReason(path, 'file', probe, rootUid);
    if (why) return { status: 'untrusted', note: `${why}; the file is ignored`, state: null };
    const doc: unknown = JSON.parse(await probe.read(path));
    if (!isState(doc)) return { status: 'error', note: `${path} is not a moonpie-thermal state file (schema 1)`, state: null };
    return { status: 'ok', note: null, state: doc };
  } catch (error) {
    return { status: 'error', note: error instanceof Error ? error.message : String(error), state: null };
  }
}

export type HelperRequest =
  | { op: 'status' }
  | { op: 'set_profile'; profile: ThermalHelperProfile }
  | { op: 'bios_read' }
  | { op: 'bios_stage'; value: string }
  | { op: 'bios_unstage' }
  | { op: 'reboot'; confirm: 'reboot' };

export interface HelperReply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** Sends one request; resolves with the reply, or rejects (no helper, timeout, bad answer). */
export type HelperTransport = (request: HelperRequest) => Promise<HelperReply>;

export function socketTransport(socketPath: () => string, timeoutMs = 5000, probe: FileProbe = realProbe, rootUid = 0): HelperTransport {
  return async (request) => {
    const path = socketPath();
    const why = await untrustedReason(path, 'socket', probe, rootUid);
    if (why) throw new Error(why);
    if (!(await probe.lstat(path))) throw new Error(`${path} does not exist: the moonpie-thermal helper is not running`);
    return new Promise<HelperReply>((resolve, reject) => {
      const sock = connect(path);
      let buffer = '';
      const done = (error: Error | null, reply?: HelperReply): void => {
        clearTimeout(timer);
        sock.destroy();
        if (error) reject(error);
        else resolve(reply as HelperReply);
      };
      const timer = setTimeout(() => done(new Error('the thermal helper did not answer in time')), timeoutMs);
      sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(`${JSON.stringify(request)}\n`));
      sock.on('data', (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 1_000_000) return done(new Error('the thermal helper answered too much'));
        const nl = buffer.indexOf('\n');
        if (nl < 0) return;
        try {
          const reply = JSON.parse(buffer.slice(0, nl)) as HelperReply;
          if (typeof reply !== 'object' || reply === null || typeof reply.ok !== 'boolean') throw new Error('bad reply');
          done(null, reply);
        } catch {
          done(new Error('the thermal helper sent an answer that is not JSON'));
        }
      });
      sock.on('error', (error) => done(error));
      sock.on('end', () => done(new Error('the thermal helper closed the connection without an answer')));
    });
  };
}

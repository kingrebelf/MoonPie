/**
 * Moon-Pie workspace protocol, version 1.
 *
 * A client sends one `WorkspaceRequest`; the host answers with zero or more
 * `output` frames (exec only) followed by exactly one terminal frame
 * (`result` or `error`).
 *
 * HTTP transport
 *   POST <mount>/rpc
 *   Authorization: Bearer <token>            (if the host requires one)
 *   Content-Type: application/json           body = WorkspaceRequest
 *   Response: 200, Content-Type: application/x-ndjson, one WorkspaceFrame per line.
 *   Closing the connection cancels a running exec.
 *   Transport-level failures use HTTP status codes (400, 401, 404, 405, 413).
 *
 * WebSocket transport
 *   Each text message is JSON. Client -> host: `{ id, ...WorkspaceRequest }` or
 *   `{ id, op: "cancel" }`. Host -> client: `{ id, ...WorkspaceFrame }`.
 *   Many requests may be in flight on one socket; `id` correlates them.
 *   `bg_read` and `bg_kill` have an `id` field of their own (the background
 *   process). On a socket that value is sent as `target`, because `id` is the
 *   envelope's: `{ id: "rq_1", op: "bg_read", target: "bg_7", fromOffset: 0 }`.
 *
 * Binary file contents travel as base64. All paths are absolute paths on the
 * host or relative to the workspace root; the host rejects anything that
 * resolves outside the root (including through symlinks).
 */
import type {
  BackgroundHandle,
  BackgroundInfo,
  BackgroundOutput,
  DirEntry,
  ExecResult,
  FileStat,
  GlobResult,
  GrepResult,
  PlatformInfo,
} from './types.js';

export const WORKSPACE_PROTOCOL_VERSION = 1;

export interface WorkspaceInfo {
  protocol: number;
  /** Absolute workspace root on the host. */
  root: string;
  platform: PlatformInfo;
  /** False when the host refuses exec/background requests. */
  execEnabled: boolean;
}

export type WorkspaceRequest =
  | { op: 'info' }
  | { op: 'exec'; command: string; cwd?: string; env?: Record<string, string>; timeoutMs?: number; maxOutputChars?: number }
  | { op: 'bg_spawn'; command: string; cwd?: string; env?: Record<string, string> }
  | { op: 'bg_read'; id: string; fromOffset?: number }
  | { op: 'bg_kill'; id: string }
  | { op: 'bg_list' }
  | { op: 'read_file'; path: string }
  | { op: 'write_file'; path: string; dataBase64: string }
  | { op: 'stat'; path: string }
  | { op: 'readdir'; path: string }
  | { op: 'mkdir'; path: string; recursive?: boolean }
  | { op: 'remove'; path: string; recursive?: boolean }
  | { op: 'realpath'; path: string }
  | { op: 'glob'; pattern: string; cwd?: string; limit?: number }
  | { op: 'grep'; pattern: string; path?: string; glob?: string; ignoreCase?: boolean; context?: number; limit?: number };

export type WorkspaceOp = WorkspaceRequest['op'];

/** Result value type for each op. */
export interface WorkspaceResults {
  info: WorkspaceInfo;
  exec: ExecResult;
  bg_spawn: BackgroundHandle;
  bg_read: BackgroundOutput;
  bg_kill: boolean;
  bg_list: BackgroundInfo[];
  read_file: { dataBase64: string };
  write_file: null;
  stat: FileStat | null;
  readdir: DirEntry[];
  mkdir: null;
  remove: null;
  realpath: string;
  glob: GlobResult;
  grep: GrepResult;
}

export type WorkspaceFrame =
  | { t: 'output'; stream: 'stdout' | 'stderr'; data: string }
  | { t: 'result'; value: unknown }
  | { t: 'error'; code: string; message: string };

/** WebSocket envelope types. */
export type WorkspaceSocketClientMessage = ({ id: string; target?: string } & WorkspaceRequest) | { id: string; op: 'cancel' };
export type WorkspaceSocketHostMessage = { id: string } & WorkspaceFrame;

export const WORKSPACE_OPS: readonly WorkspaceOp[] = [
  'info', 'exec', 'bg_spawn', 'bg_read', 'bg_kill', 'bg_list', 'read_file', 'write_file',
  'stat', 'readdir', 'mkdir', 'remove', 'realpath', 'glob', 'grep',
];

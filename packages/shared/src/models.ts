import { z } from 'zod';
import { ManagedLlmModelSchema } from './config.js';

/**
 * `interrupted`: the server stopped (or died) while the download was queued or running. Like `failed` and
 * `cancelled` it is at rest, and `POST /api/models/downloads/{id}/resume` runs it again from its partial file.
 */
export const MODEL_DOWNLOAD_STATES = ['queued', 'downloading', 'verifying', 'done', 'failed', 'cancelled', 'interrupted'] as const;
export type ModelDownloadState = (typeof MODEL_DOWNLOAD_STATES)[number];

/** Body of `POST /api/models/downloads`. */
export const ModelDownloadRequestSchema = z.object({
  /** An https URL on one of `settings.models.download_hosts` (a Hugging Face `resolve` link). No credentials. */
  url: z.string().min(1).max(2048),
  /** File name under `models/llm/`: letters, digits, dot, dash, underscore; must end `.gguf`. Default: the URL's last path segment. */
  filename: z.string().min(1).max(200).optional(),
  /** Expected sha256 of the whole file (64 hex characters). A mismatch fails the download and removes the file. */
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, '64 hex characters')
    .optional(),
  /** Replace an existing file of that name. Default false. */
  overwrite: z.boolean().default(false),
  /** Add a managed model that uses the file to `models.llm` when the download completes. `gguf` is filled in. */
  register: ManagedLlmModelSchema.omit({ gguf: true, type: true }).partial().required({ id: true }).optional(),
});
export type ModelDownloadRequest = z.input<typeof ModelDownloadRequestSchema>;

/** One download, as `GET /api/models/downloads` and the `progress` events report it. */
export interface ModelDownload {
  id: string;
  state: ModelDownloadState;
  /** The URL as requested (never one with credentials: those are refused). */
  url: string;
  filename: string;
  /** Where the finished file is (or will be). */
  path: string;
  bytes: number;
  /** Total size, once the server announced it. */
  total: number | null;
  /** Bytes per second over the last few seconds. */
  speed_bps: number;
  eta_s: number | null;
  /** Bytes that were already on disk when this transfer (re)started. */
  resumed_from: number;
  /** Position in the line while `queued` (1 = next). */
  queue_position: number | null;
  /** The sha256 that was asked for, and the one computed (after `verifying`). */
  expected_sha256: string | null;
  sha256: string | null;
  /** Model id registered on completion, when `register` was given. */
  registered: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  created_by: string;
  /** `interrupted`, `failed` or `cancelled`: `POST /api/models/downloads/{id}/resume` runs it again under the same id. */
  resumable: boolean;
  /** Bytes of this download's partial file on disk right now, which a resume continues from (0 when there is none). */
  partial_bytes: number;
}

/** `GET /api/models/downloads`. The list survives a restart (the newest 50 finished ones are kept). */
export interface ModelDownloadList {
  downloads: ModelDownload[];
  /** Whether `secrets/hf-token` holds a Hugging Face token (sent to huggingface.co only). The token itself is never returned. */
  hf_token_configured: boolean;
}

/** `POST /api/models/{id}/checksum`. */
export interface ModelChecksum {
  id: string;
  file: string;
  size: number;
  sha256: string;
  /** Null when no `sha256` was sent to compare with. */
  matches: boolean | null;
}

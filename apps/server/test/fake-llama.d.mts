export interface FakeLlamaOptions {
  port?: number;
  slots?: number;
  /** Delay per generated token. A request may override it with `fake_delay_ms`. */
  delayMs?: number;
  model?: string;
  /** Tokens generated when the request sets no limit. */
  tokens?: number;
  embeddings?: boolean;
  /** `/health` answers 503 for this long after start, like a model that is still loading. */
  startupDelayMs?: number;
  /** Like llama-server's `LLAMA_API_KEY`: every endpoint but /health and the model list answers 401 without it. */
  apiKey?: string | null;
  /** Behave like ninfer-serve: only /health is open; no /props, /slots or /tokenize. */
  ninfer?: boolean;
}

export interface FakeLlamaState {
  active: number;
  maxActive: number;
  aborted: number;
  completed: number;
  requests: { path: string; body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }[];
  streams: Buffer[];
  seenAuthorization: { path: string; authorization: string | null }[];
  waiting: unknown[];
  startOrder: (string | null)[];
  /** Answers to give next, in order; an array is streamed piece by piece. */
  scripted: (string | string[])[];
  config: Required<FakeLlamaOptions>;
}

export interface FakeLlama {
  port: number;
  url: string;
  state: FakeLlamaState;
  close(): Promise<void>;
}

export function startFakeLlama(options?: FakeLlamaOptions): Promise<FakeLlama>;

import { ApiError, badRequest } from '../http/errors.js';
import { sniff, type Sniffed } from '../generators/uploads.js';
import { isRecord, errorMessage } from '../util/misc.js';
import { guardedFetch, type GuardedFetchOptions, type GuardedResponse } from '../util/ssrf.js';
import type { GenerationKind } from './dialects.js';

/**
 * Media references in a generation request (SEC-01). llama-server downloads any `http…` media URL it is handed
 * (`handle_media`), and some builds do so with no address check: a client could make the host fetch loopback and LAN
 * addresses. Before a request goes to a managed replica, every media reference is checked here: `data:` URIs and raw
 * base64 pass, other schemes are refused, and `http(s)` URLs are fetched by Moon-Pie through the guarded fetch and
 * replaced by the bytes (or refused, `settings.llm.remote_media: refuse`). The replica never downloads anything.
 */

/** Kinds whose bodies llama-server scans for media (count_tokens converts the Anthropic body the same way). */
export const MEDIA_KINDS: ReadonlySet<GenerationKind> = new Set(['chat', 'messages', 'responses', 'count_tokens']);

export type RemoteMediaMode = 'inline' | 'refuse';

export const MEDIA_LIMITS = {
  /** Remote media URLs one request may name. */
  maxItems: 8,
  /** Bytes of one remote file (llama-server's own download cap). */
  maxItemBytes: 10 * 1024 * 1024,
  /** Bytes of all remote files of one request together. */
  maxTotalBytes: 32 * 1024 * 1024,
  /** Longest silence while fetching one file. */
  idleTimeoutMs: 10_000,
  /** Deadline for one file, redirects included. */
  totalTimeoutMs: 20_000,
  maxRedirects: 3,
} as const;

type Family = Sniffed['family'];

/** One remote media reference found in the body, with the way to put the fetched bytes in its place. */
interface RemoteRef {
  param: string;
  url: string;
  family: Family;
  replace(found: Sniffed, base64: string): void;
}

/** Deepest nesting walked: llama-server reads media at most a few levels down (tool results inside messages). */
const MAX_DEPTH = 16;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

/**
 * Classify one media string. Returns true when it is remote (`http:`/`https:`); throws for any other scheme, and for a
 * string that starts with `http` but is no URL (llama-server would still try to download it).
 */
function isRemote(value: string, param: string): boolean {
  if (value.startsWith('data:')) return false;
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  if (scheme === 'http' || scheme === 'https') return true;
  if (scheme !== undefined) throw badRequest(`${param}: only data: URIs, base64 data and http(s) URLs are accepted as media (got ${scheme}:)`, param);
  if (value.slice(0, 4).toLowerCase() === 'http') throw badRequest(`${param}: not a valid URL`, param);
  return false;
}

const FAMILY_WORD: Record<Family, string> = { image: 'an image', audio: 'audio', video: 'a video' };

/** Find every remote media reference under `body` (mutating it later is how the bytes are put in place). */
export function findRemoteMedia(body: Record<string, unknown>): RemoteRef[] {
  const found: RemoteRef[] = [];

  /** `holder[key]` is a media string (or an object with `url` / `data` strings): check it, record it when remote. */
  const visitImageUrl = (node: Record<string, unknown>, path: string): void => {
    const value = node.image_url;
    if (typeof value === 'string') {
      const param = `${path}.image_url`;
      if (isRemote(value, param)) found.push({ param, url: value, family: 'image', replace: (type, data) => (node.image_url = `data:${type.mime};base64,${data}`) });
    } else if (isRecord(value) && typeof value.url === 'string') {
      const param = `${path}.image_url.url`;
      if (isRemote(value.url, param)) found.push({ param, url: value.url, family: 'image', replace: (type, data) => (node.image_url = { ...value, url: `data:${type.mime};base64,${data}` }) });
    }
  };
  /** OpenAI `input_audio` and llama.cpp's `input_video`: `data` (raw base64) wins over `url`; both are checked. */
  const visitInput = (node: Record<string, unknown>, key: 'input_audio' | 'input_video', path: string, family: Family): void => {
    const value = node[key];
    if (!isRecord(value)) return;
    for (const field of ['data', 'url'] as const) {
      const text = value[field];
      if (typeof text !== 'string') continue;
      const param = `${path}.${key}.${field}`;
      if (!isRemote(text, param)) continue;
      found.push({
        param, url: text, family,
        replace: (type, data) => {
          const { url: _url, ...rest } = value;
          // llama-server takes raw base64 here, not a data: URI.
          node[key] = { ...rest, data, ...(key === 'input_audio' ? { format: type.ext } : {}) };
        },
      });
    }
  };
  /** `audio_url` / `video_url` (vLLM-style): `{url}` or a bare string. */
  const visitUrlField = (node: Record<string, unknown>, key: 'audio_url' | 'video_url', path: string, family: Family): void => {
    const value = node[key];
    const url = typeof value === 'string' ? value : isRecord(value) && typeof value.url === 'string' ? value.url : null;
    if (url === null) return;
    const param = typeof value === 'string' ? `${path}.${key}` : `${path}.${key}.url`;
    if (!isRemote(url, param)) return;
    found.push({ param, url, family, replace: (type, data) => (node[key] = isRecord(value) ? { ...value, url: `data:${type.mime};base64,${data}` } : `data:${type.mime};base64,${data}`) });
  };
  /** Anthropic `{type: "image", source: {type: "url", url}}`, also inside `tool_result` content. */
  const visitSource = (node: Record<string, unknown>, path: string): void => {
    const source = node.source;
    if (!isRecord(source) || source.type !== 'url') return;
    const param = `${path}.source.url`;
    if (typeof source.url !== 'string') throw badRequest(`${param}: a url source needs a url`, param);
    if (!isRemote(source.url, param)) throw badRequest(`${param}: a url source needs an http(s) URL; send data as a base64 source`, param);
    found.push({ param, url: source.url, family: 'image', replace: (type, data) => (node.source = { type: 'base64', media_type: type.mime, data }) });
  };

  const walk = (value: unknown, path: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (!isRecord(value)) return;
    // A tool call's arguments are the model's own JSON, not media llama-server reads: never refuse a request for them.
    if (value.type === 'tool_use') return;
    if ('image_url' in value) visitImageUrl(value, path);
    if ('input_audio' in value) visitInput(value, 'input_audio', path, 'audio');
    if ('input_video' in value) visitInput(value, 'input_video', path, 'video');
    if ('audio_url' in value) visitUrlField(value, 'audio_url', path, 'audio');
    if ('video_url' in value) visitUrlField(value, 'video_url', path, 'video');
    if ('source' in value) visitSource(value, path);
    for (const [key, item] of Object.entries(value)) {
      if (key === 'image_url' || key === 'input_audio' || key === 'input_video' || key === 'audio_url' || key === 'video_url' || key === 'source') continue;
      if (item !== null && typeof item === 'object') walk(item, `${path}.${key}`, depth + 1);
    }
  };
  for (const key of ['messages', 'input', 'system'] as const) if (body[key] !== undefined) walk(body[key], key, 0);
  return found;
}

export interface PrepareMediaOptions {
  mode: RemoteMediaMode;
  signal?: AbortSignal | undefined;
  /** Test hook (a resolver, addresses to treat as public). Code only, never request data. */
  fetchOverrides?: Partial<GuardedFetchOptions> | undefined;
  /** Replaces the guarded fetch (tests). */
  fetch?: (url: string, options: GuardedFetchOptions) => Promise<GuardedResponse>;
  limits?: Partial<typeof MEDIA_LIMITS>;
}

/**
 * The body to send to a managed replica: unchanged when it names no remote media (data: URIs and base64 pass as they
 * are); otherwise a copy in which every http(s) media URL is replaced by the fetched bytes. Throws ApiError 400 for a
 * refused scheme, a private or unreachable address, a file that is too large or not the expected kind of media.
 */
export async function prepareMedia(kind: GenerationKind, body: Record<string, unknown>, options: PrepareMediaOptions): Promise<Record<string, unknown>> {
  if (!MEDIA_KINDS.has(kind)) return body;
  // Cheap check first (this also refuses bad schemes): most requests carry no remote media and are not copied.
  if (findRemoteMedia(body).length === 0) return body;
  if (options.mode === 'refuse') {
    const first = findRemoteMedia(body)[0] as RemoteRef;
    throw badRequest(`${first.param}: remote media URLs are not accepted by this server; send the file inline (a data: URI or base64)`, first.param);
  }
  const limits = { ...MEDIA_LIMITS, ...options.limits };
  const copy = structuredClone(body);
  const refs = findRemoteMedia(copy);
  if (refs.length > limits.maxItems) throw badRequest(`a request may name at most ${limits.maxItems} remote media URLs (this one names ${refs.length}); send the rest inline`);
  const doFetch = options.fetch ?? guardedFetch;
  let total = 0;
  const loaded = await Promise.all(
    refs.map(async (ref) => {
      let response: GuardedResponse;
      try {
        response = await doFetch(ref.url, {
          maxBytes: limits.maxItemBytes + 1,
          timeoutMs: limits.idleTimeoutMs,
          totalTimeoutMs: limits.totalTimeoutMs,
          maxRedirects: limits.maxRedirects,
          headers: { accept: `${ref.family}/*` },
          ...(options.signal ? { signal: options.signal } : {}),
          ...options.fetchOverrides,
        });
      } catch (error) {
        if (options.signal?.aborted) throw new ApiError(499, 'cancelled', 'the request was cancelled');
        throw badRequest(`${ref.param}: could not fetch the media URL: ${errorMessage(error)}`, ref.param);
      }
      if (response.status < 200 || response.status >= 300) throw badRequest(`${ref.param}: fetching the media URL answered HTTP ${response.status}`, ref.param);
      if (response.truncated || response.body.length > limits.maxItemBytes) throw badRequest(`${ref.param}: the file is larger than ${Math.round(limits.maxItemBytes / 1024 / 1024)} MiB`, ref.param);
      total += response.body.length;
      if (total > limits.maxTotalBytes) throw badRequest(`the remote media of one request may total at most ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MiB`, ref.param);
      const type = sniff(response.body);
      if (!type || type.family !== ref.family) throw badRequest(`${ref.param}: the URL did not return ${FAMILY_WORD[ref.family]} in a known format`, ref.param);
      return { ref, type, data: response.body.toString('base64') };
    }),
  );
  for (const { ref, type, data } of loaded) ref.replace(type, data);
  return copy;
}

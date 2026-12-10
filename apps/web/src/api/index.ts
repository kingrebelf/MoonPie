/** Public surface of the API layer. Import from `@/api` (or a relative path to this folder), never from the files inside. */
export { api } from './client';
export { BULK_MAX, COLLECTION_COLORS, COLLECTION_ICONS } from './client';
export type { BulkDeleteResult, BulkUpdate, Collection, CollectionColor, CollectionIcon, LibraryJob, LibraryPage, LibraryQuery, LibrarySummary } from './client';
export type { WatchdogIncidentsQuery, WatchdogPushInfo, WatchdogTestChannel } from './client';
export type { Api, AuditPage, AuditQuery, CallOptions, ImageDeriveRequest, JobsQuery, MusicAlbum, MusicCoverAnswer, MusicCoverDraft, RerunRequest, ModelCheck, ModelDownloadEvent, RestoreStatus, MonitorStreamEvent, PoolEvent, PoolModelPatch, HardwareGpu, HardwareModel, HardwareView, RequestsQuery, SeriesQuery } from './client';
export { ApiError, configureTransport, uploadWithProgress, setUploadsViaFetch, isAbortError, onUnauthorized, getLastResponseMeta, parseApiError, retryDelayMs, request, requestRaw, setCsrfToken, getCsrfToken } from './http';
export type { Dialect, RequestOptions, ResponseMeta } from './http';
export {
  openIncognitoSession, endIncognitoSession, endAllIncognitoSessions, openIncognitoSessions, isIncognitoOpen, onIncognitoChange, setActiveIncognito, getActiveIncognito,
  guardUnload, incognitoInfo, incognitoProblem, expiresIn, incognitoOf,
} from './incognito';
export { parseSSE, SseDecoder, queuePositionFromComment } from './sse';
export type { SseMessage } from './sse';
export { mapChatSse, newChatStreamState, finishChatStream } from './chat-stream';
export {
  useQuery, useMutation, useStream, useMonitor, useMonitorValue, useMonitorKeepAlive, useConnection, connection, invalidateQueries, setQueryData, setMonitorPaused,
  retryMonitorNow, createMonitorHistory, appendMonitorSample, applyMonitorEvent, mergeMonitorAlert, seedMonitorHistory, getMonitorState, subscribeMonitor, shareStructure,
  seriesKey, metricOfKey, MonitorHistory, MONITOR_HISTORY_CAPACITY,
} from './hooks';
export type {
  QueryKey, QueryOptions, QueryResult, QueryState, MutationResult, StreamResult, StreamStatus, ConnectionState, ConnectionStatus,
  MonitorState, MonitorResult,
} from './hooks';
export { connectSnippets, handoffMarkdown, endpointCurl, isLoopbackHost, isWildcardHost, GENERATOR_ENDPOINTS, KEY_ENV } from './snippets';
export type { Snippet, SnippetId, SnippetOptions, HandoffOptions, HandoffKey, HandoffModel, EndpointInfo } from './snippets';
export * from './types';

/** True when the bundle was built or served with `VITE_MOCK=1`. */
export const isMock: boolean = import.meta.env.VITE_MOCK === '1';

let ready: Promise<void> | null = null;

/** Call once before rendering. In mock mode it loads the mock server (a separate chunk) and installs it. */
export function initApi(): Promise<void> {
  if (!ready) {
    ready = isMock ? import('./mock').then((m) => m.installMock()) : Promise.resolve();
  }
  return ready;
}

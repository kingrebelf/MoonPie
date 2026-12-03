/** The model library (`/api/models/{hardware,fit,library,hub,local,uploads,llm}`): owner only. */
import type {
  FitRequest, FitResult, HardwareProfile, HubRepo, HubSearchResponse, LlmModel, LocalBrowse, LocalScan, ModelLibrary, ModelPatch, ModelTest, ModelUpload,
  ModelUploadCreate, ModelUploadList, RecommendationUse, RecommendedResponse, RegisterModelRequest, RegisterModelResponse,
  ApplyAdaptersResponse, RegisterAdapterModelRequest, RegisterAdapterModelResponse,
} from '@moonpie/shared';
import { ApiError, requestRaw } from '../http';
import { anyKnownMaker } from '@moonpie/shared';
import { ROUTES, del, get, patch, path, post, put } from './core';
import type { CallOptions } from './core';

export interface HubSearchQuery {
  q?: string;
  sort?: 'downloads' | 'trending' | 'recent' | 'likes';
  author?: string;
  limit?: number;
}

export const library = {
  /** GPUs, host RAM, disk and the default context policy, from the pool's view. */
  hardware: (o?: CallOptions) => get<HardwareProfile>(ROUTES.modelHardware, o),
  /** Judge any size (and architecture) against this server. */
  fit: (body: FitRequest, o?: CallOptions) => post<FitResult>(ROUTES.modelFit, body, o),
  /** Installed LLMs with status, estimates and the last test; generators read-only. */
  list: (o?: CallOptions) => get<ModelLibrary>(ROUTES.modelLibrary, o),
  hub: {
    search: (query: HubSearchQuery, o?: CallOptions) => get<HubSearchResponse>(ROUTES.modelHubSearch, o, { filter: 'gguf', q: query.q ?? '', sort: query.sort ?? 'downloads', author: query.author || undefined, limit: query.limit }),
    recommended: (use?: RecommendationUse | null, o?: CallOptions) => get<RecommendedResponse>(ROUTES.modelHubRecommended, o, use ? { use } : undefined),
    repo: (id: string, o?: CallOptions) => {
      const [owner = '', name = ''] = id.split('/');
      return get<HubRepo>(path(ROUTES.modelHubRepo, { owner, name }), o);
    },
    /**
     * The logo of a hub user or organisation as a picture, or null when it has none. Fetched by this server from
     * Hugging Face and cached there: the page never contacts another host.
     */
    avatar: async (name: string, o?: CallOptions): Promise<Blob | null> => {
      try {
        const res = await requestRaw('GET', anyKnownMaker(name) ? path(ROUTES.modelMakerLogo, { name }) : path(ROUTES.modelHubAvatar, { name }), { ...(o?.signal ? { signal: o.signal } : {}), headers: { Accept: 'image/*' } });
        const blob = await res.blob();
        return blob.type.startsWith('image/') ? blob : null;
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 400)) return null;
        throw e;
      }
    },
  },
  local: {
    browse: (dir?: string | null, o?: CallOptions) => get<LocalBrowse>(ROUTES.modelLocalBrowse, o, dir ? { path: dir } : undefined),
    scan: () => post<LocalScan>(ROUTES.modelLocalScan, {}),
  },
  uploads: {
    list: (o?: CallOptions) => get<ModelUploadList>(ROUTES.modelUploads, o),
    get: (id: string, o?: CallOptions) => get<ModelUpload>(path(ROUTES.modelUpload, { id }), o),
    create: (body: ModelUploadCreate) => post<ModelUpload>(ROUTES.modelUploads, body),
    /** One chunk at `offset` (what the server has). 409 means the offset is wrong: ask `get` and go on from `received`. */
    chunk: (id: string, offset: number, data: Blob, o?: CallOptions) => put<ModelUpload>(path(ROUTES.modelUpload, { id }), data, o, { query: { offset }, headers: { 'Content-Type': 'application/octet-stream' } }),
    cancel: (id: string) => del<ModelUpload>(path(ROUTES.modelUpload, { id })),
  },
  register: (body: RegisterModelRequest) => post<RegisterModelResponse>(ROUTES.modelLlm, body),
  patch: (id: string, body: ModelPatch) => patch<{ model: LlmModel; applied: 'live' | 'restart_needed'; notes: string[] }>(path(ROUTES.modelLlmEntry, { id }), body),
  remove: (id: string, deleteFile = false) => del<{ removed: string; file_deleted: boolean; notes: string[] }>(path(ROUTES.modelLlmEntry, { id }), undefined, deleteFile ? { delete_file: 1 } : undefined),
  setDefault: (id: string) => post<{ default_llm: string }>(path(ROUTES.modelLlmDefault, { id }), {}),
  /** A LoRA adapter GGUF as its own chat model on a managed base (docs/LORA.md). */
  registerAdapter: (body: RegisterAdapterModelRequest) => post<RegisterAdapterModelResponse>(ROUTES.modelLlmAdapters, body),
  /** "Restart to apply": the base's replicas finish their requests, stop, and load again with every adapter registered now. */
  applyAdapters: (id: string) => post<ApplyAdaptersResponse>(path(ROUTES.modelLlmApplyAdapters, { id }), {}),
  fixTemplate: (id: string, body: { template: 'base' | 'chatml-tools'; template_repo?: string }) =>
    post<{ model: LlmModel; template_file: string; from: string; notes: string[] }>(path(ROUTES.modelLlmTemplate, { id }), body),
  test: {
    start: (id: string) => post<ModelTest>(path(ROUTES.modelLlmTest, { id }), {}),
    get: (id: string, o?: CallOptions) => get<ModelTest>(path(ROUTES.modelLlmTest, { id }), o),
  },
};

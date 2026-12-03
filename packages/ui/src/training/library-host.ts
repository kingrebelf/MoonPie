/**
 * What the Dataset Library screens (browser, library, builder, image editor) ask of their host: the web client or the
 * desktop main process. Shapes come from `@moonpie/shared` dataset-library.ts. Hosts without it get the old Datasets
 * screen only.
 */
import type {
  CaptionModel, Dataset, DatasetBucketRequest, DatasetCaptionRequest, DatasetCheckRequest, DatasetCreateRequest,
  DatasetDedupeRequest, DatasetDownloadRequest, DatasetDownloadsView, DatasetExportFile, DatasetExportRequest,
  DatasetFilterRequest, DatasetImage, DatasetImagePatch, DatasetImagesBulk, DatasetImagesPage, DatasetParseRequest,
  DatasetParseResult, DatasetRowsEdit, DatasetSplitRequest, DatasetTemplate, DatasetVersion, HubCurated,
  HubDatasetDetail, HubPreview, HubSearchResult,
} from '@moonpie/shared';

export type ImageFileKind = 'file' | 'thumb' | 'mask' | 'control';

/** A chat the builder can turn into rows (the host's own chat history). */
export interface ChatSummary {
  id: string;
  title: string;
  messages: number;
  updated_at: number;
}

export interface LibraryHost {
  hub: {
    curated(): Promise<HubCurated>;
    search(q: { q: string; sort: string; task?: string; limit?: number }): Promise<HubSearchResult>;
    dataset(repo: string): Promise<HubDatasetDetail>;
    preview(repo: string, config: string, split: string): Promise<HubPreview>;
    /** An <img> src for a Hub user's or organisation's logo (null: show initials). */
    avatarSrc(name: string): string | Promise<string | null> | null;
    /** An <img> src for a preview asset URL the server handed out. */
    assetSrc(url: string): string | Promise<string>;
  };
  download(req: Partial<DatasetDownloadRequest> & { repo: string }): Promise<Dataset>;
  downloads(): Promise<DatasetDownloadsView>;
  resume(id: string): Promise<Dataset>;
  cancel(id: string): Promise<Dataset>;
  create(req: Partial<DatasetCreateRequest> & { name: string }): Promise<Dataset>;
  /** Library fields too: tags, description, image_kind. */
  patch(id: string, patch: { name?: string; tags?: string[]; description?: string; format?: string; mapping?: Record<string, string>; image_kind?: string }): Promise<Dataset>;
  tags(): Promise<{ tag: string; count: number }[]>;
  templates(): Promise<DatasetTemplate[]>;
  parse(req: Partial<DatasetParseRequest> & { text: string }): Promise<DatasetParseResult>;
  editRows(id: string, edit: Partial<DatasetRowsEdit>): Promise<Dataset>;
  /** Rows as stored (raw), for the row editor. */
  rawRows(id: string, offset: number, limit: number): Promise<{ rows: Record<string, unknown>[]; total: number; offset: number }>;
  chats?(): Promise<ChatSummary[]>;
  fromChats(id: string, req: { conversations: string[]; include_system?: boolean; last_turns?: number }): Promise<Dataset>;
  versions(id: string): Promise<DatasetVersion[]>;
  snapshot(id: string, note?: string): Promise<DatasetVersion>;
  restore(id: string, version: number): Promise<Dataset>;
  dropVersion(id: string, version: number): Promise<void>;
  split(id: string, req: Partial<DatasetSplitRequest>): Promise<{ datasets: Dataset[] }>;
  dedupe(id: string, req: Partial<DatasetDedupeRequest>): Promise<{ removed: number; kept: number; dataset: Dataset }>;
  filter(id: string, req: Partial<DatasetFilterRequest>): Promise<{ removed: number; kept: number; dataset: Dataset }>;
  exports(id: string): Promise<DatasetExportFile[]>;
  exportStart(id: string, req: Partial<DatasetExportRequest> & { format: DatasetExportRequest['format'] }): Promise<DatasetExportFile>;
  /** Save an export to the user's disk (browser download / desktop save dialog). */
  exportSave(id: string, file: DatasetExportFile): Promise<void>;
  exportRemove(id: string, file: string): Promise<void>;
  images(id: string, q: { offset: number; limit: number; q?: string; flag?: string; split?: string }): Promise<DatasetImagesPage>;
  /** Add images: files, zips, caption .txt files; `path` is the folder-relative name when a folder was dropped. */
  addImages(id: string, files: { file: File; path?: string }[], onProgress?: (sent: number, total: number) => void): Promise<{ added: number; corrupt: number; captions: number; skipped: { name: string; error: string }[]; dataset: Dataset }>;
  patchImage(id: string, image: string, patch: DatasetImagePatch): Promise<DatasetImage>;
  bulkImages(id: string, bulk: Partial<DatasetImagesBulk>): Promise<{ changed: number; dataset: Dataset }>;
  removeImage(id: string, image: string): Promise<void>;
  /** An <img> src for an image of a dataset. `v` busts caches after a change. */
  imageSrc(id: string, image: string, kind: ImageFileKind, v?: number): string | Promise<string>;
  putImageFile(id: string, image: string, kind: 'mask' | 'control', file: File | Blob): Promise<DatasetImage>;
  removeImageFile(id: string, image: string, kind: 'mask' | 'control'): Promise<DatasetImage>;
  caption(id: string, req: Partial<DatasetCaptionRequest>): Promise<Dataset>;
  check(id: string, req: Partial<DatasetCheckRequest>): Promise<Dataset>;
  buckets(id: string, req: Partial<DatasetBucketRequest>): Promise<{ changed: number; dataset: Dataset }>;
  captionModels(): Promise<CaptionModel[]>;
}

/**
 * Calls of the caller's memory on the server (`/api/agents/memory*`, docs/MEMORY-SYNC.md and
 * docs/MEMORY-IMPORT-EXPORT.md): the same per-owner memory the user's agent sessions read and the web chat uses.
 * Reads go out as ordinary requests; changes are refused by the server in incognito.
 */
import {
  AGENT_MEMORY_ROUTES, MEMORY_TRANSFER_ROUTES,
  type AgentMemoryItem, type AgentMemoryList, type AgentMemoryPut, type MemoryImportConflict, type MemoryImportPreview, type MemoryImportPreviewRequest,
  type MemoryImportResult, type MoonPieMemoryExport, type PortableMemory,
} from '@moonpie/shared';
import { request } from '../../api';

export interface MemoryApi {
  list(signal?: AbortSignal): Promise<AgentMemoryList>;
  put(memory: AgentMemoryPut): Promise<AgentMemoryItem>;
  remove(name: string): Promise<{ deleted: boolean }>;
  exportJson(): Promise<MoonPieMemoryExport>;
  exportMarkdown(): Promise<string>;
  preview(input: MemoryImportPreviewRequest): Promise<MemoryImportPreview>;
  extract(text: string): Promise<MemoryImportPreview>;
  commit(items: PortableMemory[], onConflict: MemoryImportConflict): Promise<MemoryImportResult>;
}

export const memoryApi: MemoryApi = {
  list: (signal) => request<AgentMemoryList>('GET', AGENT_MEMORY_ROUTES.list, { query: { content: '1' }, ...(signal ? { signal } : {}) }),
  put: (memory) => request<AgentMemoryItem>('PUT', AGENT_MEMORY_ROUTES.one, { body: memory }),
  remove: (name) => request<{ deleted: boolean }>('DELETE', AGENT_MEMORY_ROUTES.one, { query: { name } }),
  exportJson: () => request<MoonPieMemoryExport>('GET', MEMORY_TRANSFER_ROUTES.export, { query: { format: 'json' } }),
  exportMarkdown: () => request<string>('GET', MEMORY_TRANSFER_ROUTES.export, { query: { format: 'markdown' }, as: 'text' }),
  preview: (input) => request<MemoryImportPreview>('POST', MEMORY_TRANSFER_ROUTES.preview, { body: input }),
  extract: (text) => request<MemoryImportPreview>('POST', MEMORY_TRANSFER_ROUTES.extract, { body: { text } }),
  commit: (items, onConflict) => request<MemoryImportResult>('POST', MEMORY_TRANSFER_ROUTES.import, { body: { items, on_conflict: onConflict } }),
};

/** Hand text to the user as a file download. */
export function downloadText(filename: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Save an edited memory; a rename writes the new name, then removes the old one. `old-kept`: the new one is saved
 * but the old name could not be removed (the list must be reloaded either way). Throws only when the save failed.
 */
export async function saveMemory(api: Pick<MemoryApi, 'put' | 'remove'>, memory: AgentMemoryPut, previous: AgentMemoryItem | undefined): Promise<{ saved: AgentMemoryItem; status: 'saved' | 'old-kept'; error?: unknown }> {
  const saved = await api.put(memory);
  // Names that differ only in case or punctuation are the same file on the server: nothing to remove then.
  if (!previous || previous.file === saved.file) return { saved, status: 'saved' };
  try {
    await api.remove(previous.name);
    return { saved, status: 'saved' };
  } catch (error) {
    return { saved, status: 'old-kept', error };
  }
}

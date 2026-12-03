/**
 * Media tools in the session view: the result card of a finished media tool (files read through the project's raw
 * file route) and the progress card of a running one. The session page provides the context (project, sending a
 * follow-up, interrupting); `ToolCard` renders `<ToolMedia>` under its header so the result shows without unfolding.
 */
import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react';
import { MediaProgressCard, MediaResultCard, quickActionPrompt, type MediaFile, type MediaQuickAction, type MediaResultMeta } from '@moonpie/ui/media';
import { api } from '../../api';
import type { ToolItem, ToolStatus } from './lib/reduce';
import './media.css';

export interface SessionMedia {
  /** Loads a project file as an object URL. */
  resolveUrl: (file: MediaFile) => Promise<string>;
  onOpen: (file: MediaFile) => void;
  /** Sends the follow-up of a chip as a user message. Missing when this viewer may not message the session. */
  onQuickAction?: (action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile) => void;
  /** Stops the running tool (there is no per-tool cancel: this interrupts the agent). */
  onCancel?: () => void;
  cancelling?: boolean;
}

const MediaContext = createContext<SessionMedia | null>(null);

// ---------------------------------------------------------------- project files as object URLs

const MAX_URLS = 80;
const urls = new Map<string, Promise<string>>();

/** An object URL of a project file, fetched once and kept (the oldest are revoked past MAX_URLS). */
export function projectFileUrl(projectId: string, path: string): Promise<string> {
  const key = `${projectId}\n${path}`;
  const hit = urls.get(key);
  if (hit) {
    urls.delete(key);
    urls.set(key, hit);
    return hit;
  }
  const promise = api.projects.fileBlob(projectId, path).then((blob) => URL.createObjectURL(blob));
  promise.catch(() => { if (urls.get(key) === promise) urls.delete(key); });
  urls.set(key, promise);
  while (urls.size > MAX_URLS) {
    const [oldKey, old] = urls.entries().next().value as [string, Promise<string>];
    urls.delete(oldKey);
    void old.then((u) => URL.revokeObjectURL(u), () => undefined);
  }
  return promise;
}

/** The follow-up message of a chip. Exported for tests. */
export function followUpText(action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile): string {
  return quickActionPrompt(action, meta, file);
}

export function SessionMediaProvider({ projectId, send, interrupt, interrupting, canControl, children }: {
  projectId: string;
  send: (text: string) => void;
  interrupt: () => void;
  interrupting: boolean;
  canControl: boolean;
  children: ReactNode;
}) {
  // The page passes new closures on every render; the context only changes with what the cards show.
  const actions = useRef({ send, interrupt });
  actions.current = { send, interrupt };
  const value = useMemo<SessionMedia>(() => ({
    resolveUrl: (file) => projectFileUrl(projectId, file.path),
    onOpen: (file) => {
      // Opened at once (a popup blocker allows that), pointed at the file when its bytes are here.
      const tab = window.open('', '_blank');
      projectFileUrl(projectId, file.path).then(
        (u) => { if (tab) tab.location.href = u; else window.open(u, '_blank'); },
        () => { if (tab) tab.location.href = api.projects.fileUrl(projectId, file.path); },
      );
    },
    ...(canControl
      ? {
          onQuickAction: (action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile) => actions.current.send(followUpText(action, meta, file)),
          onCancel: () => actions.current.interrupt(),
          cancelling: interrupting,
        }
      : {}),
  }), [projectId, interrupting, canControl]);
  return <MediaContext.Provider value={value}>{children}</MediaContext.Provider>;
}

/** The media card of a tool call, or nothing (not a media tool, or no project context). */
export function ToolMedia({ tool, status }: { tool: ToolItem; status: ToolStatus }) {
  const ctx = useContext(MediaContext);
  if (!ctx) return null;
  if (tool.media && tool.media.files.length > 0 && (status === 'ok' || status === 'error')) {
    return (
      <div className="ag-tool__media">
        <MediaResultCard
          meta={tool.media}
          resolveUrl={ctx.resolveUrl}
          onOpen={ctx.onOpen}
          {...(ctx.onQuickAction ? { onQuickAction: ctx.onQuickAction } : {})}
        />
      </div>
    );
  }
  if (tool.mediaProgress && (status === 'running' || status === 'pending')) {
    return (
      <div className="ag-tool__media">
        <MediaProgressCard
          data={tool.mediaProgress}
          {...(ctx.onCancel ? { onCancel: ctx.onCancel, cancelLabel: 'Stop agent', cancelling: ctx.cancelling ?? false } : {})}
        />
      </div>
    );
  }
  return null;
}

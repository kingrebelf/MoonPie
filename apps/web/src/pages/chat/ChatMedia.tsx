/**
 * Media tools in the chat page: whether they can be offered (`GET /v1/capabilities`), and the result / progress
 * cards under a media tool call. Results are loaded from the job routes (chat has no workspace); a chip sends a
 * follow-up message naming the job.
 */
import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CapabilitiesResponse } from '@moonpie/shared';
import { MediaProgressCard, MediaResultCard, quickActionPrompt, type MediaFile, type MediaQuickAction, type MediaResultMeta } from '@moonpie/ui/media';
import { ApiError, api, useQuery, type ChatTool } from '../../api';
import { buildMediaTools, chatFollowUpRef, chatMediaUrl, fetchCapabilities, usableGenerators } from './lib/media-tools';
import type { ChatToolCallRecord } from './lib/model';
import './chat-media.css';

export interface MediaAccess {
  /** At least one generator is installed and allowed for this credential. */
  available: boolean;
  caps: CapabilitiesResponse | null;
  tools: ChatTool[];
  /** For a tooltip: what the tools can make, or why they cannot be used. */
  reason: string | null;
  /** Kinds on offer, e.g. ["image", "3d"]. */
  kinds: string[];
}

/** Pure: the media access that follows from a capabilities answer (null: not known, or the route failed). */
export function mediaAccess(caps: CapabilitiesResponse | null, failed: boolean): MediaAccess {
  const tools = buildMediaTools(caps);
  const kinds = usableGenerators(caps).map((g) => g.kind);
  if (tools.length > 0) return { available: true, caps, tools, reason: null, kinds };
  const reason = failed ? 'Media generators are not available to you on this server.' : caps ? 'No media generator is installed that your role may use.' : 'Checking which media generators are installed…';
  return { available: false, caps, tools: [], reason, kinds };
}

export function useMediaAccess(enabled: boolean): MediaAccess {
  const q = useQuery('chat:capabilities', (signal) => fetchCapabilities(signal), { enabled, refreshMs: 120_000 });
  return useMemo(() => mediaAccess(q.data ?? null, q.error instanceof ApiError), [q.data, q.error]);
}

// ---------------------------------------------------------------- cards under a tool call

interface ChatMediaCtx {
  /** Send a follow-up as the next user message (only when no answer is running). */
  send?: (text: string) => void;
}
const Ctx = createContext<ChatMediaCtx>({});

export function ChatMediaProvider({ send, children }: { send?: (text: string) => void; children: ReactNode }) {
  const ref = useRef(send);
  ref.current = send;
  const has = !!send;
  const value = useMemo<ChatMediaCtx>(() => (has ? { send: (t) => ref.current?.(t) } : {}), [has]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The follow-up message of a chip in chat (names the job: there are no files). Exported for tests. */
export function chatFollowUp(action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile): string {
  return quickActionPrompt(action, meta, file, chatFollowUpRef(file, meta));
}

const resolve = (file: MediaFile): Promise<string> => chatMediaUrl(file);

export function ChatToolMedia({ call, running }: { call: ChatToolCallRecord; running: boolean }) {
  const { send } = useContext(Ctx);
  const [cancelling, setCancelling] = useState(false);
  if (call.media && call.media.files.length > 0) {
    return (
      <div className="chat-tool__media">
        <MediaResultCard
          meta={call.media}
          resolveUrl={resolve}
          onOpen={(f) => { void chatMediaUrl(f).then((u) => window.open(u, '_blank')); }}
          {...(send ? { onQuickAction: (a: MediaQuickAction, m: MediaResultMeta, f?: MediaFile) => send(chatFollowUp(a, m, f)) } : {})}
        />
      </div>
    );
  }
  if (running && call.progress) {
    const jobId = call.progress.job_id;
    return (
      <div className="chat-tool__media">
        <MediaProgressCard
          data={call.progress}
          cancelling={cancelling}
          {...(jobId ? {
            onCancel: () => {
              setCancelling(true);
              void api.jobs.cancel(jobId).catch(() => undefined).finally(() => setCancelling(false));
            },
          } : {})}
        />
      </div>
    );
  }
  return null;
}

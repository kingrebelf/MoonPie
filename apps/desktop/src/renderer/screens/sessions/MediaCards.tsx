/**
 * Media in the Sessions screen: the chip row under the composer (which generators the agent can use right now)
 * and the transcript cards of the media tools (a progress card while the server works, then the result with the
 * shared viewers of `@moonpie/ui/media`: picture grid and lightbox, GLB viewer, waveform, video).
 */
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { Box, Clapperboard, Image as ImageIcon, Mic, Music2, Volume2 } from 'lucide-react';
import { Tooltip } from '@moonpie/ui';
import { MediaProgressCard, MediaResultCard, quickActionPrompt, type MediaFile, type MediaQuickAction, type MediaResultMeta } from '@moonpie/ui/media';
import { mediaCardFor, mediaChips, type ChipKind } from '../../../shared/media';
import type { ToolItem } from '../../../shared/transcript';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { workspaceResolver, type WorkspaceRef } from '../studio/blobs';
import { useMediaCaps } from '../studio/bus';
import type { TranscriptActions } from './ToolCard';
import { useFileMenu } from './FileLinks';
import '../studio/studio.css';

const CHIP_ICON: Record<ChipKind, (size: number) => ReactNode> = {
  image: (s) => <ImageIcon size={s} />,
  '3d': (s) => <Box size={s} />,
  sound: (s) => <Volume2 size={s} />,
  music: (s) => <Music2 size={s} />,
  video: (s) => <Clapperboard size={s} />,
  voice: (s) => <Mic size={s} />,
};

/** "Image · 3D · Sound · Music · Video · Voice" with a state dot each; nothing when there is no server or no generator. */
export function MediaChipRow({ serverId, hidden }: { serverId: string | null; hidden?: boolean }) {
  const { view } = useMediaCaps(serverId);
  const chips = useMemo(() => mediaChips(view?.caps), [view?.caps]);
  const go = useApp((s) => s.go);
  if (hidden || !view?.connected || chips.length === 0) return null;
  return (
    <div className="mchips" role="list" aria-label="Media the agent can make" data-testid="media-chips">
      {chips.map((c) => (
        <Tooltip key={c.kind} content={c.tooltip}>
          <button type="button" role="listitem" className="mchip" data-tone={c.tone} data-kind={c.kind} data-testid={`media-chip-${c.kind}`} onClick={() => go('studio', c.kind === 'image' ? 'images' : c.kind)}>
            <span className="mchip__dot" aria-hidden />
            {CHIP_ICON[c.kind](12)}
            <span>{c.label}</span>
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** Whether a tool card should be drawn as a media card (a result with files, or a media tool at work). */
export function isMediaToolCard(tool: ToolItem): boolean {
  return mediaCardFor(tool) !== null;
}

function useWorkspace(actions: TranscriptActions): { where: WorkspaceRef | null; local: boolean; sessionId: string | null } {
  const sessionId = useApp((s) => (s.route === 'sessions' ? s.activeSessionId : null));
  const session = useApp((s) => (sessionId ? s.sessions[sessionId] : undefined));
  if (sessionId && session) return { where: { sessionId }, local: session.env.kind === 'local' || session.env.kind === 'container', sessionId };
  if (actions.cwd) return { where: { cwd: actions.cwd }, local: true, sessionId: null };
  return { where: null, local: false, sessionId: null };
}

/** The media card of one tool call. */
export const MediaToolCard = memo(function MediaToolCard({ tool, actions }: { tool: ToolItem; actions: TranscriptActions }) {
  const choice = mediaCardFor(tool);
  const { where, local, sessionId } = useWorkspace(actions);
  const toast = useApp((s) => s.toast);
  const [cancelling, setCancelling] = useState(false);
  // Right-click on a finished media card: the menu of its main file.
  const mainFile = choice?.kind === 'result' ? (choice.meta.files.find((f) => f.role === 'main') ?? choice.meta.files[0]) : undefined;
  const fileMenu = useFileMenu(mainFile ? (mainFile.abs_path ?? mainFile.path) : null);
  const resolveUrl = useMemo(() => (where ? workspaceResolver(where) : () => Promise.reject(new Error('The workspace is not available here.'))), [where && JSON.stringify(where)]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = useCallback(
    (file: MediaFile, reveal: boolean) => {
      if (!where) return;
      void call('media.open', { ...where, path: file.path, reveal }).catch((err) => toast('warn', reveal ? 'Could not show the file' : 'Could not open the file', errorMessage(err)));
    },
    [where, toast],
  );
  const quick = useCallback(
    (action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile) => {
      if (!sessionId) return;
      void call('sessions.send', { sessionId, text: quickActionPrompt(action, meta, file) }).catch((err) => toast('danger', 'Could not send the follow-up', errorMessage(err)));
    },
    [sessionId, toast],
  );

  if (!choice) return null;
  if (choice.kind === 'progress') {
    const jobId = choice.data.job_id;
    const onCancel = actions.readOnly
      ? undefined
      : (id: string | undefined) => {
          setCancelling(true);
          const done = () => setTimeout(() => setCancelling(false), 4000);
          if (id) void call('media.cancelJob', { jobId: id }).catch((err) => toast('warn', 'Could not cancel the job', errorMessage(err))).finally(done);
          else if (sessionId) void call('sessions.interrupt', { sessionId }).catch(() => {}).finally(done);
        };
    return (
      <div className="mcard" data-testid="media-card" data-tool={tool.name} data-state={tool.state}>
        <MediaProgressCard data={choice.data} cancelling={cancelling} cancelLabel={jobId ? 'Cancel job' : 'Stop the run'} {...(onCancel && (jobId || sessionId) ? { onCancel } : {})} />
      </div>
    );
  }
  return (
    <div className="mcard" data-testid="media-card" data-tool={tool.name} data-state={tool.state} onContextMenu={fileMenu}>
      <MediaResultCard
        meta={choice.meta}
        resolveUrl={resolveUrl}
        autoLoad3d
        {...(where && local ? { onOpen: (f: MediaFile) => open(f, false), onReveal: (f: MediaFile) => open(f, true) } : {})}
        {...(sessionId && !actions.readOnly ? { onQuickAction: quick } : {})}
      />
    </div>
  );
});

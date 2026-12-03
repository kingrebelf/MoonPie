/**
 * The chat's session info panel: Environment (model, engine, replicas, switches), Context (the meter's breakdown),
 * Connectors (tool groups and memory) and Outputs (what the media tools made in this chat). Each section folds on
 * its own; the panel's state is remembered per user (app/infoPanel.ts).
 */
import { useMemo, type ReactNode } from 'react';
import { Button } from '@moonpie/ui';
import { Link } from 'react-router';
import { Activity, Box, Brain, FoldVertical, EyeOff, Film, Globe, Image as ImageIcon, Music, Plug, Server, Sparkles } from 'lucide-react';
import {
  ContextBreakdown, InfoDisclosure, InfoEmpty, InfoFacts, InfoPanel, InfoRow, InfoSection, formatContextShare, type ContextView,
} from '@moonpie/ui/context-meter';
import { llmEngineLabel, type LlmStatus, type MediaResultMeta } from '@moonpie/shared';
import type { ChatTool, LlmModelInfo } from '../../api';
import type { InfoPanelControl } from '../../app/infoPanel';
import type { Conversation } from './lib/model';

const MEDIA_TAB: Record<MediaResultMeta['kind'], string> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'music', speech: 'voice', video: 'video', render: '3d' };
const MEDIA_ICON: Record<MediaResultMeta['kind'], ReactNode> = {
  image: <ImageIcon size={13} />, cutout: <ImageIcon size={13} />, '3d': <Box size={13} />, sound: <Music size={13} />, music: <Music size={13} />, speech: <Music size={13} />, video: <Film size={13} />, render: <Box size={13} />,
};
const on = (v: boolean): string => (v ? 'On' : 'Off');

export interface ChatInfoProps {
  conv: Conversation | null;
  model: LlmModelInfo | null;
  status: LlmStatus | undefined;
  view: ContextView | null;
  panel: InfoPanelControl;
  thinking: boolean;
  compact: {
    enabled: boolean; canCompact: boolean; canUndo: boolean; hasSummary: boolean;
    busy: boolean; pending: boolean; onCompact: () => void; onUndo: () => void;
  };
  incognito: boolean;
  /** Saved chats follow the user through the server (history sync on). */
  synced: boolean;
  web: { available: boolean; on: boolean };
  media: { available: boolean; on: boolean; tools: readonly ChatTool[] };
  memory: { on: boolean; chars: number };
}

export function ChatInfo({ conv, model, status, view, panel, compact, thinking, incognito, synced, web, media, memory }: ChatInfoProps) {
  const sec = (id: string) => ({ open: panel.isOpen(id), onToggle: () => panel.toggleSection(id) });
  const replicas = useMemo(() => (status?.replicas ?? []).filter((r) => r.model === model?.id), [status, model]);
  const outputs = useMemo(() => {
    const out: { key: string; kind: MediaResultMeta['kind']; name: string; job: string | null }[] = [];
    for (const m of conv?.messages ?? []) {
      for (const call of m.toolCalls ?? []) {
        const r = call.media;
        if (!r) continue;
        r.files.filter((f) => f.role === 'main').forEach((f, i) => out.push({ key: `${call.id}:${i}`, kind: r.kind, name: f.path.split('/').pop() || f.path, job: f.job_id ?? r.job_ids[i] ?? r.job_ids[0] ?? null }));
      }
    }
    return out;
  }, [conv]);
  const limit = model ? (model.max_context_length ?? model.context_length) : null;

  return (
    <InfoPanel label="Chat info" {...(panel.narrow ? {} : { title: 'Chat info', onClose: panel.close })}>
      <InfoSection title="Environment" icon={<Server size={14} />} testId="info-environment" {...sec('environment')}>
        <InfoFacts
          items={[
            ['Model', model ? (model.label || model.id) : 'None chosen'],
            ['Engine', model?.engine ? llmEngineLabel(model.engine) : null],
            ['Context', limit ? `${limit.toLocaleString('en-US')} tokens per request` : null],
            ['Replicas', replicas.length
              ? <span key="r">{replicas.map((r) => `${r.state === 'ready' ? 'Ready' : r.state}${(r.gpus?.length ? r.gpus : r.gpu !== null ? [r.gpu] : []).length ? ` on GPU ${(r.gpus?.length ? r.gpus : [r.gpu]).join('+')}` : ''} (${r.busy}/${r.capacity} busy)`).join(', ')}</span>
              : status ? 'Not loaded: loads on the first message' : null],
            ['Images', model ? (model.capabilities.vision ? 'Reads images' : 'Text only') : null],
            ['Thinking', on(thinking)],
            ['Saved', incognito ? <span key="i"><EyeOff size={12} aria-hidden /> Incognito: nothing is kept</span> : synced ? 'On the server, for you only' : 'In this browser'],
          ]}
        />
      </InfoSection>

      <InfoSection title="Context" icon={<Activity size={14} />} aside={view ? formatContextShare(view.fill) : undefined} testId="info-context" {...sec('context')}>
        {view ? (
          <ContextBreakdown
            view={view}
            note={view.measured
              ? 'The total is what the server counted at the last answer (its last round, with the answer). The split is estimated from text length and scaled to it; the draft and newer messages are estimated.'
              : 'Estimated from text length until the first answer.'}
          >
            {media.on && media.tools.length > 0 && (
              <InfoDisclosure summary={`Media tools (${media.tools.length})`}>
                {media.tools.map((t) => <InfoRow key={t.function.name} name={t.function.name} />)}
              </InfoDisclosure>
            )}
          </ContextBreakdown>
        ) : <InfoEmpty>Shown once a model is chosen.</InfoEmpty>}
        <div className="chat-compact">
          <div className="chat-compact__buttons">
            <Button disabled={!compact.canCompact} onClick={compact.onCompact} data-testid="chat-compact-now">
              <FoldVertical size={15} aria-hidden /> {compact.pending ? 'Compacting…' : 'Compact now'}
            </Button>
            {compact.hasSummary && <Button variant="ghost" disabled={!compact.canUndo} onClick={compact.onUndo}>Undo compaction</Button>}
          </div>
          <span className="mp-muted">
            {compact.pending ? 'Summarising older messages…' : compact.busy ? 'Wait for an available chat slot.' : compact.canCompact
              ? 'Keep the latest exchange in full and summarise older messages. Your transcript stays intact.'
              : 'Available once there is an earlier exchange to summarise.'}
            {' '}{!compact.enabled ? 'Automatic compaction is off.' : limit && limit > 0 ? 'Auto-compacts at 80%.' : 'Automatic compaction waits for a known context size.'}
          </span>
        </div>
      </InfoSection>

      <InfoSection title="Connectors" icon={<Plug size={14} />} testId="info-connectors" {...sec('connectors')}>
        <ul className="mp-info__list">
          <li><InfoRow icon={<Globe size={13} />} name="Web search and fetch" detail={web.available ? on(web.on) : 'not allowed'} /></li>
          <li><InfoRow icon={<Sparkles size={13} />} name="Media tools" detail={media.available ? `${on(media.on)}${media.on ? ` · ${media.tools.length} tools` : ''}` : 'none installed'} /></li>
          <li><InfoRow icon={<Brain size={13} />} name="Memory" detail={incognito ? 'off in incognito' : memory.on ? (memory.chars ? 'sent with each message' : 'on, nothing saved yet') : 'off'} /></li>
        </ul>
      </InfoSection>

      <InfoSection title="Outputs" icon={<ImageIcon size={14} />} aside={outputs.length} testId="info-outputs" {...sec('outputs')}>
        {outputs.length === 0 ? (
          <InfoEmpty>Pictures, sounds, video and 3D made by the media tools in this chat show here.</InfoEmpty>
        ) : (
          <ul className="mp-info__list">
            {outputs.map((o) => {
              const row = <InfoRow icon={MEDIA_ICON[o.kind]} name={o.name} detail={o.kind} />;
              return <li key={o.key}>{o.job ? <Link className="mp-info__link" to={`/studio/${MEDIA_TAB[o.kind]}?job=${encodeURIComponent(o.job)}`} title="Open in the Studio">{row}</Link> : row}</li>;
            })}
          </ul>
        )}
      </InfoSection>
    </InfoPanel>
  );
}

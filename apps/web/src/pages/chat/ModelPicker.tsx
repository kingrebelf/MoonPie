import { Fragment, useEffect, useId, useRef, useState } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { Check, ChevronDown, Eye, EyeOff, Layers } from 'lucide-react';
import { IconMemory, ModelLogo, Skeleton, StatusPill, formatTokens, type ModelLogoLoader } from '@moonpie/ui';
import { FAMILY_MAKERS, familyOfName } from '@moonpie/shared';
import { api, type LlmModelInfo, type LlmStatus } from '../../api';

/** Makers' logos from this server (any signed-in user may read those of known makers); initials without one. */
const loadLogo: ModelLogoLoader = (name) => api.library.hub.avatar(name);

/** What `GET /api/llm` says about one model right now. Absent when the role cannot read it or it has not loaded. */
export interface ModelLive {
  state: 'ready' | 'starting' | 'stopped';
  /** Parallel slots across ready replicas. */
  slots: number;
  busy: number;
  /** Requests waiting for a slot. */
  waiting: number;
}

/** Per-model live state from the replica and queue snapshots. `/v1/models` itself carries no state. */
export function liveByModel(status: LlmStatus | undefined): Record<string, ModelLive> {
  const out: Record<string, ModelLive> = {};
  if (!status) return out;
  for (const r of status.replicas) {
    const m = (out[r.model] ??= { state: 'stopped', slots: 0, busy: 0, waiting: 0 });
    if (r.state === 'ready') {
      m.state = 'ready';
      m.slots += r.capacity;
      m.busy += r.busy;
    } else if (r.state === 'starting' && m.state !== 'ready') m.state = 'starting';
  }
  for (const q of status.queues) {
    const m = (out[q.model] ??= { state: 'stopped', slots: 0, busy: 0, waiting: 0 });
    m.waiting = q.waiting;
  }
  return out;
}

const STATE_LABEL: Record<ModelLive['state'], string> = { ready: 'Ready', starting: 'Loading', stopped: 'Not loaded' };
const STATE_STATUS: Record<ModelLive['state'], string> = { ready: 'loaded', starting: 'loading', stopped: 'unloaded' };

/** A note only when the model's state changes what happens to a message; nothing for an idle model (every one loads on use). */
function liveNote(l: ModelLive): string | null {
  if (l.state === 'starting') return 'Warming up. Your message waits until it is ready.';
  if (l.state === 'stopped') return null;
  if (l.waiting > 0) return `All ${l.slots} slots are busy and ${l.waiting} ${l.waiting === 1 ? 'request is' : 'requests are'} waiting. Your message joins the line.`;
  if (l.busy >= l.slots) return `All ${l.slots} slots are busy. Your message waits for the next free one.`;
  return null;
}

/**
 * The picker's order: the server's own models first, then each frontier CLI under its own heading (its plain entry,
 * then its own models). Headings only show when there is more than one group.
 */
export function groupModels(models: readonly LlmModelInfo[]): { heading: string | null; model: LlmModelInfo }[] {
  const local = models.filter((m) => !m.frontier);
  const groups = new Map<string, LlmModelInfo[]>();
  for (const m of models) {
    if (!m.frontier) continue;
    const key = m.frontier.group ?? m.frontier.provider;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const showHeadings = groups.size > 0;
  const out: { heading: string | null; model: LlmModelInfo }[] = local.map((model, i) => ({ heading: showHeadings && i === 0 ? 'On this server' : null, model }));
  for (const [heading, list] of groups) {
    const sorted = [...list].sort((a, b) => Number(!!a.frontier?.model) - Number(!!b.frontier?.model));
    sorted.forEach((model, i) => out.push({ heading: i === 0 ? heading : null, model }));
  }
  return out;
}

export interface ModelPickerProps {
  models: readonly LlmModelInfo[] | undefined;
  value: string | null;
  onChange: (id: string) => void;
  loading: boolean;
  error: boolean;
  /** Id of the server's default model (`GET /v1/active-model`). */
  defaultId: string | null;
  /** Live state per model id; empty when the signed-in role cannot read `/api/llm`. */
  live: Record<string, ModelLive>;
}

export function ModelPicker({ models, value, onChange, loading, error, defaultId, live }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const current = models?.find((m) => m.id === value);
  const currentLive = current ? live[current.id] : undefined;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        root.current?.querySelector<HTMLButtonElement>('.chat-model__btn')?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    requestAnimationFrame(() => (list.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? list.current?.querySelector<HTMLElement>('[role="option"]'))?.focus());
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const move = (dir: 1 | -1) => {
    const items = [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + dir + items.length) % items.length]?.focus();
  };

  if (!models && loading) return <Skeleton width={150} height={36} radius={12} />;

  return (
    <div className="chat-model" ref={root}>
      <button
        type="button" className={clsx('chat-model__btn', open && 'chat-model__btn--open')} aria-haspopup="listbox" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen((o) => !o)} disabled={!models?.length}
      >
        <span className={clsx('chat-model__dot', `chat-model__dot--${currentLive ? STATE_STATUS[currentLive.state] : 'unknown'}`)} aria-hidden />
        <span className="chat-model__label">{current ? current.label || current.id : error ? 'No models' : 'Pick a model'}</span>
        {currentLive && <span className="chat-model__state">{currentLive.waiting > 0 ? `${currentLive.waiting} waiting` : STATE_LABEL[currentLive.state]}</span>}
        <ChevronDown size={15} className="chat-model__chev" />
      </button>
      <AnimatePresence>
        {open && models && (
          <motion.div
            id={id} ref={list} role="listbox" aria-label="Model" className="chat-model__pop"
            initial={{ opacity: 0, y: -8, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 520, damping: 36 }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
              if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
            }}
          >
            <div className="chat-model__head mp-eyebrow">Answer with</div>
            {groupModels(models).map(({ heading, model: m }, i) => {
              const selected = m.id === value;
              const l = live[m.id];
              const vision = m.capabilities.vision;
              const family = familyOfName(m.id, m.label);
              const note = l ? liveNote(l) : null;
              const cli = m.frontier;
              const variant = !!cli?.model;
              return (
                <Fragment key={m.id}>
                {heading && <div className="chat-model__group mp-eyebrow">{heading}</div>}
                <motion.button
                  type="button" role="option" aria-selected={selected} className={clsx('chat-model__opt', selected && 'chat-model__opt--on', variant && 'chat-model__opt--sub')}
                  title={m.aliases.length > 0 ? `Also answers to ${m.aliases.join(', ')}` : undefined}
                  initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.03 * i }}
                  onClick={() => { onChange(m.id); setOpen(false); }}
                >
                  <ModelLogo className="chat-model__logo" family={family} name={m.label || m.id} maker={FAMILY_MAKERS[family] ?? null} size={variant ? 26 : 34} load={loadLogo} />
                  <span className="chat-model__main">
                    <span className="chat-model__row">
                      <span className="chat-model__name">{cli ? (variant ? cli.model_label ?? cli.model : cli.group ?? m.label) : m.label || m.id}</span>
                      {l && <StatusPill status={STATE_STATUS[l.state]} label={STATE_LABEL[l.state]} size="sm" />}
                      {m.id === defaultId && <span className="chat-model__default">Default</span>}
                    </span>
                    <span className="chat-model__id mp-mono">{m.id}</span>
                    {cli && <span className="chat-model__desc">{variant ? cli.description ?? `Runs ${cli.group ?? 'the CLI'} with ${cli.model_label ?? cli.model}` : `${cli.model_label ?? 'Its default model'}, through the ${cli.group ?? ''} CLI on your own subscription`}</span>}
                    <span className="chat-model__facts">
                      <span><IconMemory size={14} /> {formatTokens(m.context_length)} context</span>
                      <span>{vision ? <Eye size={13} /> : <EyeOff size={13} />} {vision ? 'Reads images' : 'Text only'}</span>
                      {l && l.state === 'ready' && <span><Layers size={13} /> {l.busy} of {l.slots} slots busy{l.waiting > 0 ? ` · ${l.waiting} waiting` : ''}</span>}
                    </span>
                    {note && <span className="chat-model__note">{note}</span>}
                  </span>
                  <span className="chat-model__check" aria-hidden>{selected && <Check size={16} />}</span>
                </motion.button>
                </Fragment>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

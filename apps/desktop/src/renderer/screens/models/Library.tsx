/** Installed: every language model on the server with its size, GPU fit, replicas and last test; set the default, switch off, test, remove (one or many). */
import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { CircleAlert, FlaskConical, HardDrive, Layers, Power, PowerOff, Puzzle, RotateCcw, Search, Server, Star, Trash2, Wrench, Zap } from 'lucide-react';
import { Badge, Button, Checkbox, ConfirmDialog, EmptyScene, EmptyState, IconButton, Input, StatTile, Switch, Tooltip } from '@moonpie/ui';
import { gb, gbMb, librarySummary, type HardwareProfile, type ModelLibrary } from '../../../shared/models-api';
import type { InstalledModel } from '@moonpie/shared';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { BulkBar, FamilyAvatar, FitBadge, GeneratorAvatar, FitGauge, HardwareStrip, familyOf, useBulkToast, useSelection } from './parts';

type Pending = { kind: 'remove' | 'apply'; ids: string[] } | null;

function TestLine({ m }: { m: InstalledModel }) {
  const t = m.last_test;
  if (!t) return null;
  const tone = t.state === 'passed' ? 'ok' : t.state === 'failed' || t.state === 'refused' ? 'danger' : 'warn';
  return (
    <span className="mm-card__test">
      <Badge size="sm" tone={tone} icon={<FlaskConical size={11} />} pulse={tone === 'warn'}>
        Test {t.state}
      </Badge>
      {t.tokens_per_s ? <span className="mp-num mp-dim">{t.tokens_per_s.toFixed(1)} tok/s</span> : null}
      {t.load_s ? <span className="mp-num mp-dim">loads in {t.load_s.toFixed(0)} s</span> : null}
      {t.error && <span className="mm-bad">{t.error}</span>}
    </span>
  );
}

export function LibraryTab({ serverId, lib, hw, onChanged }: { serverId: string; lib: ModelLibrary; hw: HardwareProfile | null; onChanged: () => void }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const bulkToast = useBulkToast();
  const [filter, setFilter] = useState('');
  const [pending, setPending] = useState<Pending>(null);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return lib.llm.filter((m) => !q || m.model.id.toLowerCase().includes(q) || m.model.label.toLowerCase().includes(q));
  }, [lib.llm, filter]);
  const sel = useSelection(shown.map((m) => m.model.id));
  const sum = librarySummary(lib);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast('ok', ok);
      onChanged();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };
  const setEnabled = async (ids: string[], enabled: boolean) => {
    setBusy('bulk');
    const res = { done: [] as string[], failed: [] as { id: string; error: string }[] };
    for (const id of ids) {
      try {
        await call('models.patch', { serverId, modelId: id, patch: { enabled } });
        res.done.push(id);
      } catch (err) {
        res.failed.push({ id, error: errorMessage(err) });
      }
    }
    setBusy(null);
    bulkToast(enabled ? 'Switched on' : 'Switched off', 'model', res);
    onChanged();
  };

  return (
    <div className="stack stack--loose" data-testid="models-library">
      <div className="mm-stats">
        <StatTile icon={Layers} tone="orchid" label="Language models" value={String(sum.count)} sub={`${sum.enabled} switched on`} />
        <StatTile icon={HardDrive} tone="ice" label="On disk" value={gb(sum.bytes)} sub={hw ? `${gb(hw.disk.free_bytes)} free` : undefined} />
        <StatTile icon={Zap} tone="mint" label="Running now" value={String(sum.running)} sub={sum.running ? 'with a replica up' : 'all asleep'} />
        <StatTile icon={Star} tone="gold" label="Default" value={<span className="mm-stat__text">{lib.default_llm ?? 'none'}</span>} />
      </div>
      <HardwareStrip hw={hw} />

      <div className="mm-toolbar">
        <Checkbox checked={sel.all} onChange={(on) => (on ? sel.set(shown.map((m) => m.model.id)) : sel.clear())} aria-label="Select every model shown" label={<span className="muted small">Select all</span>} />
        <div className="mm-search">
          <Search size={15} aria-hidden />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter models…" aria-label="Filter models" data-testid="models-filter" />
        </div>
      </div>

      <BulkBar count={sel.picked.size} noun="model" onClear={sel.clear}>
        <Button size="sm" icon={<Power size={13} />} loading={busy === 'bulk'} onClick={() => void setEnabled([...sel.picked], true)}>
          Switch on
        </Button>
        <Button size="sm" icon={<PowerOff size={13} />} loading={busy === 'bulk'} onClick={() => void setEnabled([...sel.picked], false)}>
          Switch off
        </Button>
        <Button size="sm" variant="danger" icon={<Trash2 size={13} />} onClick={() => (setDeleteFiles(false), setPending({ kind: 'remove', ids: [...sel.picked] }))} data-testid="models-bulk-remove">
          Remove
        </Button>
      </BulkBar>

      {shown.length === 0 ? (
        <EmptyState illustration={<EmptyScene name={lib.llm.length ? 'no-results' : 'download'} />} artWidth={220} title={lib.llm.length ? 'Nothing matches' : 'No language models yet'} description={lib.llm.length ? 'Clear the filter to see every model.' : 'Find one under Discover, or add a file you already have under Add.'} />
      ) : (
        <div className="mm-cards">
          {shown.map((m) => {
            const id = m.model.id;
            const running = m.replicas.filter((r) => r.state === 'ready' || r.state === 'starting');
            const enabled = m.model.enabled !== false;
            return (
              <article key={id} className={clsx('mm-card', m.is_default && 'mm-card--default', !enabled && 'mm-card--off', sel.has(id) && 'mm-card--picked')} data-testid={`models-card-${id}`}>
                <div className="mm-card__head">
                  <Checkbox checked={sel.has(id)} onChange={(on) => sel.toggle(id, on)} aria-label={`Select ${id}`} />
                  <FamilyAvatar family={m.family ?? familyOf(`${id} ${m.meta?.architecture ?? ''}`)} name={m.model.label} maker={m.maker} serverId={serverId} size={38} />
                  <div className="mm-card__titles">
                    <strong className="mp-truncate" title={m.model.label}>
                      {m.model.label}
                    </strong>
                    <span className="mono tiny muted mp-truncate">{id}</span>
                  </div>
                  {m.is_default && (
                    <Badge size="sm" tone="gold" icon={<Star size={11} />}>
                      Default
                    </Badge>
                  )}
                </div>
                <div className="mm-card__facts">
                  <span title="File size">
                    <HardDrive size={12} aria-hidden /> {m.model.type === 'external' ? 'External' : m.model.type === 'lora' ? 'LoRA adapter' : gb(m.file?.size)}
                  </span>
                  {m.model.type === 'lora' && (
                    <span title={m.model.adapters.map((a) => a.gguf).join('\n')}>
                      <Puzzle size={12} aria-hidden /> on {m.model.base} · scale {m.model.adapters.map((a) => a.scale).join(', ')}
                    </span>
                  )}
                  {m.meta?.architecture && <span>{m.meta.architecture}</span>}
                  {m.meta?.file_type && <span className="mono">{m.meta.file_type}</span>}
                  {m.model.type === 'llama-server' && (
                    <span className="mp-num">
                      {m.model.parallel} × {Math.round(m.model.ctx_per_slot / 1024)}k
                    </span>
                  )}
                  {m.model.type === 'external' && (
                    <span>
                      <Server size={12} aria-hidden /> upstream
                    </span>
                  )}
                </div>
                <div className="mm-card__fit">
                  <FitBadge fit={m.fit} />
                  {running.length > 0 && (
                    <Badge size="sm" tone="ok" dot pulse>
                      {running.length} running{running[0]?.gpu != null ? ` on GPU ${running.map((r) => r.gpu).join(', ')}` : ''}
                    </Badge>
                  )}
                  {m.adapters?.pending_restart && (
                    <Badge size="sm" tone="warn" icon={<Puzzle size={11} />}>
                      {m.model.type === 'lora' ? `Waiting for ${m.model.base} to restart` : 'Adapters changed: restart to apply'}
                    </Badge>
                  )}
                  {m.file && !m.file.exists && (
                    <Badge size="sm" tone="danger" icon={<CircleAlert size={11} />}>
                      File missing
                    </Badge>
                  )}
                </div>
                {m.fit && <FitGauge fit={m.fit} measuredMb={m.last_test?.vram_measured_mb ?? null} compact />}
                <TestLine m={m} />
                {m.template_warning && (
                  <span className="mm-warn small">
                    <Wrench size={12} aria-hidden /> {m.template_warning}
                  </span>
                )}
                <div className="mm-card__actions">
                  <Switch checked={enabled} onChange={(on) => void run(id, () => call('models.patch', { serverId, modelId: id, patch: { enabled: on } }), on ? `${id} switched on` : `${id} switched off`)} aria-label={`${id} on or off`} />
                  <span className="grow" />
                  {!m.is_default && (
                    <Tooltip content="Requests that name no model get this one">
                      <Button size="sm" icon={<Star size={13} />} loading={busy === `default:${id}`} onClick={() => void run(`default:${id}`, () => call('models.setDefault', { serverId, modelId: id }), `${id} is the default now`)} data-testid={`models-default-${id}`}>
                        Make default
                      </Button>
                    </Tooltip>
                  )}
                  {m.model.type === 'llama-server' && m.adapters?.pending_restart && (
                    <Tooltip content="Its replicas finish the requests they are answering (none are cut off), stop, and load again with every LoRA adapter registered for it">
                      <Button size="sm" icon={<RotateCcw size={13} />} loading={busy === `apply:${id}`} onClick={() => setPending({ kind: 'apply', ids: [id] })} data-testid={`models-apply-adapters-${id}`}>
                        Restart to apply
                      </Button>
                    </Tooltip>
                  )}
                  {m.model.type === 'llama-server' && (
                    <Tooltip content={`Load it on a GPU, ask a short question and a tool call, and measure memory and speed${m.estimate_mb ? ` (needs about ${gbMb(m.estimate_mb)})` : ''}`}>
                      <IconButton label={`Test ${id}`} size="sm" disabled={busy !== null} onClick={() => void run(`test:${id}`, () => call('models.test', { serverId, modelId: id, start: true }), `Testing ${id}: the result shows here when it is done`)}>
                        <FlaskConical size={14} />
                      </IconButton>
                    </Tooltip>
                  )}
                  <IconButton label={`Remove ${id}`} size="sm" onClick={() => (setDeleteFiles(false), setPending({ kind: 'remove', ids: [id] }))}>
                    <Trash2 size={14} />
                  </IconButton>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {lib.generators.length > 0 && (
        <details className="mm-gens">
          <summary>
            <Layers size={14} aria-hidden /> {lib.generators.length} generator model{lib.generators.length === 1 ? '' : 's'} (images, sound, video, 3D) · managed by the pool
          </summary>
          <div className="mm-gens__list">
            {lib.generators.map((g) => {
              const size = g.weights.reduce((n, w) => n + (w.size ?? 0), 0) || g.declared_bytes;
              return (
                <div key={g.id} className="listrow">
                  <GeneratorAvatar kind={g.kind} id={g.id} makers={g.makers} name={g.title} serverId={serverId} size={28} />
                  <Badge size="sm" outline>
                    {g.kind}
                  </Badge>
                  <span className="grow mp-truncate">{g.title}</span>
                  <span className="mp-num muted small">{gb(size)}</span>
                  <span className="mp-num muted small">{gbMb(g.vram_mb)} VRAM</span>
                  {g.loaded_on.length > 0 && (
                    <Badge size="sm" tone="ok" dot>
                      GPU {g.loaded_on.join(', ')}
                    </Badge>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      )}

      <ConfirmDialog
        open={pending?.kind === 'apply'}
        onClose={() => setPending(null)}
        title={`Restart ${pending?.ids[0] ?? ''} to load its adapters?`}
        description="Each running replica stops taking new requests, finishes the ones it is answering (none are cut off), stops, and loads again with every LoRA adapter registered for it now. New requests wait in the queue meanwhile."
        confirmLabel="Restart to apply"
        onConfirm={() => {
          const id = pending!.ids[0]!;
          setPending(null);
          void run(`apply:${id}`, () => call('models.applyAdapters', { serverId, modelId: id }), `${id} restarts with its adapters`);
        }}
      />
      <ConfirmDialog
        open={pending?.kind === 'remove'}
        onClose={() => setPending(null)}
        title={pending && pending.ids.length === 1 ? `Remove ${pending.ids[0]}?` : `Remove ${pending?.ids.length ?? 0} models?`}
        description="Apps can no longer ask for it. Running replicas stop once their requests finish."
        confirmLabel="Remove"
        danger
        onConfirm={async () => {
          const p = pending!;
          setPending(null);
          const res = await call('models.remove', { serverId, modelIds: p.ids, deleteFile: deleteFiles }).catch((err) => (fail(err), null));
          if (res) bulkToast('Removed', 'model', res);
          sel.clear();
          onChanged();
        }}
      >
        <Checkbox checked={deleteFiles} onChange={setDeleteFiles} label="Also delete the GGUF files under models/llm (frees the disk; cannot be undone)" />
      </ConfirmDialog>
    </div>
  );
}

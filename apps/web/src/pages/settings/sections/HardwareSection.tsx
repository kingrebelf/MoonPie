import { useState } from 'react';
import { Cpu, RefreshCw, ToggleRight } from 'lucide-react';
import { Badge, Button, Callout, EmptyScene, EmptyState, IconGpu, Skeleton, StatusPill, formatMb, formatRelativeTime, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, setQueryData, useQuery, type HardwareGpu, type HardwareModel, type HardwareView } from '../../../api';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, ReadOnlyNote, SetCard, useAdminOnly } from '../shared';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const MAKER: Record<HardwareGpu['vendor'], string> = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', other: 'Other' };
const BUILD: Record<string, string> = { cuda: 'CUDA', rocm: 'ROCm', vulkan: 'Vulkan', cpu: 'CPU only' };

function GpuRow({ gpu }: { gpu: HardwareGpu }) {
  const arch = gpu.compute_capability ? `compute ${gpu.compute_capability}` : gpu.gfx ?? null;
  return (
    <li className="set-hw__gpu" data-testid={`hw-gpu-${gpu.index}`}>
      <span className="set-gpu__chip" aria-hidden><IconGpu size={20} /><i>{gpu.index}</i></span>
      <div className="mp-grow">
        <strong>{gpu.name}</strong>{' '}
        <Badge tone="neutral">{MAKER[gpu.vendor]}</Badge>{' '}
        {gpu.family && <Badge tone="info">{gpu.family}</Badge>}
        <div className="set-card__desc mp-num">
          {gpu.vram_mb > 0 ? formatMb(gpu.vram_mb) : 'VRAM unknown'}{arch && <> · {arch}</>}{gpu.integrated && <> · built into the CPU, not used</>}
        </div>
        <div className="set-card__desc">{gpu.runs}</div>
      </div>
    </li>
  );
}

function ModelRow({ model, busy, adminOnly, onForce }: { model: HardwareModel; busy: boolean; adminOnly: string | false; onForce: (on: boolean) => void }) {
  const pill = model.status === 'off' ? <StatusPill size="sm" status="failed" label="Switched off" /> : model.status === 'forced' ? <StatusPill size="sm" status="loading" label="Enabled anyway" /> : <StatusPill size="sm" status="ready" label="On" />;
  return (
    <li className="set-hw__model" data-testid={`hw-model-${model.id}`}>
      <div className="mp-grow">
        <strong className="mp-mono">{model.id}</strong> <span className="set-card__desc">{model.kind} · {model.engine}</span>
        {model.reason && <div className="set-card__desc">{model.reason}</div>}
      </div>
      {pill}
      {(model.status === 'off' || model.forced) && (
        <Button size="sm" variant="ghost" loading={busy} disabled={Boolean(adminOnly)} title={adminOnly || undefined} onClick={() => onForce(!model.forced)}>
          {model.forced ? 'Follow the scan' : 'Enable anyway'}
        </Button>
      )}
    </li>
  );
}

/** Settings → Hardware: the cards found, what each runs, models switched off for them, Re-scan and Enable anyway. */
export default function HardwareSection() {
  const toast = useToast();
  const adminOnly = useAdminOnly();
  const q = useQuery('hardware', (signal) => api.hardware.get({ signal }));
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const view = q.data;

  if (q.error && !view) return <EmptyState illustration={<EmptyScene name="error" />} title="The hardware view did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />;
  if (!view) return <div className="set-stack"><Skeleton height={220} radius={20} /><Skeleton height={300} radius={20} /></div>;

  const update = (next: HardwareView) => {
    setQueryData('hardware', next);
    invalidateQueries('pool');
  };
  const rescan = async () => {
    setScanning(true);
    try {
      const next = await api.hardware.rescan();
      update(next);
      const off = next.switched_off ?? [];
      const on = next.switched_on ?? [];
      toast.ok('GPUs read again', off.length || on.length ? [on.length ? `Back on: ${on.join(', ')}` : '', off.length ? `Switched off: ${off.join(', ')}` : ''].filter(Boolean).join('. ') : `${next.gpus.length} GPU(s); nothing changed.`);
    } catch (e) {
      toast.error('The re-scan failed', said(e, 'Try again.'));
    } finally {
      setScanning(false);
    }
  };
  const force = async (id: string, on: boolean) => {
    setBusy(id);
    try {
      update(await api.hardware.force(id, on));
      toast.ok(on ? `${id} is enabled on every card` : `${id} follows the scan again`);
    } catch (e) {
      toast.error('That did not work', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const off = view.models.filter((model) => model.status !== 'on');
  const on = view.models.filter((model) => model.status === 'on');

  return (
    <div className="set-stack">
      {adminOnly && <ReadOnlyNote />}
      <SetCard
        icon={<Cpu size={18} />}
        title="GPUs in this machine"
        description={view.scanned ? <>Read {view.scanned_at ? formatRelativeTime(new Date(view.scanned_at)) : 'at install'}. Chat models use llama.cpp built for <b>{BUILD[view.llm_backend ?? ''] ?? 'an unknown backend'}</b>{view.ninfer_flavor && <>, and NInfer ({view.ninfer_flavor})</>}.</> : 'Not scanned yet: every model is offered on every card, NVIDIA only. Re-scan to read the cards.'}
        actions={<Button icon={<RefreshCw size={15} />} loading={scanning} disabled={Boolean(adminOnly)} title={adminOnly || undefined} onClick={() => void rescan()}>Re-scan</Button>}
      >
        {view.rebuild && <Callout tone="warn" title="Another llama.cpp build fits these cards">{view.rebuild}</Callout>}
        {view.errors.length > 0 && <Callout tone="info" title="Some probes did not answer">{view.errors.join(' · ')}</Callout>}
        {view.gpus.length === 0 ? <p className="set-card__desc">{view.scanned ? 'No GPU was found. Models run on the CPU, or on an external server.' : 'Press Re-scan after installing or changing cards.'}</p> : (
          <ul className="set-hw__list">{view.gpus.map((gpu) => <GpuRow key={gpu.index} gpu={gpu} />)}</ul>
        )}
        {view.tools && (
          <p className="set-card__desc">
            NVIDIA driver: {view.tools.nvidia_driver ?? 'none'} · ROCm: {view.tools.rocm ? 'yes' : 'no'} · Vulkan: {view.tools.vulkan ? 'yes' : 'no'}
          </p>
        )}
      </SetCard>
      <SetCard
        icon={<ToggleRight size={18} />}
        title="What runs on these cards"
        description="A model no card here can run is switched off, so its jobs are refused at once with the reason. It comes back by itself when a card that runs it is found (Re-scan). Enable anyway registers it on every card, for a card the rules do not know."
      >
        {off.length > 0 && <ul className="set-hw__list">{off.map((model) => <ModelRow key={model.id} model={model} busy={busy === model.id} adminOnly={adminOnly} onForce={(value) => void force(model.id, value)} />)}</ul>}
        {off.length === 0 && <p className="set-card__desc">Nothing is switched off: every model has a card it runs on.</p>}
        {on.length > 0 && <details className="set-hw__on"><summary>{on.length} model(s) on</summary><ul className="set-hw__list">{on.map((model) => <ModelRow key={model.id} model={model} busy={false} adminOnly={adminOnly} onForce={() => undefined} />)}</ul></details>}
      </SetCard>
      <ConfigGate>
        <SetCard title="Rules" description="Whether the scan may switch models off, and the models enabled anyway.">
          <SchemaFields path={['pool', 'hardware']} />
        </SetCard>
      </ConfigGate>
    </div>
  );
}

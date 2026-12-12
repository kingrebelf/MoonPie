import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import { Database, FlaskConical, GraduationCap, ImagePlus, LayoutDashboard, RefreshCw, Rocket, X } from 'lucide-react';
import type { Dataset, TrainingEstimate, TrainingInfo, TrainingMethod, TrainingMetricPoint, TrainingRun } from '@moonpie/shared';
import { Callout, IconButton } from '../components/core';
import { Tabs } from '../components/data';
import { kindMeta } from '../icons/KindBadge';
import { GlowBlobs } from '../visual/decor';
import { SectionHeader } from '../visual/SectionHeader';
import { ImportAdapterDialog, MixAdaptersDialog } from './Adapters';
import { DatasetsScreen } from './Datasets';
import { DatasetLibrary, type LibraryInitial, type LibraryMode } from './library/LibraryScreen';
import { isBusyDataset, isImageDataset, methodForFormat } from './library/lib';
import { useRunPoints } from './hooks';
import { draftFromRequest, isActiveRun, newDraft, withMethod, type DatasetRowsPage, type TrainingDraft, type TrainingHost, type WizardStep } from './model';
import { Overview } from './Overview';
import { VoiceModels } from './VoiceModels';
import { MediaTraining } from './MediaTraining';
import { RunDetail } from './RunDetail';
import { RunsList } from './RunsList';
import { CoursesPanel } from './Teach';
import { NewRunWizard } from './Wizard';
import './training.css';

export type TrainingTab = 'overview' | 'datasets' | 'new' | 'runs' | 'media';

export interface TrainingView {
  tab: TrainingTab;
  /** The open run (tab "runs"). */
  run?: string | null;
  /** The open dataset (tab "datasets"). */
  dataset?: string | null;
  /** The Dataset Library's section (tab "datasets", hosts with `library`). */
  library?: LibraryMode | null;
}

export interface TrainingStudioProps {
  host: TrainingHost;
  /** Open a model that an export registered in the LLM library, in the host's chat. */
  onOpenChat?: (modelId: string) => void;
  /** Where to start (e.g. from the URL). */
  initialView?: TrainingView;
  /** Called when the tab, run or dataset changes (e.g. to keep the URL in step). */
  onViewChange?: (view: TrainingView) => void;
  /** localStorage key for the wizard's draft; omit to keep nothing. */
  storageKey?: string;
  /** Show the studio's own header (hosts with their own page title pass false). */
  header?: boolean;
  className?: string;
  /** First paint without waiting for the host (tests, server rendering). */
  initial?: {
    info?: TrainingInfo;
    datasets?: Dataset[];
    runs?: TrainingRun[];
    points?: Record<string, TrainingMetricPoint[]>;
    rows?: DatasetRowsPage;
    logs?: string[];
    estimate?: TrainingEstimate;
    draft?: TrainingDraft;
    step?: WizardStep;
    /** The Dataset Library's first paint (curated list, downloads, a page of images...). */
    library?: LibraryInitial;
  };
  /** Don't call the host (tests). */
  offline?: boolean;
}

function readDraft(key?: string): TrainingDraft | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as TrainingDraft) : null;
  } catch {
    return null;
  }
}
function writeDraft(key: string | undefined, d: TrainingDraft): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(d));
  } catch {
    /* storage is off */
  }
}

const TAB_ICON = { overview: LayoutDashboard, datasets: Database, new: Rocket, runs: FlaskConical, media: ImagePlus } as const;

/**
 * The Training studio (`@moonpie/ui/training`): fine-tune, align, distil and pre-train language models on the
 * server's GPUs. Host-agnostic: the web app passes `/v1/training/*` with its session, the desktop app its main
 * process. Tabs: Overview, Datasets, New run, Runs (and one run's page).
 */
export function TrainingStudio(props: TrainingStudioProps) {
  const { onOpenChat, onViewChange, storageKey, initial, offline } = props;
  const host = offline ? null : props.host;
  const [view, setViewState] = useState<TrainingView>(props.initialView ?? { tab: 'overview' });
  const [info, setInfo] = useState<TrainingInfo | null>(initial?.info ?? null);
  const [datasets, setDatasets] = useState<Dataset[]>(initial?.datasets ?? []);
  const [runs, setRuns] = useState<TrainingRun[]>(initial?.runs ?? []);
  const [errors, setErrors] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraftState] = useState<TrainingDraft>(() => initial?.draft ?? readDraft(storageKey ? `${storageKey}.draft` : undefined) ?? newDraft('sft', initial?.info));
  const [step, setStep] = useState<WizardStep>(initial?.step ?? 'method');
  const [refreshing, setRefreshing] = useState(false);
  const [adapterDialog, setAdapterDialog] = useState<{ kind: 'import' | 'mix'; first?: string } | null>(null);
  const kick = useRef<() => void>(() => {});

  const setView = useCallback((v: TrainingView) => {
    setViewState(v);
    onViewChange?.(v);
  }, [onViewChange]);
  const setDraft = useCallback((fn: (d: TrainingDraft) => TrainingDraft) => {
    setDraftState((d) => {
      const n = fn(d);
      writeDraft(storageKey ? `${storageKey}.draft` : undefined, n);
      return n;
    });
  }, [storageKey]);
  const onError = useCallback((m: string) => setErrors((e) => [...e.filter((x) => x !== m), m].slice(-3)), []);

  // Info, datasets and runs: brisk while something is happening, slow otherwise.
  const busyRef = useRef(false);
  busyRef.current = runs.some(isActiveRun) || datasets.some(isBusyDataset);
  useEffect(() => {
    if (!host) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let n = 0;
    const load = async () => {
      const wantInfo = n % 6 === 0;
      n++;
      const [i, d, r] = await Promise.allSettled([wantInfo ? host.info() : Promise.resolve(null), host.datasets.list(), host.runs.list()]);
      if (!live) return;
      if (i.status === 'fulfilled' && i.value) setInfo(i.value);
      if (d.status === 'fulfilled') setDatasets(d.value);
      if (r.status === 'fulfilled') setRuns(r.value);
      const failed = [i, d, r].find((x) => x.status === 'rejected') as PromiseRejectedResult | undefined;
      setLoadError(failed ? (failed.reason instanceof Error ? failed.reason.message : String(failed.reason)) : null);
      setRefreshing(false);
    };
    const loop = () => {
      void load().finally(() => {
        if (live) timer = setTimeout(loop, busyRef.current ? 4000 : 30_000);
      });
    };
    kick.current = () => {
      if (timer) clearTimeout(timer);
      loop();
    };
    loop();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [host]);

  const current = view.tab === 'runs' && view.run ? (runs.find((r) => r.id === view.run) ?? null) : null;
  const pointRuns = useMemo(() => {
    const list = runs.filter((r) => isActiveRun(r) || r.id === view.run);
    for (const r of [...runs].sort((a, b) => b.created_at - a.created_at).slice(0, 12)) if (!list.includes(r)) list.push(r);
    return list;
  }, [runs, view.run]);
  const points = useRunPoints(host, pointRuns, initial?.points);

  const upsertRun = (r: TrainingRun) => setRuns((list) => (list.some((x) => x.id === r.id) ? list.map((x) => (x.id === r.id ? r : x)) : [r, ...list]));
  const upsertDataset = (d?: Dataset) => {
    if (d) setDatasets((list) => (list.some((x) => x.id === d.id) ? list.map((x) => (x.id === d.id ? d : x)) : [d, ...list]));
    kick.current();
  };
  /** The library upserts what the host answered; only a removal (no dataset) or a new one reloads the list. */
  const upsertLibrary = useCallback((d?: Dataset) => {
    if (!d) return kick.current();
    let fresh = false;
    setDatasets((list) => {
      if (list.some((x) => x.id === d.id)) return list.map((x) => (x.id === d.id ? d : x));
      fresh = true;
      return [d, ...list];
    });
    if (fresh) kick.current();
  }, []);
  const runnable = useMemo(() => datasets.filter((d) => !isImageDataset(d)), [datasets]);
  const useInRun = (ds: Dataset) => {
    setDraft((d) => ({ ...withMethod({ ...d, datasets: [] }, methodForFormat(d.method, ds.format), runnable), datasets: [ds.id], eval_dataset: d.eval_dataset === ds.id ? null : d.eval_dataset }));
    setStep('data');
    setView({ tab: 'new' });
  };
  const start = (method: TrainingMethod) => {
    setDraft((d) => withMethod({ ...d, datasets: [] }, method, datasets));
    setStep('base');
    setView({ tab: 'new' });
  };

  const tabs = [
    { id: 'overview' as const, label: 'Overview' },
    { id: 'datasets' as const, label: 'Datasets', count: datasets.length },
    { id: 'new' as const, label: 'New run' },
    { id: 'runs' as const, label: 'Runs', count: runs.length },
    ...(props.host?.imageLoras || props.host?.voices ? [{ id: 'media' as const, label: 'Voices & images' }] : []),
  ].map((t) => {
    const Icon = TAB_ICON[t.id];
    return { ...t, icon: <Icon size={15} aria-hidden /> };
  });

  const style = { '--tr-kind': kindMeta.train.color, '--tr-from': kindMeta.train.from, '--tr-to': kindMeta.train.to } as CSSProperties;
  const active = runs.filter(isActiveRun).length;
  return (
    <div className={clsx('tr', props.className)} style={style} data-testid="training-studio">
      {props.header !== false && (
        <div className="tr-hero mp-decor-host">
          <GlowBlobs tone="var(--tr-kind)" tone2="violet" intensity={0.45} />
          <SectionHeader
            as="h2"
            size="lg"
            icon={GraduationCap}
            tone={kindMeta.train.color}
            title="Training studio"
            subtitle={
              info
                ? `${info.gpus.filter((g) => !g.busy).length} of ${info.gpus.length} GPUs free · ${active ? `${active} run${active === 1 ? '' : 's'} training` : 'nothing training'} · ${datasets.length} dataset${datasets.length === 1 ? '' : 's'}`
                : 'Teach a model your data: fine-tune, align, distil or build one from scratch.'
            }
            actions={
              <IconButton label="Refresh" size="sm" onClick={() => { setRefreshing(true); kick.current(); }} loading={refreshing}>
                <RefreshCw size={15} />
              </IconButton>
            }
          />
        </div>
      )}

      {loadError && <Callout tone="danger" title="Could not reach the training service">{loadError}</Callout>}
      {errors.map((e) => (
        <Callout key={e} tone="danger" action={<IconButton label="Dismiss" size="sm" onClick={() => setErrors((list) => list.filter((x) => x !== e))}><X size={14} /></IconButton>}>
          {e}
        </Callout>
      ))}

      <Tabs<TrainingTab> id="tr-tabs" aria-label="Training studio" className="tr-tabs" tabs={tabs} value={view.tab} onChange={(t) => setView({ tab: t })} />

      <div className="tr-panel" role="tabpanel" id={`tr-tabs-panel-${view.tab}`} aria-labelledby={`tr-tabs-tab-${view.tab}`}>
        {view.tab === 'overview' && (
          <>
            <Overview info={info} runs={runs} datasets={datasets} points={points} onStart={start} onOpenRun={(id) => setView({ tab: 'runs', run: id })} onGo={(t) => setView({ tab: t })} />
            {host?.voices && <VoiceModels voices={host.voices} />}
          </>
        )}
        {view.tab === 'media' && <MediaTraining host={host} datasets={datasets} onGoDatasets={() => setView({ tab: 'datasets' })} />}
        {view.tab === 'datasets' && props.host?.library && (
          <DatasetLibrary
            host={host}
            lib={host?.library ?? null}
            info={info}
            datasets={datasets}
            selected={view.dataset ?? null}
            onSelect={(id) => setView({ tab: 'datasets', dataset: id, library: view.library ?? null })}
            onChanged={upsertLibrary}
            onError={onError}
            mode={view.library ?? 'library'}
            onMode={(m) => setView({ tab: 'datasets', library: m })}
            onUseInRun={useInRun}
            initial={initial?.rows ? { rows: initial.rows, ...initial.library } : initial?.library}
          />
        )}
        {view.tab === 'datasets' && !props.host?.library && (
          <DatasetsScreen host={host} info={info} datasets={datasets} selected={view.dataset ?? null} onSelect={(id) => setView({ tab: 'datasets', dataset: id })} onChanged={upsertDataset} onError={onError} initialRows={initial?.rows ?? null} />
        )}
        {view.tab === 'new' && (
          <NewRunWizard
            host={host}
            info={info}
            datasets={runnable}
            runs={runs}
            draft={draft}
            setDraft={setDraft}
            step={step}
            setStep={setStep}
            onError={onError}
            onGoDatasets={() => setView({ tab: 'datasets' })}
            initialEstimate={initial?.estimate ?? null}
            onCourseCreated={() => {
              setDraft(() => ({ ...newDraft(draft.method, info), method: draft.method, teach: draft.teach }));
              setStep('method');
              setView({ tab: 'runs' });
              kick.current();
            }}
            onCreated={(r) => {
              upsertRun(r);
              setDraft(() => ({ ...newDraft(draft.method, info), method: draft.method }));
              setStep('method');
              setView({ tab: 'runs', run: r.id });
              kick.current();
            }}
          />
        )}
        {view.tab === 'runs' && !view.run && host?.courses && (
          <CoursesPanel
            host={host}
            onOpenRun={(id) => setView({ tab: 'runs', run: id })}
            onError={onError}
            onNew={() => {
              setDraft((d) => withMethod(d, 'distill', datasets));
              setStep('base');
              setView({ tab: 'new' });
            }}
          />
        )}
        {view.tab === 'runs' && !view.run && (
          <RunsList
            runs={runs}
            points={points}
            onOpen={(id) => setView({ tab: 'runs', run: id })}
            onNew={() => setView({ tab: 'new' })}
            {...(props.host?.adapters ? { onImport: () => setAdapterDialog({ kind: 'import' }), onMix: () => setAdapterDialog({ kind: 'mix' }) } : {})}
          />
        )}
        {view.tab === 'runs' && view.run && (current ? (
          <RunDetail
            host={host}
            info={info}
            run={current}
            points={points[current.id] ?? []}
            onBack={() => setView({ tab: 'runs' })}
            onChanged={(r) => { upsertRun(r); kick.current(); if (r.id !== current.id) setView({ tab: 'runs', run: r.id }); }}
            onError={onError}
            onRunAgain={(r) => { setDraft(() => draftFromRequest(r.request)); setStep('review'); setView({ tab: 'new' }); }}
            onOpenChat={onOpenChat}
            initialLogs={initial?.logs}
            onTrainOn={(r) => { setDraft((d) => ({ ...withMethod({ ...d, datasets: [] }, 'sft', datasets), base: { kind: 'run', run: r.id } })); setStep('method'); setView({ tab: 'new' }); }}
            {...(props.host?.adapters ? { onMix: (r: TrainingRun) => setAdapterDialog({ kind: 'mix', first: r.id }) } : {})}
          />
        ) : (
          <p className="tr-muted">{runs.length ? 'That run was not found.' : 'Loading…'}</p>
        ))}
      </div>

      {host?.adapters && (
        <>
          <ImportAdapterDialog
            open={adapterDialog?.kind === 'import'}
            host={host}
            onClose={() => setAdapterDialog(null)}
            onDone={(r) => { setAdapterDialog(null); upsertRun(r); setView({ tab: 'runs', run: r.id }); kick.current(); }}
            onError={onError}
          />
          <MixAdaptersDialog
            open={adapterDialog?.kind === 'mix'}
            host={host}
            runs={runs}
            first={adapterDialog?.first ?? null}
            onClose={() => setAdapterDialog(null)}
            onDone={(r) => { setAdapterDialog(null); upsertRun(r); setView({ tab: 'runs', run: r.id }); kick.current(); }}
            onError={onError}
          />
        </>
      )}
    </div>
  );
}

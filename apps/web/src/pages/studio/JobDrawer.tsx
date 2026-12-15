import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { Ban, Braces, Check, Clock3, Cpu, Dices, Download, FileDown, Files, Languages, Music2, PencilLine, RotateCcw, ScrollText, SlidersHorizontal, Star, Terminal, Trash2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  Badge, Button, Callout, DescriptionList, Drawer, EmptyState, IconGpu, JobStateTag, KindIcon, Meter, NotFoundCrater, Skeleton, formatBytes, formatClock, formatDateTime,
  formatDuration, formatInt, formatRelativeTime, formatSeconds, kindMeta, useToast,
} from '@moonpie/ui';
import { CodeBlock } from '@moonpie/ui/markdown';
import { api, useQuery } from '../../api';
import type { GalleryActions } from './Gallery';
import { JobCallbackSection } from './JobCallback';
import { HowMadeButton } from '../workflows/recipes/HowMade';
import { JobPreview } from './media';
import { TrimPanel, canTrim } from './TrimPanel';
import { ClipSequence } from './videoExtend';
import { SendToButton } from './sendTo';
import { TranslationSection, canTranslate } from './translate';
import { WorkflowDrawer } from '../workflows/media-dialogs';
import { SongPlayer } from './SongPlayer';
import { CoverArt, CoverStudio } from './song-cover';
import { JobLogExcerpt } from '../logs/JobLogExcerpt';
import { activityOf, bytesOf, copyText, curlOf, durationOf, filesOf, isActive, ms, num, paramLabel, paramValue, promptOf, requestOf, shownParams, sizeOf, titleOf } from './util';
import type { Job } from './util';
import { musicLicence } from './music-licence';

export interface JobDrawerProps {
  id: string | null;
  /** The job if a list already has it; otherwise it is fetched by id. */
  known: Job | undefined;
  /** Mount of the API for the curl example (`/api/studio` on a studio listener). */
  apiPrefix?: string;
  onClose: () => void;
  actions: GalleryActions & { cancel(job: Job): void; load(job: Job): void; join?(ids: string[], trim: boolean): Promise<unknown>; open?(id: string): void };
}

interface Step {
  id: string;
  label: string;
  /** Epoch seconds. */
  at: number | null;
  status: 'done' | 'now' | 'todo' | 'bad' | 'skip';
  note?: string;
}


/** A section label of the drawer with its icon. */
function Eyebrow({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return <h5 className="mp-eyebrow st-dr__eb"><Icon size={12} aria-hidden />{children}</h5>;
}

function timeline(job: Job): Step[] {
  const s = job.state;
  const started = job.started_at !== null;
  const end: Step =
    s === 'failed' ? { id: 'end', label: 'Failed', at: job.finished_at, status: 'bad' }
    : s === 'cancelled' ? { id: 'end', label: 'Cancelled', at: job.finished_at, status: 'bad' }
    : { id: 'end', label: 'Finished', at: job.finished_at, status: s === 'succeeded' ? 'done' : 'todo' };
  return [
    { id: 'queued', label: 'Queued', at: job.created_at, status: s === 'queued' ? 'now' : 'done', ...(s === 'queued' && job.queue_position ? { note: `Position ${job.queue_position}` } : {}) },
    { id: 'loading', label: 'Model ready', at: null, status: s === 'loading' ? 'now' : s === 'queued' ? 'todo' : started ? 'done' : 'skip', ...(s === 'loading' ? { note: activityOf(job) } : {}) },
    { id: 'running', label: 'Running', at: job.started_at, status: s === 'running' ? 'now' : started ? 'done' : s === 'queued' || s === 'loading' ? 'todo' : 'skip', ...(s === 'running' ? { note: activityOf(job) } : {}) },
    end,
  ];
}

function Timeline({ job }: { job: Job }) {
  const steps = timeline(job);
  return (
    <ol className="st-tl">
      {steps.map((st, i) => (
        <motion.li key={st.id} className={`st-tl__step is-${st.status}`} initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.05 * i + 0.1 }}>
          <span className="st-tl__dot" aria-hidden>{st.status === 'done' ? <Check size={11} strokeWidth={3} /> : st.status === 'bad' ? <Ban size={11} /> : null}</span>
          <span className="st-tl__label">{st.label}</span>
          <span className="st-tl__note">{st.note ?? (st.status === 'skip' ? 'Skipped' : '')}</span>
          <time className="st-tl__time mp-num">{st.at && st.status !== 'todo' ? formatClock(ms(st.at), { seconds: true }) : ''}</time>
        </motion.li>
      ))}
    </ol>
  );
}

function DrawerBody({ job, apiPrefix, actions, onClose }: { job: Job; apiPrefix: string; actions: JobDrawerProps['actions']; onClose: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const active = isActive(job);
  // Keep the running clocks moving between polls.
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [active]);
  const meta = kindMeta[job.kind];
  const files = filesOf(job);
  const { body, uploads } = requestOf(job);
  const prompt = promptOf(job);
  const title = titleOf(job);
  const size = sizeOf(job);
  const duration = job.state === 'succeeded' ? durationOf(job) : null;
  const faces = num(job.metadata['faces']);
  const vertices = num(job.metadata['vertices']);
  const sampleRate = num(job.metadata['sample_rate']);
  const starred = job.favorite;
  // Any finished job can be starred (the unified job object carries `favorite` for every kind).
  const canStar = job.state === 'succeeded';
  const canRerun = job.kind !== 'voice' && job.kind !== 'avatar' && job.op !== 'join';

  const nowS = Date.now() / 1000;
  const wait = job.started_at !== null ? job.started_at - job.created_at : active ? nowS - job.created_at : null;
  const ran = job.started_at !== null ? (job.finished_at ?? nowS) - job.started_at : null;
  const params = shownParams(job);

  const copy = async (what: string, text: string) => {
    const ok = await copyText(text);
    toast.toast(ok ? { title: `${what} copied`, tone: 'ok' } : { title: 'Could not copy', description: 'Your browser blocked the clipboard.', tone: 'danger' });
  };
  const dl = async (id: string, fn: () => void | Promise<unknown>) => {
    setBusy(id);
    try { await fn(); } finally { setBusy(null); }
  };

  return (
    <div className="st-dr" style={{ ['--st-kind' as string]: meta.color }}>
      <div className="st-dr__preview">
        {job.kind === 'music' && job.state === 'succeeded' ? <><DrawerCover job={job} canWrite={actions.canWrite} /><SongPlayer job={job} lyrics="" startSynced /></> : <JobPreview job={job} />}
      </div>

      <div className="st-dr__title">
        <KindIcon kind={job.kind} size="lg" variant="solid" />
        <div style={{ minWidth: 0 }} className="mp-grow">
          <h4 className="mp-truncate">{title}</h4>
          <code className="st-dr__id">{job.id}</code>
        </div>
        {canStar && (actions.canWrite || starred) && (
          <button type="button" className={`st-star${starred ? ' is-on' : ''}`} aria-pressed={starred} disabled={!actions.canWrite} aria-label={starred ? 'Remove from favourites' : 'Add to favourites'} title={starred ? 'Remove from favourites' : 'Add to favourites'} onClick={() => actions.favorite(job, !starred)}>
            <Star size={17} fill={starred ? 'currentColor' : 'none'} aria-hidden />
          </button>
        )}
        <JobStateTag state={job.state} />
      </div>

      {active && (
        <div className="st-dr__progress" aria-live="polite">
          <div className="st-dr__progress-row">
            <span>{activityOf(job)}</span>
            <b className="mp-num">{job.state === 'running' ? `${Math.round(job.progress * 100)}%` : ''}</b>
          </div>
          <div className="st-dr__bar">
            <Meter size="lg" {...(job.state === 'running' ? { value: job.progress } : {})} color={job.state === 'running' ? meta.color : 'var(--mp-gold)'} label="Progress" />
            {job.state === 'running' && <span className="st-shimmer" aria-hidden />}
          </div>
          {job.state === 'queued' && job.queue_position !== null && <small className="mp-dim">Position {job.queue_position} in the queue of {job.model}.</small>}
        </div>
      )}

      {job.state === 'failed' && (
        <Callout tone="danger" title={job.error?.code ? `Failed: ${job.error.code.replace(/_/g, ' ')}` : 'Failed'} action={actions.canWrite && canRerun ? <Button size="sm" icon={<RotateCcw size={13} />} onClick={() => actions.retry(job)}>Retry</Button> : undefined}>
          {job.error?.message ?? 'The job stopped with an error.'}
        </Callout>
      )}
      {job.state === 'failed' && <JobLogExcerpt jobId={job.id} />}

      {job.kind === 'music' && (
        <Callout tone={musicLicence(job.params).tone} title={musicLicence(job.params).title}>
          {musicLicence(job.params).text}
        </Callout>
      )}

      <TranslationSection job={job} onOpen={actions.open} />
      <WorkflowDrawer job={job} canWrite={actions.canWrite} onOpen={actions.open} />
      {canTrim(job, actions.canWrite) && <TrimPanel key={job.id} job={job} onSaved={(clip) => actions.details(clip)} />}
      {job.kind === 'music' && job.state === 'succeeded' && actions.canWrite && actions.mix && (
        <Button size="sm" variant="outline" icon={<SlidersHorizontal size={13} />} onClick={() => actions.mix?.(job)} data-testid="drawer-mix">Mix stems</Button>
      )}

      {job.kind === 'music' ? (
        <>
          {typeof job.params['prompt'] === 'string' && job.params['prompt'] && (
            <section className="st-dr__sec">
              <Eyebrow icon={Music2}>Style</Eyebrow>
              <p className="st-dr__prompt">{job.params['prompt']}</p>
            </section>
          )}
          {job.params['instrumental'] !== true && typeof job.params['lyrics'] === 'string' && job.params['lyrics'] && (
            <section className="st-dr__sec">
              <Eyebrow icon={ScrollText}>Lyrics</Eyebrow>
              <pre className="st-song__text">{job.params['lyrics']}</pre>
            </section>
          )}
        </>
      ) : prompt && (
        <section className="st-dr__sec">
          <Eyebrow icon={PencilLine}>{job.kind === 'voice' ? 'Text' : 'Prompt'}</Eyebrow>
          <p className="st-dr__prompt">{prompt}</p>
        </section>
      )}

      {job.kind === 'video' && <ClipSequence job={job} canWrite={actions.canWrite} {...(actions.extend ? { onExtend: actions.extend } : {})} {...(actions.join ? { onJoin: actions.join } : {})} {...(actions.open ? { onOpen: actions.open } : {})} />}

      <section className="st-dr__sec">
        <Eyebrow icon={Clock3}>Timeline</Eyebrow>
        <Timeline job={job} />
        <div className="st-dr__times">
          <div><span>Queue wait</span><b className="mp-num">{wait !== null ? formatDuration(Math.max(0, wait * 1000)) : '—'}</b></div>
          <div><span>Run time</span><b className="mp-num">{ran !== null ? formatDuration(Math.max(0, ran * 1000)) : '—'}</b></div>
          <div><span>Created</span><b>{formatRelativeTime(ms(job.created_at))}</b></div>
        </div>
      </section>

      <JobCallbackSection job={job} canWrite={actions.canWrite} />

      <section className="st-dr__sec">
        <Eyebrow icon={Cpu}>{job.started_at ? 'Ran on' : 'Model'}</Eyebrow>
        <div className="st-dr__ran">
          <span className="st-dr__gpu" aria-hidden><IconGpu size={22} /></span>
          <div className="mp-grow" style={{ minWidth: 0 }}>
            <b className="mp-truncate">{job.gpu !== null ? `GPU ${job.gpu}` : active ? 'No GPU yet' : 'GPU not recorded'}</b>
            <small>
              <code>{job.model}</code> · {job.op}
              {job.replica ? ` · ${job.replica}` : ''}
              {job.attempts > 1 ? ` · ${job.attempts} attempts` : ''}
            </small>
          </div>
          <Badge size="sm" tone="neutral">{job.class}</Badge>
        </div>
      </section>

      <section className="st-dr__sec">
        <Eyebrow icon={SlidersHorizontal}>Parameters</Eyebrow>
        <DescriptionList
          className="st-dl"
          items={[
            ...params.map(([k, v]) => [paramLabel(k), <span className="mp-num" key={k}>{paramValue(v)}</span>] as const),
            ...(job.state === 'succeeded' && size && (job.kind === 'image' || job.kind === 'cutout') ? [['Output size', <span className="mp-num" key="os">{size.width} × {size.height}</span>] as const] : []),
            ...(duration ? [['Length', <span className="mp-num" key="len">{formatSeconds(duration)}{sampleRate ? ` at ${formatInt(sampleRate)} Hz` : ''}</span>] as const] : []),
            ...(faces !== null ? [['Mesh', <span className="mp-num" key="mesh">{vertices !== null ? `${formatInt(vertices)} vertices · ` : ''}{formatInt(faces)} faces</span>] as const] : []),
            ...(job.parent_id ? [['Made from', <code key="parent">{job.parent_id}</code>] as const] : []),
            ['API key', job.key_id ? <code key="key">{job.key_id}</code> : 'A signed-in session'],
            ['Created', formatDateTime(ms(job.created_at))],
            ...(job.finished_at ? [['Finished', formatDateTime(ms(job.finished_at))] as const] : []),
          ]}
        />
      </section>

      {files.length > 0 && (
        <section className="st-dr__sec">
          <Eyebrow icon={Files}>Files</Eyebrow>
          <ul className="st-files">
            {files.map((f, i) => (
              <li key={f.id}>
                <span className="st-files__icon" aria-hidden><FileDown size={16} /></span>
                <div className="mp-grow" style={{ minWidth: 0 }}>
                  <b>{f.label}</b>
                  <small className="mp-truncate">{f.hint}{i === 0 && job.kind !== '3d' && job.files[0] ? ` · ${formatBytes(job.kind === 'video' ? job.files[0].bytes : bytesOf(job))}` : ''}</small>
                </div>
                <Button size="sm" variant="outline" icon={<Download size={13} />} loading={busy === f.id} onClick={() => void dl(f.id, () => actions.download(job, f))}>Download</Button>
              </li>
            ))}
          </ul>
          {job.metadata['mock'] === true && <p className="st-dr__mock">Stand-in files from the mock server. A real server returns the model's output here.</p>}
        </section>
      )}

      {job.kind !== 'avatar' && (
        <section className="st-dr__sec">
          <Eyebrow icon={Terminal}>Same request from code</Eyebrow>
          <CodeBlock code={curlOf(job, apiPrefix)} language="bash" maxHeight={220} />
          {uploads && <p className="st-dr__mock">The server keeps the settings, not the request: put your own base64 (or a data URL) for {uploads} where the placeholder is.</p>}
          <div className="st-dr__copy">
            <Button size="sm" variant="outline" icon={<Braces size={14} />} onClick={() => void copy('Parameters', JSON.stringify(body, null, 2))}>Copy params as JSON</Button>
            <Button size="sm" variant="outline" icon={<Terminal size={14} />} onClick={() => void copy('curl command', curlOf(job, apiPrefix))}>Copy curl</Button>
          </div>
        </section>
      )}

      {actions.canWrite && (
        <footer className="st-dr__acts">
          {active ? (
            <Button variant="outline" icon={<Ban size={15} />} onClick={() => actions.cancel(job)}>Cancel job</Button>
          ) : (
            <>
              {canRerun && <Button variant="primary" icon={<RotateCcw size={15} />} title="Same settings and inputs: nothing to upload" onClick={() => actions.retry(job)}>Run again</Button>}
              {canRerun && actions.again && job.kind !== 'cutout' && job.model !== 'image-upscale' && <Button variant="outline" icon={<Dices size={15} />} title="Same inputs, a different seed" onClick={() => actions.again?.(job, { seed: 'random' })}>New seed</Button>}
              {actions.sendTo && actions.reachable && <SendToButton job={job} reachable={actions.reachable} send={actions.sendTo} size={15} />}
              {canRerun && job.kind !== 'cutout' && job.model !== 'image-upscale' && <Button variant="outline" icon={<PencilLine size={15} />} onClick={() => { actions.load(job); onClose(); }}>Edit in form</Button>}
              {actions.translate && canTranslate(job) && <Button variant="outline" icon={<Languages size={15} />} onClick={() => actions.translate?.(job)} data-testid="drawer-translate">Translate…</Button>}
              <Button variant="outline" onClick={() => actions.rename(job)}>Rename</Button>
              {/* The chain behind this result, and Save as recipe (the main API only: not on a studio listener). */}
              {apiPrefix === '' && job.state === 'succeeded' && <HowMadeButton jobId={job.id} />}
            </>
          )}
          <span className="mp-grow" />
          <Button variant="ghost" className="st-danger" icon={<Trash2 size={15} />} disabled={active} title={active ? 'Cancel the job first; a job that is still running cannot be deleted.' : undefined} onClick={() => actions.remove(job)}>Delete</Button>
        </footer>
      )}
    </div>
  );
}

/** The one job drawer shared by every studio tab. Deep-linkable with `?job=<id>`. */
export function JobDrawer({ id, known, apiPrefix = '', onClose, actions }: JobDrawerProps) {
  // Poll by id only when no list is already keeping this job fresh.
  const q = useQuery(['studio-job', id ?? 'none'], (signal) => api.jobs.get(id ?? '', { signal }), { enabled: !!id && !known, refreshMs: 2000 });
  const job = known ?? (id && q.data?.id === id ? q.data : undefined);
  // Keep the last job on screen while the drawer slides out.
  const [shown, setShown] = useState<Job | undefined>(job);
  useEffect(() => { if (job) setShown(job); }, [job]);
  const view = job ?? (id ? undefined : shown);

  return (
    <Drawer open={!!id} onClose={onClose} width={560} className="st-drawer" title={view ? <span className="st-dr__heading">{kindMeta[view.kind].label} job</span> : 'Job'}>
      {view ? (
        <DrawerBody job={view} apiPrefix={apiPrefix} actions={actions} onClose={onClose} />
      ) : q.error ? (
        <EmptyState illustration={<NotFoundCrater />} artWidth={220} title="That job is gone" description="It may have been deleted, or the link is from another server." action={<Button onClick={onClose}>Close</Button>} />
      ) : (
        <div className="mp-col" style={{ gap: 14 }}>
          <Skeleton height={220} radius={16} />
          <Skeleton height={44} radius={12} />
          <Skeleton height={120} radius={12} />
          <Skeleton height={160} radius={12} />
        </div>
      )}
    </Drawer>
  );
}

/** The song's cover above its player; a click opens the cover studio. */
function DrawerCover({ job, canWrite }: { job: Job; canWrite: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="st-dr__cover">
      <CoverArt job={job} size={220} onOpen={() => setOpen(true)} />
      {open && <CoverStudio job={job} open={open} onClose={() => setOpen(false)} canWrite={canWrite} />}
    </div>
  );
}

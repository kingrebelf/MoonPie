/**
 * The gallery's dialogs: Rename, Details (what made a job and what can be done with it), "Sing in a library
 * voice" for a finished song, and the confirmation of a bulk delete with a strip of what goes. Calls go through
 * main (main/studio.ts, main/studio-gallery.ts).
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, AudioLines, Copy, Info, Languages, MicVocal, PencilLine, RotateCcw, Sparkles, Trash2, SlidersHorizontal } from 'lucide-react';
import { Badge, Button, Callout, Dialog, IconTile, Input, KindIcon, Select, Skeleton, Slider, copyText } from '@moonpie/ui';
import { formatRelativeTime } from '@moonpie/ui/format';
import type { JobView } from '../../../shared/media';
import { detailRows, rerunRequest } from '../../../shared/gallery';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { JobThumb } from './JobThumb';
import { titleOf } from './parts';
import { canTranslate } from './translate';

const KIND_LABEL: Record<string, string> = { image: 'Image', cutout: 'Cutout', '3d': '3D model', sound: 'Sound', music: 'Song', video: 'Video', voice: 'Speech', avatar: 'Avatar' };

/* -------------------------------------------------------------- rename */

export function RenameDialog({ job, onClose, onRenamed }: { job: JobView | null; onClose: () => void; onRenamed: (j: JobView) => void }) {
  const toast = useApp((s) => s.toast);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setName(job ? (job.name ?? titleOf(job)).slice(0, 80) : ''), [job?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (!job) return;
    setBusy(true);
    try {
      const j = await call('studio.rename', { jobId: job.id, name: name.trim() });
      onRenamed(j);
      onClose();
    } catch (e) {
      toast('danger', 'Could not rename it', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!job}
      onClose={onClose}
      title={
        <span className="sd-dlg-title">
          <IconTile icon={PencilLine} tone="violet" size="sm" /> Rename
        </span>
      }
      description="The name shows on the tile and becomes the file name when you download it. Leave it empty to use the prompt again."
      width={460}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<PencilLine size={14} />} loading={busy} onClick={() => void save()} data-testid="studio-rename-save">
            Save name
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="A short name" aria-label="Name" prefix={<PencilLine size={13} />} autoFocus data-testid="studio-rename-input" />
        <p className="sd-hint sd-hint--after">{name.length}/80 characters</p>
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------- details */

export interface DetailsActions {
  rename: (j: JobView) => void;
  rerun: (j: JobView) => void;
  load: (j: JobView) => void;
  remove: (j: JobView) => void;
  /** "Translate…" (translate.tsx): absent where the host has no translate dialog. */
  translate?: (j: JobView) => void;
  /** Open the stem mixer of a finished song. */
  mix?: (j: JobView) => void;
}

export function DetailsDialog({ job, onClose, actions }: { job: JobView | null; onClose: () => void; actions: DetailsActions }) {
  const toast = useApp((s) => s.toast);
  if (!job) return <Dialog open={false} onClose={onClose} />;
  const rows = detailRows(job);
  const prompt = typeof job.params?.prompt === 'string' ? job.params.prompt : typeof job.params?.input === 'string' ? job.params.input : '';
  const lyrics = typeof job.params?.lyrics === 'string' && job.params.instrumental !== true ? job.params.lyrics : '';
  const rerun = rerunRequest(job);
  const copyId = () => {
    void copyText(job.id).then((ok) => (ok ? toast('ok', 'Copied the id', job.id) : toast('danger', 'Could not copy', job.id)));
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={
        <span className="sd-dlg-title">
          <KindIcon kind={job.kind} size="sm" /> {titleOf(job)}
        </span>
      }
      description={`${KIND_LABEL[job.kind] ?? job.kind} · made ${formatRelativeTime(job.created_at * 1000)}`}
      width={640}
      footer={
        <>
          <Button variant="ghost" icon={<Trash2 size={14} />} onClick={() => (onClose(), actions.remove(job))} data-testid="studio-details-delete">
            Delete
          </Button>
          <span className="grow" />
          <Button variant="ghost" icon={<PencilLine size={14} />} onClick={() => (onClose(), actions.rename(job))}>
            Rename
          </Button>
          {actions.translate && canTranslate(job) && (
            <Button variant="outline" icon={<Languages size={14} />} onClick={() => (onClose(), actions.translate?.(job))} data-testid="studio-details-translate">
              Translate…
            </Button>
          )}
          {job.kind === 'music' && job.state === 'succeeded' && actions.mix && (
            <Button variant="outline" icon={<SlidersHorizontal size={14} />} onClick={() => (onClose(), actions.mix?.(job))} data-testid="studio-details-mix">
              Mix stems
            </Button>
          )}
          <Button variant="outline" icon={<Sparkles size={14} />} onClick={() => (onClose(), actions.load(job))}>
            Load settings
          </Button>
          {rerun.kind && (
            <Button variant="primary" icon={<RotateCcw size={14} />} onClick={() => (onClose(), actions.rerun(job))} data-testid="studio-details-rerun">
              Run again
            </Button>
          )}
        </>
      }
    >
      <div className="sd-details" data-testid="studio-details">
        <div className={`sd-details__thumb${job.kind === 'cutout' ? ' is-cutout' : ''}`}>
          <JobThumb jobId={job.id} kind={job.kind} hasThumb={job.has_thumb} alt={titleOf(job)} />
        </div>
        <div className="sd-details__main">
          <div className="row">
            <Badge size="sm" tone={job.state === 'succeeded' ? 'ok' : job.state === 'failed' ? 'danger' : 'neutral'}>
              {job.state}
            </Badge>
            {job.favorite && <Badge size="sm" tone="gold">Starred</Badge>}
            <span className="grow" />
            <button type="button" className="sd-details__id" onClick={copyId} title="Copy the id">
              <Copy size={12} /> {job.id}
            </button>
          </div>
          {job.error && (
            <Callout tone="danger" title={job.error.code ? `Failed: ${job.error.code.replace(/_/g, ' ')}` : 'Failed'}>
              {job.error.message}
            </Callout>
          )}
          {prompt && <p className="sd-details__prompt">{prompt}</p>}
          {lyrics && <pre className="sd-song__lyrics">{lyrics}</pre>}
          {rows.length > 0 && (
            <dl className="sd-details__rows">
              {rows.map((r) => (
                <div key={r.label}>
                  <dt>{r.label}</dt>
                  <dd title={r.value}>{r.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {rerun.uploads && (
            <p className="sd-hint sd-hint--after">
              <Info size={12} /> Run again fills in the form: the server keeps the settings, not {rerun.uploads}.
            </p>
          )}
        </div>
      </div>
    </Dialog>
  );
}

/* --------------------------------------------- sing in a library voice */

type Pitch = 'auto' | -12 | 0 | 12;
const PITCHES = [
  { value: 'auto', label: 'Pitch: Auto (stays in key)' },
  { value: '0', label: "Keep the melody's pitch" },
  { value: '-12', label: 'An octave lower' },
  { value: '12', label: 'An octave higher' },
];

/** "Sing in a library voice" for a finished song: pick a cloned voice and go (`POST /v1/music/voice`). */
export function SingDialog({ song, onClose, onMade }: { song: JobView | null; onClose: () => void; onMade: (jobs: JobView[]) => void }) {
  const toast = useApp((s) => s.toast);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [voices, setVoices] = useState<{ id: string; name: string }[] | null>(null);
  const [voice, setVoice] = useState('');
  const [similarity, setSimilarity] = useState(0.7);
  const [pitch, setPitch] = useState<Pitch>('auto');
  const [quality, setQuality] = useState<'fast' | 'high'>('high');
  const [busy, setBusy] = useState(false);
  const open = !!song;
  useEffect(() => {
    if (!open) return;
    let live = true;
    setAvailable(null);
    setVoices(null);
    call('studio.musicEngines').then(
      (r) => {
        if (!live) return;
        setAvailable(!!r.voice_swap);
        if (!r.voice_swap) return;
        call('studio.voices').then(
          (v) => {
            if (!live) return;
            const list = v.library.filter((x) => x.type === 'clone').map((x) => ({ id: x.id, name: x.owner === 'shared' ? `${x.name} (shared)` : x.name }));
            setVoices(list);
            setVoice((cur) => cur || list[0]?.id || '');
          },
          () => live && setVoices([]),
        );
      },
      () => live && setAvailable(false),
    );
    return () => {
      live = false;
    };
  }, [open]);
  const go = async () => {
    if (!song || !voice) return;
    setBusy(true);
    try {
      const made = await call('studio.musicVoice', { job_id: song.id, voice, similarity, pitch, quality });
      onMade(made.jobs?.length ? made.jobs : [made]);
      toast('ok', 'Singing it again', `${titleOf(song)} is in the queue in the new voice.`);
      onClose();
    } catch (e) {
      toast('danger', 'The server did not take that', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const ready = available && voices && voices.length > 0;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={
        song ? (
          <span className="sd-dlg-title">
            <IconTile icon={MicVocal} tone="rose" size="sm" /> Sing “{titleOf(song)}” in another voice
          </span>
        ) : (
          ''
        )
      }
      description="The vocals are taken out, sung again in a voice of your library and mixed back in."
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {ready && (
            <Button variant="primary" icon={<AudioLines size={14} />} disabled={!voice} loading={busy} onClick={() => void go()} data-testid="studio-sing-go">
              Sing it
            </Button>
          )}
        </>
      }
    >
      <div className="sd-swap" data-testid="studio-sing">
        {available === null || (available && !voices) ? (
          <Skeleton height={80} radius={10} />
        ) : !available ? (
          <Callout tone="warn" title="Not installed on this server">
            Singing in a library voice needs the voice-swap worker on the server. An admin can install it.
          </Callout>
        ) : voices!.length === 0 ? (
          <Callout tone="info" title="No cloned voices yet">
            Your voice library has no cloned voices. Clone one in the Voice tab first, then come back.
          </Callout>
        ) : (
          <>
            <label className="sd-sing__pick">
              <MicVocal size={16} />
              <Select<string> aria-label="Library voice" value={voice} onChange={setVoice} options={voices!.map((v) => ({ value: v.id, label: v.name }))} />
            </label>
            <Slider label="Resemblance" value={similarity} onChange={setSimilarity} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
            <div className="sd-singer">
              <Select<string> aria-label="Pitch" value={String(pitch)} onChange={(v) => setPitch(v === 'auto' ? 'auto' : (Number(v) as Pitch))} options={PITCHES} />
              <Select<'fast' | 'high'> aria-label="Voice quality" value={quality} onChange={setQuality} options={[{ value: 'high', label: 'High quality' }, { value: 'fast', label: 'Fast' }]} />
            </div>
            <p className="sd-hint">The new song keeps this song's licence. Only use voices you have the right to use.</p>
          </>
        )}
      </div>
    </Dialog>
  );
}

/* ---------------------------------------------------- bulk delete confirm */

export function BulkDeleteDialog({ jobs, onClose, onConfirm }: { jobs: JobView[] | null; onClose: () => void; onConfirm: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const n = jobs?.length ?? 0;
  const starred = jobs?.filter((j) => j.favorite).length ?? 0;
  return (
    <Dialog
      open={!!jobs}
      onClose={onClose}
      title={
        <span className="sd-dlg-title">
          <IconTile icon={Trash2} tone="danger" size="sm" /> Delete {n} item{n === 1 ? '' : 's'}?
        </span>
      }
      description="They are deleted from the server with their files. This cannot be undone."
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            icon={<Trash2 size={14} />}
            loading={busy}
            onClick={() => {
              setBusy(true);
              void onConfirm().finally(() => setBusy(false));
            }}
            data-autofocus
            data-testid="studio-bulk-delete-confirm"
          >
            Delete {n}
          </Button>
        </>
      }
    >
      <div className="sd-bulkdel" data-testid="studio-bulk-delete">
        <ul className="sd-bulkdel__strip">
          {(jobs ?? []).slice(0, 12).map((j) => (
            <li key={j.id} title={titleOf(j)}>
              <JobThumb jobId={j.id} kind={j.kind} hasThumb={j.has_thumb} alt="" size="sm" />
            </li>
          ))}
          {n > 12 && <li className="sd-bulkdel__more">+{n - 12}</li>}
        </ul>
        {starred > 0 && (
          <p className="sd-bulkdel__warn">
            <AlertTriangle size={14} /> {starred} of them {starred === 1 ? 'is' : 'are'} starred.
          </p>
        )}
      </div>
    </Dialog>
  );
}

/**
 * Settings → Model library: download a GGUF file onto the server (`/api/models/downloads*`) and check the file
 * of a registered model (`POST /api/models/{id}/checksum`). The server does the transfer; this page starts it,
 * follows its progress over server-sent events, and shows what the server says about disk space and checksums.
 */
import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CircleCheck, CircleX, CloudDownload, Fingerprint, HardDriveDownload, KeyRound, Play, RotateCw, Trash2, X } from 'lucide-react';
import { Link } from 'react-router';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, Field, Input, Meter, Skeleton, StatusPill, Switch, formatBytes, formatRelativeTime, formatSeconds, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery, useStream, type LlmModel, type ModelChecksum, type ModelDownload, type ModelDownloadRequest } from '../../../api';
import { useSettingsDraft } from '../draft';
import { CopyChip, SetCard } from '../shared';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const ACTIVE = new Set<ModelDownload['state']>(['queued', 'downloading', 'verifying']);
const SHA = /^[0-9a-fA-F]{64}$/;
const FILE = /^[A-Za-z0-9._-]+\.gguf$/;

/**
 * What is plainly wrong with a download link before the server is asked. The server has the rules that matter
 * (https only, the host allow-list, where every redirect leads) and its refusal is shown on the same field.
 */
function urlProblem(text: string): string | undefined {
  if (!text.trim()) return 'Paste the link of a .gguf file.';
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return 'This is not a URL.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Only https links can be downloaded.';
  if (url.username || url.password) return 'Links with a user name or password in them are not allowed.';
  return undefined;
}

const nameFromUrl = (text: string): string => {
  try {
    return decodeURIComponent(new URL(text.trim()).pathname.split('/').pop() ?? '');
  } catch {
    return '';
  }
};
/** `Qwen3.8-27B-Q4_K_M.gguf` → `qwen3.8-27b-q4-k-m`: a model id the registry accepts. */
const idFromFile = (file: string): string => file.replace(/\.gguf$/i, '').toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);

/* ---------------- start a download ---------------- */

export function DownloadDialog({ open, onClose, takenIds }: { open: boolean; onClose: () => void; takenIds: readonly string[] }) {
  const toast = useToast();
  const { get } = useSettingsDraft();
  const hosts = useMemo(() => {
    const list = get(['settings', 'models', 'download_hosts']);
    return Array.isArray(list) ? (list as string[]) : [];
  }, [get]);
  const reserve = get(['settings', 'models', 'disk_reserve_mb']);
  const [url, setUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [sha, setSha] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [register, setRegister] = useState(true);
  const [modelId, setModelId] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [label, setLabel] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  /** What the server refused, by the field it named (`url: …`, `filename: …`), or `''` for the whole request. */
  const [refused, setRefused] = useState<{ field: string; message: string } | null>(null);
  useEffect(() => {
    if (!open) return;
    setUrl(''); setFilename(''); setNameEdited(false); setSha(''); setOverwrite(false); setRegister(true); setModelId(''); setIdEdited(false); setLabel(''); setTouched(false); setRefused(null);
  }, [open]);

  const file = nameEdited ? filename : nameFromUrl(url);
  const id = idEdited ? modelId : idFromFile(file);
  const server = (field: string): string | undefined => (refused?.field === field ? refused.message : undefined);
  const urlError = server('url') ?? (touched ? urlProblem(url) : undefined);
  const fileError = server('filename') ?? (touched && !FILE.test(file) ? 'Letters, digits, dot, dash and underscore, ending in .gguf.' : undefined);
  const shaError = server('sha256') ?? (touched && sha.trim() && !SHA.test(sha.trim()) ? 'A sha256 is 64 hex characters.' : undefined);
  const idError = !register ? undefined : server('register.id') ?? (touched && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) ? 'Letters, digits, dot, dash and underscore.' : touched && takenIds.includes(id) ? 'A model with this id already exists.' : undefined);

  const submit = async () => {
    setTouched(true);
    setRefused(null);
    if (urlProblem(url) || !FILE.test(file) || (sha.trim() && !SHA.test(sha.trim())) || (register && (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) || takenIds.includes(id)))) return;
    setBusy(true);
    try {
      const body: ModelDownloadRequest = {
        url: url.trim(), filename: file, overwrite,
        ...(sha.trim() ? { sha256: sha.trim().toLowerCase() } : {}),
        ...(register ? { register: { id, ...(label.trim() ? { label: label.trim() } : {}) } } : {}),
      };
      const started = await api.modelDownloads.start(body);
      invalidateQueries('model-downloads');
      toast.ok('Download started', started.filename);
      onClose();
    } catch (e) {
      const message = said(e, 'The download was not started.');
      const m = /^(url|filename|sha256|register\.id|overwrite):\s*(.+)$/i.exec(e instanceof Error ? e.message : '');
      setRefused(m ? { field: (m[1] as string).toLowerCase(), message: (m[2] as string).replace(/^./, (c) => c.toUpperCase()) } : { field: '', message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open} onClose={onClose} width={640} title="Download a model" description="The server fetches a GGUF file into its models folder. You can close this page while it runs."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" data-testid="download-start" icon={<CloudDownload size={15} />} loading={busy} onClick={() => void submit()}>Start download</Button></>}
    >
      <form className="mp-col" style={{ gap: 16 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field
          label="Link to the file" htmlFor="dl-url" error={urlError ? <span id="dl-url-msg" data-testid="download-url-error">{urlError}</span> : undefined}
          hint={<>An https link to a <code>.gguf</code> file: on Hugging Face, the "download" link of the file (it has <code>/resolve/</code> in it). Allowed hosts: {hosts.join(', ') || 'none'} (<Link className="set-link" to="/settings/models#download-settings" onClick={onClose}>change</Link>).</>}
        >
          <Input id="dl-url" data-testid="download-url" data-autofocus value={url} spellCheck={false} autoComplete="off" inputMode="url" placeholder="https://huggingface.co/owner/repo/resolve/main/model-Q4_K_M.gguf" invalid={!!urlError} aria-describedby={urlError ? 'dl-url-msg' : undefined} onChange={(e) => { setUrl(e.target.value); if (refused?.field === 'url') setRefused(null); }} />
        </Field>
        <div className="grid grid--form">
          <Field label="Save as" htmlFor="dl-file" error={fileError ? <span id="dl-file-msg" data-testid="download-filename-error">{fileError}</span> : undefined} hint="File name in the server's models/llm folder.">
            <Input id="dl-file" data-testid="download-filename" value={file} spellCheck={false} autoComplete="off" invalid={!!fileError} aria-describedby={fileError ? 'dl-file-msg' : undefined} onChange={(e) => { setNameEdited(true); setFilename(e.target.value); if (refused?.field === 'filename') setRefused(null); }} />
          </Field>
          <Field label="Expected sha256" optional htmlFor="dl-sha" error={shaError ? <span id="dl-sha-msg">{shaError}</span> : undefined} hint="From the file's page. A file that does not match is removed.">
            <Input id="dl-sha" data-testid="download-sha" className="mp-mono" value={sha} spellCheck={false} autoComplete="off" invalid={!!shaError} aria-describedby={shaError ? 'dl-sha-msg' : undefined} onChange={(e) => { setSha(e.target.value); if (refused?.field === 'sha256') setRefused(null); }} />
          </Field>
        </div>
        <Checkbox checked={overwrite} onChange={setOverwrite} label="Replace a file of this name if one exists" />
        <fieldset className="set-group">
          <legend>When it is complete</legend>
          <Switch checked={register} onChange={setRegister} label="Add it as a language model" description="Registers a managed model that uses the file, with the defaults. Slots, context size and GPUs are edited on its card afterwards." data-testid="download-register" />
          {register && (
            <div className="grid grid--form">
              <Field label="Model id" htmlFor="dl-id" error={idError ? <span id="dl-id-msg">{idError}</span> : undefined} hint="What clients send as `model`.">
                <Input id="dl-id" data-testid="download-model-id" value={id} spellCheck={false} autoComplete="off" invalid={!!idError} aria-describedby={idError ? 'dl-id-msg' : undefined} onChange={(e) => { setIdEdited(true); setModelId(e.target.value); if (refused?.field === 'register.id') setRefused(null); }} />
              </Field>
              <Field label="Display name" optional htmlFor="dl-label">
                <Input id="dl-label" value={label} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
              </Field>
            </div>
          )}
        </fieldset>
        <p className="set-note"><HardDriveDownload size={13} aria-hidden /> The server refuses a file that would leave less than {typeof reserve === 'number' ? formatBytes(reserve * 1_048_576) : 'its reserve'} free on the models disk, and says so here.</p>
        {refused && refused.field === '' && <Callout tone="danger" title="The server refused this download"><span data-testid="download-error">{refused.message}</span></Callout>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/* ---------------- the list ---------------- */

const STATE: Record<ModelDownload['state'], { status: string; label: string }> = {
  queued: { status: 'queued', label: 'Waiting in line' },
  downloading: { status: 'downloading', label: 'Downloading' },
  verifying: { status: 'loading', label: 'Checking the file' },
  done: { status: 'done', label: 'Complete' },
  failed: { status: 'failed', label: 'Failed' },
  cancelled: { status: 'stopped', label: 'Cancelled' },
  interrupted: { status: 'degraded', label: 'Interrupted' },
};

/**
 * What "Dismiss" does to a download that is not moving: one click for a finished or empty one; for an unfinished one
 * with bytes on disk it asks first, with "keep what has arrived" on (dismissing used to delete a resumable partial).
 */
export function dismissPlan(d: Pick<ModelDownload, 'state' | 'partial_bytes'>): { ask: boolean; keepPart: boolean } {
  const partial = d.state !== 'done' && d.partial_bytes > 0;
  return { ask: partial, keepPart: partial };
}

type StopAsk = { d: ModelDownload; mode: 'cancel' | 'dismiss' };

function DownloadRow({ initial, onCancel, onDismiss }: { initial: ModelDownload; onCancel: (d: ModelDownload) => void; onDismiss: (d: ModelDownload) => void }) {
  const toast = useToast();
  const active = ACTIVE.has(initial.state);
  // While it moves, follow the server's progress events; the list query catches up when the stream ends.
  const live = useStream(
    (signal) => (active ? api.modelDownloads.events(initial.id, { signal }) : null),
    [initial.id, active],
    (event) => {
      if (event.event !== 'done') return;
      invalidateQueries((key) => key === 'model-downloads' || key === 'models-registry' || key === 'llm-status');
      if (event.data.state === 'done') toast.ok('Download complete', event.data.registered ? `${event.data.filename}, added as ${event.data.registered}` : event.data.filename);
      else if (event.data.state === 'failed') toast.error('The download failed', event.data.error ?? event.data.filename);
    },
  );
  const d = active && live.value ? live.value.data : initial;
  const [busy, setBusy] = useState(false);
  const s = STATE[d.state] ?? { status: 'unknown', label: d.state };
  const fraction = d.total ? Math.min(1, d.bytes / d.total) : undefined;
  const moving = ACTIVE.has(d.state);
  const act = async (fn: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    try {
      await fn();
      invalidateQueries('model-downloads');
    } catch (e) {
      toast.error(failed, said(e, 'Try again.'));
    } finally {
      setBusy(false);
    }
  };
  const mismatch = d.state === 'failed' && !!d.expected_sha256 && !!d.sha256 && d.sha256 !== d.expected_sha256;
  return (
    <motion.li layout className="set-dl" data-testid={`download-${d.filename}`} data-state={d.state} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
      <div className="set-dl__head">
        <div className="set-dl__titles">
          <strong className="mp-mono mp-truncate" title={d.path}>{d.filename}</strong>
          <span className="mp-truncate" title={d.url}>{d.url.replace(/^https:\/\//, '')}</span>
        </div>
        <StatusPill size="sm" status={s.status} label={d.state === 'queued' && d.queue_position ? `${s.label} (#${d.queue_position})` : s.label} />
        {moving && <Button size="sm" icon={<X size={14} />} data-testid={`download-cancel-${d.filename}`} disabled={busy} onClick={() => onCancel(d)}>Cancel</Button>}
        {!moving && d.resumable && <Button size="sm" icon={d.partial_bytes > 0 ? <Play size={14} /> : <RotateCw size={14} />} data-testid={`download-resume-${d.filename}`} loading={busy} onClick={() => void act(() => api.modelDownloads.resume(d.id), 'The download was not resumed')}>{d.partial_bytes > 0 ? 'Resume' : 'Try again'}</Button>}
        {!moving && <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} data-testid={`download-forget-${d.filename}`} disabled={busy} title={dismissPlan(d).ask ? 'Remove from this list. You choose whether the part that arrived stays on disk to resume later.' : 'Remove from this list. A complete file stays on disk.'} onClick={() => (dismissPlan(d).ask ? onDismiss(d) : void act(() => api.modelDownloads.cancel(d.id), 'It was not removed'))}>Dismiss</Button>}
      </div>
      {moving && (
        <div className="set-dl__progress">
          <Meter value={d.state === 'verifying' ? undefined : fraction} size="lg" label={`${d.filename}: ${d.state === 'verifying' ? 'checking the file' : fraction === undefined ? 'downloading' : `${Math.round(fraction * 100)} percent downloaded`}`} />
          <span className="mp-num" data-testid={`download-progress-${d.filename}`} aria-live="off">
            {d.state === 'verifying' ? 'Computing the sha256 of the whole file' : d.state === 'queued' ? 'Starts when the download ahead of it finishes' : (
              <>
                {formatBytes(d.bytes)}{d.total ? ` of ${formatBytes(d.total)}` : ''}{fraction !== undefined ? ` · ${Math.round(fraction * 100)}%` : ''}
                {d.speed_bps > 0 ? ` · ${formatBytes(d.speed_bps)}/s` : ''}{d.eta_s !== null && d.eta_s > 0 ? ` · ${formatSeconds(d.eta_s)} left` : ''}
                {d.resumed_from > 0 ? ` · continued from ${formatBytes(d.resumed_from)}` : ''}
              </>
            )}
          </span>
        </div>
      )}
      {d.state === 'done' && (
        <div className="set-dl__facts">
          <span><CircleCheck size={13} aria-hidden className="set-ok" /> {formatBytes(d.bytes)}{d.finished_at ? ` · finished ${formatRelativeTime(d.finished_at * 1000)}` : ''}</span>
          {d.registered && <Badge size="sm" tone="ok">Added as {d.registered}</Badge>}
          {d.sha256 && (
            <span className="set-dl__sha" data-testid={`download-sha-${d.filename}`}>
              {d.expected_sha256 ? <Badge size="sm" tone="ok" icon={<Fingerprint size={11} />}>sha256 matches</Badge> : <Badge size="sm" icon={<Fingerprint size={11} />}>sha256</Badge>}
              <CopyChip text={d.sha256} label="the sha256" />
            </span>
          )}
          {!d.sha256 && <span className="mp-muted">No sha256 was given, so the file was not checked. Use "Checksum" on the model to compute it.</span>}
        </div>
      )}
      {d.error && (
        <p className="set-dl__error" role="alert" data-testid={`download-error-${d.filename}`}>
          <CircleX size={13} aria-hidden /> {mismatch ? 'The file did not match the sha256 you gave, and was removed. ' : /disk/i.test(d.error) ? 'Not enough room on the models disk. ' : ''}{d.error.replace(/^./, (c) => c.toUpperCase())}
        </p>
      )}
      {!moving && d.state !== 'done' && d.partial_bytes > 0 && <p className="set-note">{formatBytes(d.partial_bytes)} of it is kept on disk; "Resume" continues from there.</p>}
    </motion.li>
  );
}

export function DownloadsCard({ takenIds }: { takenIds: readonly string[] }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [ask, setAsk] = useState<StopAsk | null>(null);
  const cancel = ask?.d ?? null;
  const dismissing = ask?.mode === 'dismiss';
  const [keepPart, setKeepPart] = useState(false);
  const q = useQuery('model-downloads', (signal) => api.modelDownloads.list({ signal }), { refreshMs: 5000 });
  const downloads = q.data?.downloads ?? [];
  return (
    <SetCard
      icon={<CloudDownload size={18} />} title="Download a model" id="model-downloads"
      description="Fetch a GGUF file from Hugging Face straight onto the server, with progress, a size check against the free disk, and an optional sha256 check."
      actions={<Button size="sm" variant="primary" data-testid="download-open" icon={<CloudDownload size={15} />} onClick={() => setOpen(true)}>Download a model</Button>}
    >
      {q.error && !q.data ? <Callout tone="danger" title="The downloads did not load">{q.error.message}</Callout> : !q.data ? <Skeleton height={56} radius={12} /> : downloads.length === 0 ? (
        <p className="set-note" data-testid="downloads-empty">No download is running and none has finished lately. Files that are already on the server are added with "Add a model" above.</p>
      ) : (
        <ul className="set-dls" data-testid="downloads-list" aria-label="Model downloads">
          <AnimatePresence initial={false}>
            {downloads.map((d) => <DownloadRow key={d.id} initial={d} onCancel={(x) => { setKeepPart(false); setAsk({ d: x, mode: 'cancel' }); }} onDismiss={(x) => { setKeepPart(dismissPlan(x).keepPart); setAsk({ d: x, mode: 'dismiss' }); }} />)}
          </AnimatePresence>
        </ul>
      )}
      {q.data && typeof q.data.hf_token_configured === 'boolean' && (
        <p className="set-note" data-testid="hf-token-note">
          <KeyRound size={13} aria-hidden />{' '}
          <span>{q.data.hf_token_configured
            ? 'A Hugging Face token is in place (secrets/hf-token): gated and private repositories work. It is sent to huggingface.co only.'
            : <>Gated and private Hugging Face repositories need a token: put it, alone on one line, in <code>secrets/hf-token</code> in the data directory (mode 600). No restart is needed.</>}</span>
        </p>
      )}
      <DownloadDialog open={open} onClose={() => setOpen(false)} takenIds={takenIds} />
      <ConfirmDialog
        open={!!cancel} onClose={() => setAsk(null)} danger={!dismissing || !keepPart}
        title={dismissing ? `Remove ${cancel?.filename ?? ''} from the list?` : `Cancel ${cancel?.filename ?? ''}?`}
        confirmLabel={dismissing ? 'Dismiss' : 'Cancel download'}
        description={cancel ? (dismissing
          ? `${formatBytes(cancel.partial_bytes)} already downloaded${cancel.total ? ` of ${formatBytes(cancel.total)}` : ''}. Kept on disk, downloading the same file again continues from there; deleted, it starts from zero.`
          : `${formatBytes(cancel.bytes)}${cancel.total ? ` of ${formatBytes(cancel.total)}` : ''} have arrived.`) : undefined}
        onConfirm={async () => {
          if (!cancel) return;
          try {
            await api.modelDownloads.cancel(cancel.id, keepPart);
            invalidateQueries('model-downloads');
            toast.ok(dismissing ? 'Removed from the list' : 'Download cancelled', keepPart ? `${cancel.filename}: the part that arrived is kept` : cancel.filename);
          } catch (e) {
            toast.error(dismissing ? 'It was not removed' : 'The download was not cancelled', said(e, 'Try again.'));
            throw e;
          }
        }}
      >
        <Checkbox checked={keepPart} onChange={setKeepPart} label="Keep what has arrived, to resume later" />
      </ConfirmDialog>
    </SetCard>
  );
}

/* ---------------- checksum of a registered model ---------------- */

export function ChecksumDialog({ model, onClose }: { model: LlmModel | null; onClose: () => void }) {
  const [expected, setExpected] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ModelChecksum | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (model) { setExpected(''); setResult(null); setError(null); }
  }, [model]);
  const bad = expected.trim() !== '' && !SHA.test(expected.trim());
  const run = async () => {
    if (!model || bad) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.registry.checksum(model.id, expected.trim() ? expected.trim().toLowerCase() : undefined));
    } catch (e) {
      setError(said(e, 'The checksum was not computed.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!model} onClose={onClose} width={600} title={`Checksum of ${model?.label || model?.id || ''}`}
      description="The server reads the model's file and computes its sha256. Compare it with the one on the page you got the file from."
      footer={<><Button variant="ghost" onClick={onClose}>Close</Button><Button variant="primary" data-testid="checksum-run" icon={<Fingerprint size={15} />} loading={busy} disabled={bad} onClick={() => void run()}>{result ? 'Compute again' : 'Compute sha256'}</Button></>}
    >
      <form className="mp-col" style={{ gap: 14 }} onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <Field label="Expected sha256" optional htmlFor="ck-expected" error={bad ? <span id="ck-expected-msg">A sha256 is 64 hex characters.</span> : undefined} hint="Paste it to have the server say whether the file matches.">
          <Input id="ck-expected" data-testid="checksum-expected" data-autofocus className="mp-mono" value={expected} spellCheck={false} autoComplete="off" invalid={bad} aria-describedby={bad ? 'ck-expected-msg' : undefined} onChange={(e) => setExpected(e.target.value)} />
        </Field>
        <div aria-live="polite">
          {busy && <p className="set-note" role="status">Reading the file. A file of many gigabytes takes a minute or more.</p>}
          {result && (
            <div className="set-checks" data-testid="checksum-result" data-ok={result.matches !== false || undefined}>
              <div className="set-checks__row" data-ok={result.matches !== false || undefined}>
                {result.matches === false ? <CircleX size={15} aria-hidden /> : <CircleCheck size={15} aria-hidden />}
                <strong>{result.matches === null ? 'sha256' : result.matches ? 'Matches' : 'Does not match'}</strong>
                <span className="mp-mono set-checks__sha">{result.sha256}</span>
              </div>
              <div className="set-checks__row" data-ok>
                <CircleCheck size={15} aria-hidden />
                <strong>File</strong>
                <span className="mp-mono">{result.file} ({formatBytes(result.size)})</span>
              </div>
            </div>
          )}
          {result && result.matches === false && <Callout tone="danger" title="This is not the file you expected">It may be damaged, cut short, or a different version. Download it again before you rely on it.</Callout>}
          {error && <Callout tone="danger" title="The checksum did not run"><span data-testid="checksum-error">{error}</span></Callout>}
        </div>
        {result && <div><CopyChip text={result.sha256} label="the sha256" /></div>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

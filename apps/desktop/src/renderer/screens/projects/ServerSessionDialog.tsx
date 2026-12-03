/**
 * "Start a session on the server": the task, model and mode, plus everything else the server takes: a title,
 * extra system prompt, a turn limit and token budget, a tool allow-list, up to 8 images, and the session type
 * (one agent, an agent that may split work over a swarm, or an orchestrator that runs workers).
 */
import { useEffect, useRef, useState } from 'react';
import { Bot, Coins, Network, ImagePlus, Layers, ListChecks, MessageSquareText, Repeat, Sparkles, Type, Users, Wrench, X } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, Field, IconButton, Input, Segmented, Select, Switch, Textarea } from '@moonpie/ui';
import type { ServerSessionOptions, SessionImage } from '../../../shared/server-projects-api';
import { PERMISSION_MODES, type PermissionMode, type ProjectsResult, type ServerProject } from '../../../shared/types';
import { call, errorMessage } from '../../lib/ipc';
import { useApp, useSettings } from '../../lib/store';
import { BypassConfirm, useModels } from '../../components/common';

type Kind = 'agent' | 'swarm' | 'orchestrator';
const MAX_IMAGES = 8;
/** The server caps one image at 14,000,000 base64 characters, about 10 MB of file. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** The server takes a message body of at most 64 MB, so all images together stay under about 45 MB of file. */
const MAX_TOTAL_BYTES = 45 * 1000 * 1000;

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('Could not read the file.'));
    r.readAsDataURL(file);
  });
}

/** Whole positive number from a text box, or undefined when empty or not a number. */
export function positiveInt(v: string): number | undefined {
  const n = Number(v.replace(/[_,\s]/g, ''));
  return v.trim() && Number.isInteger(n) && n > 0 ? n : undefined;
}

export function ServerSessionDialog({ serverId, project, info, onClose }: { serverId: string; project: ServerProject | null; info: ProjectsResult['info'] | undefined; onClose: () => void }) {
  const settings = useSettings();
  const openSession = useApp((s) => s.openSession);
  const upsert = useApp((s) => s.upsertSession);
  const models = useModels(serverId);
  const fileRef = useRef<HTMLInputElement>(null);
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [model, setModel] = useState(settings.defaults.model);
  const [mode, setMode] = useState<PermissionMode>(settings.defaults.permissionMode === 'bypass' ? 'ask' : settings.defaults.permissionMode);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [incognito, setIncognito] = useState(false);
  const [kind, setKind] = useState<Kind>('agent');
  const [swarmMode, setSwarmMode] = useState<'auto' | 'always'>('auto');
  const [maxSessions, setMaxSessions] = useState('');
  const [workerModel, setWorkerModel] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [maxTurns, setMaxTurns] = useState('');
  const [tokenBudget, setTokenBudget] = useState('');
  const [limitTools, setLimitTools] = useState(false);
  const [tools, setTools] = useState<string[]>([]);
  const [images, setImages] = useState<(SessionImage & { url: string })[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!project) return;
    setPrompt('');
    setTitle('');
    setError(null);
    setImages([]);
    setKind('agent');
    setIncognito(false);
  }, [project]);

  const serverTools = info?.tools ?? [];
  const maxTurnCap = info?.maxTurns ?? null;
  const modelOptions = (models.some((m) => m.id === model) ? models : [...models, { id: model, label: model }]).map((m) => ({ value: m.id, label: m.label }));
  const turnsN = positiveInt(maxTurns);
  const budgetN = positiveInt(tokenBudget);
  const sessionsN = positiveInt(maxSessions);
  const turnsError = maxTurns.trim() && !turnsN ? 'A whole number above 0.' : turnsN && maxTurnCap && turnsN > maxTurnCap ? `This server allows at most ${maxTurnCap}.` : null;
  const budgetError = tokenBudget.trim() && !budgetN ? 'A whole number above 0.' : null;
  const sessionsError = maxSessions.trim() && (!sessionsN || sessionsN > 64) ? 'From 1 to 64.' : null;
  const toolsError = limitTools && tools.length === 0 ? 'Pick at least one tool, or turn the limit off.' : null;
  const teamWithIncognito = incognito && kind !== 'agent';
  const valid = !!prompt.trim() && !turnsError && !budgetError && !sessionsError && !toolsError && !teamWithIncognito;

  const addImages = async (files: FileList | null) => {
    if (!files) return;
    setError(null);
    const next = [...images];
    for (const f of Array.from(files)) {
      if (next.length >= MAX_IMAGES) {
        setError(`At most ${MAX_IMAGES} images per message.`);
        break;
      }
      if (!f.type.startsWith('image/')) {
        setError(`${f.name} is not an image.`);
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        setError(`${f.name} is larger than 10 MB.`);
        continue;
      }
      const used = next.reduce((sum, i) => sum + Math.floor((i.dataBase64.length * 3) / 4), 0);
      if (used + f.size > MAX_TOTAL_BYTES) {
        setError(`${f.name} does not fit: all images together may be about 45 MB at most.`);
        continue;
      }
      const data = await readAsBase64(f);
      next.push({ name: f.name, mimeType: f.type, dataBase64: data, url: `data:${f.type};base64,${data}` });
    }
    setImages(next);
  };

  const start = async () => {
    if (!project || !valid) return;
    setBusy(true);
    setError(null);
    const options: ServerSessionOptions = {
      ...(title.trim() && !incognito ? { title: title.trim() } : {}),
      ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
      ...(turnsN ? { maxTurns: turnsN } : {}),
      ...(budgetN ? { tokenBudget: budgetN } : {}),
      ...(limitTools ? { tools } : {}),
      ...(kind === 'orchestrator' ? { type: 'orchestrator' as const, ...(workerModel ? { workerModel } : {}) } : {}),
      ...(kind === 'swarm' ? { swarm: { mode: swarmMode, ...(sessionsN ? { maxSessions: sessionsN } : {}) }, ...(workerModel ? { workerModel } : {}) } : {}),
      ...(images.length ? { images: images.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 })) } : {}),
    };
    try {
      const s = await call('projects.startSession', { serverId, projectId: project.id, projectName: project.name, prompt: prompt.trim(), model, permissionMode: mode, ...(incognito ? { incognito: true } : {}), options });
      upsert(s);
      onClose();
      await openSession(s.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog
        open={project !== null}
        onClose={onClose}
        title={`Start a session on the server · ${project?.name ?? ''}`}
        description="The server runs the whole session and keeps going when this app is closed. This app follows along and answers approvals."
        width={680}
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" icon={<Sparkles size={15} />} loading={busy} disabled={!valid} onClick={() => void start()} data-testid="project-remote-start">
              Start
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="Task">
            <Textarea autoFocus rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What should the agent do in this project?" data-testid="project-remote-prompt" />
          </Field>

          <div className="srvsess__images" data-testid="project-remote-images">
            {images.map((img, i) => (
              <figure key={i} className="srvsess__thumb" title={img.name}>
                <img src={img.url} alt={img.name} />
                <IconButton size="sm" className="srvsess__thumbx" label={`Remove ${img.name}`} onClick={() => setImages(images.filter((_, j) => j !== i))}>
                  <X size={12} />
                </IconButton>
              </figure>
            ))}
            {images.length < MAX_IMAGES && (
              <button type="button" className="srvsess__addimg" onClick={() => fileRef.current?.click()} title="Attach screenshots or pictures to the task (up to 8). The model needs vision.">
                <ImagePlus size={18} />
                <span>{images.length ? 'Add more' : 'Attach images'}</span>
              </button>
            )}
            <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => (void addImages(e.target.files), (e.target.value = ''))} />
          </div>

          <div className="hostform__grid">
            <Field label="Model">
              <Select value={model} onChange={setModel} options={modelOptions} />
            </Field>
            <Field label="Permission mode">
              <Select<PermissionMode>
                value={mode}
                onChange={(m) => (m === 'bypass' ? setConfirmBypass(true) : setMode(m))}
                options={PERMISSION_MODES.filter((m) => {
                  const max = info?.maxMode ?? 'bypass';
                  return max === 'bypass' || m.id === 'plan' || m.id === 'ask' || (max === 'auto' && m.id === 'auto');
                }).map((m) => ({ value: m.id, label: `${m.label}: ${m.short}` }))}
              />
            </Field>
          </div>

          <Field label="How it works" hint={kind === 'agent' ? 'One agent does the whole task.' : kind === 'swarm' ? 'One agent that may split a big task over several worker sessions running side by side.' : 'A coordinator that talks with you and hands parts of the task to worker sessions.'}>
            <Segmented<Kind>
              aria-label="Session type"
              value={kind}
              onChange={setKind}
              options={[
                { value: 'agent', label: 'One agent', icon: <Bot size={14} /> },
                { value: 'swarm', label: 'Swarm', icon: <Layers size={14} /> },
                { value: 'orchestrator', label: 'Orchestrator', icon: <Users size={14} /> },
              ]}
            />
          </Field>
          {kind !== 'agent' && (
            <div className="hostform__grid">
              {kind === 'swarm' && (
                <Field label="When to split" hint="Auto: only when it is worth it.">
                  <Select<'auto' | 'always'> value={swarmMode} onChange={setSwarmMode} options={[{ value: 'auto', label: 'When worthwhile' }, { value: 'always', label: 'Always' }]} />
                </Field>
              )}
              {kind === 'swarm' && (
                <Field label="Workers at most" optional error={sessionsError}>
                  <Input inputMode="numeric" value={maxSessions} onChange={(e) => setMaxSessions(e.target.value)} placeholder="server default" prefix={<Network size={14} />} />
                </Field>
              )}
              <Field label="Worker model" optional hint="Default: the model above.">
                <Select value={workerModel} onChange={setWorkerModel} options={[{ value: '', label: 'Same as above' }, ...modelOptions]} />
              </Field>
            </div>
          )}

          <details className="srvsess__more" data-testid="project-remote-advanced">
            <summary>
              <Wrench size={14} /> More options
              {(systemPrompt.trim() || turnsN || budgetN || limitTools || title.trim()) && <Badge size="sm" tone="accent">set</Badge>}
            </summary>
            <div className="stack" style={{ marginTop: 12 }}>
              <Field label="Title" optional hint="Shown in session lists here, on the web and in Telegram. Default: from the task.">
                <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} disabled={incognito} prefix={<Type size={14} />} placeholder="Fix the login form" />
              </Field>
              <Field label="Extra instructions" optional hint="Added to the agent's own system prompt, for every turn of this session.">
                <Textarea rows={3} value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} maxLength={20_000} placeholder="Answer in English. Run the tests before you finish." data-testid="project-remote-system" />
              </Field>
              <div className="hostform__grid">
                <Field label="Turn limit" optional error={turnsError} hint={maxTurnCap ? `Steps per run. Server maximum: ${maxTurnCap}.` : 'Steps per run before it stops.'}>
                  <Input inputMode="numeric" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} placeholder="server default" prefix={<Repeat size={14} />} data-testid="project-remote-turns" />
                </Field>
                <Field label="Token budget" optional error={budgetError} hint="All tokens the session may use, over every run.">
                  <Input inputMode="numeric" value={tokenBudget} onChange={(e) => setTokenBudget(e.target.value)} placeholder="no budget" prefix={<Coins size={14} />} data-testid="project-remote-budget" />
                </Field>
              </div>
              <Switch
                checked={limitTools}
                onChange={(on) => (setLimitTools(on), on && tools.length === 0 && setTools(serverTools))}
                label="Only allow some tools"
                description={serverTools.length ? 'Untick the tools this session may not use.' : 'This server does not list its tools, so the limit cannot be set here.'}
                disabled={serverTools.length === 0}
                aria-label="Only allow some tools"
              />
              {limitTools && serverTools.length > 0 && (
                <div className="srvsess__tools" data-testid="project-remote-tools">
                  <div className="row" style={{ gap: 8 }}>
                    <ListChecks size={14} />
                    <span className="muted small grow">{tools.length} of {serverTools.length} allowed</span>
                    <Button size="sm" variant="ghost" onClick={() => setTools(serverTools)}>All</Button>
                    <Button size="sm" variant="ghost" onClick={() => setTools([])}>None</Button>
                  </div>
                  <div className="srvsess__toolgrid">
                    {serverTools.map((t) => (
                      <Checkbox key={t} checked={tools.includes(t)} onChange={(on) => setTools(on ? [...tools, t] : tools.filter((x) => x !== t))} label={<span className="mono">{t}</span>} />
                    ))}
                  </div>
                  {toolsError && <p className="small" style={{ color: 'var(--mp-danger)' }}>{toolsError}</p>}
                </div>
              )}
            </div>
          </details>

          <Switch
            checked={incognito}
            onChange={setIncognito}
            label="Incognito"
            description="The server keeps no event log or transcript, and the agent saves no memories. Closing the session here discards it on the server. Files it changes in the project stay changed."
            aria-label="Incognito"
          />
          {teamWithIncognito && (
            <Callout tone="warn" title="Incognito works with one agent only">
              Swarm and orchestrator workers keep transcripts. Choose "One agent", or turn incognito off.
            </Callout>
          )}
          <p className="muted small row" style={{ gap: 6 }}>
            <MessageSquareText size={13} /> Tools run on the server, confined to the project folder. You can follow and answer this session from the web app too.
          </p>
          {error && (
            <Callout tone="danger" title="The server refused">
              {error}
            </Callout>
          )}
        </div>
      </Dialog>
      <BypassConfirm
        open={confirmBypass}
        onClose={() => setConfirmBypass(false)}
        subject="this server session"
        onConfirm={() => {
          setMode('bypass');
          setConfirmBypass(false);
        }}
      />
    </>
  );
}

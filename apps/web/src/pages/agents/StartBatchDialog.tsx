import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, FileUp, Rocket as RocketIcon, X } from 'lucide-react';
import { Button, Callout, Dialog, Field, IconFleet, Input, Segmented, Select, Slider, Textarea, useToast, DialogClose } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, setQueryData, useMutation } from '../../api';
import type { AgentPermissionMode, AgentsInfo, FleetCreate, Project } from '../../api';
import { gitUrlError } from './ProjectDialogs';
import { PERMISSION_META, PermissionModePicker, SandboxNotice, allowedModes, useLlmModels } from './shared';

const CHIPS = 10;
type Where = 'existing' | 'fresh';
type How = 'prompts' | 'template';
type Fresh = 'git' | string;

/** One prompt per line. JSONL lines may be a string or an object with `prompt`, `text` or `input`. */
export function parsePrompts(text: string, jsonl = false): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (jsonl || /^[{"]/.test(line)) {
      try {
        const v: unknown = JSON.parse(line);
        if (typeof v === 'string') {
          if (v.trim()) out.push(v.trim());
          continue;
        }
        if (v && typeof v === 'object') {
          const o = v as Record<string, unknown>;
          const p = [o['prompt'], o['text'], o['input']].find((x) => typeof x === 'string' && x.trim() !== '');
          if (typeof p === 'string') {
            out.push(p.trim().replace(/\s*\n\s*/g, ' '));
            continue;
          }
        }
      } catch {
        /* not JSON: take the line as it is */
      }
    }
    out.push(line);
  }
  return out;
}

export function StartBatchDialog({ open, onClose, projects, initialProject, info }: { open: boolean; onClose: () => void; projects: readonly Project[]; initialProject?: string | null; info: AgentsInfo | undefined }) {
  const navigate = useNavigate();
  const toast = useToast();
  const { models } = useLlmModels();
  const policy = info?.policy;
  const templates = info?.templates ?? [];
  const maxTasks = policy?.fleet_max_tasks ?? 200;
  const maxConcurrency = Math.max(1, policy?.fleet_max_concurrency ?? 8);
  const modes = allowedModes(policy?.max_mode);
  const [name, setName] = useState('');
  const [where, setWhere] = useState<Where>('existing');
  const [projectId, setProjectId] = useState('');
  const [fresh, setFresh] = useState<Fresh>('');
  const [git, setGit] = useState('');
  const [model, setModel] = useState('');
  const [concurrency, setConcurrency] = useState(2);
  const [mode, setMode] = useState<AgentPermissionMode | null>(null);
  const [how, setHow] = useState<How>('prompts');
  const [text, setText] = useState('');
  const [template, setTemplate] = useState('');
  const [shared, setShared] = useState('');
  const [showShared, setShowShared] = useState(false);
  const [imported, setImported] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const create = useMutation((body: FleetCreate) => api.fleets.create(body));

  useEffect(() => {
    if (!open) return;
    const known = !!initialProject && projects.some((p) => p.id === initialProject);
    setName('');
    setText('');
    setTemplate('');
    setShared('');
    setShowShared(false);
    setImported(null);
    setHow('prompts');
    setGit('');
    setTouched(false);
    setConcurrency(Math.min(2, maxConcurrency));
    setMode(null);
    setWhere(known || projects.length > 0 ? 'existing' : 'fresh');
    setProjectId(known ? (initialProject as string) : projects[0]?.id ?? '');
    create.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const chosenModel = model || models[0]?.id || '';
  // Unattended agents need a mode that does not stop at every edit; fall back to what the server allows.
  const chosenMode: AgentPermissionMode = mode && modes.includes(mode) ? mode : modes.includes('auto') ? 'auto' : modes[modes.length - 1] ?? 'ask';
  const freshChoice = fresh || templates[0]?.id || 'git';
  const lines = useMemo(() => parsePrompts(text), [text]);
  const tooMany = lines.length > maxTasks;
  const templateError = how === 'template' && !template.trim() ? 'Write the instructions every task gets.' : how === 'template' && !/\{\{\s*input\s*\}\}/.test(template) ? 'Put {{input}} where each line should go.' : null;
  const gitError = where === 'fresh' && freshChoice === 'git' ? gitUrlError(git) : null;
  const whereOk = where === 'existing' ? !!projectId : freshChoice !== 'git' || !gitError;
  const valid = lines.length > 0 && !tooMany && whereOk && !templateError;
  const perKey = policy?.max_concurrent ?? null;

  const importFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    try {
      const body = await file.text();
      const list = parsePrompts(body, /\.jsonl?$/i.test(file.name));
      if (list.length === 0) {
        toast.error('No prompts found', `${file.name} has no non-empty lines.`);
        return;
      }
      setText((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')}\n` : '') + list.join('\n'));
      setImported(`${list.length} from ${file.name}`);
    } catch {
      toast.error('Could not read that file');
    }
  };

  const removeAt = (i: number): void => setText(lines.filter((_, k) => k !== i).join('\n'));

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (!valid) return;
    try {
      const fleet = await create.mutate({
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(chosenModel ? { model: chosenModel } : {}),
        concurrency,
        permission_mode: chosenMode,
        ...(where === 'existing' ? { project_id: projectId } : { project_per_task: freshChoice === 'git' ? { git: { url: git.trim() } } : { template: freshChoice } }),
        ...(how === 'template' ? { template: template.trim(), inputs: lines } : { prompts: lines }),
        ...(shared.trim() ? { system_prompt: shared.trim() } : {}),
      });
      setQueryData(['agents:fleet', fleet.id], fleet);
      invalidateQueries('agents:fleets');
      toast.ok('Fleet launched', `${fleet.tasks.length} ${fleet.tasks.length === 1 ? 'task' : 'tasks'}, ${fleet.concurrency} at a time`);
      onClose();
      navigate(`/agents/fleets/${fleet.id}`);
    } catch {
      /* shown below */
    }
  };
  const capped = create.error instanceof ApiError && create.error.status === 403;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      confirmClose={!create.loading && (text.trim() !== '' || template.trim() !== '' || shared.trim() !== '' || name.trim() !== '')}
      width={760}
      className="ag-batch"
      title={<span className="mp-row"><IconFleet size={22} /> Start a fleet</span>}
      description="Every line becomes a task with its own agent session. They run side by side up to the limit you set; the rest wait in the queue."
      footer={
        <>
          <span className="ag-dialog__hint mp-grow mp-num">
            {lines.length === 0 ? 'Add at least one line.' : `${lines.length} ${lines.length === 1 ? 'task' : 'tasks'}, ${Math.min(concurrency, lines.length)} at a time`}
          </span>
          <DialogClose />
          <Button variant="primary" icon={<RocketIcon size={15} />} loading={create.loading} disabled={lines.length === 0 || tooMany} onClick={() => void submit()}>
            Launch {lines.length > 0 ? lines.length : ''} {lines.length === 1 ? 'task' : 'tasks'}
          </Button>
        </>
      }
    >
      <div className="mp-col ag-form">
        <SandboxNotice info={info} />
        <Field label="Where the agents work">
          <Segmented<Where>
            aria-label="Where the agents work"
            value={where}
            onChange={setWhere}
            options={[{ value: 'existing', label: 'In one project' }, { value: 'fresh', label: 'A fresh project for each task' }]}
          />
        </Field>
        <div className="grid grid--form">
          {where === 'existing' ? (
            projects.length === 0 ? (
              <Callout tone="warn" className="span-2" title="You have no project yet" action={<Link to="/agents" className="mp-btn mp-btn--sm">Go to projects</Link>}>
                Create one first, or give each task a fresh project.
              </Callout>
            ) : (
              <Field label="Project" htmlFor="ag-sb-project" hint="All tasks share this folder, so give them work that does not collide.">
                <Select id="ag-sb-project" value={projectId} onChange={setProjectId} options={projects.map((p) => ({ value: p.id, label: p.name }))} />
              </Field>
            )
          ) : (
            <>
              <Field label="Each project starts from" htmlFor="ag-sb-fresh" hint="The projects are named after the fleet and stay on the Projects page afterwards.">
                <Select<Fresh> id="ag-sb-fresh" value={freshChoice} onChange={setFresh} options={[...templates.map((t) => ({ value: t.id, label: `Template: ${t.name}` })), ...(policy?.git_clone !== false ? [{ value: 'git', label: 'A git clone' }] : [])]} />
              </Field>
              {freshChoice === 'git' && (
                <Field label="Repository URL" htmlFor="ag-sb-git" error={touched ? gitError : null}>
                  <Input id="ag-sb-git" value={git} onChange={(e) => setGit(e.target.value)} placeholder="https://github.com/owner/repo.git" inputMode="url" invalid={touched && !!gitError} />
                </Field>
              )}
            </>
          )}
          <Field label="Model" htmlFor="ag-sb-model">
            {models.length > 0
              ? <Select id="ag-sb-model" value={chosenModel} onChange={setModel} options={models.map((m) => ({ value: m.id, label: m.label || m.id }))} />
              : <Input id="ag-sb-model" value="Server default" readOnly />}
          </Field>
          <Field label="Fleet name" optional htmlFor="ag-sb-name" className="span-2">
            <Input id="ag-sb-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Inventory backlog" maxLength={200} />
          </Field>
        </div>

        <div className="ag-conc">
          <Slider label="Agents at once" min={1} max={maxConcurrency} value={Math.min(concurrency, maxConcurrency)} onChange={setConcurrency} format={(v) => `${v}`} />
          <div className="ag-conc__pads" aria-hidden>
            {Array.from({ length: maxConcurrency }, (_, i) => (
              <i key={i} className={i < concurrency ? (perKey !== null && i >= perKey ? 'is-on is-over' : 'is-on') : ''} />
            ))}
          </div>
          <p className="ag-form__note">
            This server runs at most {maxConcurrency} agents per fleet{perKey !== null ? <> and <strong>{perKey}</strong> agents per account at the same time (sessions you run by hand count too)</> : null}.
            {perKey !== null && concurrency > perKey ? ' Above that, tasks wait in the queue.' : ''} Agents share the model's slots; when those are full they take turns.
          </p>
        </div>

        <Field label="Permission mode" hint={chosenMode === 'ask' ? 'With a fleet, "Ask first" means every task stops and waits on the board until you answer it.' : undefined}>
          <PermissionModePicker value={chosenMode} onChange={setMode} compact {...(policy ? { max: policy.max_mode } : {})} />
          <p className="ag-form__note">{PERMISSION_META[chosenMode].text}</p>
        </Field>

        <Field label="Tasks">
          <Segmented<How>
            aria-label="How tasks are written"
            value={how}
            onChange={setHow}
            options={[{ value: 'prompts', label: 'One prompt per line' }, { value: 'template', label: 'One template, one input per line' }]}
          />
        </Field>
        {how === 'template' && (
          <Field label="Template" htmlFor="ag-sb-template" error={touched ? templateError : null} hint="Every task gets this text with {{input}} replaced by its line.">
            <Textarea id="ag-sb-template" rows={3} value={template} onChange={(e) => setTemplate(e.target.value)} placeholder={'Write a file named {{input}}.md with a one-paragraph description of {{input}}.'} invalid={touched && !!templateError} />
          </Field>
        )}
        <Field
          label={<>{how === 'template' ? 'Inputs' : 'Prompts'} <span className="ag-count mp-num">{lines.length}</span></>}
          htmlFor="ag-sb-prompts"
          hint={imported ? `Imported ${imported}. One per line.` : 'One per line. Paste a list, or import a .txt or .jsonl file.'}
          error={tooMany ? `A fleet holds at most ${maxTasks} tasks on this server; this list has ${lines.length}.` : null}
          action={
            <button type="button" className="ag-linkbtn" onClick={() => fileRef.current?.click()}>
              <FileUp size={13} aria-hidden /> Import file
            </button>
          }
        >
          <Textarea
            id="ag-sb-prompts"
            className="ag-prompts"
            rows={6}
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            placeholder={how === 'template' ? 'alpha\nbeta\ngamma' : 'Add input validation to POST /items and tests for each rejected case\nWrite the users route (list, create, disable) with tests\nDocument every route in docs/api.md with curl examples'}
            invalid={tooMany}
          />
          <input ref={fileRef} type="file" accept=".txt,.jsonl,.json,.md,text/plain" hidden onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = ''; }} />
        </Field>

        {lines.length > 0 && (
          <div className="ag-chips" aria-label="Task preview">
            <AnimatePresence initial={false} mode="popLayout">
              {lines.slice(0, CHIPS).map((p, i) => (
                <motion.span key={`${i}:${p}`} layout className="ag-chip" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={{ duration: 0.16 }}>
                  <b className="mp-num">{i + 1}</b>
                  <span className="mp-truncate" title={p}>{p}</span>
                  <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => removeAt(i)}><X size={12} aria-hidden /></button>
                </motion.span>
              ))}
            </AnimatePresence>
            {lines.length > CHIPS && <span className="ag-chip ag-chip--more mp-num">+{lines.length - CHIPS} more</span>}
          </div>
        )}

        <div className="ag-prefix">
          <button type="button" className="ag-linkbtn" aria-expanded={showShared} onClick={() => setShowShared((v) => !v)}>
            <ChevronDown size={13} aria-hidden className={showShared ? 'is-open' : ''} /> Shared instructions {shared.trim() ? '(set)' : '(optional)'}
          </button>
          {showShared && (
            <Field hint="Added to every agent's system prompt, for example house rules: keep changes small, run the tests, do not touch main.">
              <Textarea rows={3} value={shared} onChange={(e) => setShared(e.target.value)} maxLength={20_000} placeholder="Keep each change small and run the tests before you finish." aria-label="Shared instructions" />
            </Field>
          )}
        </div>

        {create.error && <Callout tone="danger" title={capped ? 'Not allowed' : 'Could not start the fleet'}>{create.error.message}</Callout>}
      </div>
    </Dialog>
  );
}

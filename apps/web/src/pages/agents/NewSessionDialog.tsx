import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { ChevronDown, Play } from 'lucide-react';
import { Button, Callout, Dialog, Field, IconAgent, Input, Kbd, Segmented, Select, Skeleton, Textarea, useToast, DialogClose } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useMutation } from '../../api';
import type { AgentPermissionMode, Project, SessionCreate } from '../../api';
import { SettingLabel } from '../../components/SettingHelp';
import { ModelPicker, PERMISSION_META, PermissionModePicker, SandboxNotice, allowedModes, useAgentsInfo, useLlmModels } from './shared';

const IDEAS = ['Read the code and write a short tour of how it fits together', 'Run the tests and fix whatever is red', 'Find the three riskiest functions and add tests for them'];

/** A title from the first line of the prompt, so lists show something better than "New session". */
export function titleOf(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

export function NewSessionDialog({ project, open, onClose }: { project: Pick<Project, 'id' | 'name' | 'over_quota'>; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const toast = useToast();
  const { models, loading: modelsLoading, error: modelsError } = useLlmModels();
  const info = useAgentsInfo();
  const policy = info.data?.policy;
  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState<AgentPermissionMode | null>(null);
  const [more, setMore] = useState(false);
  const [turns, setTurns] = useState('');
  const [system, setSystem] = useState('');
  /** Swarm mode / orchestrator session (docs/SWARM.md). */
  const [team, setTeam] = useState<'single' | 'auto' | 'always' | 'orchestrator'>('single');
  const [workerModel, setWorkerModel] = useState('');
  const create = useMutation((id: string, body: SessionCreate) => api.projects.createSession(id, body));
  const chosen = model || models[0]?.id || '';
  const modes = allowedModes(policy?.max_mode);
  const fallback = policy && modes.includes(policy.default_mode) ? policy.default_mode : modes[0] ?? 'ask';
  const chosenMode = mode && modes.includes(mode) ? mode : fallback;
  const turnsNumber = turns.trim() === '' ? null : Number(turns);
  const turnsError = turnsNumber !== null && (!Number.isInteger(turnsNumber) || turnsNumber < 1 || (policy && policy.max_turns > 0 ? turnsNumber > policy.max_turns : false)) ? (policy && policy.max_turns > 0 ? `A whole number from 1 to ${policy.max_turns}.` : 'A whole number from 1 up.') : null;

  useEffect(() => {
    if (!open) return;
    setPrompt('');
    setMode(null);
    setMore(false);
    setTurns('');
    setSystem('');
    setTeam('single');
    setWorkerModel('');
    create.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (): Promise<void> => {
    if (turnsError) return;
    const text = prompt.trim();
    try {
      const s = await create.mutate(project.id, {
        ...(text ? { prompt: text, title: titleOf(text) } : {}),
        ...(chosen ? { model: chosen } : {}),
        permission_mode: chosenMode,
        ...(turnsNumber !== null ? { max_turns: turnsNumber } : {}),
        ...(system.trim() ? { system_prompt: system.trim() } : {}),
        ...(team === 'orchestrator' ? { type: 'orchestrator' as const } : team !== 'single' ? { swarm: { mode: team } } : {}),
        ...(team !== 'single' && workerModel ? { worker_model: workerModel } : {}),
      });
      invalidateQueries('agents:project');
      invalidateQueries('agents:sessions');
      toast.ok(text ? 'Session started' : 'Session opened', s.title);
      onClose();
      navigate(`/agents/sessions/${s.id}`);
    } catch {
      /* shown below */
    }
  };
  const capped = create.error instanceof ApiError && create.error.status === 403;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      confirmClose={!create.loading && (prompt.trim() !== '' || system.trim() !== '')}
      width={680}
      title={<span className="mp-row"><IconAgent size={20} /> New session</span>}
      description={<>An agent starts working in <strong>{project.name}</strong> as soon as you send the first message.</>}
      footer={
        <>
          <span className="ag-dialog__hint mp-grow"><Kbd>Ctrl</Kbd> <Kbd>Enter</Kbd> to start</span>
          <DialogClose />
          <Button variant="primary" icon={<Play size={15} />} loading={create.loading} disabled={!!turnsError} onClick={() => void submit()}>
            {prompt.trim() ? 'Start session' : 'Open empty session'}
          </Button>
        </>
      }
    >
      <div className="mp-col ag-form">
        <SandboxNotice info={info.data} />
        {project.over_quota && <Callout tone="warn" title="This project is over its quota">Commands and writes are refused until files are removed. The agent can still read.</Callout>}
        <Field label="What should the agent do?" htmlFor="ag-ns-prompt" hint="Leave it empty to open the session and write the first message there.">
          <Textarea
            id="ag-ns-prompt"
            rows={4}
            autoFocus
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Add pagination metadata to GET /items. Keep the change small and run the tests when you are done."
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </Field>
        {!prompt && (
          <div className="ag-ideas">
            {IDEAS.map((idea) => (
              <button key={idea} type="button" className="ag-idea" onClick={() => setPrompt(idea)}>{idea}</button>
            ))}
          </div>
        )}
        <Field label="Model">
          {models.length > 0 ? (
            <ModelPicker models={models} value={chosen} onChange={setModel} />
          ) : modelsLoading ? (
            <Skeleton style={{ height: 78, borderRadius: 14 }} />
          ) : (
            <Callout tone="warn" title="No chat model is available">{modelsError ? modelsError.message : 'Add or load an LLM on the Models page. The session can be opened, but the agent cannot answer until a model runs.'}</Callout>
          )}
        </Field>
        <Field label="Team" hint={team === 'orchestrator' ? 'A coordinator talks with you and runs worker sessions in parallel; it passes what one worker needs from another.' : team === 'single' ? 'One agent does the work.' : 'Big tasks are split over parallel workers (Auto: only when it pays off) and merged at the end.'}>
          <Segmented<'single' | 'auto' | 'always' | 'orchestrator'>
            size="sm"
            aria-label="Team"
            value={team}
            onChange={setTeam}
            options={[
              { value: 'single', label: 'One agent' },
              { value: 'auto', label: 'Swarm: auto' },
              { value: 'always', label: 'Swarm: always' },
              { value: 'orchestrator', label: 'Orchestrator' },
            ]}
          />
        </Field>
        {team !== 'single' && models.length > 1 && (
          <Field label="Worker model" optional hint={team === 'orchestrator' ? 'The model above coordinates; workers run on this one.' : 'Workers run on this model.'}>
            <Select<string> value={workerModel} onChange={setWorkerModel} aria-label="Worker model" options={[{ value: '', label: 'Same as above' }, ...models.map((m) => ({ value: m.id, label: m.id }))]} />
          </Field>
        )}
        <Field label={<SettingLabel path={`ui.agents.modes.${chosenMode}`} label={`Permission mode: ${chosenMode}`}>Permission mode</SettingLabel>} hint={chosenMode === 'plan' ? 'The agent looks around without changing anything, then shows you a plan to approve.' : policy && policy.max_mode !== 'bypass' ? `This server lets you go up to "${PERMISSION_META[policy.max_mode].label}". The owner sets the cap in Settings.` : undefined}>
          <PermissionModePicker value={chosenMode} onChange={setMode} {...(policy ? { max: policy.max_mode } : {})} />
        </Field>
        <div className="ag-prefix">
          <button type="button" className="ag-linkbtn" aria-expanded={more} onClick={() => setMore((v) => !v)}>
            <ChevronDown size={13} aria-hidden className={more ? 'is-open' : ''} /> More options
          </button>
          {more && (
            <div className="grid grid--form">
              <Field label="Turn limit" optional htmlFor="ag-ns-turns" error={turnsError} hint={`How many model turns one run may take before it stops. Empty: the server default. Server maximum: ${policy ? (policy.max_turns > 0 ? policy.max_turns : 'none') : '—'}.`}>
                <Input id="ag-ns-turns" inputMode="numeric" value={turns} onChange={(e) => setTurns(e.target.value)} placeholder="server default" invalid={!!turnsError} />
              </Field>
              <Field label="Extra instructions" optional htmlFor="ag-ns-system" className="span-2" hint="Added to the agent's system prompt for this session, for example house rules.">
                <Textarea id="ag-ns-system" rows={2} value={system} onChange={(e) => setSystem(e.target.value)} maxLength={20_000} placeholder="Keep changes small. Never touch the migrations folder." />
              </Field>
            </div>
          )}
        </div>
        {create.error && <Callout tone="danger" title={capped ? 'Not allowed' : 'Could not start the session'}>{create.error.message}</Callout>}
      </div>
    </Dialog>
  );
}

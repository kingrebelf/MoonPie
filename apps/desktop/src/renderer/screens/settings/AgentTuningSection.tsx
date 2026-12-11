/**
 * Settings, "Agent tuning": the harness limits that used to be fixed (shared/agent-tuning.ts). Every value has a
 * range, a default, a reset button and a one-line explanation; changes apply to an idle session at its next message
 * and to fleet agents that start afterwards.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Ban,
  Clock,
  Gauge,
  GitBranch,
  Globe,
  Hand,
  Layers,
  ListChecks,
  Network,
  PlugZap,
  Repeat,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Sparkles,
  Timer,
  Users,
  Wand2,
} from 'lucide-react';
import { Badge, Button, Callout, Card, ChipInput, ConfirmDialog, IconButton, Slider, Switch } from '@moonpie/ui';
import { TUNING_RANGES, changedTuningKeys, defaultAgentTuning, isValidHostPattern, type AgentTuning, type AgentTuningKey, type AgentTuningNumberKey } from '../../../shared/agent-tuning';
import { useApp, useSettings } from '../../lib/store';
import { Section } from '../../components/common';
import './agent-tuning.css';

const DEFAULTS = defaultAgentTuning();

function useTuning() {
  const tuning = useSettings().agentTuning;
  const update = useApp((s) => s.updateSettings);
  const set = <K extends AgentTuningKey>(key: K, value: AgentTuning[K]) => void update({ agentTuning: { [key]: value } as Partial<AgentTuning> });
  return { tuning, set, update };
}

function ResetButton({ field }: { field: AgentTuningKey }) {
  const { tuning, set } = useTuning();
  const changed = JSON.stringify(tuning[field]) !== JSON.stringify(DEFAULTS[field]);
  return (
    <span className="tune__reset" data-hidden={!changed || undefined}>
      <IconButton label="Back to the default" size="sm" disabled={!changed} onClick={() => set(field, DEFAULTS[field])} data-testid={`tune-reset-${field}`}>
        <RotateCcw size={13} />
      </IconButton>
    </span>
  );
}

function TuneRow({ field, icon, title, hint, children }: { field: AgentTuningKey; icon: ReactNode; title: string; hint: ReactNode; children: ReactNode }) {
  const { tuning } = useTuning();
  const changed = JSON.stringify(tuning[field]) !== JSON.stringify(DEFAULTS[field]);
  return (
    <div className="setrow tune__row" data-changed={changed || undefined} data-testid={`tune-row-${field}`}>
      <span className="tune__icon" aria-hidden>
        {icon}
      </span>
      <div className="setrow__text">
        <div className="setrow__title">
          {title}
          {changed && <span className="tune__dot" title="Changed from the default" />}
        </div>
        <div className="setrow__hint">{hint}</div>
      </div>
      <div className="setrow__ctl">
        {children}
        <ResetButton field={field} />
      </div>
    </div>
  );
}

/** Slider that shows the value at once and saves shortly after the hand stops moving. */
function TuneSlider({ field, format, auto }: { field: AgentTuningNumberKey; format: (v: number) => string; auto?: { label: string; fallback: number } }) {
  const { tuning, set } = useTuning();
  const range = TUNING_RANGES[field];
  const saved = tuning[field];
  const [local, setLocal] = useState<number>(saved ?? auto?.fallback ?? range.min);
  const timer = useRef<number>(0);
  useEffect(() => {
    if (saved !== null) setLocal(saved);
  }, [saved]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const isAuto = saved === null;
  const name = field.replace(/([A-Z])/g, ' $1').toLowerCase();
  const onChange = (v: number) => {
    const n = range.step < 1 ? Math.round(v * 100) / 100 : v;
    setLocal(n);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => set(field, n as never), 250);
  };
  return (
    <div className="tune__slider" data-testid={`tune-${field}`} data-value={isAuto ? 'auto' : saved}>
      {auto && <Switch checked={isAuto} onChange={(on) => set(field, (on ? null : local) as never)} label={auto.label} aria-label={`Automatic ${name}`} />}
      <div className="tune__track" data-off={isAuto || undefined}>
        <Slider aria-label={name} value={local} min={range.min} max={range.max} step={range.step} disabled={isAuto} onChange={onChange} format={format} />
      </div>
      <span className="tune__value mp-num">{isAuto ? 'auto' : format(local)}</span>
    </div>
  );
}

const pct = (v: number) => `${Math.round(v * 100)} %`;
const times = (v: number) => `${v}×`;
const plain = (v: number) => String(v);
const chars = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k chars` : `${v} chars`);
const secs = (v: number) => (v >= 60 ? `${Math.floor(v / 60)} min${v % 60 ? ` ${v % 60} s` : ''}` : `${v} s`);

/** A picture of the context window: where compaction starts, and how much recent context it keeps. */
function ContextPicture({ tuning }: { tuning: AgentTuning }) {
  const threshold = tuning.compactionThreshold * 100;
  const keep = tuning.keepRecentFraction * 100;
  return (
    <div className="tune__ctx" aria-hidden data-off={!tuning.compactionEnabled || undefined}>
      <div className="tune__ctxbar">
        <span className="tune__ctxold" style={{ width: `${Math.max(0, threshold - keep)}%` }}>
          <Scissors size={11} /> summarised
        </span>
        <span className="tune__ctxkeep" style={{ width: `${keep}%` }}>
          kept
        </span>
        <span className="tune__ctxfree" style={{ width: `${100 - threshold}%` }} />
        <span className="tune__ctxmark" style={{ left: `${threshold}%` }} title="Compaction starts here" />
      </div>
      <div className="tune__ctxlegend tiny muted">
        <span>0</span>
        <span style={{ marginLeft: `calc(${threshold}% - 40px)` }}>
          <Sparkles size={11} /> compacts at {Math.round(threshold)} %
        </span>
        <span className="grow" />
        <span>context window</span>
      </div>
    </div>
  );
}

export function AgentTuningSection() {
  const { tuning, set, update } = useTuning();
  const [confirmReset, setConfirmReset] = useState(false);
  const changed = changedTuningKeys(tuning);
  return (
    <Section>
      <div className="tune__hero" data-testid="tune-hero">
        <span className="tune__heroicon">
          <Wand2 size={22} />
        </span>
        <div className="grow">
          <div className="tune__herotitle">
            Fine-tune how agents work{' '}
            {changed.length > 0 ? (
              <Badge tone="gold" size="sm" data-testid="tune-changed">
                {changed.length} changed
              </Badge>
            ) : (
              <Badge tone="ok" size="sm" icon={<ShieldCheck size={11} />}>
                All defaults
              </Badge>
            )}
          </div>
          <div className="small muted">The defaults suit most models. Changes apply to sessions at their next message and to fleet agents that start afterwards.</div>
        </div>
        <Button size="sm" icon={<RotateCcw size={14} />} disabled={changed.length === 0} onClick={() => setConfirmReset(true)} data-testid="tune-reset-all">
          Reset all
        </Button>
      </div>

      <Card pad variant="flat" className="tune__card">
        <h3 className="tune__group">
          <Layers size={16} /> Context and compaction
        </h3>
        <ContextPicture tuning={tuning} />
        <TuneRow field="compactionEnabled" icon={<Sparkles size={16} />} title="Compact automatically" hint="When the conversation nearly fills the model's context, older turns are summarised so the agent can keep going.">
          <Switch checked={tuning.compactionEnabled} onChange={(v) => set('compactionEnabled', v)} aria-label="Compact automatically" />
        </TuneRow>
        <TuneRow field="compactionThreshold" icon={<Gauge size={16} />} title="Compact at" hint="How full the context may get before it is summarised. Lower is safer; higher keeps more detail.">
          <TuneSlider field="compactionThreshold" format={pct} />
        </TuneRow>
        <TuneRow field="keepRecentFraction" icon={<Layers size={16} />} title="Recent context kept" hint="Share of the window the newest messages keep, word for word, after compaction.">
          <TuneSlider field="keepRecentFraction" format={pct} />
        </TuneRow>
        <TuneRow field="keepRecentMessages" icon={<ListChecks size={16} />} title="Messages before tool output is shortened" hint="Tool results older than this many messages are cut down first, before anything is summarised.">
          <TuneSlider field="keepRecentMessages" format={plain} />
        </TuneRow>
        <TuneRow field="maxOldToolResultChars" icon={<Scissors size={16} />} title="Old tool output shortened to" hint="Size an old tool result is cut down to.">
          <TuneSlider field="maxOldToolResultChars" format={chars} />
        </TuneRow>
      </Card>

      <Card pad variant="flat" className="tune__card">
        <h3 className="tune__group">
          <Repeat size={16} /> Loops and tools
        </h3>
        <TuneRow field="loopNudgeAfter" icon={<Hand size={16} />} title="Nudge after repeats" hint="When the agent makes the same call this many times in a row, it is told to try something else.">
          <TuneSlider field="loopNudgeAfter" format={times} />
        </TuneRow>
        <TuneRow field="loopAbortAfter" icon={<Ban size={16} />} title="Stop after repeats" hint="The run stops after this many identical failing calls. Always at least one more than the nudge.">
          <TuneSlider field="loopAbortAfter" format={times} />
        </TuneRow>
        {tuning.loopAbortAfter <= tuning.loopNudgeAfter && (
          <Callout tone="warn">The agent will stop after {tuning.loopNudgeAfter + 1} repeats, one after the nudge, so it gets a chance to change course.</Callout>
        )}
        <TuneRow field="toolConcurrency" icon={<Network size={16} />} title="Read-only tools at once" hint="Reads, searches and listings the agent may run side by side. Changes always run one at a time.">
          <TuneSlider field="toolConcurrency" format={plain} />
        </TuneRow>
        <TuneRow field="maxToolOutputChars" icon={<Scissors size={16} />} title="Tool output cap" hint="Longest result one tool call may return. Auto scales with the context window (at most 24k characters).">
          <TuneSlider field="maxToolOutputChars" format={chars} auto={{ label: 'Auto', fallback: 24_000 }} />
        </TuneRow>
      </Card>

      <Card pad variant="flat" className="tune__card">
        <h3 className="tune__group">
          <GitBranch size={16} /> Sub-agents
        </h3>
        <TuneRow field="subagentMaxDepth" icon={<GitBranch size={16} />} title="Nesting depth" hint="How many levels of helpers an agent may start. 0 switches sub-agents off.">
          <TuneSlider field="subagentMaxDepth" format={(v) => (v === 0 ? 'off' : String(v))} />
        </TuneRow>
        <TuneRow field="subagentConcurrency" icon={<Users size={16} />} title="Sub-agents at once" hint="Helpers one batch may run side by side. Each one is a model request, so this also loads the server.">
          <TuneSlider field="subagentConcurrency" format={plain} />
        </TuneRow>
        <TuneRow field="subagentMaxTurns" icon={<Repeat size={16} />} title="Turns per sub-agent" hint="Auto gives a helper half of the parent's turns, at least 10, or no limit when the parent has none.">
          <TuneSlider field="subagentMaxTurns" format={plain} auto={{ label: 'Auto', fallback: 25 }} />
        </TuneRow>
      </Card>

      <Card pad variant="flat" className="tune__card">
        <h3 className="tune__group">
          <Globe size={16} /> Web fetch
        </h3>
        <TuneRow
          field="webFetchAllowedHosts"
          icon={<Globe size={16} />}
          title="Always allowed hosts"
          hint={
            <>
              Hosts <code>web_fetch</code> may reach even on a local or private address (for example a wiki on your network). Use <code>*.example.com</code> for subdomains.
            </>
          }
        >
          <div className="tune__chips" data-testid="tune-allowed-hosts">
            <ChipInput value={tuning.webFetchAllowedHosts} onChange={(v) => set('webFetchAllowedHosts', v.map((h) => h.toLowerCase()))} validate={isValidHostPattern} placeholder="wiki.lan, *.corp.example" aria-label="Always allowed hosts" />
          </div>
        </TuneRow>
        <TuneRow field="webFetchBlockedHosts" icon={<Ban size={16} />} title="Blocked hosts" hint="web_fetch always refuses these, even when they are on the allowed list.">
          <div className="tune__chips" data-testid="tune-blocked-hosts">
            <ChipInput value={tuning.webFetchBlockedHosts} onChange={(v) => set('webFetchBlockedHosts', v.map((h) => h.toLowerCase()))} validate={isValidHostPattern} placeholder="tracker.example.com" aria-label="Blocked hosts" />
          </div>
        </TuneRow>
        {tuning.webFetchAllowedHosts.length > 0 && (
          <Callout tone="info">Allowed hosts skip the private-address check, so agents can reach those machines on your network. Only list hosts you trust.</Callout>
        )}
        <TuneRow field="webFetchMaxMb" icon={<Layers size={16} />} title="Largest page" hint="Bigger pages are cut off at this size.">
          <TuneSlider field="webFetchMaxMb" format={(v) => `${v} MB`} />
        </TuneRow>
        <TuneRow field="webFetchTimeoutSec" icon={<Timer size={16} />} title="Time limit" hint="One fetch gives up after this long, redirects included.">
          <TuneSlider field="webFetchTimeoutSec" format={secs} />
        </TuneRow>
      </Card>

      <Card pad variant="flat" className="tune__card">
        <h3 className="tune__group">
          <Hand size={16} /> Ask mode
        </h3>
        <TuneRow field="askModeReadOnlyFree" icon={<ShieldCheck size={16} />} title="Read-only commands run without asking" hint="In Ask mode, commands that only look (ls, cat, git status, …) inside the workspace run at once. Off: every command asks.">
          <Switch checked={tuning.askModeReadOnlyFree} onChange={(v) => set('askModeReadOnlyFree', v)} aria-label="Read-only commands run without asking" />
        </TuneRow>
      </Card>

      <Card pad variant="flat" className="tune__card">
        <h3 className="tune__group">
          <PlugZap size={16} /> Model connection
        </h3>
        <TuneRow field="llmMaxRetries" icon={<Repeat size={16} />} title="Retries" hint="A failed model request (network error, busy server, time-out) is tried again this many times, waiting longer each time.">
          <TuneSlider field="llmMaxRetries" format={(v) => (v === 0 ? 'none' : String(v))} />
        </TuneRow>
        <TuneRow field="llmIdleTimeoutSec" icon={<Clock size={16} />} title="Silence before retrying" hint="If the model sends nothing for this long, the request is retried. Raise it for slow, large models.">
          <TuneSlider field="llmIdleTimeoutSec" format={secs} />
        </TuneRow>
      </Card>

      <ConfirmDialog
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          void update({ agentTuning: defaultAgentTuning() });
        }}
        title="Reset every agent setting?"
        description={`${changed.length} value${changed.length === 1 ? '' : 's'} go back to the default.`}
        confirmLabel="Reset all"
      />
    </Section>
  );
}

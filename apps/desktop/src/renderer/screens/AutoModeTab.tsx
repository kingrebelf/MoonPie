import { useEffect, useMemo, useState } from 'react';
import { Bot, Check, ShieldAlert, Sparkles } from 'lucide-react';
import { Badge, Callout, Checkbox, Field, Segmented, Select, Switch, Textarea } from '@moonpie/ui';
import { AUTO_GROUPS, AUTO_KINDS, AUTO_PRESETS, fullPolicy, matchingPreset, presetPolicy, type AutoChoice, type AutoKind, type AutoReviewerSettings, type ReviewerStrictness } from '../../shared/auto-mode';
import type { PermissionsState } from '../../shared/types';
import { call } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { Section, useModels } from '../components/common';

const ALWAYS_ASKS: string[] = [
  'Anything with sudo or other admin rights',
  'Force pushes, git reset --hard, discarding uncommitted work',
  'Sending files or data to another machine or service (curl -d, scp, rsync to a host)',
  'Reading credentials or writing system folders, dotfiles and your protected paths (these are refused outright)',
  'Machine-wrecking commands such as rm -rf / or formatting a disk (refused outright)',
  'Creating scheduled tasks and changing global memory',
  'Anything a deny or ask rule on the Rules tab covers',
];

const STRICTNESS: { value: ReviewerStrictness; label: string; blurb: string }[] = [
  { value: 'cautious', label: 'Cautious', blurb: 'Lets through only clearly routine, easy-to-undo actions that fit the task.' },
  { value: 'balanced', label: 'Balanced', blurb: 'Lets ordinary development work through; asks when work could be lost, something is published, or the action is off-task.' },
  { value: 'relaxed', label: 'Relaxed', blurb: 'Asks only when an action could do real damage that is hard to undo.' },
];

export function AutoModeTab({ state, onState }: { state: PermissionsState; onState: (s: PermissionsState) => void }) {
  const settings = useSettings();
  const fail = useApp((s) => s.fail);
  const models = useModels(settings.activeServerId);
  const policy = useMemo(() => fullPolicy(state.auto, state.autoApproveWebFetch, state.autoSubmit), [state]);
  const reviewer = state.auto.reviewer;
  const preset = matchingPreset(policy);
  const [instructions, setInstructions] = useState(reviewer.instructions);
  useEffect(() => setInstructions(reviewer.instructions), [reviewer.instructions]);

  const save = (next: { policy?: Record<AutoKind, AutoChoice>; reviewer?: Partial<AutoReviewerSettings> }) =>
    call('permissions.setAuto', { policy: next.policy ?? policy, reviewer: { ...reviewer, ...next.reviewer } }).then(onState, (err) => fail(err, 'Could not save the Auto mode settings'));
  const setKind = (id: AutoKind, allow: boolean) => void save({ policy: { ...policy, [id]: allow ? 'allow' : 'ask' } });

  const modelOptions = [{ value: '', label: "The session's own model" }, ...models.map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label} (${m.id})` }))];
  if (reviewer.model && !models.some((m) => m.id === reviewer.model)) modelOptions.push({ value: reviewer.model, label: reviewer.model });
  const allowedCount = AUTO_KINDS.filter((k) => policy[k.id] === 'allow').length;

  return (
    <div className="stack stack--loose" data-testid="perm-auto">
      <Callout tone="info" title="What Auto means is up to you">
        Tick what an agent in Auto mode may do without asking. Unticked kinds ask, like before. Ask mode and Don't ask are not changed by this page, and deny rules, ask rules and protected paths still win over every box here. Changes apply from the next message of each session.
      </Callout>

      <Section title="Start from a preset" description="Then fine-tune any box below. A preset only sets the boxes; it is not remembered by itself.">
        <div className="grid grid--3">
          {AUTO_PRESETS.map((p) => (
            <button key={p.id} type="button" className="tile pm-mode" data-selected={preset === p.id} data-tone={p.id === 'hands_off' ? 'danger' : p.id === 'standard' ? 'ok' : undefined} onClick={() => void save({ policy: presetPolicy(p.id) })} data-testid={`perm-auto-preset-${p.id}`}>
              {preset === p.id && (
                <span className="tile__check">
                  <Check size={13} strokeWidth={3} />
                </span>
              )}
              <span className="tile__title">{p.label}</span>
              <span className="pm-mode__short">{p.allow.length} kinds run without asking</span>
              <span className="tile__desc">{p.blurb}</span>
            </button>
          ))}
        </div>
        <p className="muted small" data-testid="perm-auto-summary">
          {preset ? `Matches the ${AUTO_PRESETS.find((p) => p.id === preset)!.label} preset.` : 'Custom.'} {allowedCount} of {AUTO_KINDS.length} kinds run without asking.
        </p>
      </Section>

      {AUTO_GROUPS.map((g) => (
        <Section key={g.id} title={g.label} description={g.blurb}>
          <div className="pm-auto-list">
            {AUTO_KINDS.filter((k) => k.group === g.id).map((k) => {
              const on = policy[k.id] === 'allow';
              return (
                <div key={k.id} className="pm-auto-row" data-on={on} data-testid="perm-auto-kind" data-kind={k.id}>
                  <Switch
                    checked={on}
                    onChange={(v) => setKind(k.id, v)}
                    label={
                      <span className="row" style={{ gap: 8 }}>
                        {k.label}
                        {on && k.risky && (
                          <Badge size="sm" tone="gold" outline>
                            use with care
                          </Badge>
                        )}
                        {on !== (k.default === 'allow') && (
                          <Badge size="sm" tone="neutral">
                            changed
                          </Badge>
                        )}
                      </span>
                    }
                    description={
                      <>
                        {k.detail}
                        {k.examples && <span className="pm-auto-ex mono">{k.examples}</span>}
                      </>
                    }
                  />
                </div>
              );
            })}
          </div>
        </Section>
      ))}

      <Section title="Let a model make the call" description="For whatever still asks: a reviewer model reads the action and what you asked for, and either lets it run or hands it to you as usual.">
        <div className="pm-protect" data-on={reviewer.enabled} data-testid="perm-auto-reviewer">
          <div className="pm-protect__head">
            <span className="pm-protect__icon">
              <Bot size={20} />
            </span>
            <div className="grow">
              <h3>Auto mode reviewer</h3>
              <p className="muted small">It can only let an action through or pass it to you; it never blocks anything, and it never sees actions that a rule, protected path or the danger list decides. Every action it lets through is written to the Decision log. Each review is one short extra request to the model, which adds a few seconds.</p>
            </div>
            <div data-testid="perm-auto-reviewer-toggle" data-on={reviewer.enabled}>
              <Switch checked={reviewer.enabled} onChange={(v) => void save({ reviewer: { enabled: v } })} aria-label="Auto mode reviewer" />
            </div>
          </div>
          {reviewer.enabled && (
            <div className="stack">
              <div className="grid grid--2">
                <Field label="Reviewer model" hint="A small, quick model is fine. The session's own model needs no extra memory.">
                  <Select value={reviewer.model ?? ''} onChange={(v) => void save({ reviewer: { model: v || null } })} options={modelOptions} data-testid="perm-auto-reviewer-model" />
                </Field>
                <Field label="How strict" hint={STRICTNESS.find((s) => s.value === reviewer.strictness)?.blurb}>
                  <Segmented<ReviewerStrictness> value={reviewer.strictness} onChange={(v) => void save({ reviewer: { strictness: v } })} options={STRICTNESS.map((s) => ({ value: s.value, label: s.label }))} aria-label="How strict" />
                </Field>
              </div>
              <Checkbox
                checked={reviewer.includeDangerous}
                onChange={(v) => void save({ reviewer: { includeDangerous: v } })}
                label="Also review actions on the danger list (recursive deletes outside your boxes, force pushes, sudo). Refused actions stay refused."
              />
              <Field label="Your guidance for the reviewer" hint="Plain words, for example: never touch the prod folder; installing Python packages is always fine; ask before anything on gpu-box restarts a service." optional>
                <Textarea rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} onBlur={() => instructions.trim() !== reviewer.instructions && void save({ reviewer: { instructions: instructions.trim() } })} maxLength={4000} data-testid="perm-auto-reviewer-instructions" />
              </Field>
            </div>
          )}
        </div>
      </Section>

      <Section title="Always asks, whatever you tick" description="The reviewer can be allowed to judge some of these; the refused ones never run.">
        <div className="pm-protect__grid">
          {ALWAYS_ASKS.map((t) => (
            <div key={t} className="pm-protect__item">
              <ShieldAlert size={15} />
              <span>{t}</span>
            </div>
          ))}
        </div>
        <p className="muted small">
          <Sparkles size={13} /> The command check reads each part of a command: <span className="mono">rm -rf dist &amp;&amp; npm install</span> runs only when both deleting folders and installing packages are ticked.
        </p>
      </Section>
    </div>
  );
}

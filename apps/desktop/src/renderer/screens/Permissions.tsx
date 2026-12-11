import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowRightLeft,
  Ban,
  Bot,
  Check,
  SlidersHorizontal,
  CircleHelp,
  FolderPlus,
  Hand,
  History,
  ListChecks,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { Badge, Button, Callout, ChipInput, ConfirmDialog, EmptySearch, EmptyState, IconButton, Input, Menu, Select, Spinner, SuccessSlice, Switch, Tabs, Tooltip } from '@moonpie/ui';
import { formatDateTime } from '@moonpie/ui/format';
import { PERMISSION_MODES, modeLabel, workspaceKey, type EnvSpec, type PermissionLogEntry, type PermissionMode, type PermissionsState, type RuleSet, type Settings } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { BypassConfirm, MODE_ICONS, PageHeader, Section, useAsync } from '../components/common';
import { EnvPicker } from '../components/EnvPicker';
import { DesktopHelp } from '../components/HelpTip';
import { AutoModeTab } from './AutoModeTab';
import './permissions.css';

type Tab = 'modes' | 'auto' | 'rules' | 'protected' | 'log';
type Kind = keyof RuleSet;
const KINDS: Kind[] = ['allow', 'ask', 'deny'];

const KIND_META: Record<Kind, { label: string; blurb: string; icon: ReactNode; tone: 'ok' | 'gold' | 'danger' }> = {
  allow: { label: 'Allow', blurb: 'Runs without asking.', icon: <Check size={15} strokeWidth={3} />, tone: 'ok' },
  ask: { label: 'Ask', blurb: 'Always asks, even in Auto.', icon: <ShieldQuestion size={15} />, tone: 'gold' },
  deny: { label: 'Deny', blurb: "Never runs, even in Don't ask.", icon: <Ban size={15} />, tone: 'danger' },
};

/* ------------------------------------------------------------------ modes */

type Cell = 'run' | 'ask' | 'mixed';
// The Auto column is the built-in default; Settings > Permissions > Auto mode changes it row by row.
const MATRIX: { what: string; detail: string; ask: Cell; auto: Cell; bypass: Cell; note?: string }[] = [
  { what: 'Read files in the workspace', detail: 'read, grep, glob, ls', ask: 'run', auto: 'run', bypass: 'run' },
  { what: 'Read-only commands in the workspace', detail: 'ls, git status, grep', ask: 'run', auto: 'run', bypass: 'run' },
  { what: 'Edit or create files in the workspace', detail: 'edit, write', ask: 'ask', auto: 'run', bypass: 'run' },
  { what: 'Builds, tests and ordinary commands', detail: 'npm test, mkdir, git commit', ask: 'ask', auto: 'run', bypass: 'run' },
  { what: 'Risky or unknown commands', detail: 'rm, npm install, git push, sudo', ask: 'ask', auto: 'ask', bypass: 'run' },
  { what: 'Anything outside the workspace', detail: 'reading or writing other folders', ask: 'ask', auto: 'ask', bypass: 'run' },
  { what: 'Network', detail: 'web_fetch, curl', ask: 'ask', auto: 'mixed', bypass: 'run', note: 'Web search runs; fetching a page asks unless you allow it under Protected paths.' },
  { what: 'Agent browser', detail: 'open a page, send a form', ask: 'ask', auto: 'mixed', bypass: 'run', note: 'Reading, clicking and typing run; opening a page asks like web_fetch; sending a form always asks unless you allow it.' },
  { what: 'Computer control', detail: 'click, type, scroll', ask: 'ask', auto: 'ask', bypass: 'run', note: 'Only in sessions where you switched computer control on.' },
  { what: 'MCP tools', detail: 'tools of connected servers', ask: 'mixed', auto: 'mixed', bypass: 'run', note: 'Tools a server marks read-only run; the others ask.' },
];

function CellMark({ cell }: { cell: Cell }) {
  if (cell === 'run')
    return (
      <span className="pm-cell" data-cell="run">
        <Check size={13} strokeWidth={3} /> Runs
      </span>
    );
  if (cell === 'ask')
    return (
      <span className="pm-cell" data-cell="ask">
        <Hand size={13} /> Asks
      </span>
    );
  return (
    <span className="pm-cell" data-cell="mixed">
      <CircleHelp size={13} /> Depends
    </span>
  );
}

function ModesTab() {
  const settings = useSettings();
  const updateSettings = useApp((s) => s.updateSettings);
  const sessions = useApp((s) => s.sessions);
  const fleets = useApp((s) => s.fleets);
  const upsert = useApp((s) => s.upsertSession);
  const openSession = useApp((s) => s.openSession);
  const setActiveFleet = useApp((s) => s.setActiveFleet);
  const go = useApp((s) => s.go);
  const fail = useApp((s) => s.fail);
  const [confirm, setConfirm] = useState(false);
  const current = settings.defaults.permissionMode;

  const bypassSessions = Object.values(sessions).filter((s) => s.permissionMode === 'bypass' && !s.archived);
  const bypassFleets = Object.values(fleets).filter((f) => f.permissionMode === 'bypass' && f.state === 'running');

  const setDefault = (mode: PermissionMode) => void updateSettings({ defaults: { permissionMode: mode } });
  const calm = async (id: string) => {
    try {
      upsert(await call('sessions.setMode', { sessionId: id, mode: 'ask' }));
    } catch (err) {
      fail(err);
    }
  };

  return (
    <div className="stack stack--loose">
      <Section title="Default for new sessions" description="Each session can switch at any time from the button under its message box.">
        <div className="grid grid--3">
          {PERMISSION_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className="tile pm-mode"
              data-selected={current === m.id}
              data-tone={m.id === 'bypass' ? 'danger' : m.id === 'auto' ? 'ok' : undefined}
              onClick={() => (m.id === 'bypass' && current !== 'bypass' ? setConfirm(true) : setDefault(m.id))}
              data-testid={`perm-mode-${m.id}`}
            >
              {current === m.id && (
                <span className="tile__check">
                  <Check size={13} strokeWidth={3} />
                </span>
              )}
              <span className="tile__icon">{MODE_ICONS[m.id](20)}</span>
              <span className="tile__title">{m.label}</span>
              <span className="pm-mode__short">{m.short}</span>
              <span className="tile__desc">{m.blurb}</span>
            </button>
          ))}
        </div>
      </Section>

      {(bypassSessions.length > 0 || bypassFleets.length > 0) && (
        <Section title="Running without prompts right now" description="These agents are in Don't ask mode.">
          <div className="stack stack--tight" data-testid="perm-bypass-list">
            {bypassSessions.map((s) => (
              <div key={s.id} className="listrow pm-bypass">
                <span className="listrow__icon pm-bypass__icon">
                  <Zap size={16} />
                </span>
                <span className="grow truncate">
                  <span className="listrow__title">{s.title}</span>
                  <span className="listrow__sub"> {s.envLabel}{s.running ? ' · working now' : ''}</span>
                </span>
                <Button size="sm" variant="ghost" onClick={() => void openSession(s.id)}>
                  Open
                </Button>
                <Button size="sm" icon={<Hand size={14} />} onClick={() => void calm(s.id)} data-testid="perm-bypass-calm">
                  Switch to Ask
                </Button>
              </div>
            ))}
            {bypassFleets.map((f) => (
              <div key={f.id} className="listrow pm-bypass">
                <span className="listrow__icon pm-bypass__icon">
                  <Zap size={16} />
                </span>
                <span className="grow truncate">
                  <span className="listrow__title">Fleet: {f.name}</span>
                  <span className="listrow__sub"> {f.stats.running} running, {f.stats.queued} queued</span>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    go('fleet');
                    setActiveFleet(f.id);
                  }}
                >
                  Open
                </Button>
                <Tooltip content="A fleet keeps the mode it was launched with. Stopping it is the way to end that.">
                  <Button size="sm" variant="danger" onClick={() => void call('fleet.cancel', { fleetId: f.id }).catch(fail)}>
                    Stop fleet
                  </Button>
                </Tooltip>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section title="What happens in each mode" description="Rules can change any row: a deny rule always wins, an ask rule beats an allow rule. The Auto column shows the defaults; the Auto mode tab changes them kind by kind.">
        <div className="pm-matrix" role="table" aria-label="What happens in each mode">
          <div className="pm-matrix__row pm-matrix__row--head" role="row">
            <span role="columnheader">The agent wants to…</span>
            {PERMISSION_MODES.map((m) => (
              <span key={m.id} role="columnheader" className="pm-matrix__mode" data-mode={m.id} data-current={current === m.id}>
                {MODE_ICONS[m.id](14)} {m.label}
                <DesktopHelp helpKey={`ui.desktop.modes.${m.id}`} label={m.label} />
              </span>
            ))}
          </div>
          {MATRIX.map((r) => (
            <div key={r.what} className="pm-matrix__row" role="row">
              <span role="cell">
                <strong>{r.what}</strong>
                <span className="muted tiny mono"> {r.detail}</span>
                {r.note && <span className="pm-matrix__note">{r.note}</span>}
              </span>
              <span role="cell" data-current={current === 'ask'}>
                <CellMark cell={r.ask} />
              </span>
              <span role="cell" data-current={current === 'auto'}>
                <CellMark cell={r.auto} />
              </span>
              <span role="cell" data-current={current === 'bypass'}>
                <CellMark cell={r.bypass} />
              </span>
            </div>
          ))}
        </div>
        <p className="muted small">
          The command check is a convenience for fewer prompts, not a sandbox. For work you do not trust, stay in Ask or run the agent in a container or virtual machine. Task lists, memory, skills and sub-agents never ask on their own.
        </p>
      </Section>

      <BypassConfirm
        open={confirm}
        onClose={() => setConfirm(false)}
        subject="every new session"
        onConfirm={() => {
          setConfirm(false);
          setDefault('bypass');
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ rules */

const TOOLS: { id: string; label: string; hint: string; placeholder: string }[] = [
  { id: 'bash', label: 'bash · shell command', hint: 'npm test:* matches the command and anything after it; * is a wildcard on the whole line.', placeholder: 'npm test:*' },
  { id: 'edit', label: 'edit · change a file', hint: 'A path glob, relative to the workspace or absolute.', placeholder: 'src/**' },
  { id: 'write', label: 'write · create a file', hint: 'A path glob, relative to the workspace or absolute.', placeholder: 'docs/**' },
  { id: 'read', label: 'read · read a file', hint: 'A path glob; ~ is your home folder.', placeholder: '~/notes/**' },
  { id: 'web_fetch', label: 'web_fetch · open a page', hint: 'domain:host covers that host and its subdomains.', placeholder: 'domain:docs.example.com' },
  { id: 'browser', label: 'browser · agent browser', hint: 'domain:host covers opening pages there; submit:host covers sending forms on that host.', placeholder: 'submit:github.com' },
  { id: 'web_search', label: 'web_search · search the web', hint: 'Leave the pattern empty to match every search.', placeholder: '' },
  { id: 'notify_me', label: 'notify_me · message you on your chat apps', hint: 'Leave the pattern empty: every message goes only to your own linked chats.', placeholder: '' },
  { id: 'schedule_task', label: 'schedule_task · draft a scheduled task', hint: 'The pattern is the schedule name. A deny rule stops agents from drafting schedules at all.', placeholder: 'Morning digest' },
  { id: 'computer', label: 'computer · screen and input', hint: 'One action: screenshot, click, type, key, scroll, drag, move.', placeholder: 'screenshot' },
  { id: 'mcp', label: 'MCP tool', hint: 'Write the full tool name; mcp__server__* covers a whole server.', placeholder: 'mcp__github__*' },
];

const EXAMPLES: { rule: string; kind: Kind; what: string }[] = [
  { rule: 'bash(npm test:*)', kind: 'allow', what: 'run the tests' },
  { rule: 'bash(git status:*)', kind: 'allow', what: 'look at git state' },
  { rule: 'edit(src/**)', kind: 'allow', what: 'edit under src/' },
  { rule: 'web_fetch(domain:docs.python.org)', kind: 'allow', what: 'read one site' },
  { rule: 'browser(domain:wikipedia.org)', kind: 'allow', what: 'browse one site' },
  { rule: 'bash(git push:*)', kind: 'ask', what: 'always confirm a push' },
  { rule: 'bash(rm:*)', kind: 'deny', what: 'never delete with rm' },
  { rule: 'write(migrations/**)', kind: 'deny', what: 'keep migrations untouched' },
];

export function scopeLabel(scope: string, settings: Settings, home: string): string {
  if (scope === 'global') return 'Everywhere (global)';
  if (scope.startsWith('local:')) {
    const p = scope.slice(6);
    return p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
  }
  if (scope.startsWith('ssh:')) {
    const rest = scope.slice(4);
    const i = rest.indexOf(':');
    const host = settings.ssh.hosts.find((h) => h.id === rest.slice(0, i));
    return `${host?.name ?? 'removed host'}:${rest.slice(i + 1)}`;
  }
  if (scope.startsWith('project:')) return `Server project ${scope.split(':').slice(2).join(':')}`;
  return scope;
}

const emptyRules = (): RuleSet => ({ allow: [], ask: [], deny: [] });
const sameRules = (a: RuleSet, b: RuleSet) => KINDS.every((k) => a[k].length === b[k].length && a[k].every((r, i) => r === b[k][i]));

function RulesTab({ state, onState }: { state: PermissionsState; onState: (s: PermissionsState) => void }) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const [scope, setScope] = useState('global');
  const [extraScopes, setExtraScopes] = useState<string[]>([]);
  const [draft, setDraft] = useState<RuleSet>(state.global);
  const [kind, setKind] = useState<Kind>('allow');
  const [text, setText] = useState('');
  const [check, setCheck] = useState<{ ok: boolean; error?: string } | null>(null);
  const [tool, setTool] = useState('bash');
  const [pattern, setPattern] = useState('');
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);

  const scopes = useMemo(() => ['global', ...new Set([...Object.keys(state.workspaces), ...extraScopes])], [state.workspaces, extraScopes]);
  const saved = scope === 'global' ? state.global : (state.workspaces[scope] ?? emptyRules());
  const dirty = !sameRules(draft, saved);

  // Load the scope's rules when the scope changes or after a save; unsaved edits are kept otherwise.
  useEffect(() => {
    setDraft(scope === 'global' ? state.global : (state.workspaces[scope] ?? emptyRules()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, state]);

  useEffect(() => {
    const rule = text.trim();
    if (!rule) return setCheck(null);
    let live = true;
    const timer = setTimeout(() => {
      call('permissions.checkRule', { rule }).then(
        (res) => live && setCheck(res),
        () => live && setCheck(null),
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [text]);

  const tooldef = TOOLS.find((t) => t.id === tool)!;
  const build = () => {
    const p = pattern.trim();
    setText(tool === 'mcp' ? p || 'mcp__server__*' : p ? `${tool}(${p})` : tool);
  };

  const add = async () => {
    const rule = text.trim();
    if (!rule) return;
    const res = await call('permissions.checkRule', { rule }).catch(() => ({ ok: false, error: 'Could not check the rule.' }));
    setCheck(res);
    if (!res.ok) return;
    setDraft((d) => {
      const next: RuleSet = { allow: d.allow.filter((r) => r !== rule), ask: d.ask.filter((r) => r !== rule), deny: d.deny.filter((r) => r !== rule) };
      next[kind] = [...next[kind], rule];
      return next;
    });
    setText('');
    setCheck(null);
  };
  const remove = (k: Kind, rule: string) => setDraft((d) => ({ ...d, [k]: d[k].filter((r) => r !== rule) }));
  const move = (from: Kind, to: Kind, rule: string) => setDraft((d) => ({ ...d, [from]: d[from].filter((r) => r !== rule), [to]: [...d[to].filter((r) => r !== rule), rule] }));

  const save = async () => {
    setSaving(true);
    try {
      onState(await call('permissions.setRules', { scope, rules: draft }));
      toast('ok', 'Rules saved', 'They apply from the next message of each session.');
    } catch (err) {
      fail(err, 'Could not save the rules');
    } finally {
      setSaving(false);
    }
  };

  const addWorkspace = (env: EnvSpec) => {
    const key = workspaceKey(env);
    setExtraScopes((s) => (s.includes(key) ? s : [...s, key]));
    setScope(key);
  };

  const total = draft.allow.length + draft.ask.length + draft.deny.length;

  return (
    <div className="stack stack--loose">
      <div className="pm-scopebar">
        <div className="pm-scopebar__pick">
          <label className="mp-eyebrow" htmlFor="perm-scope">
            Rules for
          </label>
          <Select id="perm-scope" value={scope} onChange={setScope} options={scopes.map((s) => ({ value: s, label: scopeLabel(s, settings, home) }))} data-testid="perm-scope" />
          <Button icon={<FolderPlus size={15} />} onClick={() => setPicker(true)} data-testid="perm-scope-add">
            Add a workspace
          </Button>
          {scope !== 'global' && (
            <Tooltip content="Delete every rule of this workspace">
              <IconButton label="Remove this workspace's rules" onClick={() => setRemoving(true)} data-testid="perm-scope-remove">
                <Trash2 size={15} />
              </IconButton>
            </Tooltip>
          )}
        </div>
        <div className="row">
          {dirty && (
            <Badge tone="gold" dot>
              Unsaved changes
            </Badge>
          )}
          <Button variant="ghost" icon={<Undo2 size={15} />} disabled={!dirty} onClick={() => setDraft(saved)}>
            Revert
          </Button>
          <Button variant="primary" icon={<Save size={15} />} disabled={!dirty} loading={saving} onClick={() => void save()} data-testid="perm-save">
            Save rules
          </Button>
        </div>
      </div>
      <p className="muted small pm-scopehint">
        {scope === 'global'
          ? 'Global rules apply in every folder, host and project. "Always allow, everywhere" in an approval prompt adds a rule here.'
          : 'Workspace rules apply only when an agent works in this place, on top of the global rules.'}
      </p>

      <div className="pm-add">
        <div className="pm-add__row">
          <Select<Kind> value={kind} onChange={setKind} options={KINDS.map((k) => ({ value: k, label: KIND_META[k].label }))} aria-label="List" data-testid="perm-rule-kind" style={{ width: 110 }} />
          <Input
            className="mono grow"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="tool(pattern), for example bash(npm test:*)"
            spellCheck={false}
            invalid={check?.ok === false}
            onKeyDown={(e) => e.key === 'Enter' && void add()}
            aria-label="Rule"
            data-testid="perm-rule-input"
          />
          <Button variant="primary" icon={<Plus size={15} />} disabled={!text.trim() || check?.ok === false} onClick={() => void add()} data-testid="perm-rule-add">
            Add rule
          </Button>
        </div>
        <div className="pm-add__status" data-testid="perm-rule-check" data-ok={check ? String(check.ok) : undefined}>
          {check?.ok === false ? (
            <span style={{ color: 'var(--mp-danger)' }}>{check.error}</span>
          ) : check?.ok ? (
            <span style={{ color: 'var(--mp-ok)' }}>Valid rule. It will go to the {KIND_META[kind].label} list.</span>
          ) : (
            <span className="muted">A rule is a tool name, optionally with a pattern in brackets. A bare tool name matches every call of that tool.</span>
          )}
        </div>
        <div className="pm-add__helper">
          <span className="mp-eyebrow">Build one</span>
          <Select size="sm" value={tool} onChange={setTool} options={TOOLS.map((t) => ({ value: t.id, label: t.label }))} aria-label="Tool" data-testid="perm-helper-tool" style={{ width: 220 }} />
          <Input size="sm" className="mono grow" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder={tooldef.placeholder || 'no pattern needed'} spellCheck={false} aria-label="Pattern" onKeyDown={(e) => e.key === 'Enter' && build()} data-testid="perm-helper-pattern" />
          <Button size="sm" onClick={build} data-testid="perm-helper-use">
            Use
          </Button>
        </div>
        <div className="muted tiny">{tooldef.hint}</div>
        <div className="pm-examples">
          <span className="mp-eyebrow">Examples</span>
          {EXAMPLES.map((e) => (
            <Tooltip key={e.rule} content={`${KIND_META[e.kind].label}: ${e.what}`}>
              <button
                type="button"
                className="pm-example"
                data-kind={e.kind}
                onClick={() => {
                  setText(e.rule);
                  setKind(e.kind);
                }}
              >
                {e.rule}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      <div className="pm-columns" data-testid="perm-rules" data-total={total}>
        {KINDS.map((k) => (
          <div key={k} className="pm-col" data-kind={k}>
            <div className="pm-col__head">
              <span className="pm-col__icon">{KIND_META[k].icon}</span>
              <div className="grow">
                <div className="pm-col__title">
                  {KIND_META[k].label} <span className="muted mp-num">{draft[k].length}</span>
                </div>
                <div className="muted tiny">{KIND_META[k].blurb}</div>
              </div>
            </div>
            <div className="pm-col__list">
              {draft[k].length === 0 ? (
                <div className="pm-col__empty muted small">No {KIND_META[k].label.toLowerCase()} rules.</div>
              ) : (
                draft[k].map((rule) => (
                  <div key={rule} className="pm-rule" data-testid="perm-rule" data-kind={k} data-rule={rule} data-new={!saved[k].includes(rule) || undefined}>
                    <span className="mono pm-rule__text selectable" title={rule}>
                      {rule}
                    </span>
                    <Menu
                      label={`Move ${rule}`}
                      items={KINDS.filter((x) => x !== k).map((x) => ({ id: x, label: `Move to ${KIND_META[x].label}`, onSelect: () => move(k, x, rule) }))}
                      trigger={
                        <button type="button" className="pm-rule__btn" aria-label={`Move ${rule} to another list`} data-testid="perm-rule-move">
                          <ArrowRightLeft size={13} />
                        </button>
                      }
                    />
                    <button type="button" className="pm-rule__btn" aria-label={`Remove ${rule}`} onClick={() => remove(k, rule)} data-testid="perm-rule-remove">
                      <X size={14} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        ))}
      </div>

      <Callout tone="info" title="Which rule wins">
        Protected paths are checked first and cannot be overridden. Then <strong>deny</strong> beats <strong>ask</strong>, and ask beats <strong>allow</strong>. For shell commands, an allow rule covers a compound command only when every part is allowed or read-only: <span className="mono">bash(npm test:*)</span> allows <span className="mono">npm test | tail</span> but not <span className="mono">npm test &amp;&amp; rm -rf x</span>. Deny and ask rules match when any part of the command matches.
      </Callout>

      <EnvPicker open={picker} onClose={() => setPicker(false)} value={null} onPick={addWorkspace} title="Rules for which workspace?" />
      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        title="Remove this workspace's rules?"
        description={`Every rule saved for ${scopeLabel(scope, settings, home)} is deleted. Global rules stay.`}
        confirmLabel="Remove rules"
        danger
        onConfirm={() => {
          const gone = scope;
          setRemoving(false);
          setExtraScopes((s) => s.filter((x) => x !== gone));
          setScope('global');
          call('permissions.removeWorkspace', { scope: gone }).then(onState, (err) => fail(err));
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------- protected */

const BUILT_IN: { title: string; detail: string }[] = [
  { title: 'Credentials, read or written', detail: '~/.ssh, ~/.aws, ~/.gnupg, .env files, private keys and key stores outside the workspace (a key handed to ssh -i still works)' },
  { title: 'Dotfiles in your home folder', detail: '~/.bashrc, ~/.profile, ~/.gitconfig and the like' },
  { title: 'System folders', detail: '/etc, /usr, /bin, /boot, C:\\Windows and other operating-system paths' },
  { title: 'Git hooks', detail: '.git/hooks, which run code on your next commit' },
  { title: "Moon-Pie's own permission files", detail: 'so an agent cannot grant itself rules' },
  { title: 'Machine-wrecking commands', detail: 'rm -rf /, rm -rf ~, mkfs, dd to a disk, fork bombs' },
];

function ProtectedTab({ state, onState }: { state: PermissionsState; onState: (s: PermissionsState) => void }) {
  const fail = useApp((s) => s.fail);
  const [confirmOff, setConfirmOff] = useState(false);
  const p = state.protectedPaths;
  const apply = (enabled: boolean, extra: string[], autoApproveWebFetch?: boolean) => call('permissions.setProtected', { enabled, extra, ...(autoApproveWebFetch === undefined ? {} : { autoApproveWebFetch }) }).then(onState, (err) => fail(err, 'Could not save'));

  return (
    <div className="stack stack--loose">
      <div className="pm-protect" data-on={p.enabled}>
        <div className="pm-protect__head">
          <span className="pm-protect__icon">
            <Lock size={20} />
          </span>
          <div className="grow">
            <h3>Protected paths</h3>
            <p className="muted small">A hard stop that applies in every mode, including Don't ask, and that no allow rule can lift.</p>
          </div>
          <div data-testid="perm-protected-toggle" data-on={p.enabled}>
            <Switch checked={p.enabled} onChange={(v) => (v ? void apply(true, p.extra) : setConfirmOff(true))} aria-label="Protected paths" />
            <DesktopHelp helpKey="ui.desktop.protected_paths" label="Protected paths" chip />
          </div>
        </div>
        <div className="pm-protect__grid">
          {BUILT_IN.map((b) => (
            <div key={b.title} className="pm-protect__item">
              <ShieldCheck size={15} />
              <span>
                <strong>{b.title}</strong>
                <span className="muted small"> {b.detail}</span>
              </span>
            </div>
          ))}
        </div>
        {!p.enabled && (
          <Callout tone="danger" title="The built-in protection is off">
            Agents can read and write credentials, dotfiles and system folders whenever the mode or a rule allows it.
          </Callout>
        )}
      </div>

      <Section title="Your own protected paths" description="Globs that agents may never write to, relative to the workspace or absolute. Press Enter after each one.">
        <div data-testid="perm-protected-extra">
          <ChipInput value={p.extra} onChange={(extra) => void apply(p.enabled, extra)} placeholder={p.enabled ? 'migrations/**, secrets/**, /var/lib/app/**' : 'Turn protected paths on to add your own'} aria-label="Extra protected paths" suggestions={['migrations/**', 'secrets/**', '**/*.pem', 'infra/prod/**']} />
        </div>
        {!p.enabled && p.extra.length > 0 && <p className="muted small">These are kept but not enforced while protected paths are off.</p>}
      </Section>

      <Section title="Web pages in Auto mode">
        <div className="pm-option" data-testid="perm-webfetch-toggle">
          <Switch
            checked={state.autoApproveWebFetch}
            onChange={(v) => void apply(p.enabled, p.extra, v)}
            label="Fetch public web pages without asking in Auto mode"
            description="Off by default: a page can carry instructions written to mislead an agent. Private and local addresses are always refused."
          />
        </div>
      </Section>

      <ConfirmDialog
        open={confirmOff}
        onClose={() => setConfirmOff(false)}
        title="Turn protected paths off?"
        description="Credentials, dotfiles, system folders and git hooks lose their hard protection in every session, including ones in Don't ask mode."
        confirmLabel="Turn off"
        danger
        onConfirm={() => {
          setConfirmOff(false);
          void apply(false, p.extra);
        }}
      />
    </div>
  );
}

/* -------------------------------------------------------------------- log */

const DECISION_META: Record<PermissionLogEntry['decision'], { label: string; tone: 'ok' | 'accent' | 'danger' }> = {
  allow_once: { label: 'Approved once', tone: 'ok' },
  allow_always: { label: 'Always allowed', tone: 'accent' },
  deny: { label: 'Denied', tone: 'danger' },
  reviewer_allow: { label: 'Reviewer allowed', tone: 'accent' },
};

function LogTab() {
  const fail = useApp((s) => s.fail);
  const approvals = useApp((s) => s.approvals.length);
  const log = useAsync(() => call('permissions.log', { limit: 1000 }), []);
  const [filter, setFilter] = useState<'all' | PermissionLogEntry['decision']>('all');
  const [query, setQuery] = useState('');
  const [clearing, setClearing] = useState(false);

  // A decision was just made somewhere: the count of waiting approvals changed.
  useEffect(() => {
    const t = setTimeout(log.reload, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvals]);

  const entries = log.data?.entries ?? [];
  const q = query.trim().toLowerCase();
  const rows = entries.filter((e) => (filter === 'all' || e.decision === filter) && (!q || `${e.label} ${e.tool} ${e.summary} ${e.rule ?? ''} ${e.feedback ?? ''} ${e.workspace}`.toLowerCase().includes(q)));
  const counts = { allow_once: 0, allow_always: 0, deny: 0, reviewer_allow: 0 };
  for (const e of entries) counts[e.decision]++;

  return (
    <div className="stack">
      <div className="pm-logbar">
        <Tabs
          value={filter}
          onChange={setFilter}
          aria-label="Filter by decision"
          tabs={[
            { id: 'all', label: 'All', count: entries.length },
            { id: 'allow_once', label: 'Approved once', count: counts.allow_once },
            { id: 'allow_always', label: 'Always allowed', count: counts.allow_always },
            { id: 'deny', label: 'Denied', count: counts.deny },
            ...(counts.reviewer_allow ? [{ id: 'reviewer_allow' as const, label: 'Reviewer allowed', count: counts.reviewer_allow }] : []),
          ]}
        />
        <div className="row">
          <Input size="sm" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by tool, command, session…" style={{ width: 260 }} data-testid="perm-log-search" />
          <IconButton label="Reload" onClick={log.reload}>
            <RefreshCw size={15} />
          </IconButton>
          <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={entries.length === 0} onClick={() => setClearing(true)} data-testid="perm-log-clear">
            Clear log
          </Button>
        </div>
      </div>

      {log.loading && !log.data ? (
        <div className="center" style={{ height: 200 }}>
          <Spinner />
        </div>
      ) : log.error ? (
        <Callout tone="danger" title="Could not read the log">
          {log.error}
        </Callout>
      ) : entries.length === 0 ? (
        <EmptyState illustration={<SuccessSlice />} artWidth={170} title="No decisions yet" description="Every time you approve or deny a request, it is written down here: what was asked, what you answered and which rule it created." />
      ) : rows.length === 0 ? (
        <EmptyState compact illustration={<EmptySearch />} artWidth={140} title="Nothing matches" />
      ) : (
        <div className="pm-logwrap">
          <table className="pm-log" data-testid="perm-log" data-count={rows.length}>
            <thead>
              <tr>
                <th>When</th>
                <th>Agent</th>
                <th>Request</th>
                <th>Decision</th>
                <th>Mode</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e, i) => {
                const d = DECISION_META[e.decision];
                return (
                  <tr key={`${e.ts}-${i}`} data-testid="perm-log-row" data-decision={e.decision} data-tool={e.tool}>
                    <td className="mp-num muted pm-log__when">{formatDateTime(e.ts)}</td>
                    <td className="pm-log__agent">
                      <div className="truncate" title={e.label}>
                        {e.label}
                      </div>
                      <div className="muted tiny">{e.source === 'fleet' ? 'Fleet agent' : 'Session'}</div>
                    </td>
                    <td className="pm-log__req">
                      <div className="row">
                        <Badge size="sm" tone={e.dangerous ? 'danger' : 'neutral'}>
                          {e.tool}
                        </Badge>
                        {e.dangerous && (
                          <Badge size="sm" tone="danger" outline>
                            dangerous
                          </Badge>
                        )}
                      </div>
                      <div className="mono small selectable pm-log__summary">{e.summary}</div>
                      {e.feedback && <div className="muted tiny">{e.decision === 'reviewer_allow' ? <><Bot size={11} /> Reviewer: {e.feedback}</> : <>You said: "{e.feedback}"</>}</div>}
                    </td>
                    <td>
                      <Badge tone={d.tone} dot>
                        {d.label}
                      </Badge>
                      {e.rule && <div className="mono tiny pm-log__rule">{e.rule}</div>}
                      {e.scope && e.decision === 'allow_always' && <div className="muted tiny">{e.scope === 'persistent' ? 'everywhere' : e.scope === 'workspace' ? 'this workspace' : 'this session'}</div>}
                    </td>
                    <td className="muted small">{modeLabel(e.mode)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={clearing}
        onClose={() => setClearing(false)}
        title="Clear the decision log?"
        description="The history of approvals and denials is deleted. Rules you saved stay as they are."
        confirmLabel="Clear log"
        danger
        onConfirm={() => {
          setClearing(false);
          call('permissions.clearLog').then(log.reload, (err) => fail(err));
        }}
      />
    </div>
  );
}

/* ----------------------------------------------------------------- screen */

export default function PermissionsScreen() {
  const routeArg = useApp((s) => s.routeArg);
  const [tab, setTab] = useState<Tab>(routeArg === 'auto' || routeArg === 'rules' || routeArg === 'protected' || routeArg === 'log' ? routeArg : 'modes');
  const perms = useAsync(() => call('permissions.get'), []);
  const state = perms.data;
  const ruleCount = state ? [state.global, ...Object.values(state.workspaces)].reduce((n, r) => n + r.allow.length + r.ask.length + r.deny.length, 0) : undefined;

  return (
    <div className="page" data-testid="permissions-screen">
      <div className="page__inner">
        <PageHeader icon={<ShieldCheck size={24} />} title="Permissions" description="Decide how much agents may do on their own: a mode for the broad strokes, rules for the exceptions, and a hard stop for the paths that must never be touched." />
        <Tabs
          value={tab}
          onChange={setTab}
          aria-label="Permissions"
          tabs={[
            { id: 'modes', label: 'Modes', icon: <Hand size={15} /> },
            { id: 'auto', label: 'Auto mode', icon: <SlidersHorizontal size={15} /> },
            { id: 'rules', label: 'Rules', icon: <ListChecks size={15} />, count: ruleCount },
            { id: 'protected', label: 'Protected paths', icon: <Lock size={15} /> },
            { id: 'log', label: 'Decision log', icon: <History size={15} /> },
          ]}
        />
        {tab === 'modes' && <ModesTab />}
        {tab === 'log' && <LogTab />}
        {(tab === 'rules' || tab === 'protected' || tab === 'auto') &&
          (perms.error && !state ? (
            <Callout tone="danger" title="Could not load the rules" action={<Button onClick={perms.reload}>Try again</Button>}>
              {errorMessage(perms.error)}
            </Callout>
          ) : !state ? (
            <div className="center" style={{ height: 240 }}>
              <Spinner />
            </div>
          ) : tab === 'rules' ? (
            <RulesTab state={state} onState={perms.set} />
          ) : tab === 'auto' ? (
            <AutoModeTab state={state} onState={perms.set} />
          ) : (
            <ProtectedTab state={state} onState={perms.set} />
          ))}
      </div>
    </div>
  );
}

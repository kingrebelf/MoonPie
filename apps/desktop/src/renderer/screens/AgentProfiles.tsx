/**
 * Settings > Sub-agent profiles (docs/AGENT-PROFILES.md): the named specialists the `agent` and `batch` tools can
 * hand work to. Built-ins (reviewer, researcher, coder) can be switched off or replaced; your own profiles are added,
 * edited, copied and deleted here. Saved in settings.json; new and resumed sessions pick them up on their next run.
 */
import { useMemo, useState, type ReactNode } from 'react';
import {
  Copy,
  FileText,
  FolderSearch,
  Gauge,
  Globe2,
  Info,
  Layers,
  Lock,
  Pencil,
  Plus,
  ShieldCheck,
  ShieldQuestion,
  Sparkles,
  TerminalSquare,
  Trash2,
  Wand2,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { Badge, Button, Callout, Card, ChipInput, ConfirmDialog, Dialog, Field, Input, Segmented, Select, Switch, Textarea } from '@moonpie/ui';
import { BUILTIN_AGENT_PROFILES, type AgentProfile, type AgentProfilePermissionMode } from '@moonpie/shared';
import {
  PROFILE_MODE_INFO,
  PROFILE_TOOL_CHOICES,
  draftFromProfile,
  emptyDraft,
  profileFromDraft,
  profileToolsSummary,
  upsertProfile,
  type ProfileDraft,
} from '../../shared/agent-profiles';
import { useApp, useSettings } from '../lib/store';
import { Section, useModels } from '../components/common';
import { ProfileIcon } from '../components/ProfileIcon';
import './agent-profiles.css';

const MODE_ICONS: Record<AgentProfilePermissionMode, LucideIcon> = { inherit: Layers, 'read-only': Lock, ask: ShieldQuestion, auto: Zap };
const MODE_TONES: Record<AgentProfilePermissionMode, 'neutral' | 'info' | 'warn' | 'ok'> = { inherit: 'neutral', 'read-only': 'info', ask: 'warn', auto: 'ok' };
const GROUP_ICONS: Record<(typeof PROFILE_TOOL_CHOICES)[number]['group'], { Icon: LucideIcon; label: string }> = {
  files: { Icon: FolderSearch, label: 'Files' },
  shell: { Icon: TerminalSquare, label: 'Shell' },
  web: { Icon: Globe2, label: 'Web' },
  helpers: { Icon: Wrench, label: 'Helpers' },
};

function ModeBadge({ mode }: { mode: AgentProfilePermissionMode }) {
  const Icon = MODE_ICONS[mode];
  return (
    <Badge size="sm" tone={MODE_TONES[mode]} icon={<Icon size={11} />}>
      {PROFILE_MODE_INFO[mode].label}
    </Badge>
  );
}

function ProfileCard({ profile, tag, dimmed, actions }: { profile: AgentProfile; tag?: ReactNode; dimmed?: boolean; actions: ReactNode }) {
  return (
    <div className="aprof" data-dimmed={dimmed ? 'true' : undefined} data-testid="agent-profile-card" data-profile={profile.name}>
      <div className="aprof__head">
        <ProfileIcon name={profile.name} size={18} />
        <div className="grow aprof__title">
          <div className="row row--wrap" style={{ gap: 6 }}>
            <span className="mono aprof__name">{profile.name}</span>
            {tag}
          </div>
          <div className="aprof__desc">{profile.description || <span className="muted">No description</span>}</div>
        </div>
      </div>
      <div className="aprof__facts">
        <ModeBadge mode={profile.permission_mode} />
        <span className="aprof__fact" title="Model">
          <Sparkles size={12} /> {profile.model || 'Session model'}
        </span>
        <span className="aprof__fact" title="Tools">
          <Wrench size={12} /> {profileToolsSummary(profile)}
        </span>
        {profile.max_turns !== undefined && (
          <span className="aprof__fact" title="Turn limit">
            <Gauge size={12} /> {profile.max_turns} turns
          </span>
        )}
        {profile.system_prompt && (
          <span className="aprof__fact" title={profile.system_prompt}>
            <FileText size={12} /> Instructions
          </span>
        )}
      </div>
      <div className="aprof__actions">{actions}</div>
    </div>
  );
}

function ToolPicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const all = value.length === 0;
  const known = new Set(PROFILE_TOOL_CHOICES.map((t) => t.name));
  const extra = value.filter((t) => !known.has(t));
  const toggle = (name: string) => onChange(value.includes(name) ? value.filter((t) => t !== name) : [...value, name]);
  return (
    <div className="aprof-tools">
      <Switch checked={all} onChange={(on) => onChange(on ? [] : ['read', 'ls', 'glob', 'grep'])} label="All of the session's tools" description="Off: pick the tools this profile may use." />
      {!all && (
        <>
          {(Object.keys(GROUP_ICONS) as (keyof typeof GROUP_ICONS)[]).map((group) => {
            const { Icon, label } = GROUP_ICONS[group];
            return (
              <div key={group} className="aprof-tools__group">
                <span className="aprof-tools__label">
                  <Icon size={13} /> {label}
                </span>
                <div className="aprof-tools__chips">
                  {PROFILE_TOOL_CHOICES.filter((t) => t.group === group).map((t) => (
                    <button key={t.name} type="button" className="aprof-tool" aria-pressed={value.includes(t.name)} onClick={() => toggle(t.name)} data-testid="agent-profile-tool" data-tool={t.name}>
                      {t.name}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
          <Field label="Other tools" hint="MCP or media tools by name; end with * for a prefix, for example mcp__github__*." optional>
            <ChipInput value={extra} onChange={(next) => onChange([...value.filter((t) => known.has(t)), ...next])} placeholder="tool name, then Enter" aria-label="Other tools" />
          </Field>
        </>
      )}
    </div>
  );
}

function ProfileEditor({ open, initial, editing, taken, onClose, onSave }: { open: boolean; initial: ProfileDraft; editing: string | null; taken: string[]; onClose: () => void; onSave: (p: AgentProfile) => Promise<void> }) {
  const settings = useSettings();
  const models = useModels(settings.activeServerId);
  const [draft, setDraft] = useState<ProfileDraft>(initial);
  const [error, setError] = useState<{ text: string; field: keyof ProfileDraft } | null>(null);
  const [saving, setSaving] = useState(false);
  const [lastInitial, setLastInitial] = useState(initial);
  if (initial !== lastInitial) {
    setLastInitial(initial);
    setDraft(initial);
    setError(null);
  }
  const set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const modelOptions = useMemo(() => {
    const opts = [{ value: '', label: "The session's model" }, ...models.map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label} (${m.id})` }))];
    if (draft.model && !opts.some((o) => o.value === draft.model)) opts.push({ value: draft.model, label: `${draft.model} (not on this server now)` });
    return opts;
  }, [models, draft.model]);
  const save = async () => {
    const res = profileFromDraft(draft, taken);
    if ('error' in res) return setError({ text: res.error, field: res.field });
    setSaving(true);
    try {
      await onSave(res.profile);
      onClose();
    } finally {
      setSaving(false);
    }
  };
  const err = (field: keyof ProfileDraft) => (error?.field === field ? error.text : undefined);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={640}
      title={editing ? `Edit profile "${editing}"` : 'New sub-agent profile'}
      description="A specialist the agent can hand a task to. It can only narrow what the session may do."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<ShieldCheck size={15} />} loading={saving} onClick={() => void save()} data-testid="agent-profile-save">
            Save profile
          </Button>
        </>
      }
    >
      <div className="aprof-form">
        <div className="aprof-form__row">
          <Field label="Name" hint="What the agent passes as profile, e.g. tester." error={err('name')}>
            <Input value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder="tester" data-testid="agent-profile-name" autoFocus />
          </Field>
          <Field label="Model" hint="Smaller models are quicker for simple jobs.">
            <Select<string> value={draft.model} onChange={(v) => set('model', v)} options={modelOptions} aria-label="Model" />
          </Field>
        </div>
        <Field label="Description" hint="One line the agent reads when it chooses a profile." error={err('description')}>
          <Input value={draft.description} onChange={(e) => set('description', e.target.value)} placeholder="Writes and runs tests for the code it is given." data-testid="agent-profile-description" />
        </Field>
        <Field label="Permissions" hint={PROFILE_MODE_INFO[draft.permission_mode].hint}>
          <Segmented<AgentProfilePermissionMode>
            size="sm"
            aria-label="Permissions"
            value={draft.permission_mode}
            onChange={(v) => set('permission_mode', v)}
            options={(Object.keys(PROFILE_MODE_INFO) as AgentProfilePermissionMode[]).map((m) => {
              const Icon = MODE_ICONS[m];
              return { value: m, label: PROFILE_MODE_INFO[m].label, icon: <Icon size={13} /> };
            })}
          />
        </Field>
        <Field label="Tools" error={err('tools')}>
          <ToolPicker value={draft.tools} onChange={(v) => set('tools', v)} />
        </Field>
        <Field label="Instructions" hint="Added to the sub-agent's system prompt: its role, what to focus on, how to report." error={err('system_prompt')} optional>
          <Textarea rows={5} value={draft.system_prompt} onChange={(e) => set('system_prompt', e.target.value)} placeholder="You write tests. Cover the edge cases, run them, and report what failed." data-testid="agent-profile-prompt" />
        </Field>
        <Field label="Turn limit" hint="Empty: half of the session's limit (at least 10), or no limit when the session has none." error={err('max_turns')} optional>
          <Input className="mp-num" inputMode="numeric" value={draft.max_turns} onChange={(e) => set('max_turns', e.target.value)} placeholder="default" style={{ width: 140 }} data-testid="agent-profile-turns" />
        </Field>
        {error && !['name', 'description', 'tools', 'system_prompt', 'max_turns'].includes(error.field) && <Callout tone="danger">{error.text}</Callout>}
      </div>
    </Dialog>
  );
}

export function AgentProfilesSection() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const { builtins, custom } = settings.agentProfiles;
  const [editor, setEditor] = useState<{ draft: ProfileDraft; editing: string | null } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const customNames = custom.map((p) => p.name);

  const saveList = async (next: AgentProfile[], message: string) => {
    try {
      await update({ agentProfiles: { custom: next } });
      toast('ok', message);
    } catch (err) {
      fail(err);
      throw err;
    }
  };
  const open = (draft: ProfileDraft, editing: string | null) => setEditor({ draft, editing });
  const copyName = (base: string) => {
    for (let i = 2; ; i++) if (!customNames.includes(`${base}-${i}`)) return `${base}-${i}`;
  };

  return (
    <Section>
      <Card pad variant="flat" className="aprof-hero">
        <div className="aprof-hero__art" aria-hidden>
          {BUILTIN_AGENT_PROFILES.map((p, i) => (
            <span key={p.name} className="aprof-hero__bubble" style={{ animationDelay: `${i * 0.4}s` }}>
              <ProfileIcon name={p.name} size={22} />
            </span>
          ))}
        </div>
        <div className="grow">
          <h3 className="aprof-hero__title">
            <Wand2 size={17} /> Hand work to specialists
          </h3>
          <p className="muted small">
            When the agent delegates a task with the <span className="mono">agent</span> or <span className="mono">batch</span> tool, it can pick one of these profiles. Each one has its own model, tools, permissions, instructions and turn limit. Try asking: “have the reviewer check my last change”.
          </p>
        </div>
      </Card>

      <Callout tone="info" icon={<Info size={17} />} title="Profiles only narrow">
        A profile never gets a tool the session does not have, and never runs in a looser permission mode than the session. A read-only profile cannot change files even when the session is in Bypass.
      </Callout>

      <Card
        variant="flat"
        title="Built-in profiles"
        icon={<Sparkles size={15} />}
        actions={<Switch checked={builtins} onChange={(v) => void update({ agentProfiles: { builtins: v } }).catch(fail)} aria-label="Offer the built-in profiles" data-testid="agent-profiles-builtins" />}
      >
        <div className="aprof-grid">
          {BUILTIN_AGENT_PROFILES.map((p) => {
            const replaced = customNames.includes(p.name);
            return (
              <ProfileCard
                key={p.name}
                profile={p}
                dimmed={!builtins || replaced}
                tag={replaced ? <Badge size="sm" tone="gold">replaced by yours</Badge> : !builtins ? <Badge size="sm">off</Badge> : <Badge size="sm" tone="accent">built-in</Badge>}
                actions={
                  <Button size="sm" variant="ghost" icon={<Copy size={14} />} disabled={replaced} onClick={() => open(draftFromProfile(p), null)} data-testid="agent-profile-customise">
                    Customise
                  </Button>
                }
              />
            );
          })}
        </div>
      </Card>

      <Card
        variant="flat"
        title={`Your profiles (${custom.length})`}
        icon={<Wrench size={15} />}
        actions={
          <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => open(emptyDraft(), null)} data-testid="agent-profile-new">
            New profile
          </Button>
        }
      >
        {custom.length === 0 ? (
          <div className="aprof-empty">
            <span className="aprof-empty__art" aria-hidden>
              <ProfileIcon name="custom" size={28} />
              <Plus size={14} className="aprof-empty__plus" />
            </span>
            <div>
              <strong>No profiles of your own yet</strong>
              <p className="muted small">Make a tester, a docs writer or a fast helper on a small model. A profile named like a built-in replaces it.</p>
            </div>
          </div>
        ) : (
          <div className="aprof-grid">
            {custom.map((p) => (
              <ProfileCard
                key={p.name}
                profile={p}
                tag={BUILTIN_AGENT_PROFILES.some((b) => b.name === p.name) ? <Badge size="sm" tone="gold">replaces built-in</Badge> : undefined}
                actions={
                  <>
                    <Button size="sm" variant="ghost" icon={<Pencil size={14} />} onClick={() => open(draftFromProfile(p), p.name)} data-testid="agent-profile-edit">
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Copy size={14} />} onClick={() => open({ ...draftFromProfile(p), name: copyName(p.name) }, null)}>
                      Copy
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => setDeleting(p.name)} data-testid="agent-profile-delete">
                      Delete
                    </Button>
                  </>
                }
              />
            ))}
          </div>
        )}
      </Card>

      <ProfileEditor
        open={editor !== null}
        initial={editor?.draft ?? emptyDraft()}
        editing={editor?.editing ?? null}
        taken={customNames.filter((n) => n !== editor?.editing)}
        onClose={() => setEditor(null)}
        onSave={(p) => saveList(upsertProfile(custom, p, editor?.editing ?? null), editor?.editing ? `Saved profile "${p.name}"` : `Added profile "${p.name}"`)}
      />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        danger
        confirmLabel="Delete profile"
        title={`Delete the profile "${deleting ?? ''}"?`}
        description={BUILTIN_AGENT_PROFILES.some((b) => b.name === deleting) ? 'The built-in profile of the same name comes back.' : 'Agents can no longer hand work to it. Running sub-agents finish as they are.'}
        onConfirm={async () => {
          const name = deleting;
          setDeleting(null);
          if (name) await saveList(custom.filter((p) => p.name !== name), `Deleted profile "${name}"`).catch(() => {});
        }}
      />
    </Section>
  );
}

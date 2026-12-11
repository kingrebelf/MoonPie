/** The session page's header pieces (SessionPage.tsx): the stats strip under the title and the rename dialog. */
import { useEffect, useState } from 'react';
import { Archive, ArrowDown, ArrowUp, Eye, Repeat, Wrench } from 'lucide-react';
import { AnimatedNumber, Badge, Button, Dialog, Field, IconTokens, Input, Tooltip, formatTokens } from '@moonpie/ui';
import { ContextMeter, type ContextView } from '@moonpie/ui/context-meter';
import type { AgentSession } from '../../api';
import { PERMISSION_META, SandboxBadge, SessionStatePill } from './shared';

export function RenameDialog({ open, title, onClose, onSave }: { open: boolean; title: string; onClose: () => void; onSave: (title: string) => Promise<boolean> }) {
  const [value, setValue] = useState(title);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open) setValue(title);
  }, [open, title]);
  const submit = async (): Promise<void> => {
    if (!value.trim()) return;
    setSaving(true);
    const saved = await onSave(value.trim());
    setSaving(false);
    // On failure the toast says why; keep the dialog and the typed title so it can be tried again.
    if (saved) onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Rename session"
      width={480}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={saving} disabled={!value.trim()} onClick={() => void submit()}>Save</Button></>}
    >
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="Title" htmlFor="ag-rename">
          <Input id="ag-rename" value={value} onChange={(e) => setValue(e.target.value)} autoFocus maxLength={200} />
        </Field>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- header strip

export function SessionStats({ session: s, model, reconnecting, readOnly, context, onContext }: { session: AgentSession; model: string; reconnecting: boolean; readOnly: boolean; context: ContextView | null; onContext: () => void }) {
  const mode = PERMISSION_META[s.permission_mode];
  return (
    <div className="ag-stats" data-testid="agents-session-stats" data-state={s.state}>
      <SessionStatePill state={s.state} />
      {reconnecting && <Badge tone="gold" dot pulse>Reconnecting</Badge>}
      {readOnly && <Badge icon={<Eye size={12} />}>Read only</Badge>}
      {s.archived && <Badge icon={<Archive size={12} />}>Archived</Badge>}
      <Badge>{model}</Badge>
      <Tooltip content={mode.text}>
        <span><Badge tone={mode.tone} outline icon={mode.icon}>{mode.label}</Badge></span>
      </Tooltip>
      <SandboxBadge sandbox={s.sandbox} />
      <span className="ag-stats__sep" aria-hidden />
      <span className="ag-stat" title={`${s.turns} model ${s.turns === 1 ? 'turn' : 'turns'} in the current or last run${s.options.max_turns > 0 ? `, of at most ${s.options.max_turns}` : ''}`}><Repeat size={13} aria-hidden /> <AnimatedNumber value={s.turns} className="mp-num" /><span className="ag-stat__unit">{s.turns === 1 ? 'turn' : 'turns'}</span></span>
      <span className="ag-stat" title="Tokens read by the model / written by the model, over the whole session">
        <IconTokens size={15} /> <ArrowDown size={11} aria-hidden /><AnimatedNumber value={s.usage.prompt_tokens} format={formatTokens} className="mp-num" />
        <ArrowUp size={11} aria-hidden /><AnimatedNumber value={s.usage.completion_tokens} format={formatTokens} className="mp-num" />
        <span className="mp-sr-only">tokens in and out</span>
      </span>
      <span className="ag-stat" title="Tool calls"><Wrench size={13} aria-hidden /> <AnimatedNumber value={s.tool_calls} className="mp-num" /></span>
      <span className="ag-stat ag-ctx">
        <span className="ag-ctx__label">Context</span>
        <ContextMeter view={context} onClick={onContext} tipSide="bottom" data-testid="session-context-meter" />
      </span>
    </div>
  );
}

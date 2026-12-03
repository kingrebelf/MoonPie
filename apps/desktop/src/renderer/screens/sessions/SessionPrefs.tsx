/**
 * A session's custom instructions and sampling: a header button (with a dot when the session has its own values) and
 * the drawer that edits them. The workspace's instructions can be edited here too, since that is where one notices
 * they are missing.
 */
import { useState } from 'react';
import { Folder, Globe, MessageSquareText, RotateCcw, ScrollText, SlidersHorizontal } from 'lucide-react';
import { Badge, Button, Callout, Drawer, Field, IconButton, Textarea, Tooltip } from '@moonpie/ui';
import { MAX_INSTRUCTIONS, overrideCount, resolveSampling, type SamplingOverride } from '../../../shared/agent-prefs';
import { workspaceKey, type SessionInfo } from '../../../shared/types';
import { call } from '../../lib/ipc';
import { useApp, useSettings } from '../../lib/store';
import { SamplingEditor } from '../../components/SamplingEditor';
import '../../components/agent-prefs.css';

export function SessionPrefsButton({ session, running }: { session: SessionInfo; running: boolean }) {
  const [open, setOpen] = useState(false);
  const own = (session.instructions ? 1 : 0) + overrideCount(session.sampling);
  if (session.origin === 'server') return null;
  return (
    <>
      <Tooltip content={own ? 'This session has its own instructions or sampling' : 'Instructions and sampling of this session'}>
        <IconButton label="Instructions and sampling" onClick={() => setOpen(true)} active={own > 0} data-testid="session-prefs" data-own={own}>
          <SlidersHorizontal size={17} />
        </IconButton>
      </Tooltip>
      <SessionPrefsDrawer open={open} onClose={() => setOpen(false)} session={session} running={running} />
    </>
  );
}

export function SessionPrefsDrawer({ open, onClose, session, running }: { open: boolean; onClose: () => void; session: SessionInfo; running: boolean }) {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const upsert = useApp((s) => s.upsertSession);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const key = workspaceKey(session.env);
  const [text, setText] = useState(session.instructions ?? '');
  const [workspace, setWorkspace] = useState(settings.instructions.workspaces[key] ?? '');
  const [sampling, setSampling] = useState<SamplingOverride | null>(session.sampling ?? {});
  const [round, setRound] = useState(0);
  const [saving, setSaving] = useState(false);
  const [lastOpen, setLastOpen] = useState(false);
  // Load the current values each time the drawer opens.
  if (open !== lastOpen) {
    setLastOpen(open);
    if (open) {
      setText(session.instructions ?? '');
      setWorkspace(settings.instructions.workspaces[key] ?? '');
      setSampling(session.sampling ?? {});
      setRound((r) => r + 1);
    }
  }

  const inherited = resolveSampling(settings.sampling, settings.models[session.model]?.sampling);
  const modelHas = overrideCount(settings.models[session.model]?.sampling) > 0;
  const workspaceChanged = workspace !== (settings.instructions.workspaces[key] ?? '');

  const save = async (next: { instructions: string; sampling: SamplingOverride }) => {
    setSaving(true);
    try {
      if (workspaceChanged && !session.incognito) {
        const map = { ...settings.instructions.workspaces };
        if (workspace.trim()) map[key] = workspace;
        else delete map[key];
        await update({ instructions: { workspaces: map } });
      }
      const info = await call('sessions.setAgentPrefs', { sessionId: session.id, instructions: next.instructions.trim() ? next.instructions : null, sampling: overrideCount(next.sampling) ? next.sampling : null });
      upsert(info);
      toast('ok', 'Saved', 'Used from the next message of this session.');
      onClose();
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Instructions and sampling"
      width={520}
      className="sessprefs"
      footer={
        <>
          <Button variant="ghost" icon={<RotateCcw size={15} />} disabled={saving || running} onClick={() => void save({ instructions: '', sampling: {} })} data-testid="session-prefs-clear">
            Clear this session's
          </Button>
          <span className="grow" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} disabled={!sampling || running} onClick={() => sampling && void save({ instructions: text, sampling })} data-testid="session-prefs-save">
            Save
          </Button>
        </>
      }
    >
      <div className="sessprefs__body">
        <p className="sessprefs__scope">
          Only for this session{session.incognito ? ' (kept in memory, like the rest of it)' : ''}. Used from its next message. Defaults for every session are in Settings.
        </p>
        {running && <Callout tone="warn">The session is working. Stop it or wait for it to finish before saving.</Callout>}

        <section className="samp__group">
          <h4 className="samp__title">
            <span className="samp__icon"><ScrollText size={16} /></span>Instructions
          </h4>
          <div className="instr__layers" aria-label="Instructions this session gets">
            <span className="instr__layer" data-on={!!settings.instructions.global.trim()}>
              <Globe size={12} /> Every session
            </span>
            <span className="instr__layer" data-on={!!workspace.trim()}>
              <Folder size={12} /> This workspace
            </span>
            <span className="instr__layer" data-on={!!text.trim()}>
              <MessageSquareText size={12} /> This session
            </span>
          </div>
          <Field label="This session" optional hint="Added last, so it wins where it disagrees with the others.">
            <Textarea value={text} onChange={(e) => setText(e.target.value.slice(0, MAX_INSTRUCTIONS))} rows={5} placeholder="Keep answers short. Do not touch files outside src/." data-testid="session-instructions" />
          </Field>
          {!session.incognito && (
            <Field label={`This workspace · ${session.envLabel}`} optional hint="Every session in this workspace gets these.">
              <Textarea value={workspace} onChange={(e) => setWorkspace(e.target.value.slice(0, MAX_INSTRUCTIONS))} rows={3} placeholder="This project uses pnpm, not npm." data-testid="workspace-instructions" />
            </Field>
          )}
        </section>

        <section className="samp__group">
          <h4 className="samp__title">
            <span className="samp__icon"><SlidersHorizontal size={16} /></span>Sampling
            {overrideCount(sampling ?? {}) > 0 && (
              <Badge size="sm" tone="accent">
                {overrideCount(sampling ?? {})} set
              </Badge>
            )}
          </h4>
          <p className="samp__note">
            Blank boxes use {modelHas ? `${session.model}'s own values, then Settings` : 'the values in Settings'}. These follow the session if you switch its model.
          </p>
          <SamplingEditor value={session.sampling ?? {}} inherited={inherited} inheritedFrom={modelHas ? 'the model' : 'Settings'} onChange={setSampling} resetKey={round} testId="session-sampling" />
        </section>
      </div>
    </Drawer>
  );
}

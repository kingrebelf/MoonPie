import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { modelContextWindow } from '../../../shared/model-context';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  BookOpenText,
  Bot,
  Cloud,
  Copy,
  Download,
  EyeOff,
  FileText,
  FlaskConical,
  GitFork,
  Loader2,
  MessagesSquare,
  MoreHorizontal,
  Network,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScanSearch,
  Search,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, Dialog, Drawer, EmptyScene, EmptyState, IconButton, IconTile, Input, Menu, Spinner, Tooltip, type AccentTone, type IconLike, type MenuEntry } from '@moonpie/ui';
import { formatRelativeTime } from '@moonpie/ui/format';
import type { PermissionAnswer } from '../../../shared/api';
import { emptyTranscript, isBusy, type Transcript } from '../../../shared/transcript';
import { MODEL_PRESETS, PERMISSION_MODES, workspaceKey, type Attachment, type EnvSpec, type PermissionMode, type SessionInfo } from '../../../shared/types';
import { call, platform } from '../../lib/ipc';
import { useApp, useSettings } from '../../lib/store';
import { envIcon, envLabel, envTone, IncognitoBadge, useNow, useStickToBottom } from '../../components/common';
import { LiveHistory } from '@moonpie/ui/live';
import LiveScreen, { desktopCalls } from '../Live';
import { Composer, type SlashCommand } from './Composer';
import { TranscriptView } from './Transcript';
import { TranscriptFind, useFindKey } from '@moonpie/ui/transcript-find';
import { FollowToggle, useFollow } from '@moonpie/ui/follow';
import { desktopFindEntries } from './find';
import { FileLinksProvider } from './FileLinks';
import { DesktopSessionInfo, useDesktopContext } from './SessionInfo';
import { useInfoPanelState } from '@moonpie/ui/context-meter';
import { MessageActionsContext } from './MessageActions';
import { useSessionVersions } from './useSessionVersions';
import { SessionPrefsButton } from './SessionPrefs';
import { BoardPane, CombinedRate, MessagesPane, NotesPane, TeamTabs, WorkerPane, type TeamTab } from './TeamView';
import { hasTeam } from '../../../shared/team';
import { primaryModifier } from '../../../shared/accelerator';
import './sessions.css';
import { VoiceTargetProvider } from '../../components/VoiceIo';
import { callOrToast } from '../../lib/call-or-toast';

const SUGGESTIONS: { text: string; icon: IconLike; tone: AccentTone }[] = [
  { text: 'Explain what this project does and how it is laid out.', icon: BookOpenText, tone: 'ice' },
  { text: 'Find and fix the failing tests.', icon: FlaskConical, tone: 'mint' },
  { text: 'Add a README section that explains how to run this.', icon: FileText, tone: 'gold' },
  { text: 'Review the uncommitted changes for bugs.', icon: ScanSearch, tone: 'orchid' },
];

/** The icon and tone of a session's head: what kind of session it is. */
function sessionVisual(s: SessionInfo): { icon: IconLike; tone: AccentTone } {
  if (s.incognito) return { icon: EyeOff, tone: 'violet' };
  if (s.kind === 'orchestrator') return { icon: Network, tone: 'orchid' };
  if (s.origin === 'server') return { icon: Cloud, tone: 'mint' };
  return { icon: MessagesSquare, tone: 'violet' };
}

function sessionTone(s: SessionInfo): { tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent'; pulse: boolean } {
  if (s.pending > 0) return { tone: 'warn', pulse: true };
  if (s.running) return { tone: 'accent', pulse: true };
  if (s.status === 'error') return { tone: 'danger', pulse: false };
  if (s.status === 'done') return { tone: 'ok', pulse: false };
  return { tone: 'neutral', pulse: false };
}

/** Last two segments of a long path, so group headers stay readable. */
function shortPlace(label: string): string {
  const m = /^(.*?)([^/\\]+[/\\][^/\\]+)$/.exec(label);
  return m && m[1] && m[1].length > 12 ? `…/${m[2]}` : label;
}

/* ---------------------------------------------------------------- sidebar */

function Sidebar({ onNew, onNewOrchestrator, onNewIncognito, activeCall = null }: { activeCall?: string | null; onNew: () => void; onNewOrchestrator: () => void; onNewIncognito: () => void }) {
  const sessions = useApp((s) => s.sessions);
  const active = useApp((s) => s.route === 'live' ? null : s.activeSessionId);
  const go = useApp((s) => s.go);
  const openSession = useApp((s) => s.openSession);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [renaming, setRenaming] = useState<SessionInfo | null>(null);
  const [renameText, setRenameText] = useState('');
  const [deleting, setDeleting] = useState<SessionInfo | null>(null);
  const now = useNow(30_000);

  const all = useMemo(() => Object.values(sessions).sort((a, b) => b.updatedAt - a.updatedAt), [sessions]);
  const archivedCount = all.filter((s) => s.archived).length;
  const q = query.trim().toLowerCase();
  const visible = all.filter((s) => (showArchived ? s.archived : !s.archived) && (!q || s.title.toLowerCase().includes(q) || s.envLabel.toLowerCase().includes(q)));
  // Incognito sessions get a group of their own at the top: never pinned, never archived, gone when closed.
  const incognito = visible.filter((s) => s.incognito);
  const pinned = visible.filter((s) => s.pinned && !s.incognito);
  const groups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; env: EnvSpec; items: SessionInfo[] }>();
    for (const s of visible.filter((x) => !x.pinned && !x.incognito)) {
      const key = workspaceKey(s.env);
      let g = map.get(key);
      if (!g) map.set(key, (g = { key, label: s.envLabel, env: s.env, items: [] }));
      g.items.push(s);
    }
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, q, showArchived]);

  const act = async (fn: () => Promise<unknown>, okText?: string) => {
    try {
      await fn();
      if (okText) toast('ok', okText);
    } catch (err) {
      fail(err);
    }
  };

  const menuFor = (s: SessionInfo): MenuEntry[] => (s.incognito ? incognitoMenu(s) : ordinaryMenu(s));
  // Pin, archive, fork and export would keep something of it: an incognito session can only be renamed or closed.
  const incognitoMenu = (s: SessionInfo): MenuEntry[] => [
    { id: 'rename', label: 'Rename (for now)', icon: <Pencil size={15} />, onSelect: () => (setRenaming(s), setRenameText(s.title)) },
    { separator: true },
    { id: 'delete', label: 'Close and discard', icon: <X size={15} />, danger: true, onSelect: () => (s.messageCount > 0 || s.running ? setDeleting(s) : void act(() => call('sessions.delete', { sessionId: s.id }))) },
  ];
  const ordinaryMenu = (s: SessionInfo): MenuEntry[] => [
    { id: 'rename', label: 'Rename', icon: <Pencil size={15} />, onSelect: () => (setRenaming(s), setRenameText(s.title)) },
    { id: 'pin', label: s.pinned ? 'Unpin' : 'Pin', icon: s.pinned ? <PinOff size={15} /> : <Pin size={15} />, onSelect: () => void act(() => call('sessions.pin', { sessionId: s.id, pinned: !s.pinned })) },
    {
      id: 'fork',
      label: 'Fork',
      icon: <GitFork size={15} />,
      disabled: s.origin === 'server' || s.messageCount === 0,
      onSelect: () =>
        void act(async () => {
          const fork = await call('sessions.fork', { sessionId: s.id });
          await openSession(fork.id);
        }, 'Forked into a new session'),
    },
    { id: 'export-md', label: 'Export as Markdown', icon: <Download size={15} />, onSelect: () => void act(async () => ((await call('sessions.export', { sessionId: s.id, format: 'md' })).path ? toast('ok', 'Exported') : undefined)) },
    { id: 'export-json', label: 'Export as JSON', icon: <Copy size={15} />, onSelect: () => void act(async () => ((await call('sessions.export', { sessionId: s.id, format: 'json' })).path ? toast('ok', 'Exported') : undefined)) },
    { separator: true },
    { id: 'archive', label: s.archived ? 'Restore from archive' : 'Archive', icon: s.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />, onSelect: () => void act(() => call('sessions.archive', { sessionId: s.id, archived: !s.archived })) },
    { id: 'delete', label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: () => setDeleting(s) },
  ];

  const row = (s: SessionInfo) => {
    const { tone, pulse } = sessionTone(s);
    return (
      <div key={s.id} className="srow" data-active={s.id === active} data-incognito={s.incognito || undefined} data-testid="session-row" data-session-id={s.id}>
        <button type="button" className="srow__main" onClick={() => void openSession(s.id)} title={s.title}>
          <span className="srow__status">{s.running && s.pending === 0 ? <Loader2 size={13} className="spin" style={{ color: 'var(--mp-accent)' }} /> : <span className="statusdot" data-tone={tone} data-pulse={pulse || undefined} />}</span>
          <span className="srow__text">
            <span className="srow__title truncate">{s.title}</span>
            <span className="srow__sub truncate">
              {s.pending > 0 ? <strong style={{ color: 'var(--mp-gold)' }}>Needs you</strong> : s.running ? 'Working' : formatRelativeTime(s.updatedAt, Math.max(now, s.updatedAt))}
              {s.origin === 'server' ? ' · on the server' : ''}
              {s.incognito ? ' · kept until closed' : ''}
              {s.permissionMode === 'bypass' ? ' · no prompts' : ''}
            </span>
          </span>
          {s.pinned && <Pin size={12} className="srow__pin" />}
        </button>
        <Menu
          label={`Actions for ${s.title}`}
          items={menuFor(s)}
          trigger={
            <button type="button" className="srow__more" aria-label={`Actions for ${s.title}`} data-testid="session-menu">
              <MoreHorizontal size={15} />
            </button>
          }
        />
      </div>
    );
  };

  return (
    <aside className="sidebar" data-testid="session-sidebar">
      <div className="sidebar__top">
        <Button variant="primary" block icon={<Plus size={16} />} onClick={onNew} data-testid="new-session">
          New session
        </Button>
        <Button variant="ghost" size="sm" block icon={<Network size={14} />} onClick={onNewOrchestrator} data-testid="new-orchestrator-session">
          New orchestrator session
        </Button>
        <Tooltip content={`Keeps no transcript, logs or memories; discarded when you close it. ${primaryModifier(platform)}+Shift+N`}>
          <Button variant="ghost" size="sm" block icon={<EyeOff size={14} />} onClick={onNewIncognito} data-testid="new-incognito-session">
            New incognito session
          </Button>
        </Tooltip>
        <Input size="sm" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sessions" prefix={<Search size={14} />} data-testid="session-search" />
      </div>
      <div className="sidebar__list">
        {!showArchived && <LiveHistory store={desktopCalls} query={q} active={activeCall} open={(id) => {
          if (!id || id !== activeCall) go('live', id ?? `new-${Date.now()}`);
        }} />}
        {visible.length === 0 ? (
          <div className="sidebar__empty">
            {q ? (
              <EmptyState compact illustration={<EmptyScene name="no-results" />} artWidth={150} title="No session matches" description="Try another word from its title or place." />
            ) : showArchived ? (
              <EmptyState compact icon={Archive} tone="neutral" title="The archive is empty" description="Archived sessions wait here until you restore them." />
            ) : (
              <EmptyState compact illustration={<EmptyScene name="no-sessions" />} artWidth={160} title="No sessions yet" description="Start one with New session above." />
            )}
          </div>
        ) : (
          <>
            {incognito.length > 0 && (
              <div className="sgroup sgroup--incognito" data-testid="session-group-incognito">
                <div className="sgroup__head">
                  <IconTile icon={<EyeOff size={11} />} tone="violet" size="xs" /> Incognito
                  <span className="sgroup__count">{incognito.length}</span>
                </div>
                {incognito.map(row)}
              </div>
            )}
            {pinned.length > 0 && (
              <div className="sgroup">
                <div className="sgroup__head">
                  <IconTile icon={<Pin size={11} />} tone="gold" size="xs" /> Pinned
                  <span className="sgroup__count">{pinned.length}</span>
                </div>
                {pinned.map(row)}
              </div>
            )}
            {groups.map((g) => (
              <div key={g.key} className="sgroup" data-testid="session-group">
                <div className="sgroup__head" title={g.label}>
                  <IconTile icon={envIcon(g.env, 11)} tone={envTone(g.env)} size="xs" />
                  <span className="truncate">{shortPlace(g.label)}</span>
                  <span className="sgroup__count">{g.items.length}</span>
                </div>
                {g.items.map(row)}
              </div>
            ))}
          </>
        )}
      </div>
      {(archivedCount > 0 || showArchived) && (
        <button type="button" className="sidebar__foot" onClick={() => setShowArchived((v) => !v)} data-testid="toggle-archived">
          <Archive size={14} /> {showArchived ? 'Back to sessions' : `Archive · ${archivedCount}`}
        </button>
      )}

      <Dialog
        open={renaming !== null}
        onClose={() => setRenaming(null)}
        title="Rename session"
        width={440}
        footer={
          <>
            <Button onClick={() => setRenaming(null)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!renameText.trim()}
              onClick={() => {
                const s = renaming!;
                setRenaming(null);
                void act(() => call('sessions.rename', { sessionId: s.id, title: renameText.trim() }));
              }}
              data-testid="rename-save"
            >
              Rename
            </Button>
          </>
        }
      >
        <Input autoFocus value={renameText} onChange={(e) => setRenameText(e.target.value)} data-testid="rename-input" onKeyDown={(e) => e.key === 'Enter' && renameText.trim() && (setRenaming(null), void act(() => call('sessions.rename', { sessionId: renaming!.id, title: renameText.trim() })))} />
      </Dialog>
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={deleting?.incognito ? 'Close this incognito session?' : 'Delete this session?'}
        description={
          deleting?.incognito
            ? 'Its conversation is discarded and cannot be brought back. Media it made on the server and its temporary folder are deleted too. Files it changed in a folder you chose stay as they are.'
            : deleting
              ? `"${deleting.title}" and its transcript are removed from this computer. Files the agent changed stay as they are.`
              : ''
        }
        confirmLabel={deleting?.incognito ? 'Close and discard' : 'Delete'}
        danger
        onConfirm={() => {
          const s = deleting!;
          setDeleting(null);
          void act(() => call('sessions.delete', { sessionId: s.id }));
        }}
      />
    </aside>
  );
}

/* ------------------------------------------------------------------ screen */

/** The last "new incognito session" request (store `incognitoRequest`) this screen acted on. */
let handledIncognitoRequest = 0;

export default function SessionsScreen() {
  const live = useApp((s) => s.route === 'live');
  const liveKey = useApp((s) => s.routeArg);
  const callId = liveKey?.startsWith('live_') ? liveKey : null;
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => setSaved(null), [live, liveKey]);
  const settings = useSettings();
  const app = useApp((s) => s.app)!;
  const activeId = useApp((s) => s.activeSessionId);
  const session = useApp((s) => (s.activeSessionId ? (s.sessions[s.activeSessionId] ?? null) : null));
  const transcript = useApp((s) => (s.activeSessionId ? s.transcripts[s.activeSessionId] : undefined));
  const opening = useApp((s) => (s.activeSessionId ? !!s.opening[s.activeSessionId] : false));
  const openError = useApp((s) => (s.activeSessionId ? s.openError[s.activeSessionId] : undefined));
  const retryOpen = useApp((s) => s.retryOpen);
  const tps = useApp((s) => (s.activeSessionId ? (s.speeds[s.activeSessionId] ?? null) : null));
  const openSession = useApp((s) => s.openSession);
  const upsert = useApp((s) => s.upsertSession);
  const draftEnv = useApp((s) => s.draftEnv);
  const setDraftEnv = useApp((s) => s.setDraftEnv);
  const go = useApp((s) => s.go);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const setApprovalsOpen = useApp((s) => s.setApprovalsOpen);
  const [draftModel, setDraftModel] = useState(settings.defaults.model);
  const [draftMode, setDraftMode] = useState<PermissionMode>(settings.defaults.permissionMode);
  const [draftBypassOk, setDraftBypassOk] = useState(false);
  const [draftComputer, setDraftComputer] = useState(false);
  const [draftKind, setDraftKind] = useState<'agent' | 'orchestrator'>('agent');
  const [tab, setTab] = useState<TeamTab>('main');
  const team = useApp((s) => (s.activeSessionId ? s.teams[s.activeSessionId] : undefined));
  useEffect(() => setTab('main'), [activeId]);
  const [panel, setPanel] = useState(() => useApp.getState().ui.panel !== false);
  // Which sections of the info panel are folded (remembered in this app; the panel itself is `ui.panel`).
  const infoPrefs = useInfoPanelState('desktop', true);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1180px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1180px)');
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const [help, setHelp] = useState(false);

  const t = transcript ?? emptyTranscript();
  const running = session?.running ?? false;
  const messageActions = useSessionVersions(session);
  // "Auto-scroll" above the message box while the agent works: off, answers stream in without moving the view.
  const [followAnswer] = useFollow('answer');
  const scroll = useStickToBottom<HTMLDivElement>(t, followAnswer);
  // Find in this session (UI-F06): Ctrl+F on the main tab; jump to a message or tool call, filter by tool or file.
  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const findable = !!transcript && tab === 'main';
  useFindKey(() => { setFindOpen(true); setFindFocus((n) => n + 1); }, findable);
  useEffect(() => setFindOpen(false), [activeId]);
  const findEntries = useMemo(() => (findOpen ? desktopFindEntries(t.items) : []), [findOpen, t.items]);
  const sessionRef = useRef(session);
  sessionRef.current = live ? null : session;

  // Esc interrupts the running agent of the session on screen.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const s = sessionRef.current;
      if (!s?.running) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      e.preventDefault();
      void callOrToast('sessions.interrupt', { sessionId: s.id }, 'Could not stop the agent', { sticky: true });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const context = useDesktopContext(session, t, modelContextWindow(settings.models[session?.model ?? draftModel], settings.defaults.contextWindow));
  const env = session?.env ?? draftEnv;
  const envText = session ? session.envLabel : draftEnv ? envLabel(draftEnv, settings, app.homeDir) : '';
  const model = session?.model ?? draftModel;
  const mode = session?.permissionMode ?? draftMode;

  const wrap = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (err) {
        fail(err);
        return null;
      }
    },
    [fail],
  );

  const ensureSession = useCallback(async (): Promise<SessionInfo | null> => {
    if (sessionRef.current) return sessionRef.current;
    if (!draftEnv) {
      toast('warn', 'Choose where to work first', 'Pick a folder, an SSH host or a server project.');
      return null;
    }
    const created = await wrap(() => call('sessions.create', { env: draftEnv, model: draftModel, permissionMode: draftMode, ...(draftKind === 'orchestrator' ? { kind: 'orchestrator' as const } : {}), ...(draftMode === 'bypass' ? { confirmBypass: draftBypassOk || settings.defaults.permissionMode === 'bypass' } : {}) }));
    if (!created) return null;
    let s = created;
    if (draftComputer) s = (await wrap(() => call('sessions.setComputerUse', { sessionId: created.id, enabled: true }))) ?? created;
    upsert(s);
    useApp.setState((st) => ({ transcripts: { ...st.transcripts, [s.id]: emptyTranscript() } }));
    await openSession(s.id);
    sessionRef.current = s;
    return s;
  }, [draftEnv, draftModel, draftMode, draftBypassOk, draftComputer, draftKind, settings.defaults.permissionMode, wrap, upsert, openSession, toast]);

  const onSend = useCallback(
    async (text: string, attachments: Attachment[]): Promise<boolean> => {
      const s = await ensureSession();
      if (!s) return false;
      const res = await wrap(() => call('sessions.send', { sessionId: s.id, text, attachments }));
      return res !== null;
    },
    [ensureSession, wrap],
  );

  const newSession = useCallback(() => {
    // An incognito session's place (often its temporary folder) is not carried over to an ordinary one.
    if (session && !session.incognito) setDraftEnv(session.env);
    setDraftModel(settings.defaults.model);
    setDraftMode(settings.defaults.permissionMode);
    setDraftBypassOk(false);
    setDraftComputer(false);
    setDraftKind('agent');
    void openSession(null);
  }, [session, settings.defaults, setDraftEnv, openSession]);
  const newOrchestrator = useCallback(() => {
    newSession();
    setDraftKind('orchestrator');
  }, [newSession]);
  // An incognito session starts at once in a temporary folder of its own (deleted when it closes); the place can
  // still be changed under the message box. It exists in memory only, so an unused one costs nothing.
  const newIncognito = useCallback(async () => {
    const created = await wrap(() => call('sessions.create', { incognito: true, scratch: true, model: settings.defaults.model, ...(settings.defaults.permissionMode !== 'bypass' ? { permissionMode: settings.defaults.permissionMode } : {}) }));
    if (!created) return;
    upsert(created);
    useApp.setState((st) => ({ transcripts: { ...st.transcripts, [created.id]: emptyTranscript() } }));
    await openSession(created.id);
  }, [settings.defaults, wrap, upsert, openSession]);
  // "New incognito session" from the palette or the shortcut (also when it brought this screen up just now).
  const incognitoRequest = useApp((s) => s.incognitoRequest);
  useEffect(() => {
    if (incognitoRequest <= handledIncognitoRequest) return;
    handledIncognitoRequest = incognitoRequest;
    void newIncognito();
  }, [incognitoRequest, newIncognito]);
  const [closing, setClosing] = useState(false);
  const setSwarm = useCallback(
    (swarm: 'inherit' | 'off' | 'auto' | 'always') => {
      const s = sessionRef.current;
      if (!s) return;
      void wrap(() => call('sessions.setSwarm', { sessionId: s.id, swarm })).then((r) => r && upsert(r));
    },
    [wrap, upsert],
  );

  const setMode = useCallback(
    (m: PermissionMode, confirmed: boolean) => {
      const s = sessionRef.current;
      if (!s) {
        setDraftMode(m);
        setDraftBypassOk(confirmed);
        return;
      }
      void wrap(() => call('sessions.setMode', { sessionId: s.id, mode: m, confirmBypass: confirmed })).then((r) => r && upsert(r));
    },
    [wrap, upsert],
  );
  const setModel = useCallback(
    (m: string) => {
      const s = sessionRef.current;
      if (!s) return setDraftModel(m);
      void wrap(() => call('sessions.setModel', { sessionId: s.id, model: m })).then((r) => r && upsert(r));
    },
    [wrap, upsert],
  );
  const setEnv = useCallback(
    (e: EnvSpec) => {
      const s = sessionRef.current;
      if (!s?.incognito) setDraftEnv(e);
      if (!s) return;
      void wrap(() => call('sessions.setEnv', { sessionId: s.id, env: e })).then((r) => r && upsert(r));
    },
    [wrap, upsert, setDraftEnv],
  );
  const setComputer = useCallback(
    (on: boolean) => {
      const s = sessionRef.current;
      if (on && settings.models[s?.model ?? draftModel]?.vision === false) toast('warn', 'This model cannot see images', 'Computer control needs a model that accepts screenshots. See the Computer screen.');
      if (!s) return setDraftComputer(on);
      void wrap(() => call('sessions.setComputerUse', { sessionId: s.id, enabled: on })).then((r) => r && upsert(r));
    },
    [wrap, upsert, settings.models, draftModel, toast],
  );

  const isIncognito = !!session?.incognito;
  const allCommands = useMemo<SlashCommand[]>(() => {
    const needSession = (fn: (s: SessionInfo) => void | Promise<void>) => () => {
      const s = sessionRef.current;
      if (!s) {
        toast('info', 'Start the session first', 'Send a message, then use this command.');
        return false;
      }
      void fn(s);
      return true;
    };
    return [
      {
        name: 'model',
        args: '<name>',
        description: 'Switch the model',
        run: (arg) => {
          const pick = MODEL_PRESETS.find((m) => m.id === arg || m.label.toLowerCase() === arg.toLowerCase());
          if (!arg) {
            toast('info', `Model: ${model}`, 'Use /model standard, /model uncensored or a model id.');
            return false;
          }
          setModel(pick?.id ?? arg);
          return true;
        },
      },
      {
        name: 'mode',
        args: 'ask | auto | dontask',
        description: 'Switch the permission mode',
        run: (arg) => {
          const a = arg.toLowerCase().replace(/[^a-z]/g, '');
          const m: PermissionMode | null = a === 'ask' ? 'ask' : a === 'auto' ? 'auto' : a === 'bypass' || a === 'dontask' ? 'bypass' : null;
          if (!m) {
            toast('info', `Mode: ${PERMISSION_MODES.find((x) => x.id === mode)?.label}`, 'Use /mode ask, /mode auto or /mode dontask.');
            return false;
          }
          if (m === 'bypass') {
            toast('warn', "Don't ask needs a confirmation", 'Pick it from the mode button under the message box.');
            return false;
          }
          setMode(m, false);
          return true;
        },
      },
      { name: 'clear', description: 'Start a fresh session in the same place', run: () => newSession() },
      {
        name: 'compact',
        description: 'Summarise older messages to free context',
        run: needSession(async (s) => {
          const changed = await wrap(() => call('sessions.compact', { sessionId: s.id }));
          if (changed === false) toast('info', 'Nothing to compact yet');
        }),
      },
      { name: 'memory', description: 'Open the memory browser', run: () => go('memory') },
      { name: 'skills', description: 'Open the skills list', run: () => go('skills') },
      { name: 'agents', description: 'Launch a fleet of agents', run: () => go('fleet', 'new') },
      { name: 'mcp', description: 'Open MCP servers', run: () => go('mcp') },
      { name: 'permissions', description: 'Open permission rules', run: () => go('permissions') },
      { name: 'approvals', description: 'Open the approvals inbox', run: () => setApprovalsOpen(true) },
      {
        name: 'fork',
        description: 'Copy this session into a new one',
        run: needSession(async (s) => {
          const fork = await wrap(() => call('sessions.fork', { sessionId: s.id }));
          if (fork) await openSession(fork.id);
        }),
      },
      {
        name: 'rename',
        args: '<title>',
        description: 'Rename this session',
        run: (arg) => {
          const s = sessionRef.current;
          if (!s || !arg) return false;
          void wrap(() => call('sessions.rename', { sessionId: s.id, title: arg })).then((r) => r && upsert(r));
          return true;
        },
      },
      { name: 'export', description: 'Save the transcript as Markdown', run: needSession(async (s) => void (await wrap(() => call('sessions.export', { sessionId: s.id, format: 'md' })))) },
      {
        name: 'computer',
        args: 'on | off',
        description: 'Turn computer control on or off',
        run: (arg) => {
          if (arg !== 'on' && arg !== 'off') return false;
          setComputer(arg === 'on');
          return true;
        },
      },
      { name: 'stop', description: 'Interrupt the agent', run: needSession((s) => void callOrToast('sessions.interrupt', { sessionId: s.id }, 'Could not stop the agent', { sticky: true })) },
      { name: 'help', description: 'Show commands and shortcuts', run: () => setHelp(true) },
    ];
  }, [model, mode, toast, setModel, setMode, newSession, wrap, go, setApprovalsOpen, openSession, upsert, setComputer]);
  // Fork and export would keep a copy of an incognito session.
  const commands = useMemo(() => (isIncognito ? allCommands.filter((c) => c.name !== 'fork' && c.name !== 'export') : allCommands), [allCommands, isIncognito]);

  const onPermission = useCallback((requestId: string, answer: PermissionAnswer) => {
    const s = sessionRef.current;
    if (s) void call('sessions.permission', { sessionId: s.id, requestId, response: answer }).catch((err) => useApp.getState().fail(err));
  }, []);
  const onAnswer = useCallback((requestId: string, answer: string | string[], cancelled?: boolean) => {
    const s = sessionRef.current;
    if (s) void call('sessions.answer', { sessionId: s.id, requestId, answer, cancelled }).catch((err) => useApp.getState().fail(err));
  }, []);
  const loadImages = useCallback((toolCallId: string) => {
    const s = sessionRef.current;
    return s ? call('sessions.toolImages', { sessionId: s.id, toolCallId }) : Promise.resolve([]);
  }, []);

  const togglePanel = useCallback(() => {
    setPanel((v) => {
      void call('app.saveUi', { state: { panel: !v } }).catch(() => {});
      return !v;
    });
  }, []);
  /** The context meter opens the panel on its Context section. */
  const showContext = useCallback(() => {
    if (!infoPrefs.isOpen('context')) infoPrefs.toggleSection('context');
    setPanel((v) => {
      if (!v) void call('app.saveUi', { state: { panel: true } }).catch(() => {});
      return true;
    });
  }, [infoPrefs]);
  // Ctrl+. (Cmd+. on a Mac) shows or hides the info panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey) || e.key !== '.') return;
      e.preventDefault();
      togglePanel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePanel]);

  const cwd = env?.kind === 'local' || env?.kind === 'ssh' ? env.cwd : undefined;
  const busy = isBusy(t.status) || running;

  if (live) {
    return (
      <div className="sessions">
        <Sidebar activeCall={saved ?? callId} onNew={newSession} onNewOrchestrator={newOrchestrator} onNewIncognito={() => void newIncognito()} />
        <LiveScreen key={liveKey} callId={callId} onSaved={setSaved} />
      </div>
    );
  }

  return (
    <div className="sessions" data-panel={panel && !!session && !narrow}>
      <Sidebar onNew={newSession} onNewOrchestrator={newOrchestrator} onNewIncognito={() => void newIncognito()} />
      <section className="chat" data-incognito={isIncognito || undefined}>
        {session ? (
          <header className="chat__head">
            <IconTile icon={sessionVisual(session).icon} tone={sessionVisual(session).tone} size="md" className="chat__tile" />
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="row">
                <h3 className="truncate" data-testid="session-title" title={session.title}>
                  {session.title}
                </h3>
                {session.incognito && <IncognitoBadge data-testid="session-incognito-badge" />}
                {session.origin === 'server' && (
                  <Badge tone="info" size="sm" icon={<Cloud size={12} />}>
                    Runs on the server
                  </Badge>
                )}
                {session.kind === 'orchestrator' && (
                  <Badge tone="accent" size="sm" icon={<Network size={12} />} data-testid="session-orchestrator-badge">
                    Orchestrator{session.workerModel || session.orchestratorModel ? ` · ${session.orchestratorModel ?? session.model} → ${session.workerModel ?? session.model}` : ''}
                  </Badge>
                )}
                {session.kind !== 'orchestrator' && (session.swarm && session.swarm !== 'inherit' ? session.swarm : settings.swarm.mode) !== 'off' && (
                  <Badge tone="gold" size="sm" icon={<Network size={12} />} data-testid="session-swarm-badge">
                    Swarm: {session.swarm && session.swarm !== 'inherit' ? session.swarm : settings.swarm.mode}
                  </Badge>
                )}
                {session.permissionMode === 'bypass' && (
                  <Badge tone="danger" size="sm" icon={<Zap size={12} />} data-testid="session-bypass-badge">
                    Don't ask
                  </Badge>
                )}
              </div>
              <div className="chat__sub truncate">
                {envIcon(session.env, 13)} <span className="truncate">{session.envLabel}</span>
                {busy && (
                  <span className="chat__live" data-testid="session-running">
                    <span className="statusdot" data-tone="accent" data-pulse="true" /> working
                  </span>
                )}
              </div>
            </div>
            {(hasTeam(team) || session.kind === 'orchestrator') && <CombinedRate sessionId={session.id} {...(team ? { team } : {})} />}
            {Object.keys(t.subs).length > 0 && (
              <Tooltip content="Sub-agents spawned in this session">
                <Badge size="sm" icon={<Bot size={12} />}>
                  {Object.keys(t.subs).length}
                </Badge>
              </Tooltip>
            )}
            <SessionPrefsButton session={session} running={running} />
            <IconButton label={panel ? 'Hide the session info' : 'Show the session info'} aria-expanded={panel} onClick={togglePanel} active={panel} data-testid="toggle-panel">
              <PanelRight size={17} />
            </IconButton>
            {session.incognito && (
              <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => (session.messageCount > 0 || running ? setClosing(true) : void wrap(() => call('sessions.delete', { sessionId: session.id })))} data-testid="incognito-close">
                Close
              </Button>
            )}
          </header>
        ) : null}
        {session?.incognito && (
          <div className="incognito-bar" role="note" data-testid="incognito-bar">
            <EyeOff size={15} />
            <span className="incognito-bar__text">
              <strong>Incognito.</strong> Nothing of this session is kept: no transcript, no log, no memories, no history on the server. It is discarded when you close it, the window or the app.
              {session.scratchDir ? ' It works in a temporary folder that goes with it.' : ' Files it changes in the folder you chose stay changed.'}
            </span>
          </div>
        )}

        {session && (hasTeam(team) || session.kind === 'orchestrator') && <TeamTabs session={session} team={team ?? { swarmId: null, mode: null, task: null, decision: null, plan: null, capacity: null, workers: {}, order: [], messages: [], notes: '', notesHistory: [], locks: [], merges: [], finished: null }} tab={tab} onTab={setTab} />}
        {findable && (
          <div className="chat__col chat__find">
            <TranscriptFind entries={findEntries} root={scroll.ref} open={findOpen} focusKey={findFocus} onClose={() => setFindOpen(false)} label="Find in this session" tools />
          </div>
        )}
        <div className="chat__scroll" ref={scroll.ref} data-testid="chat-scroll">
          {session && team && tab !== 'main' ? (
            <div className="chat__col">
              {tab.startsWith('w:') ? (
                // A worker's answers are read aloud through the lead session's server (incognito when it is).
                <VoiceTargetProvider value={{ sessionId: session.id }}>
                  <WorkerPane session={session} team={team} workerId={tab.slice(2)} onJump={setTab} />
                </VoiceTargetProvider>
              ) : tab === 'messages' ? (
                <MessagesPane team={team} onJump={setTab} />
              ) : tab === 'notes' ? (
                <NotesPane team={team} />
              ) : (
                <BoardPane session={session} team={team} onJump={setTab} />
              )}
            </div>
          ) : !session ? (
            <div className="newsession" data-testid="new-session-pane">
              <div className="newsession__art">
                <EmptyScene name={draftKind === 'orchestrator' ? 'agents' : 'chat'} />
              </div>
              <h2>{draftKind === 'orchestrator' ? 'What should the team do?' : 'What should the agent do?'}</h2>
              {draftKind === 'orchestrator' && (
                <p className="muted small" data-testid="new-orchestrator-hint">
                  An orchestrator session: a coordinator talks with you, starts workers (each a full agent), passes what one needs from another, and reports back. Models come from Settings → Swarm mode.
                </p>
              )}
              <p className="muted">
                {draftEnv ? (
                  <>
                    It will work in <strong className="mono">{envText}</strong>. Change that, the model or the permission mode under the message box.
                  </>
                ) : (
                  'Choose where it works under the message box, then describe the task.'
                )}
              </p>
              <div className="newsession__suggest">
                {SUGGESTIONS.map((s) => (
                  <button key={s.text} type="button" disabled={!draftEnv} onClick={() => void onSend(s.text, [])}>
                    <IconTile icon={s.icon} tone={s.tone} size="sm" />
                    <span>{s.text}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : openError && !transcript && !opening && activeId ? (
            <div className="center" data-testid="session-open-error">
              <Callout tone="danger" title="Could not open this session" action={<Button size="sm" onClick={() => void retryOpen(activeId)}>Retry</Button>}>
                {openError}
              </Callout>
            </div>
          ) : opening || !transcript ? (
            <div className="center">
              <Spinner size={26} />
            </div>
          ) : (
            <div className="chat__col">
              <FileLinksProvider sessionId={session?.id ?? activeId ?? ''} transcript={t}>
                <VoiceTargetProvider value={session ? { sessionId: session.id } : {}}>
                <MessageActionsContext.Provider value={messageActions}>
                  <TranscriptView
                    transcript={t}
                    onPermission={onPermission}
                    onAnswer={onAnswer}
                    loadImages={loadImages}
                    cwd={cwd}
                    empty={
                      <div className="newsession newsession--small">
                        <EmptyState compact illustration={<EmptyScene name="chat" />} artWidth={170} title="This session is empty" description="Describe the task below." />
                      </div>
                    }
                  />
                </MessageActionsContext.Provider>
                </VoiceTargetProvider>
              </FileLinksProvider>
            </div>
          )}
        </div>

        <div className="chat__dock">
          <AnimatePresence>
            {!scroll.atBottom && session && (
              <motion.button type="button" className="chat__jump" onClick={scroll.scrollToBottom} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }} aria-label="Jump to the latest message">
                <ArrowDown size={15} />
              </motion.button>
            )}
          </AnimatePresence>
          {running && tab === 'main' && <FollowToggle kind="answer" className="chat__follow" />}
          <div className="chat__col" style={tab !== 'main' && session ? { display: 'none' } : undefined}>
            {session && session.kind !== 'orchestrator' && session.origin !== 'server' && !session.incognito && (
              <div className="teambar" data-testid="swarm-toggle">
                <Network size={13} />
                <span className="muted">Swarm mode</span>
                <div className="seg">
                  {(['inherit', 'off', 'auto', 'always'] as const).map((m) => (
                    <button key={m} type="button" aria-pressed={(session.swarm ?? 'inherit') === m} onClick={() => setSwarm(m)} disabled={running}>
                      {m === 'inherit' ? `Default (${settings.swarm.mode})` : m === 'off' ? 'Off' : m === 'auto' ? 'Auto' : 'Always'}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <Composer
              key={activeId ?? 'new'}
              env={env}
              envText={envText}
              model={model}
              mode={mode}
              serverId={session?.serverId ?? settings.activeServerId}
              sessionId={session?.id ?? null}
              computerUse={session?.computerUse ?? draftComputer}
              running={running}
              context={context.view}
              onContext={showContext}
              tokensPerSec={tps}
              locked={running}
              remote={session?.origin === 'server'}
              commands={commands}
              focusKey={activeId ?? 'new'}
              onEnv={setEnv}
              onModel={setModel}
              onMode={setMode}
              onComputer={setComputer}
              onSend={onSend}
              onStop={() => session && void callOrToast('sessions.interrupt', { sessionId: session.id }, 'Could not stop the agent', { sticky: true })}
            />
          </div>
        </div>
      </section>
      {session && !narrow && panel && (
        <FileLinksProvider sessionId={session.id} transcript={t}>
          <DesktopSessionInfo session={session} t={t} context={context} prefs={infoPrefs} onClose={togglePanel} />
        </FileLinksProvider>
      )}
      {session && narrow && (
        <Drawer open={panel} onClose={togglePanel} title="Session info" width={360}>
          <FileLinksProvider sessionId={session.id} transcript={t}>
            <DesktopSessionInfo session={session} t={t} context={context} prefs={infoPrefs} />
          </FileLinksProvider>
        </Drawer>
      )}

      <ConfirmDialog
        open={closing && !!session?.incognito}
        onClose={() => setClosing(false)}
        title="Close this incognito session?"
        description="Its conversation is discarded and cannot be brought back. Media it made on the server and its temporary folder are deleted too. Files it changed in a folder you chose stay as they are."
        confirmLabel="Close and discard"
        danger
        onConfirm={() => {
          setClosing(false);
          if (session) void wrap(() => call('sessions.delete', { sessionId: session.id }));
        }}
      />

      <Dialog open={help} onClose={() => setHelp(false)} title="Commands and shortcuts" width={620}>
        <div className="stack">
          <dl className="kv">
            {commands.map((c) => (
              <div key={c.name} style={{ display: 'contents' }}>
                <dt className="mono">
                  /{c.name} {c.args ?? ''}
                </dt>
                <dd>{c.description}</dd>
              </div>
            ))}
          </dl>
          <hr className="hr" />
          <dl className="kv">
            <dt>Enter</dt>
            <dd>Send. While the agent works, the message steers it.</dd>
            <dt>Shift + Enter</dt>
            <dd>New line</dd>
            <dt>Esc</dt>
            <dd>Interrupt the agent</dd>
            <dt>@</dt>
            <dd>Mention a file from the working folder</dd>
            <dt>{primaryModifier(platform)} + K</dt>
            <dd>Search screens, sessions and actions</dd>
          </dl>
        </div>
      </Dialog>
    </div>
  );
}

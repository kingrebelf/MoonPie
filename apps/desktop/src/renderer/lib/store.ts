/**
 * Renderer state. The main process is the source of truth; this store mirrors what it sends and builds the
 * transcripts from the event stream. Harness events arrive many times a second while a model streams, so they are
 * queued and applied once per animation frame.
 */
import { create } from 'zustand';
import { applyEvent, applyEvents, emptyTranscript, settleTranscript, type Transcript } from '../../shared/transcript';
import { RateMeter } from '../../shared/rate';
import { applyTeamEvent, applyTeamEvents, emptyTeam, isTeamEvent, markRead, settleTeam, type TeamState } from '../../shared/team';
import type {
  AppEvent,
  AppInfo,
  Approval,
  Bootstrap,
  ComputerState,
  EnvSpec,
  FleetInfo,
  FleetSample,
  HarnessEvent,
  HostKeyPrompt,
  McpLogLine,
  PoolAgentSnapshot,
  SessionInfo,
  Settings,
  SshStatus,
  UpdateStatus,
} from '../../shared/types';
import type { SettingsPatch } from '../../shared/api';
import type { StudioIncognito } from '../../shared/media';
import { forgetBlob } from '../screens/studio/blobs';
import { call, errorMessage, onAppEvent } from './ipc';
import { touchRecent, transcriptsToEvict } from './transcript-cache';

export type Route = 'sessions' | 'live' | 'studio' | 'fleet' | 'schedules' | 'environments' | 'permissions' | 'hooks' | 'memory' | 'skills' | 'mcp' | 'computer' | 'server' | 'models' | 'settings';
export const ROUTES: Route[] = ['sessions', 'live', 'studio', 'fleet', 'schedules', 'environments', 'permissions', 'hooks', 'memory', 'skills', 'mcp', 'computer', 'server', 'models', 'settings'];

export interface ToastMessage {
  tone: 'info' | 'ok' | 'warn' | 'danger';
  title: string;
  body?: string;
  /** Stays until dismissed (a failed safety action). */
  sticky?: boolean;
}

export const fleetKey = (fleetId: string, taskId: string) => `${fleetId}:${taskId}`;

interface State {
  ready: boolean;
  fatal: string | null;
  app: AppInfo | null;
  settings: Settings | null;
  ui: Record<string, string | number | boolean | null>;
  route: Route;
  /** Sub-view within a screen (e.g. settings section), set by commands and notifications. */
  routeArg: string | null;

  sessions: Record<string, SessionInfo>;
  activeSessionId: string | null;
  transcripts: Record<string, Transcript>;
  /** Swarm / orchestrator sessions: the workers, messages and notes around the conversation (shared/team.ts). */
  teams: Record<string, TeamState>;
  markWorkerRead(sessionId: string, workerId: string): void;
  opening: Record<string, boolean>;
  /** Sessions whose log could not be read (an SSH host down): shown with Retry, not as an empty session. */
  openError: Record<string, string>;
  speeds: Record<string, number>;
  /** Environment used by "new session" and by screens that work on a workspace (memory, skills). */
  draftEnv: EnvSpec | null;

  fleets: Record<string, FleetInfo>;
  activeFleetId: string | null;
  fleetAgents: Record<string, Record<string, PoolAgentSnapshot>>;
  fleetSamples: Record<string, FleetSample[]>;
  fleetTranscripts: Record<string, Transcript>;

  approvals: Approval[];
  approvalsOpen: boolean;
  sshStatus: Record<string, SshStatus>;
  hostKeyPrompts: HostKeyPrompt[];
  computer: ComputerState;
  update: UpdateStatus | null;
  windowState: { maximized: boolean; focused: boolean; fullscreen: boolean };
  /** Bumped when MCP servers change, so screens refetch. */
  mcpTick: number;
  mcpLog: McpLogLine[];
  paletteOpen: boolean;
  /** A server address from a `moonpie://connect` link, waiting to be shown in onboarding or the add-server form. */
  connectServer: string | null;
  dataCopy: { done: number; total: number; file: string } | null;
  /** The Studio's incognito switch (main/studio.ts). */
  studioIncognito: StudioIncognito;
  /** Set by "New incognito session" outside the Sessions screen (palette, shortcut): that screen starts one. */
  incognitoRequest: number;
  requestIncognito(): void;

  init(): Promise<void>;
  go(route: Route, arg?: string | null): void;
  toast(tone: ToastMessage['tone'], title: string, body?: string, opts?: { sticky?: boolean }): void;
  fail(err: unknown, title?: string): void;
  updateSettings(patch: SettingsPatch): Promise<void>;
  setSettings(settings: Settings): void;
  setDraftEnv(env: EnvSpec | null): void;
  openSession(id: string | null): Promise<void>;
  /** Forget a failed open and try again. */
  retryOpen(id: string): Promise<void>;
  upsertSession(session: SessionInfo): void;
  openFleetAgent(fleetId: string, taskId: string): Promise<void>;
  loadFleet(fleetId: string): Promise<void>;
  setActiveFleet(id: string | null): void;
  setApprovalsOpen(open: boolean): void;
  setPaletteOpen(open: boolean): void;
  setConnectServer(server: string | null): void;
  dismissHostKey(requestId: string): void;
}

/**
 * Toasts are drawn by @moonpie/ui's ToastProvider (renderer/Root.tsx forwards them with `setToastSink`). The store
 * keeps only `toast(tone, title, body)`, so callers need no React context; toasts raised before the provider is up
 * wait here (the newest five).
 */
type ToastSink = (message: ToastMessage) => void;
let toastSink: ToastSink | null = null;
const pendingToasts: ToastMessage[] = [];
export function setToastSink(sink: ToastSink | null): void {
  toastSink = sink;
  if (sink) for (const t of pendingToasts.splice(0)) sink(t);
}
const queue: AppEvent[] = [];
let scheduled = false;
/** Combined output rate per session (swarm and orchestrator sessions): mutable, read by a ticking component. */
const meters = new Map<string, RateMeter>();
export function rateMeter(sessionId: string): RateMeter {
  let m = meters.get(sessionId);
  if (!m) {
    m = new RateMeter();
    meters.set(sessionId, m);
  }
  return m;
}

/** Feed the meter from a live event: deltas count as tokens, `usage` brings the real count of each response. */
function meterEvent(sessionId: string, e: HarnessEvent): void {
  const worker = e.type === 'worker_event' ? e.workerId : null;
  const inner = e.type === 'worker_event' ? e.event : e;
  // Sub-agents' output counts towards the agent that spawned them; only a top-level agent's usage reconciles.
  const id = worker ?? 'main';
  if (inner.type === 'text_delta' || inner.type === 'thinking_delta') rateMeter(sessionId).add(id, 1, inner.ts);
  else if (inner.type === 'usage' && inner.agentId === inner.rootAgentId && inner.last.completionTokens > 0) rateMeter(sessionId).reconcile(id, inner.last.completionTokens, inner.ts);
}

/** Live events that arrive for a session while its replay log is still loading. */
const heldBack = new Map<string, HarnessEvent[]>();
/** Opened sessions, most recent first: the transcripts kept in memory follow this (UI-21, transcript-cache.ts). */
let recentSessions: string[] = [];

function schedule(flush: () => void): void {
  if (scheduled) return;
  scheduled = true;
  const run = () => {
    scheduled = false;
    flush();
  };
  if (typeof requestAnimationFrame === 'function' && !document.hidden) requestAnimationFrame(run);
  else setTimeout(run, 30);
}

export const useApp = create<State>((set, get) => {
  function flush(): void {
    const events = queue.splice(0, queue.length);
    if (events.length === 0) return;
    set((s) => {
      let transcripts = s.transcripts;
      let teams = s.teams;
      let fleetTranscripts = s.fleetTranscripts;
      let fleetAgents = s.fleetAgents;
      for (const e of events) {
        if (e.type === 'session.event') {
          meterEvent(e.sessionId, e.event);
          const cur = transcripts[e.sessionId];
          if (!cur) {
            if (s.opening[e.sessionId]) (heldBack.get(e.sessionId) ?? heldBack.set(e.sessionId, []).get(e.sessionId)!).push(e.event);
            continue;
          }
          if (isTeamEvent(e.event)) {
            if (teams === s.teams) teams = { ...teams };
            teams[e.sessionId] = applyTeamEvent(teams[e.sessionId] ?? emptyTeam(), e.event);
            continue;
          }
          if (transcripts === s.transcripts) transcripts = { ...transcripts };
          transcripts[e.sessionId] = applyEvent(cur, e.event);
        } else if (e.type === 'fleet.event') {
          const pe = e.event;
          if (pe.type === 'pool_agent_added' || pe.type === 'pool_agent_updated' || pe.type === 'pool_agent_finished') {
            if (fleetAgents === s.fleetAgents) fleetAgents = { ...fleetAgents };
            fleetAgents[e.fleetId] = { ...(fleetAgents[e.fleetId] ?? {}), [pe.agent.id]: pe.agent };
          } else if (pe.type === 'pool_agent_removed') {
            const cur = fleetAgents[e.fleetId];
            if (cur?.[pe.taskId]) {
              if (fleetAgents === s.fleetAgents) fleetAgents = { ...fleetAgents };
              const next = { ...cur };
              delete next[pe.taskId];
              fleetAgents[e.fleetId] = next;
            }
          } else if (pe.type === 'pool_agent_event') {
            const key = fleetKey(e.fleetId, pe.taskId);
            const cur = fleetTranscripts[key];
            if (!cur) {
              if (s.opening[key]) (heldBack.get(key) ?? heldBack.set(key, []).get(key)!).push(pe.event);
              continue;
            }
            if (fleetTranscripts === s.fleetTranscripts) fleetTranscripts = { ...fleetTranscripts };
            fleetTranscripts[key] = applyEvent(cur, pe.event);
          }
        }
      }
      return transcripts === s.transcripts && teams === s.teams && fleetTranscripts === s.fleetTranscripts && fleetAgents === s.fleetAgents ? s : { transcripts, teams, fleetTranscripts, fleetAgents };
    });
  }

  function handle(e: AppEvent): void {
    switch (e.type) {
      case 'session.event':
      case 'fleet.event':
        queue.push(e);
        schedule(flush);
        return;
      case 'session.updated':
        set((s) => {
          const prev = s.sessions[e.session.id];
          let transcripts = s.transcripts;
          // A run that just ended leaves nothing streaming or waiting.
          if (prev?.running && !e.session.running && transcripts[e.session.id]) {
            flush();
            transcripts = { ...get().transcripts };
            transcripts[e.session.id] = settleTranscript(transcripts[e.session.id]!);
          }
          return { sessions: { ...s.sessions, [e.session.id]: e.session }, transcripts };
        });
        return;
      case 'session.removed':
        set((s) => {
          const sessions = { ...s.sessions };
          const transcripts = { ...s.transcripts };
          delete sessions[e.sessionId];
          delete transcripts[e.sessionId];
          return { sessions, transcripts, activeSessionId: s.activeSessionId === e.sessionId ? null : s.activeSessionId };
        });
        return;
      case 'session.speed':
        set((s) => ({ speeds: { ...s.speeds, [e.sessionId]: e.tokensPerSec } }));
        return;
      case 'fleet.updated':
        set((s) => ({ fleets: { ...s.fleets, [e.fleet.id]: e.fleet } }));
        return;
      case 'fleet.removed':
        set((s) => {
          const fleets = { ...s.fleets };
          delete fleets[e.fleetId];
          return { fleets, activeFleetId: s.activeFleetId === e.fleetId ? null : s.activeFleetId };
        });
        return;
      case 'fleet.sample':
        set((s) => ({ fleetSamples: { ...s.fleetSamples, [e.fleetId]: [...(s.fleetSamples[e.fleetId] ?? []).slice(-299), e.sample] } }));
        return;
      case 'approvals.changed':
        set({ approvals: e.approvals });
        return;
      case 'settings.changed':
        set({ settings: e.settings });
        return;
      case 'ssh.hostkey':
        set((s) => ({ hostKeyPrompts: [...s.hostKeyPrompts, e.prompt] }));
        return;
      case 'ssh.hostkey.done':
        set((s) => ({ hostKeyPrompts: s.hostKeyPrompts.filter((p) => p.requestId !== e.requestId) }));
        return;
      case 'ssh.status':
        set((s) => ({ sshStatus: { ...s.sshStatus, [e.status.hostId]: e.status } }));
        return;
      case 'mcp.changed':
        set((s) => ({ mcpTick: s.mcpTick + 1 }));
        return;
      case 'mcp.log':
        set((s) => ({ mcpLog: [...s.mcpLog.slice(-499), e.line] }));
        return;
      case 'computer.state':
        set({ computer: e.state });
        return;
      case 'update.status':
        set({ update: e.status });
        return;
      case 'window.state':
        set({ windowState: { maximized: e.maximized, focused: e.focused, fullscreen: e.fullscreen } });
        return;
      case 'navigate':
        if (e.to === 'approvals') set({ approvalsOpen: true });
        else if (e.to === 'palette') get().setPaletteOpen(true);
        else if (ROUTES.includes(e.to as Route)) get().go(e.to as Route, e.section ?? null);
        if (e.sessionId) void get().openSession(e.sessionId);
        if (e.fleetId) get().setActiveFleet(e.fleetId);
        return;
      case 'datadir.progress':
        set({ dataCopy: { done: e.done, total: e.total, file: e.file } });
        return;
      case 'connect.link':
        // Shown, never saved: onboarding or the add-server form fills in the address and waits for the person.
        set({ connectServer: e.server });
        void call('app.pendingConnect').catch(() => null);
        if (get().settings?.onboarded) get().go('settings', 'servers');
        return;
      case 'panic':
        get().toast('warn', 'All agents stopped', e.stopped ? `${e.stopped} agent${e.stopped === 1 ? '' : 's'} interrupted.` : 'Nothing was running.');
        return;
      case 'toast':
        get().toast(e.tone, e.title, e.body);
        return;
      case 'studio.incognito':
        // Incognito ended: forget the pictures and sounds of its jobs held in this window too.
        if (get().studioIncognito.on && !e.state.on) forgetBlob('j:');
        set({ studioIncognito: e.state });
        return;
    }
  }

  function saveUi(patch: Record<string, string | number | boolean | null>): void {
    void call('app.saveUi', { state: patch }).catch(() => {});
  }

  return {
    ready: false,
    fatal: null,
    app: null,
    settings: null,
    ui: {},
    route: 'sessions',
    routeArg: null,
    sessions: {},
    activeSessionId: null,
    transcripts: {},
    teams: {},
    markWorkerRead(sessionId, workerId) {
      set((s) => (s.teams[sessionId] ? { teams: { ...s.teams, [sessionId]: markRead(s.teams[sessionId]!, workerId) } } : s));
    },
    opening: {},
    openError: {},
    speeds: {},
    draftEnv: null,
    fleets: {},
    activeFleetId: null,
    fleetAgents: {},
    fleetSamples: {},
    fleetTranscripts: {},
    approvals: [],
    approvalsOpen: false,
    sshStatus: {},
    hostKeyPrompts: [],
    computer: { active: false, sessionIds: [], lastAction: null },
    update: null,
    windowState: { maximized: false, focused: true, fullscreen: false },
    mcpTick: 0,
    mcpLog: [],
    paletteOpen: false,
    connectServer: null,
    dataCopy: null,
    studioIncognito: { on: false, since: null, folder: null, files: 0 },
    incognitoRequest: 0,
    requestIncognito() {
      set((s) => ({ route: 'sessions', incognitoRequest: s.incognitoRequest + 1 }));
    },

    async init() {
      try {
        onAppEvent(handle);
        const boot: Bootstrap = await call('app.bootstrap');
        const sessions = Object.fromEntries(boot.sessions.map((s) => [s.id, s]));
        const route = typeof boot.ui.route === 'string' && ROUTES.includes(boot.ui.route as Route) ? (boot.ui.route as Route) : 'sessions';
        const lastSession = typeof boot.ui.session === 'string' && sessions[boot.ui.session] ? boot.ui.session : null;
        const recent = boot.settings.recentFolders[0];
        set({
          ready: true,
          app: boot.app,
          settings: boot.settings,
          ui: boot.ui,
          route,
          sessions,
          fleets: Object.fromEntries(boot.fleets.map((f) => [f.id, f])),
          activeFleetId: typeof boot.ui.fleet === 'string' && boot.fleets.some((f) => f.id === boot.ui.fleet) ? (boot.ui.fleet as string) : null,
          approvals: boot.approvals,
          sshStatus: Object.fromEntries(boot.sshStatus.map((s) => [s.hostId, s])),
          computer: boot.computer,
          update: boot.update,
          draftEnv: recent ? { kind: 'local', cwd: recent } : null,
        });
        if (lastSession) void get().openSession(lastSession);
        // After a reload of the window the Studio may still be incognito in main.
        void call('studio.incognito').then((state) => set({ studioIncognito: state }), () => {});
      } catch (err) {
        set({ fatal: errorMessage(err) });
      }
    },

    go(route, arg = null) {
      // The route is remembered for the next start only once its screen has drawn (App.tsx, RouteMemo): a screen that
      // crashes is not reopened at every start.
      set({ route, routeArg: arg });
    },

    toast(tone, title, body, opts) {
      const message: ToastMessage = { tone, title, ...(body !== undefined ? { body } : {}), ...(opts?.sticky ? { sticky: true } : {}) };
      if (toastSink) toastSink(message);
      else {
        pendingToasts.push(message);
        if (pendingToasts.length > 5) pendingToasts.shift();
      }
    },
    fail(err, title = 'That did not work') {
      get().toast('danger', title, errorMessage(err));
    },

    async updateSettings(patch) {
      try {
        set({ settings: await call('settings.update', patch) });
      } catch (err) {
        get().fail(err, 'Could not save the setting');
      }
    },
    setSettings(settings) {
      set({ settings });
    },
    setDraftEnv(env) {
      set({ draftEnv: env });
    },

    async openSession(id) {
      set({ activeSessionId: id, route: 'sessions' });
      // An incognito session is not remembered as the last one open.
      if (!id || !get().sessions[id]?.incognito) saveUi({ session: id, route: 'sessions' });
      else saveUi({ route: 'sessions' });
      if (id) recentSessions = touchRecent(recentSessions, id);
      if (!id || get().transcripts[id] || get().opening[id]) return;
      set((s) => ({ opening: { ...s.opening, [id]: true } }));
      try {
        const res = await call('sessions.open', { sessionId: id });
        flush();
        let t = applyEvents(emptyTranscript(), res.events.filter((e) => !isTeamEvent(e)));
        let team = applyTeamEvents(emptyTeam(), res.events);
        if (t.todos.length === 0 && res.todos.length) t = { ...t, todos: res.todos };
        // Events that arrived while the log was being read: skip the ones the log already holds.
        const seen = new Set(res.events.slice(-400).map((e) => e.id));
        for (const e of heldBack.get(id) ?? []) if (!seen.has(e.id)) {
          if (isTeamEvent(e)) team = applyTeamEvent(team, e);
          else t = applyEvent(t, e);
        }
        heldBack.delete(id);
        if (!res.session.running) {
          t = settleTranscript(t);
          team = settleTeam(team);
        }
        set((s) => {
          const opening = { ...s.opening };
          delete opening[id];
          const openError = { ...s.openError };
          delete openError[id];
          const transcripts = { ...s.transcripts, [id]: t };
          const teams = { ...s.teams, [id]: team };
          // Drop the transcripts of sessions opened long ago (not on screen, not running): they load again when opened.
          recentSessions = touchRecent(recentSessions, id);
          const protect = new Set([id, ...(s.activeSessionId ? [s.activeSessionId] : []), ...Object.keys(s.opening), ...Object.values(s.sessions).filter((x) => x.running).map((x) => x.id)]);
          for (const old of transcriptsToEvict(recentSessions, Object.keys(transcripts), protect)) {
            delete transcripts[old];
            delete teams[old];
            recentSessions = recentSessions.filter((r) => r !== old);
          }
          return { transcripts, teams, sessions: { ...s.sessions, [id]: res.session }, opening, openError };
        });
      } catch (err) {
        // No transcript is stored: an empty one would read "This session is empty" and never be retried.
        heldBack.delete(id);
        set((s) => {
          const opening = { ...s.opening };
          delete opening[id];
          return { opening, openError: { ...s.openError, [id]: errorMessage(err) } };
        });
        get().fail(err, 'Could not open the session');
      }
    },

    async retryOpen(id) {
      set((s) => {
        const openError = { ...s.openError };
        delete openError[id];
        return { openError };
      });
      await get().openSession(id);
    },

    upsertSession(session) {
      set((s) => ({ sessions: { ...s.sessions, [session.id]: session } }));
    },

    async loadFleet(fleetId) {
      try {
        const detail = await call('fleet.get', { fleetId });
        set((s) => ({
          fleets: { ...s.fleets, [fleetId]: detail.fleet },
          fleetAgents: { ...s.fleetAgents, [fleetId]: Object.fromEntries(detail.agents.map((a) => [a.id, a])) },
          fleetSamples: { ...s.fleetSamples, [fleetId]: detail.samples },
        }));
      } catch (err) {
        get().fail(err, 'Could not load the fleet');
      }
    },

    setActiveFleet(id) {
      set({ activeFleetId: id });
      saveUi({ fleet: id });
      if (id) void get().loadFleet(id);
    },

    async openFleetAgent(fleetId, taskId) {
      const key = fleetKey(fleetId, taskId);
      if (get().fleetTranscripts[key] || get().opening[key]) return;
      set((s) => ({ opening: { ...s.opening, [key]: true } }));
      try {
        const res = await call('fleet.agentEvents', { fleetId, taskId });
        flush();
        let t = applyEvents(emptyTranscript(), res.events);
        const seen = new Set(res.events.slice(-400).map((e) => e.id));
        for (const e of heldBack.get(key) ?? []) if (!seen.has(e.id)) t = applyEvent(t, e);
        heldBack.delete(key);
        const state = get().fleetAgents[fleetId]?.[taskId]?.state;
        if (state === 'done' || state === 'failed' || state === 'cancelled') t = settleTranscript(t);
        set((s) => {
          const opening = { ...s.opening };
          delete opening[key];
          return { fleetTranscripts: { ...s.fleetTranscripts, [key]: t }, opening };
        });
      } catch (err) {
        set((s) => {
          const opening = { ...s.opening };
          delete opening[key];
          return { opening };
        });
        get().fail(err, 'Could not open the agent');
      }
    },

    setApprovalsOpen(open) {
      set({ approvalsOpen: open });
    },
    setConnectServer(server) {
      set({ connectServer: server });
    },
    setPaletteOpen(open) {
      set({ paletteOpen: open });
    },
    dismissHostKey(requestId) {
      set((s) => ({ hostKeyPrompts: s.hostKeyPrompts.filter((p) => p.requestId !== requestId) }));
    },
  };
});

/** The settings object; only call in components rendered after boot. */
export function useSettings(): Settings {
  return useApp((s) => s.settings)!;
}

export function activeServer(settings: Settings) {
  return settings.servers.find((s) => s.id === settings.activeServerId) ?? null;
}

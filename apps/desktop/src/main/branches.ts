/**
 * Edit, regenerate, versions and delete for local sessions (docs/DESKTOP.md, "Edit, regenerate and versions").
 *
 * A session is kept in two files: the harness transcript (`sessions/<id>.jsonl`, the model messages the agent resumes
 * from) and the replay log (`events/<id>.jsonl`, what the transcript view is rebuilt from). Every change here cuts
 * both at the same user message, rewrites them, and keeps the part after the cut in `events/<id>.versions.json` so
 * the person can switch back to it. The caller makes sure the session is idle and drops its live agent first, so the
 * next message resumes from the rewritten transcript.
 */
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { HarnessEvent, SessionStore, TranscriptMessage } from '@moonpie/harness';
import {
  branchesOnScreen,
  dropEmptyActive,
  dropForks,
  eventIndexOf,
  exchangeRange,
  idOf,
  indexOfMessage,
  inputOf,
  isTypedUser,
  keyAt,
  parseVersions,
  setAside,
  startOf,
  swapIn,
  turnStart,
  type SessionVersions,
  type VersionsData,
  type VersionTail,
} from '../shared/branches.js';
import { AppError } from './context.js';
import { readJson, readJsonl, writeFileAtomic, writeJson } from './files.js';

type Versions = VersionsData<TranscriptMessage, HarnessEvent>;
type Tail = VersionTail<TranscriptMessage, HarnessEvent>;

/** One session as this module needs it; SessionManager provides it. */
export interface EditableSession {
  id: string;
  /** The replay log file. */
  logFile: string;
  /** Wait for queued writes to the replay log. */
  flushLog(): Promise<void>;
  /** Rebuild events from stored messages (for a session without a replay log, e.g. a partial fork). */
  synthesize(messages: TranscriptMessage[]): HarnessEvent[];
}

interface Snapshot {
  messages: TranscriptMessage[];
  events: HarnessEvent[];
  versions: Versions;
}

export class SessionVersionStore {
  constructor(
    private readonly store: SessionStore,
    private readonly eventsDir: string,
  ) {}

  file(id: string): string {
    return nodePath.join(this.eventsDir, `${id}.versions.json`);
  }

  async read(id: string): Promise<Versions> {
    return parseVersions<TranscriptMessage, HarnessEvent>(await readJson(this.file(id)).catch(() => null));
  }

  private async write(id: string, data: Versions): Promise<void> {
    if (Object.keys(data.forks).length === 0) await fs.rm(this.file(id), { force: true });
    else await writeJson(this.file(id), data);
  }

  async remove(id: string): Promise<void> {
    await fs.rm(this.file(id), { force: true });
  }

  /** What the renderer draws: version switchers and which messages can be edited. */
  async describe(id: string): Promise<SessionVersions> {
    if (!(await this.store.exists(id))) return { enabled: true, reason: null, branches: {}, messageIds: [] };
    const loaded = await this.store.load(id);
    const versions = await this.read(id);
    const messageIds = loaded.messages.filter((m) => m.role === 'assistant' || isTypedUser(m)).map(idOf).filter((x): x is string => !!x);
    return { enabled: true, reason: null, branches: branchesOnScreen(versions, loaded.messages), messageIds };
  }

  private async snapshot(s: EditableSession): Promise<Snapshot> {
    if (!(await this.store.exists(s.id))) throw new AppError('empty', 'There is nothing to change yet.');
    const loaded = await this.store.load(s.id);
    await s.flushLog();
    let events = await readJsonl<HarnessEvent>(s.logFile);
    if (events.length === 0) events = s.synthesize(loaded.messages);
    return { messages: loaded.messages, events, versions: await this.read(s.id) };
  }

  /**
   * Split messages and events at message `at`. The log is cut at that message's first event; when the log does not
   * hold it (an old or rebuilt log), both halves are rebuilt from the messages instead.
   */
  private split(s: EditableSession, snap: Snapshot, at: number): { head: Tail; tail: Tail } {
    const head = snap.messages.slice(0, at);
    const rest = snap.messages.slice(at);
    if (at >= snap.messages.length) return { head: { messages: head, events: snap.events }, tail: { messages: [], events: [] } };
    const id = idOf(snap.messages[at]);
    const ei = id ? eventIndexOf(snap.events, id) : -1;
    if (ei >= 0) return { head: { messages: head, events: snap.events.slice(0, ei) }, tail: { messages: rest, events: snap.events.slice(ei) } };
    return { head: { messages: head, events: s.synthesize(head) }, tail: { messages: rest, events: s.synthesize(rest) } };
  }

  /** Rewrite the transcript, the replay log and the versions file. Returns the new message count. */
  private async commit(s: EditableSession, messages: TranscriptMessage[], events: HarnessEvent[], versions: Versions): Promise<number> {
    const { handle } = await this.store.resume(s.id);
    await handle.appendCompaction(messages);
    await handle.updateMeta({ messageCount: messages.length });
    await handle.flush();
    await s.flushLog();
    await writeFileAtomic(s.logFile, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    await this.write(s.id, versions);
    return messages.length;
  }

  private find(snap: Snapshot, messageId: string): number {
    const i = indexOfMessage(snap.messages, messageId);
    if (i < 0) throw new AppError('not_found', 'That message is no longer in the stored conversation (it was summarised when the conversation was compacted), so it cannot be changed. Fork the session instead.');
    return i;
  }

  /**
   * Set aside everything from the user message `messageId` on as a version, so the session can answer an edited or
   * repeated message there. Returns what that message said (for regenerate) and the new message count.
   */
  async rewindTo(s: EditableSession, messageId: string, kind: 'edit' | 'regenerate'): Promise<{ input: { text: string; images: { mimeType: string; data: string }[] }; key: string; messageCount: number }> {
    const snap = await this.snapshot(s);
    const found = this.find(snap, messageId);
    const at = kind === 'regenerate' ? turnStart(snap.messages, found) : found;
    if (at < 0) throw new AppError('not_found', 'The question this answer belongs to is no longer in the stored conversation, so it cannot be regenerated.');
    if (!isTypedUser(snap.messages[at]!)) throw new AppError('invalid_request', 'Only a message you sent can be edited.');
    const input = inputOf(snap.messages[at]!);
    const { head, tail } = this.split(s, snap, at);
    const key = keyAt(snap.messages, at);
    const versions = setAside(snap.versions, key, tail);
    const messageCount = await this.commit(s, head.messages, head.events, versions);
    return { input, key, messageCount };
  }

  /** After `rewindTo`, the new run could not start: put the version that was set aside back. Null when nothing changed. */
  async undoRewind(s: EditableSession, key: string): Promise<number | null> {
    const snap = await this.snapshot(s);
    const at = startOf(snap.messages, key);
    if (at < 0 || at < snap.messages.length) return null;
    const back = dropEmptyActive(snap.versions, key);
    if (!back) return null;
    return this.commit(s, [...snap.messages, ...back.incoming.messages], [...snap.events, ...back.incoming.events], back.data);
  }

  /** Show version `index` of fork `key`. Returns the new message count. */
  async switchTo(s: EditableSession, key: string, index: number): Promise<number> {
    const snap = await this.snapshot(s);
    const at = startOf(snap.messages, key);
    if (at < 0) throw new AppError('not_found', 'Those versions are not part of the conversation on screen.');
    const { head, tail } = this.split(s, snap, at);
    const swapped = swapIn(snap.versions, key, index, tail);
    if (!swapped) throw new AppError('not_found', 'That version does not exist.');
    return this.commit(s, [...head.messages, ...swapped.incoming.messages], [...head.events, ...swapped.incoming.events], swapped.data);
  }

  /** Remove one exchange (the question and everything the agent did to answer it). Returns the new message count. */
  async deleteExchange(s: EditableSession, messageId: string): Promise<number> {
    const snap = await this.snapshot(s);
    const range = exchangeRange(snap.messages, this.find(snap, messageId));
    if (!range) throw new AppError('not_found', 'The start of this exchange is no longer in the stored conversation, so it cannot be deleted.');
    const [from, to] = range;
    const messages = [...snap.messages.slice(0, from), ...snap.messages.slice(to)];
    const removed = new Set(snap.messages.slice(from, to).map(idOf).filter((x): x is string => !!x));
    // Cut the log at the first event of both ends; when it does not hold them, rebuild it from what stays.
    const eventAt = (i: number): number => {
      if (i >= snap.messages.length) return snap.events.length;
      const id = idOf(snap.messages[i]);
      return id ? eventIndexOf(snap.events, id) : -1;
    };
    const ef = eventAt(from);
    const et = eventAt(to);
    const events = ef >= 0 && et >= ef ? [...snap.events.slice(0, ef), ...snap.events.slice(et)] : s.synthesize(messages);
    return this.commit(s, messages, events, dropForks(snap.versions, removed));
  }

  /** The number of stored messages up to and including `messageId` (and its tool results): for a fork from there. */
  async countThrough(id: string, messageId: string): Promise<number> {
    if (!(await this.store.exists(id))) throw new AppError('empty', 'There is nothing to fork yet.');
    const loaded = await this.store.load(id);
    const i = indexOfMessage(loaded.messages, messageId);
    if (i < 0) throw new AppError('not_found', 'That message is no longer in the stored conversation (it was summarised when the conversation was compacted). Fork the whole session instead.');
    return i + 1;
  }
}

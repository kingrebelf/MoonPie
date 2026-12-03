/**
 * File links in a session's transcript: file names in assistant messages become links once the main process has
 * confirmed they name a file of the session; a right-click shows the native menu (Open, Open in browser, Show in
 * folder, Copy path, Download and open for remote sessions); and a "Files" row under a turn's final answer lists
 * what the turn created or changed. The renderer never decides what a path means: it only sends words to
 * `files.resolve` and paths it was given back to `files.open` / `files.menu`.
 */
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Download, ExternalLink, FileText, Folder, FolderOpen } from 'lucide-react';
import { MarkdownHooksContext, type MarkdownHooks } from '@moonpie/ui/markdown';
import { baseName, cleanCandidate, extractCandidates, revealLabel, splitLinkedText, type FileOpenMode, type ResolvedFile, type TouchedFile } from '../../../shared/file-links';
import type { Transcript } from '../../../shared/transcript';
import { call, errorMessage, platform } from '../../lib/ipc';
import { useApp } from '../../lib/store';

interface FileLinksValue {
  sessionId: string;
  /** Candidate → file, or null when the main process said it is not one. Absent = not asked yet. */
  files: Record<string, ResolvedFile | null>;
  request(candidates: string[]): void;
  /** Ask again about every name that resolved to `path` (after a download, so its local copy shows). */
  refresh(path: string): void;
}

const Ctx = createContext<FileLinksValue | null>(null);
export const useFileLinks = (): FileLinksValue | null => useContext(Ctx);

/** Number of finished tool calls: when it grows, names that were not files yet are asked about again. */
function epochOf(t: Transcript): number {
  let n = 0;
  for (const i of t.items) if (i.kind === 'tool' && i.state !== 'running' && i.state !== 'pending') n++;
  return n;
}

export function FileLinksProvider({ sessionId, transcript, children }: { sessionId: string; transcript: Transcript; children: ReactNode }) {
  const [files, setFiles] = useState<Record<string, ResolvedFile | null>>({});
  const asked = useRef(new Set<string>());
  const queue = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sid = useRef(sessionId);
  const epoch = epochOf(transcript);

  // Another session: forget everything.
  useEffect(() => {
    sid.current = sessionId;
    asked.current = new Set();
    queue.current = new Set();
    setFiles({});
  }, [sessionId]);

  // New tool results: names that did not resolve before may now (the agent just wrote the file).
  useEffect(() => {
    setFiles((cur) => {
      const next: Record<string, ResolvedFile | null> = {};
      for (const [k, v] of Object.entries(cur)) {
        if (v) next[k] = v;
        else asked.current.delete(k);
      }
      return next;
    });
  }, [epoch]);

  const flush = useCallback(() => {
    timer.current = null;
    const batch = [...queue.current].slice(0, 200);
    queue.current = new Set([...queue.current].slice(200));
    if (batch.length === 0) return;
    const forSession = sid.current;
    void call('files.resolve', { sessionId: forSession, candidates: batch })
      .then((found) => {
        if (sid.current !== forSession) return;
        setFiles((cur) => {
          const next = { ...cur };
          for (const c of batch) next[c] = found[c] ?? null;
          return next;
        });
      })
      .catch(() => {
        // Ask again later (a connection may come up).
        for (const c of batch) asked.current.delete(c);
      });
    if (queue.current.size) timer.current = setTimeout(flush, 30);
  }, []);

  const request = useCallback(
    (candidates: string[]) => {
      let added = false;
      for (const c of candidates) {
        if (asked.current.has(c)) continue;
        asked.current.add(c);
        queue.current.add(c);
        added = true;
      }
      if (added && !timer.current) timer.current = setTimeout(flush, 30);
    },
    [flush],
  );

  const filesRef = useRef(files);
  filesRef.current = files;
  const refresh = useCallback(
    (path: string) => {
      const keys = Object.entries(filesRef.current)
        .filter(([, v]) => v?.path === path)
        .map(([k]) => k);
      for (const k of keys) asked.current.delete(k);
      request(keys);
    },
    [request],
  );

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const value = useMemo(() => ({ sessionId, files, request, refresh }), [sessionId, files, request, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/* ------------------------------------------------------------------ actions */

const lastOpen = new Map<string, number>();

/** Open (or download and open) a file. A second click within a moment is the same double-click: ignored. */
export function useOpenFile(): (file: ResolvedFile, mode?: FileOpenMode) => void {
  const ctx = useFileLinks();
  const toast = useApp((s) => s.toast);
  return useCallback(
    (file: ResolvedFile, mode?: FileOpenMode) => {
      if (!ctx) return;
      const m: FileOpenMode = mode ?? (file.remote ? 'download' : 'open');
      const key = `${m}:${file.path}`;
      const now = Date.now();
      if (now - (lastOpen.get(key) ?? 0) < 800) return;
      lastOpen.set(key, now);
      void call('files.open', { sessionId: ctx.sessionId, path: file.path, mode: m })
        .then((res) => {
          if (res.action === 'revealed' && m !== 'reveal' && file.executable) toast('info', `${file.name} is a program or script`, 'It was shown in its folder, not run.');
          else if (res.action === 'downloaded') toast('ok', `Downloaded ${file.name}`, res.localPath ?? undefined);
          if (file.remote && res.localPath) ctx.refresh(file.path);
        })
        .catch((err) => toast('warn', m === 'reveal' ? 'Could not show the file' : 'Could not open the file', errorMessage(err)));
    },
    [ctx, toast],
  );
}

/** The right-click handler for a path of this session (a tool card, a media card), or undefined outside sessions. */
export function useFileMenu(path: string | null): ((e: MouseEvent) => void) | undefined {
  const ctx = useFileLinks();
  const toast = useApp((s) => s.toast);
  return useMemo(() => {
    if (!ctx || !path) return undefined;
    return (e: MouseEvent) => {
      // Selected text keeps the ordinary copy menu.
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      e.stopPropagation();
      void call('files.menu', { sessionId: ctx.sessionId, path }).catch((err) => toast('warn', 'No menu for this file', errorMessage(err)));
    };
  }, [ctx, path, toast]);
}

/* ------------------------------------------------------------------ the link */

export const FileLink = memo(function FileLink({ file, code, children }: { file: ResolvedFile; code?: boolean; children: ReactNode }) {
  const open = useOpenFile();
  const onMenu = useFileMenu(file.path);
  const go = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    open(file);
  };
  const what = file.remote ? 'Click to download and open' : file.executable ? 'A program or script: click to show it in its folder' : file.browser ? 'Click to open in your browser' : file.kind === 'dir' ? 'Click to open the folder' : 'Click to open';
  return (
    <span
      role="link"
      tabIndex={0}
      className={`filelink${code ? ' filelink--code' : ''}`}
      data-testid="file-link"
      data-path={file.rel}
      data-remote={file.remote || undefined}
      title={`${file.rel}\n${what} · right-click for more`}
      onClick={go}
      onDoubleClick={go}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && go(e)}
      onContextMenu={onMenu}
    >
      {code ? <code className="mp-md-code">{children}</code> : children}
    </span>
  );
});

/**
 * Markdown hooks for one assistant message: asks main about its file-like words once it is finished, and renders
 * those that are files as links. Returns null outside a session (fleet, team views).
 */
export function useMessageFileHooks(text: string, streaming: boolean): MarkdownHooks | null {
  const ctx = useFileLinks();
  const candidates = useMemo(() => (ctx && !streaming && text ? extractCandidates(text) : []), [ctx && 1, streaming, text]); // eslint-disable-line react-hooks/exhaustive-deps
  const request = ctx?.request;
  useEffect(() => {
    if (request && candidates.length) request(candidates);
  }, [request, candidates]);
  const files = ctx?.files;
  return useMemo(() => {
    if (!files || candidates.length === 0) return null;
    const hit = (c: string) => files[c] ?? null;
    if (!candidates.some((c) => hit(c))) return null;
    return {
      code: (code: string) => {
        const f = hit(cleanCandidate(code));
        return f ? (
          <FileLink file={f} code>
            {code}
          </FileLink>
        ) : undefined;
      },
      text: (s: string) => {
        const segs = splitLinkedText(s, (c) => !!hit(c));
        if (segs.length === 1 && segs[0]!.file === null) return undefined;
        return segs.map((seg, i) =>
          seg.file !== null && hit(seg.file) ? (
            <FileLink key={i} file={hit(seg.file)!}>
              {seg.text}
            </FileLink>
          ) : (
            seg.text
          ),
        );
      },
    } satisfies MarkdownHooks;
  }, [files, candidates]);
}

export function MessageFileHooks({ hooks, children }: { hooks: MarkdownHooks | null; children: ReactNode }) {
  return hooks ? <MarkdownHooksContext.Provider value={hooks}>{children}</MarkdownHooksContext.Provider> : <>{children}</>;
}

/* ------------------------------------------------------------------ the "Files" row */

/** "Files: radon.html · Open · Show in folder" under the final answer of a turn that created or changed files. */
export const FilesRow = memo(function FilesRow({ files }: { files: TouchedFile[] }) {
  const ctx = useFileLinks();
  const open = useOpenFile();
  const paths = useMemo(() => files.map((f) => f.path).slice(0, 40), [files]);
  const request = ctx?.request;
  useEffect(() => {
    if (request) request(paths);
  }, [request, paths]);
  if (!ctx) return null;
  const resolved = files.map((f) => ({ touched: f, file: ctx.files[f.path] ?? null })).filter((x): x is { touched: TouchedFile; file: ResolvedFile } => !!x.file);
  if (resolved.length === 0) return null;
  const reveal = revealLabel(platform);
  return (
    <div className="filesrow" role="list" aria-label="Files this turn created or changed" data-testid="files-row">
      <span className="filesrow__label">Files</span>
      {resolved.slice(0, 12).map(({ touched, file }) => (
        <FileChip key={file.path} file={file} change={touched.change} reveal={reveal} open={open} />
      ))}
      {resolved.length > 12 && <span className="filesrow__more">+{resolved.length - 12} more</span>}
    </div>
  );
});

function FileChip({ file, change, reveal, open }: { file: ResolvedFile; change: TouchedFile['change']; reveal: string; open: ReturnType<typeof useOpenFile> }) {
  const onMenu = useFileMenu(file.path);
  const changeLabel = change === 'created' ? 'created' : change === 'media' ? 'made' : 'changed';
  return (
    <span className="filechip" role="listitem" data-testid="file-chip" data-path={file.rel} onContextMenu={onMenu}>
      <button type="button" className="filechip__name" onClick={() => open(file)} title={`${file.rel} (${changeLabel})`}>
        {file.kind === 'dir' ? <Folder size={13} /> : <FileText size={13} />}
        <span className="mono truncate">{baseName(file.rel)}</span>
      </button>
      {file.remote ? (
        <>
          <span className="filechip__dot" aria-hidden>·</span>
          <button type="button" className="filechip__act" onClick={() => open(file, 'download')} data-testid="file-chip-download">
            <Download size={12} /> {file.executable ? 'Download' : 'Download and open'}
          </button>
          {file.localCopy && (
            <>
              <span className="filechip__dot" aria-hidden>·</span>
              <button type="button" className="filechip__act" onClick={() => open(file, 'reveal')}>
                <FolderOpen size={12} /> {reveal}
              </button>
            </>
          )}
        </>
      ) : (
        <>
          {!file.executable && (
            <>
              <span className="filechip__dot" aria-hidden>·</span>
              <button type="button" className="filechip__act" onClick={() => open(file)} data-testid="file-chip-open">
                <ExternalLink size={12} /> {file.browser ? 'Open in browser' : 'Open'}
              </button>
            </>
          )}
          <span className="filechip__dot" aria-hidden>·</span>
          <button type="button" className="filechip__act" onClick={() => open(file, 'reveal')} data-testid="file-chip-reveal">
            <FolderOpen size={12} /> Show in folder
          </button>
        </>
      )}
    </span>
  );
}

/** Drawing log lines: level colours and icons, search highlights. Shared by the Logs page and the failed-job excerpt. */
import { Fragment, memo, useMemo, type CSSProperties, type ReactNode } from 'react';
import { Bug, CircleX, Info, TriangleAlert } from 'lucide-react';
import type { LogLevel, LogLine } from '../../api';
import './logs.css';

export const LEVEL_META: Record<LogLevel, { label: string; icon: ReactNode | null }> = {
  error: { label: 'Error', icon: <CircleX size={13} aria-hidden /> },
  warn: { label: 'Warning', icon: <TriangleAlert size={13} aria-hidden /> },
  info: { label: 'Info', icon: <Info size={13} aria-hidden /> },
  debug: { label: 'Debug', icon: <Bug size={13} aria-hidden /> },
  plain: { label: 'Output', icon: null },
};

/** `text` with every case-insensitive occurrence of `needle` in a `<mark>`. */
export function highlight(text: string, needle: string): ReactNode {
  const q = needle.trim().toLowerCase();
  if (!q) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let at = 0;
  for (let hit = lower.indexOf(q); hit >= 0; hit = lower.indexOf(q, at)) {
    if (hit > at) parts.push(text.slice(at, hit));
    parts.push(<mark key={hit} className="lg-mark">{text.slice(hit, hit + q.length)}</mark>);
    at = hit + q.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}

/** Count of lines per level. */
export function levelCounts(lines: readonly LogLine[]): Record<LogLevel, number> {
  const counts: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0, plain: 0 };
  for (const line of lines) counts[line.level] += 1;
  return counts;
}

type DrawnLine = LogLine & { key?: string | number; note?: ReactNode };

/** Lines per containment box: each chunk is skipped by the browser while it is off screen (`content-visibility`). */
export const LOG_CHUNK = 100;

/**
 * Split lines into chunks of about {@link LOG_CHUNK}, grouped by key when the lines have numeric keys, so a line keeps
 * its chunk when lines are appended at the end or fall off the top: unchanged chunks are not drawn again.
 */
export function chunkLines<T extends { key?: string | number }>(lines: readonly T[], size = LOG_CHUNK): { id: string; start: number; lines: T[] }[] {
  const out: { id: string; start: number; lines: T[] }[] = [];
  let cur: { id: string; start: number; lines: T[] } | null = null;
  lines.forEach((line, index) => {
    const id = typeof line.key === 'number' ? `k${Math.floor(line.key / size)}` : `i${Math.floor(index / size)}`;
    if (!cur || cur.id !== id) {
      cur = { id, start: index, lines: [] };
      out.push(cur);
    }
    cur.lines.push(line);
  });
  return out;
}

const sameLines = (a: readonly DrawnLine[], b: readonly DrawnLine[]): boolean => a.length === b.length && a.every((line, i) => line === b[i]);

/** One chunk's lines; drawn again only when one of its lines, the search or the wrap changes. */
const ChunkLines = memo(
  function ChunkLines({ lines, needle }: { lines: readonly DrawnLine[]; needle: string }) {
    return (
      <>
        {lines.map((line, index) => (
          <div role="listitem" key={line.key ?? index} className={`lg-line lg-line--${line.level}`} title={LEVEL_META[line.level].label}>
            <span className="lg-line__icon">{LEVEL_META[line.level].icon}</span>
            <span className="lg-line__text">{highlight(line.text, needle) || ' '}</span>
            {line.note && <span className="lg-line__note">{line.note}</span>}
          </div>
        ))}
      </>
    );
  },
  (a, b) => a.needle === b.needle && sameLines(a.lines, b.lines),
);

/**
 * Log lines with level colours and search marks. Drawn in chunks of {@link LOG_CHUNK} lines; the browser skips the
 * layout and paint of chunks off screen (`content-visibility: auto`), so 5 000 followed lines stay cheap. The line
 * numbers are a CSS counter that each chunk resets to its first line.
 */
export const LogLines = memo(function LogLines({ lines, needle = '', wrap = true, numbered = true, label, testId }: { lines: readonly DrawnLine[]; needle?: string; wrap?: boolean; numbered?: boolean; label: string; testId?: string }) {
  const chunks = useMemo(() => chunkLines(lines), [lines]);
  return (
    <div role="list" className={`lg-lines${wrap ? ' lg-lines--wrap' : ''}${numbered ? '' : ' lg-lines--bare'}`} aria-label={label} data-testid={testId}>
      {chunks.map((chunk) => (
        <div key={chunk.id} className="lg-chunk" style={{ counterReset: `lg-line ${chunk.start}`, '--lg-rows': chunk.lines.length } as CSSProperties}>
          <ChunkLines lines={chunk.lines} needle={needle} />
        </div>
      ))}
    </div>
  );
});

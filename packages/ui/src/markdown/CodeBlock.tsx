import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { highlight } from './highlight';
import { diffStats, languageLabel, parseDiff } from './util';
import { copyText } from '../lib/clipboard';
import './markdown.css';

export interface CopyButtonProps {
  /** Text to copy, or a function called at click time. */
  text: string | (() => string);
  label?: string;
  className?: string;
}

/** Small icon button that copies and morphs into a tick for a moment. */
export function CopyButton({ text, label = 'Copy', className }: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const onClick = useCallback(async () => {
    const ok = await copyText(typeof text === 'function' ? text() : text);
    setState(ok ? 'done' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 1600);
  }, [text]);

  const done = state === 'done';
  return (
    <button
      type="button"
      className={`mp-code-copy${done ? ' is-done' : ''}${state === 'failed' ? ' is-failed' : ''}${className ? ` ${className}` : ''}`}
      onClick={onClick}
      aria-label={done ? 'Copied' : label}
      title={done ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
    >
      <span className="mp-code-copy-icons" aria-hidden="true">
        <Copy size={14} className="mp-code-copy-a" />
        <Check size={14} className="mp-code-copy-b" strokeWidth={2.6} />
      </span>
      <span className="mp-code-copy-text">{done ? 'Copied' : state === 'failed' ? 'Failed' : label}</span>
      <span className="mp-sr-only" role="status">{done ? 'Copied to clipboard' : ''}</span>
    </button>
  );
}

export interface CodeBlockProps {
  code: string;
  /** Fence info string or language name ("ts", "python", "bash"...). */
  language?: string;
  filename?: string;
  showLineNumbers?: boolean;
  /** Max height in px before the block scrolls. */
  maxHeight?: number;
  /** Soft-wrap long lines instead of scrolling sideways. */
  wrap?: boolean;
  className?: string;
  /** Extra controls placed left of the copy button. */
  actions?: ReactNode;
}

export const CodeBlock = memo(function CodeBlock({
  code, language, filename, showLineNumbers = false, maxHeight, wrap = false, className, actions,
}: CodeBlockProps) {
  const text = code.endsWith('\n') ? code.slice(0, -1) : code;
  const html = useMemo(() => highlight(text, language), [text, language]);
  const lineCount = useMemo(() => (showLineNumbers ? text.split('\n').length : 0), [text, showLineNumbers]);
  const style: CSSProperties | undefined = maxHeight ? { maxHeight } : undefined;

  return (
    <figure className={`mp-code${wrap ? ' mp-code--wrap' : ''}${className ? ` ${className}` : ''}`}>
      <figcaption className="mp-code-head">
        <span className="mp-code-dots" aria-hidden="true"><i /><i /><i /></span>
        {filename ? <span className="mp-code-file" title={filename}>{filename}</span> : null}
        <span className="mp-code-lang">{languageLabel(language)}</span>
        <span className="mp-code-actions">
          {actions}
          <CopyButton text={text} label="Copy" />
        </span>
      </figcaption>
      <div className="mp-code-scroll" style={style} tabIndex={0} role="group" aria-label={filename ? `Code: ${filename}` : `${languageLabel(language)} code`}>
        {showLineNumbers ? (
          <pre className="mp-code-gutter" aria-hidden="true">
            {Array.from({ length: lineCount }, (_, i) => i + 1).join('\n')}
          </pre>
        ) : null}
        {/* highlight() escapes all source text; only hljs token spans are markup. */}
        <pre className="mp-code-pre"><code className="hljs" dangerouslySetInnerHTML={{ __html: html }} /></pre>
      </div>
    </figure>
  );
});

export function InlineCode({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={`mp-md-code${className ? ` ${className}` : ''}`}>{children}</code>;
}

export interface DiffViewProps {
  /** Unified diff text. */
  diff: string;
  filename?: string;
  maxHeight?: number;
  className?: string;
}

/** Unified diff with coloured gutters and old/new line numbers, for agent edit-file tool cards. */
export const DiffView = memo(function DiffView({ diff, filename, maxHeight, className }: DiffViewProps) {
  const rows = useMemo(() => parseDiff(diff), [diff]);
  const stats = useMemo(() => diffStats(rows), [rows]);
  return (
    <figure className={`mp-code mp-diff${className ? ` ${className}` : ''}`}>
      <figcaption className="mp-code-head">
        <span className="mp-code-dots" aria-hidden="true"><i /><i /><i /></span>
        {filename ? <span className="mp-code-file" title={filename}>{filename}</span> : null}
        <span className="mp-diff-stats" role="img" aria-label={`${stats.added} lines added, ${stats.removed} removed`}>
          <b className="mp-diff-plus">+{stats.added}</b>
          <b className="mp-diff-minus">&minus;{stats.removed}</b>
        </span>
        <span className="mp-code-actions"><CopyButton text={diff} label="Copy" /></span>
      </figcaption>
      <div className="mp-code-scroll" style={maxHeight ? { maxHeight } : undefined} tabIndex={0} role="group" aria-label={filename ? `Diff: ${filename}` : 'Diff'}>
        <div className="mp-diff-rows" role="table">
          {rows.map((r, i) => (
            <div key={i} className={`mp-diff-row mp-diff-row--${r.kind}`} role="row">
              <span className="mp-diff-no" aria-hidden="true">{r.oldNo ?? ''}</span>
              <span className="mp-diff-no" aria-hidden="true">{r.newNo ?? ''}</span>
              <span className="mp-diff-sign" aria-hidden="true">{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}</span>
              <span className="mp-diff-text" role="cell">
                {r.kind === 'add' ? <span className="mp-sr-only">added: </span> : r.kind === 'del' ? <span className="mp-sr-only">removed: </span> : null}
                {r.text || ' '}
              </span>
            </div>
          ))}
        </div>
      </div>
    </figure>
  );
});

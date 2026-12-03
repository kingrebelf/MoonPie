import { createContext, Fragment, memo, useContext, useMemo, type ReactNode } from 'react';
import { Lexer, type Token, type Tokens } from 'marked';
import { CodeBlock } from './CodeBlock';
import { decodeEntities, healPartial, isExternalHref, sanitizeHref, sanitizeSrc, splitBlocks } from './util';
import './markdown.css';

export interface MarkdownProps {
  source: string;
  /** True while tokens are still arriving: heals half-written markup and shows a caret at the end. */
  streaming?: boolean;
  className?: string;
  /**
   * False: links without a scheme (other than `#fragment`) are shown as text, not followed. For model-written text
   * (chat, agent transcripts), where `[x](x.html)` would navigate the app itself away. Default true.
   */
  relativeLinks?: boolean;
}

const LEX_OPTIONS = { gfm: true, breaks: false } as const;

/**
 * Optional render hooks for inline content, given through `MarkdownHooksContext`. An app uses them to turn file
 * names into links. Each returns a node to use instead of the default, or `undefined` to keep the default. Text
 * inside links is never passed to `text`.
 */
export interface MarkdownHooks {
  /** An inline code span (`like this`); `code` is its text. */
  code?(code: string): ReactNode | undefined;
  /** A run of plain text. */
  text?(text: string): ReactNode | undefined;
  /** False: scheme-less links (other than `#fragment`) are not followed (see `MarkdownProps.relativeLinks`). */
  relativeLinks?: boolean;
}
export const MarkdownHooksContext = createContext<MarkdownHooks | null>(null);
type H = MarkdownHooks | null;

function txt(s: string | undefined): string {
  return decodeEntities(s ?? '');
}

function plain(s: string, h: H): ReactNode {
  if (!h?.text || !s) return s;
  const out = h.text(s);
  return out === undefined ? s : out;
}

function inline(tokens: Token[] | undefined, fallback: string | undefined, h: H): ReactNode {
  if (!tokens || tokens.length === 0) return fallback ? plain(txt(fallback), h) : null;
  return tokens.map((t, i) => <Fragment key={i}>{inlineToken(t, h)}</Fragment>);
}

function inlineToken(token: Token, h: H): ReactNode {
  const t = token as Tokens.Generic;
  switch (t.type) {
    case 'text':
      return t.tokens && t.tokens.length ? inline(t.tokens, undefined, h) : plain(txt(t.text as string), h);
    case 'escape':
      return txt(t.text as string);
    case 'strong':
      return <strong>{inline(t.tokens, t.text as string, h)}</strong>;
    case 'em':
      return <em>{inline(t.tokens, t.text as string, h)}</em>;
    case 'del':
      return <del>{inline(t.tokens, t.text as string, h)}</del>;
    case 'codespan': {
      const code = txt(t.text as string);
      const custom = h?.code ? h.code(code) : undefined;
      return custom === undefined ? <code className="mp-md-code">{code}</code> : custom;
    }
    case 'br':
      return <br />;
    case 'link': {
      const href = sanitizeHref(t.href as string, { relative: h?.relativeLinks !== false });
      // No hooks inside a link: its text already goes somewhere.
      const body = inline(t.tokens, t.text as string, null);
      if (!href) return <span className="mp-md-badlink">{body}</span>;
      const external = isExternalHref(href);
      return (
        <a
          className="mp-md-link"
          href={href}
          title={(t.title as string | null) ?? undefined}
          {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : null)}
        >
          {body}
        </a>
      );
    }
    case 'image': {
      const src = sanitizeSrc(t.href as string);
      const alt = txt(t.text as string);
      if (!src) return <span className="mp-md-badlink">{alt}</span>;
      return <img className="mp-md-img" src={src} alt={alt} title={(t.title as string | null) ?? undefined} loading="lazy" decoding="async" />;
    }
    case 'html':
      // Raw HTML is never interpreted: it is shown as the text the model wrote.
      return (t.raw as string) ?? '';
    case 'checkbox':
      return null;
    default:
      return t.tokens && t.tokens.length ? inline(t.tokens, undefined, h) : txt((t.text as string) ?? (t.raw as string) ?? '');
  }
}

function listItem(item: Tokens.ListItem, key: number, h: H): ReactNode {
  const children = item.tokens.filter((c) => (c as Tokens.Generic).type !== 'checkbox');
  const body = children.map((c, i) => {
    const g = c as Tokens.Generic;
    // Tight list items carry a bare `text` token: render inline, without a paragraph wrapper.
    if (g.type === 'text') return <Fragment key={i}>{g.tokens?.length ? inline(g.tokens, undefined, h) : plain(txt(g.text as string), h)}</Fragment>;
    return <Fragment key={i}>{blockToken(c, h)}</Fragment>;
  });
  if (item.task) {
    return (
      <li key={key} className={`mp-md-task${item.checked ? ' is-checked' : ''}`}>
        <span className="mp-md-check" role="img" aria-label={item.checked ? 'Done' : 'To do'}>
          {item.checked ? (
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3.500 8.500l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2.200" strokeLinecap="round" strokeLinejoin="round" /></svg>
          ) : null}
        </span>
        <div className="mp-md-task-body">{body}</div>
      </li>
    );
  }
  return <li key={key}>{body}</li>;
}

function blockToken(token: Token, h: H): ReactNode {
  const t = token as Tokens.Generic;
  switch (t.type) {
    case 'space':
      return null;
    case 'heading': {
      const depth = Math.min(6, Math.max(1, Number(t.depth) || 1));
      const Tag = `h${depth}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return <Tag className={`mp-md-h mp-md-h${depth}`}>{inline(t.tokens, t.text as string, h)}</Tag>;
    }
    case 'paragraph':
      return <p>{inline(t.tokens, t.text as string, h)}</p>;
    case 'text':
      return <p>{t.tokens?.length ? inline(t.tokens, undefined, h) : plain(txt(t.text as string), h)}</p>;
    case 'code':
      return <CodeBlock code={(t.text as string) ?? ''} language={(t.lang as string | undefined) ?? undefined} />;
    case 'blockquote':
      return <blockquote className="mp-md-quote">{blocks(t.tokens, h)}</blockquote>;
    case 'hr':
      return <hr className="mp-md-hr" />;
    case 'list': {
      const list = token as Tokens.List;
      const items = list.items.map((it, i) => listItem(it, i, h));
      const hasTasks = list.items.some((it) => it.task);
      const cls = `mp-md-list${hasTasks ? ' mp-md-list--tasks' : ''}`;
      return list.ordered
        ? <ol className={cls} start={typeof list.start === 'number' && list.start !== 1 ? list.start : undefined}>{items}</ol>
        : <ul className={cls}>{items}</ul>;
    }
    case 'table': {
      const table = token as Tokens.Table;
      const align = (i: number) => table.align[i] ?? undefined;
      return (
        <div className="mp-md-table-wrap" tabIndex={0} role="region" aria-label="Table">
          <table className="mp-md-table">
            <thead>
              <tr>{table.header.map((c, i) => <th key={i} scope="col" style={align(i) ? { textAlign: align(i)! } : undefined}>{inline(c.tokens, c.text, h)}</th>)}</tr>
            </thead>
            <tbody>
              {table.rows.map((row, r) => (
                <tr key={r}>{row.map((c, i) => <td key={i} style={align(i) ? { textAlign: align(i)! } : undefined}>{inline(c.tokens, c.text, h)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case 'html':
      return <p className="mp-md-raw">{((t.raw as string) ?? '').trim()}</p>;
    case 'def':
      return null;
    default:
      return t.tokens?.length ? <p>{inline(t.tokens, undefined, h)}</p> : t.raw ? <p>{txt(t.raw as string)}</p> : null;
  }
}

function blocks(tokens: Token[] | undefined, h: H): ReactNode {
  if (!tokens) return null;
  return tokens.map((t, i) => <Fragment key={i}>{blockToken(t, h)}</Fragment>);
}

/** One top-level block. Memoised on its source string, so finished blocks never re-render during a stream. */
const Block = memo(function Block({ text, relativeLinks }: { text: string; relativeLinks?: boolean }) {
  const context = useContext(MarkdownHooksContext);
  const hooks = useMemo<H>(() => (relativeLinks === false ? { ...(context ?? {}), relativeLinks: false } : context), [context, relativeLinks]);
  const tokens = useMemo(() => {
    try {
      return Lexer.lex(text, LEX_OPTIONS);
    } catch {
      return null;
    }
  }, [text]);
  if (!tokens) return <p>{text}</p>;
  return <>{blocks(tokens, hooks)}</>;
});

/**
 * Streaming-friendly Markdown. The source is split into top-level blocks; each is lexed with `marked` and turned
 * into React elements directly (no HTML strings, so nothing the model writes can inject markup).
 */
export const Markdown = memo(function Markdown({ source, streaming = false, className, relativeLinks = true }: MarkdownProps) {
  const parts = useMemo(() => splitBlocks(source), [source]);
  const last = parts.length - 1;
  return (
    <div className={`mp-md${streaming ? ' mp-md--streaming' : ''}${className ? ` ${className}` : ''}`}>
      {parts.map((p, i) => (
        // Index keys are right here: blocks only ever grow at the end.
        <Block key={i} text={streaming && i === last ? healPartial(p) : p} relativeLinks={relativeLinks} />
      ))}
    </div>
  );
});

/** The context detail: "30% used  302.8K / 1M", a stacked bar and one row per part (Claude's context panel). */
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { CONTEXT_LEVEL_COLORS, formatContextShare, formatContextTokens, type ContextView } from './usage';
import './context-meter.css';

export interface ContextBreakdownProps {
  view: ContextView;
  /** A line under the table (where the numbers come from). Default: a sentence from `view.measured`. */
  note?: ReactNode;
  /** Expandable lists under the table (tools, files): `InfoDisclosure`s. */
  children?: ReactNode;
  className?: string;
}

export function ContextBreakdown({ view, note, children, className }: ContextBreakdownProps) {
  const bar = view.rows.filter((row) => row.key !== 'free' && row.share > 0);
  const summary = view.rows.map((row) => `${row.label} ${formatContextTokens(row.tokens)}`).join(', ');
  return (
    <div className={clsx('mp-ctxb', className)} data-testid="context-breakdown" data-level={view.level}>
      <div className="mp-ctxb__head">
        <span className="mp-ctxb__pct mp-num" style={{ color: CONTEXT_LEVEL_COLORS[view.level] }}>{formatContextShare(view.fill)} used</span>
        <span className="mp-ctxb__total mp-num">{formatContextTokens(view.used)} / {formatContextTokens(view.limit)}</span>
      </div>
      <div className="mp-ctxb__bar" role="img" aria-label={`Context split: ${summary}`}>
        {bar.map((row) => (
          <span
            key={row.key}
            className={clsx('mp-ctxb__seg', row.key === 'buffer' && 'mp-ctxb__seg--buffer')}
            style={{ width: `${Math.max(0.4, row.share * 100)}%`, background: row.color }}
          />
        ))}
      </div>
      <table className="mp-ctxb__table">
        <caption className="mp-sr-only">Context use by part</caption>
        <thead className="mp-sr-only">
          <tr><th scope="col">Part</th><th scope="col">Tokens</th><th scope="col">Share of the window</th></tr>
        </thead>
        <tbody>
          {view.rows.map((row) => (
            <tr key={row.key} data-part={row.key}>
              <th scope="row">
                <span className={clsx('mp-ctxb__sw', row.key === 'free' && 'mp-ctxb__sw--free', row.key === 'buffer' && 'mp-ctxb__sw--buffer')} style={{ background: row.color }} aria-hidden />
                {row.label}
                {row.estimated && <span className="mp-ctxb__est" title="Estimated from text length">est.</span>}
              </th>
              <td className="mp-num">{formatContextTokens(row.tokens)}</td>
              <td className="mp-num mp-ctxb__share">{formatContextShare(row.share)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mp-ctxb__note">
        {note ?? (view.measured
          ? 'The total is what the server counted at the last reply; the split is estimated from text length and scaled to it.'
          : 'Estimated from text length: the server has not counted this conversation yet.')}
        {view.compactAt !== null && ` Above ${formatContextTokens(view.compactAt)} the agent compacts older messages into a summary.`}
      </p>
      {children && <div className="mp-ctxb__more">{children}</div>}
    </div>
  );
}

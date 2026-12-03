/**
 * Shared pieces of the live demos: reading answers by name and the little chip that says which answer put
 * something on screen.
 */
import clsx from 'clsx';
import type { ReactNode } from 'react';
import type { DecisionWireAnswer } from '../model';

export type Answers = Record<string, DecisionWireAnswer>;

/** Ask OpenJev about `state` (with other questions than the builder's, when given). Null when it failed. */
export type Ask = (state: string, questions?: Record<string, unknown>) => Promise<Answers | null>;

export interface DemoProps {
  answers: Answers | null;
  /** Changes on every new answer, also when the answers are equal. */
  stamp: number;
  state: string;
  busy: boolean;
  ask: Ask;
}

/** P(yes) of a yes/no answer. */
export function yesOf(a: Answers | null, name: string): number | null {
  const x = a?.[name];
  return x?.type === 'noul' ? x.noul : null;
}

/** The picked option of a pick-one answer and its probability. */
export function choiceOf<T extends string = string>(a: Answers | null, name: string): { value: T; p: number } | null {
  const x = a?.[name];
  return x?.type === 'choice' ? { value: x.choice as T, p: x.probabilities[x.choice] ?? 0 } : null;
}

/** A score answer: the expected level and the number of levels. */
export function scoreOf(a: Answers | null, name: string): { score: number; levels: number; frac: number } | null {
  const x = a?.[name];
  if (x?.type !== 'score') return null;
  const levels = Array.isArray(x.legend) ? x.legend.length : Object.keys(x.legend).length;
  return { score: x.score, levels, frac: levels > 1 ? Math.max(0, Math.min(1, x.score / (levels - 1))) : 0 };
}

/** The question names a demo reads that the answers lack. */
export function missing(a: Answers | null, names: readonly string[]): string[] {
  return a ? names.filter((n) => !(n in a)) : [];
}

export const pc = (p: number): string => `${Math.round(p * 100)}%`;

/** "layout: split 39%": which answer drew this part. */
export function Why({ name, value, p, className, children }: { name: string; value?: ReactNode; p?: number | null | undefined; className?: string; children?: ReactNode }) {
  return (
    <span className={clsx('dd-why', className)} title={`From the answer to "${name}"`}>
      <b>{name}</b>
      {value !== undefined && <span>{value}</span>}
      {p != null && <i>{pc(p)}</i>}
      {children}
    </span>
  );
}

export function MissingNote({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <p className="dd-missing" role="note">
      This demo reads the question{names.length > 1 ? 's' : ''} {names.map((n, i) => <code key={n}>{i ? `, ${n}` : n}</code>)}. Put {names.length > 1 ? 'them' : 'it'} back, or load the example again.
    </p>
  );
}

/** The parts of the Taste Test page that are plain logic (tested in apps/web/test/workflows). */
import { TASTE_KINDS, tasteTasksOf, type TasteAnswer, type TasteBoardRow, type TasteContestant, type TasteKind, type TasteRound } from '@moonpie/shared';
import type { Scope } from '../../../api';

export const KIND_WORDS: Record<TasteKind, { label: string; scope: Scope; placeholder: string; ask: string; examples: string[] }> = {
  chat: {
    label: 'Chat models', scope: 'llm', placeholder: 'Ask anything: a question, a task, a story to write…', ask: 'What should they answer?',
    examples: ['Open a ghost story in three sentences', 'Write a function that removes duplicates from a list but keeps the order', 'Explain what a tide is to a ten-year-old'],
  },
  speech: {
    label: 'Voices', scope: 'voice', placeholder: 'A line for every voice engine to speak…', ask: 'What should they say?',
    examples: ['The kettle sang before anyone was awake.', 'Welcome back. Three things happened while you were away.'],
  },
  sound: {
    label: 'Sound effects', scope: 'sound', placeholder: 'A sound for every engine to make…', ask: 'What should it sound like?',
    examples: ['Old wooden door creaking open slowly', 'Rain on a tin roof with distant thunder'],
  },
  music: {
    label: 'Music', scope: 'sound', placeholder: 'A style for every song engine: 30 seconds, no vocals…', ask: 'What kind of music?',
    examples: ['Lo-fi hip hop, dusty piano, soft vinyl crackle', 'Bright surf rock with a twangy guitar lead'],
  },
};

/** The kinds this account may taste, in the page's order. */
export function kindsFor(has: (scope: Scope) => boolean): TasteKind[] {
  return TASTE_KINDS.filter((kind) => has(KIND_WORDS[kind].scope));
}

/** What a page link asks for: `?prompt=`, `?kind=`, `?contestants=a,b`, `?round=`. */
export function readLink(search: URLSearchParams): { prompt: string; kind: TasteKind | null; contestants: string[]; round: string | null } {
  const kind = search.get('kind');
  return {
    prompt: (search.get('prompt') ?? '').slice(0, 4000),
    kind: (TASTE_KINDS as readonly string[]).includes(kind ?? '') ? (kind as TasteKind) : null,
    contestants: (search.get('contestants') ?? '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 4),
    round: search.get('round'),
  };
}

/** Why the round cannot be started, or null when it can. */
export function startBlocked(prompt: string, picked: readonly string[], available: readonly TasteContestant[], max: number): string | null {
  if (prompt.trim().length < 2) return 'Write what every contestant is asked.';
  const usable = available.filter((c) => !c.night_only);
  if (usable.length < 2) return 'A tasting needs at least two contestants on this server.';
  if (picked.length === 1) return 'Choose at least two contestants, or none to let Moon-Pie pick.';
  if (picked.length > max) return `Choose at most ${max} contestants.`;
  return null;
}

/** Answers that can be picked now. */
export const pickable = (round: TasteRound): TasteAnswer[] => (round.state === 'voted' ? [] : round.answers.filter((a) => a.state === 'done'));

/** May the round be voted on (two answers in), even while a slow contestant is still going? */
export const canVote = (round: TasteRound): boolean => pickable(round).length >= 2;

/** "+12", "-8", "0". */
export function deltaText(delta: number | null): string {
  if (delta === null) return '';
  const rounded = Math.round(delta);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

/** In words, for the status line under the answers. */
export function roundLine(round: TasteRound): string {
  const done = round.answers.filter((a) => a.state === 'done').length;
  const going = round.answers.filter((a) => a.state === 'waiting' || a.state === 'running').length;
  if (round.state === 'voted') return round.pick === 'tie' ? 'You called it a tie.' : `You picked ${round.pick}.`;
  if (round.state === 'failed') return 'Fewer than two contestants answered, so there is nothing to compare.';
  if (going > 0) return done >= 2 ? `${done} answers are in, ${going} still on the way. You can vote now or wait.` : `Waiting for the answers (${done} of ${round.answers.length})…`;
  return 'Every answer is in. Which one do you like best?';
}

/** The task name of a round, for people. */
export function taskLabel(round: Pick<TasteRound, 'kind' | 'task'>): string {
  return tasteTasksOf(round.kind).find((t) => t.id === round.task)?.label ?? round.task;
}

/** A row's place in words: a rating is only as good as the votes behind it. */
export function rowNote(row: TasteBoardRow): string {
  const votes = `${row.rounds} ${row.rounds === 1 ? 'round' : 'rounds'}`;
  return row.confidence === 'too few votes' ? `${votes}: too few to say` : `${votes} · ${row.wins} won`;
}

/** LoRA models and their base, for the "against its base" shortcut. */
export function loraPairs(contestants: readonly TasteContestant[]): { lora: TasteContestant; base: TasteContestant }[] {
  return contestants.flatMap((c) => {
    const base = c.base ? contestants.find((other) => other.id === c.base) : undefined;
    return base ? [{ lora: c, base }] : [];
  });
}

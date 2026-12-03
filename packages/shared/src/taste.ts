/**
 * Taste Test (docs/TASTE-TEST.md): blind tastings between models, with a leaderboard built from one person's own
 * votes. The same prompt goes to two to four contestants (chat models, voice engines, sound engines, song engines);
 * the answers come back as A, B, C... with the names hidden; a vote reveals them and moves a rating per task.
 *
 * This file is the contract (types and route paths) and the pure logic both the server and the web UI's mock use:
 * the rating update, the margin of error and the sorting of a prompt into a task.
 */

export const TASTE_ROUTES = {
  rounds: '/v1/taste/rounds',
  round: '/v1/taste/rounds/:id',
  vote: '/v1/taste/rounds/:id/vote',
  keep: '/v1/taste/rounds/:id/keep',
  media: '/v1/taste/rounds/:id/media/:label',
  contestants: '/v1/taste/contestants',
  leaderboard: '/v1/taste/leaderboard',
  retaste: '/v1/taste/retaste',
} as const;

export const TASTE_KINDS = ['chat', 'speech', 'sound', 'music'] as const;
export type TasteKind = (typeof TASTE_KINDS)[number];

export interface TasteTaskInfo {
  id: string;
  kind: TasteKind;
  label: string;
  /** What belongs here, for the picker. */
  hint: string;
}

/** The boards: one rating per contestant per task. Chat prompts are sorted into one of six; media kinds have one each. */
export const TASTE_TASKS: readonly TasteTaskInfo[] = [
  { id: 'coding', kind: 'chat', label: 'Coding', hint: 'Write, fix or explain code' },
  { id: 'stories', kind: 'chat', label: 'Stories', hint: 'Fiction, poems, jokes, lyrics' },
  { id: 'explain', kind: 'chat', label: 'Explaining', hint: 'Facts and how things work' },
  { id: 'reasoning', kind: 'chat', label: 'Reasoning', hint: 'Maths, logic, puzzles, plans' },
  { id: 'writing', kind: 'chat', label: 'Writing help', hint: 'Emails, summaries, rewording, translation' },
  { id: 'general', kind: 'chat', label: 'Everyday chat', hint: 'Everything else' },
  { id: 'voice', kind: 'speech', label: 'Voices', hint: 'The same line spoken by each voice engine' },
  { id: 'sound', kind: 'sound', label: 'Sound effects', hint: 'The same sound made by each engine' },
  { id: 'music', kind: 'music', label: 'Music', hint: 'The same song brief made by each engine' },
];

export function tasteTask(id: string | null | undefined): TasteTaskInfo | null {
  return TASTE_TASKS.find((task) => task.id === id) ?? null;
}

export function tasteTasksOf(kind: TasteKind): TasteTaskInfo[] {
  return TASTE_TASKS.filter((task) => task.kind === kind);
}

const TASK_WORDS: [task: string, weight: number, pattern: RegExp][] = [
  ['coding', 3, /```|\b(function|def|class|import|const|return)\b[^\n]*[({;=]/],
  ['coding', 2, /\b(code|coding|program|script|function|bug|debug|compile|regex|sql|python|javascript|typescript|rust|golang|java|c\+\+|bash|shell|html|css|api|json|algorithm|refactor|unit test|stack trace|exception|git)\b/i],
  ['stories', 2, /\b(story|stories|tale|poem|poetry|haiku|limerick|sonnet|lyrics|song about|joke|fairy ?tale|novel|fiction|character|plot|scene|dialogue|once upon|ghost|dragon|opening line|screenplay|bedtime)\b/i],
  ['stories', 1, /\b(imagine|invent|make up|creative|write (me )?a (short|funny|sad|scary))\b/i],
  ['reasoning', 2, /\b(solve|prove|proof|calculate|how many|probability|puzzle|riddle|logic|step by step|equation|derive|estimate|optimi[sz]e|plan a|schedule|trade-?offs?|compare .* (and|vs|versus) )\b/i],
  ['reasoning', 2, /\d+\s*[-+*/x^]\s*\d+|\b\d+\s*%/],
  ['writing', 2, /\b(email|e-mail|letter|cover letter|summari[sz]e|summary|rewrite|reword|rephrase|proofread|grammar|translate|translation|shorten|make (this|it) (sound|shorter|longer|more)|tone|headline|slogan|tagline|caption|blog post|essay|press release|cv|resume)\b/i],
  ['explain', 2, /\b(explain|what is|what are|what's|why (is|are|do|does|did)|how (does|do|did|is|are)|who (is|was|were)|when (did|was|is)|where (is|are|was)|difference between|define|definition|history of|tell me about|describe how)\b/i],
];

/**
 * Sort a chat prompt into a task by the words it uses: instant, and good enough for a board that a person can
 * correct (the round's task can be changed until the vote). Media kinds have one task each.
 */
export function classifyTasteTask(kind: TasteKind, prompt: string): string {
  if (kind !== 'chat') return tasteTasksOf(kind)[0]?.id ?? 'general';
  const scores = new Map<string, number>();
  for (const [task, weight, pattern] of TASK_WORDS) if (pattern.test(prompt)) scores.set(task, (scores.get(task) ?? 0) + weight);
  let best = 'general';
  let top = 0;
  // Ties go to the task named first in TASK_WORDS (coding before stories before reasoning...).
  for (const [task, score] of scores) {
    if (score > top) {
      best = task;
      top = score;
    }
  }
  return best;
}

// ---- ratings -----------------------------------------------------------------------------------------------------

/** Where every contestant starts. */
export const TASTE_START_RATING = 1000;
/** How far one pairwise result moves a rating at most. */
export const TASTE_K = 32;

export interface TasteStanding {
  rating: number;
  /** Rounds this contestant was voted on in (ties included). */
  rounds: number;
  wins: number;
  ties: number;
  losses: number;
}

export const newStanding = (): TasteStanding => ({ rating: TASTE_START_RATING, rounds: 0, wins: 0, ties: 0, losses: 0 });

/** The chance the first of two ratings wins (the Elo curve). */
export function expectedScore(a: number, b: number): number {
  return 1 / (1 + 10 ** ((b - a) / 400));
}

/**
 * One vote over the contestants of a round. `winner` is the picked one's key, or null for "they are all as good"
 * (every pair draws). The picked answer beats each other one; the others do not play each other (nobody said which of
 * them was better). Every pairing uses the ratings from before the vote, and with more than two contestants each
 * pairing counts for less, so one vote moves the winner about as far whatever the size of the round.
 * Returns new standings for the keys given; `standings` is not changed.
 */
export function applyTasteVote(standings: Readonly<Record<string, TasteStanding>>, keys: readonly string[], winner: string | null): Record<string, TasteStanding> {
  const unique = [...new Set(keys)];
  const before: Record<string, TasteStanding> = {};
  for (const key of unique) before[key] = standings[key] ?? newStanding();
  const after: Record<string, TasteStanding> = {};
  for (const key of unique) after[key] = { ...(before[key] as TasteStanding) };
  if (unique.length < 2 || (winner !== null && !unique.includes(winner))) return after;
  const k = TASTE_K / Math.max(1, Math.sqrt(unique.length - 1));
  const play = (a: string, b: string, scoreA: number): void => {
    const ra = (before[a] as TasteStanding).rating;
    const rb = (before[b] as TasteStanding).rating;
    const delta = k * (scoreA - expectedScore(ra, rb));
    (after[a] as TasteStanding).rating += delta;
    (after[b] as TasteStanding).rating -= delta;
  };
  if (winner === null) {
    for (let i = 0; i < unique.length; i += 1) for (let j = i + 1; j < unique.length; j += 1) play(unique[i] as string, unique[j] as string, 0.5);
  } else {
    for (const other of unique) if (other !== winner) play(winner, other, 1);
  }
  for (const key of unique) {
    const s = after[key] as TasteStanding;
    s.rounds += 1;
    if (winner === null) s.ties += 1;
    else if (key === winner) s.wins += 1;
    else s.losses += 1;
    s.rating = Math.round(s.rating * 10) / 10;
  }
  return after;
}

/**
 * How unsure a rating still is, in rating points (about two standard errors): wide after a few votes, narrow after
 * many. The board shows it so that five votes are not read as a verdict.
 */
export function tasteMargin(rounds: number): number {
  return Math.round(400 / Math.sqrt(Math.max(1, rounds)) / 5) * 5;
}

/** In words, for the board. */
export function tasteConfidence(rounds: number): 'too few votes' | 'early' | 'settling' | 'steady' {
  if (rounds < 5) return 'too few votes';
  if (rounds < 15) return 'early';
  if (rounds < 40) return 'settling';
  return 'steady';
}

/** A, B, C, D. */
export const tasteLabel = (index: number): string => String.fromCharCode(65 + index);

// ---- API objects -------------------------------------------------------------------------------------------------

export type TasteRoundState = 'running' | 'ready' | 'voted' | 'failed';
export type TasteAnswerState = 'waiting' | 'running' | 'done' | 'failed';

export interface TasteAnswer {
  /** A, B, C, D: the order on screen, shuffled when the round was made. */
  label: string;
  state: TasteAnswerState;
  /** The answer (chat). */
  text: string | null;
  /** Where the audio is (speech, sound, music), once done: `GET /v1/taste/rounds/{id}/media/{label}`. */
  media: string | null;
  error: string | null;
  /** Only after the vote: who it was, how fast it was. */
  contestant: string | null;
  contestant_label: string | null;
  seconds: number | null;
  tokens_per_s: number | null;
  /** Rating change the vote gave it. */
  delta: number | null;
  rating: number | null;
  /** The media result was kept in the Library (`POST …/keep`). */
  kept_job_id: string | null;
}

export interface TasteRound {
  id: string;
  object: 'taste.round';
  kind: TasteKind;
  task: string;
  prompt: string;
  state: TasteRoundState;
  /** `you`: asked on the page. `retaste`: replayed for a new model. */
  origin: 'you' | 'retaste';
  answers: TasteAnswer[];
  /** The picked label, `tie`, or null before the vote. */
  pick: string | null;
  created_at: number;
  voted_at: number | null;
}

export interface TasteContestant {
  /** A chat model id, or an engine id for the media kinds. */
  id: string;
  kind: TasteKind;
  label: string;
  /** In memory now, so it answers without a load. */
  loaded: boolean;
  /** Joins only the nightly re-tastings (`generators.taste_test.night_only_models`): it would evict the others. */
  night_only: boolean;
  /** A LoRA of this base model (so "against its base" can be offered). */
  base: string | null;
  note: string | null;
}

export interface TasteBoardRow extends TasteStanding {
  contestant: string;
  label: string;
  /** Plus or minus this many points. */
  margin: number;
  confidence: ReturnType<typeof tasteConfidence>;
}

export interface TasteBoard {
  task: string;
  kind: TasteKind;
  label: string;
  /** Votes cast on this board. */
  votes: number;
  rows: TasteBoardRow[];
}

export interface TasteLeaderboard {
  boards: TasteBoard[];
  /** Votes over all boards. */
  votes: number;
  /** Rounds answered and waiting for a vote. */
  waiting: number;
}

export interface TasteRoundCreate {
  prompt: string;
  kind?: TasteKind;
  /** Two to four contestant ids; absent: the server picks (loaded ones first). */
  contestants?: string[];
  /** Absent: sorted by `classifyTasteTask`. */
  task?: string;
}

export interface TasteVote {
  /** A label of the round, or `tie`. */
  pick: string;
  /** Move the round to another board while voting. */
  task?: string;
}

import { z } from 'zod';

/**
 * Decisions (OpenJev): `POST /v1/decisions`, a proxy to a local OpenJev server — a small encoder model that answers
 * typed questions about a piece of text in tens of milliseconds. The request and answer shapes are TypeSafe's Jev
 * `POST /v1/systemone` contract, unchanged, so `typesafe-sdk` works against `<base>/v1/decisions` too.
 *
 * Not to be confused with `/v1/decide` and `/v1/systemone` (llm/decide.ts), the legacy Decisions API that one
 * constrained generation on the default LLM answers: same request, slower, no encoder needed.
 */

/** Instructions or option descriptions: text, or any JSON the model reads as text. */
const Described = z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown()), z.null()]);

export const DecisionNoulQuestionSchema = z.looseObject({
  type: z.literal('noul'),
  instructions: Described.optional(),
  /** What "true" and "false" mean, when the question alone does not say. */
  criteria: z.object({ true: Described.optional(), false: Described.optional() }).nullish(),
});
export const DecisionChoiceQuestionSchema = z.looseObject({
  type: z.literal('choice'),
  instructions: Described.optional(),
  /** Option name to its description (or null). One option is answered without a read. */
  criteria: z.record(z.string().min(1), Described),
});
export const DecisionScoreQuestionSchema = z.looseObject({
  type: z.literal('score'),
  instructions: Described.optional(),
  /** Levels, low to high (1 to 10). The score is the expected level index. */
  criteria: z.array(z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])).min(1),
});
export const DecisionQuestionSchema = z.discriminatedUnion('type', [DecisionNoulQuestionSchema, DecisionChoiceQuestionSchema, DecisionScoreQuestionSchema]);
export type DecisionQuestion = z.infer<typeof DecisionQuestionSchema>;
export type DecisionQuestionType = DecisionQuestion['type'];
export const DECISION_QUESTION_TYPES = ['noul', 'choice', 'score'] as const satisfies readonly DecisionQuestionType[];

/** `POST /v1/decisions`. Other fields (`images`, `steps`, ...) are passed through for OpenJev to accept or refuse. */
export const DecisionsRequestSchema = z.looseObject({
  /** The situation to judge: text, or any JSON (sent as is). */
  state: z.union([z.string().min(1), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  /** Named questions. Names are what the answers are keyed by. */
  questions: z.record(z.string().min(1), DecisionQuestionSchema),
  /** OpenJev's model name or an SDK alias (`jev-latest`, the default). */
  model: z.string().optional(),
});
export type DecisionsRequest = z.infer<typeof DecisionsRequestSchema>;

/** A yes/no answer: `noul` is the probability of yes. No confidence field (Jev's contract); see `noulCertainty`. */
export interface DecisionNoulAnswer {
  type: 'noul';
  noul: number;
}
export interface DecisionChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  /** 1 - H(p)/ln K: 1 is certain, 0 is a coin toss over every option. */
  confidence: number;
}
export interface DecisionScoreAnswer {
  type: 'score';
  /** Expected level index, 0 to levels - 1. */
  score: number;
  /** Level index (as a string) to the level's description. */
  legend: Record<string, unknown>;
  probabilities: Record<string, number>;
  confidence: number;
}
export type DecisionAnswer = DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer;

export interface DecisionsResponse {
  /** The model that answered (`laya-1.0`). */
  model: string;
  answers: Record<string, DecisionAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

/** `GET /v1/decisions/status`. */
export interface DecisionsStatus {
  object: 'decisions.status';
  /** `ok`: OpenJev answers; `degraded`: some of its encoders do not; `down`: it cannot be reached. */
  status: 'ok' | 'degraded' | 'down';
  /** The models OpenJev serves (`laya-1.0`), when it said. */
  models: { name: string; description?: string }[];
  /** Seconds since this was asked of OpenJev. */
  age_s: number;
  /** Why it is not `ok`, in a sentence. */
  detail: string | null;
  limits: DecisionsLimits;
}

export interface DecisionsLimits {
  max_questions: number;
  max_choices: number;
  max_score_levels: number;
  max_body_bytes: number;
  /** Text past this many tokens is cut off silently by the encoder (Laya: 1024). */
  state_tokens: number;
  timeout_s: number;
}

/** Limits OpenJev itself enforces (choice 255 options; score 10 levels). */
export const DECISIONS_MAX_CHOICES = 255;
export const DECISIONS_MAX_SCORE_LEVELS = 10;
/** Laya's context; longer states are truncated by the encoder without an error. */
export const DECISIONS_STATE_TOKENS = 1024;

/**
 * How sure a yes/no answer is, on the same 0..1 scale as `confidence`: 1 - H(p)/ln 2. 0.5 is 0, 0.9 or 0.1 is 0.53.
 * (The same derivation OpenJev's router uses to compare a noul with the other answers.)
 */
export function noulCertainty(p: number): number {
  const q = Math.min(Math.max(p, 1e-12), 1 - 1e-12);
  const h = -(q * Math.log(q) + (1 - q) * Math.log(1 - q));
  return Math.max(0, Math.min(1, 1 - h / Math.log(2)));
}

import { ApiError } from '../http/errors.js';
import { isRecord } from '../util/misc.js';

/**
 * The Decisions API (`/v1/decide`, `/v1/systemone`): typed questions about a `state`, answered with probabilities.
 * A faithful port of the legacy implementation (the old Strata gateway's decisions endpoint): same request checks, prompt,
 * schema, normalisation and response shape. One constrained generation answers every question.
 */

export const CHOICE_MAX = 255;
export const SCORE_MIN_LEVELS = 2;
export const SCORE_MAX_LEVELS = 10;
export const MAX_LONG_QUESTION_TOKENS = 32_000;
export const MAX_TOTAL_TOKENS = 64_000;

export const SYSTEM_PROMPT =
  'You are a decision engine, not a chat assistant.  You read a STATE and answer typed ' +
  'QUESTIONS about it.  Reply with exactly one JSON object and nothing else: an "answers" ' +
  'object with one entry per question name.  Probabilities are decimals from 0 to 1.  A ' +
  "pick-one answer's probabilities sum to 1; a score answer's per-level probabilities sum " +
  "to 1; a yes/no answer's value is the probability the answer is yes.  Read each question " +
  'literally - answer the question that is written, not one you might infer - and base the ' +
  'answer only on the STATE, never on what usually happens.';

export type Question =
  | { name: string; type: 'choice'; instructions: string; labels: string[]; descriptions: Record<string, string | null> }
  | { name: string; type: 'score'; instructions: string; levels: string[] }
  | { name: string; type: 'noul'; instructions: string; criteria: Record<string, string | null> };

export type DecisionState = string | Record<string, unknown> | unknown[];

export type Answer =
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: 'score'; score: number; legend: string[]; probabilities: Record<string, number>; confidence: number }
  | { type: 'noul'; noul: number };

export interface DecisionResponse {
  model: string;
  answers: Record<string, Answer>;
  usage: { input_tokens: number; output_tokens: number };
}

/** The model wrote something that cannot be turned into answers. Triggers one retry, then 502. */
export class StructuredOutputError extends Error {}

function invalid(message: string): ApiError {
  return new ApiError(400, 'invalid_request', message);
}

function must(ok: boolean, name: string, what: string): asserts ok {
  if (!ok) throw invalid(`decisions.questions.${name}: ${what}`);
}

export function checkRequest(req: unknown): { state: DecisionState; questions: Question[] } {
  if (!isRecord(req)) throw invalid('send a JSON object');
  if (!('state' in req)) throw invalid('decisions: missing required field state');
  const state = req.state;
  if (typeof state !== 'string' && !isRecord(state) && !Array.isArray(state)) throw invalid('decisions.state: a string, object or array');
  const questions = req.questions;
  if (!isRecord(questions) || Object.keys(questions).length === 0) {
    throw invalid('decisions.questions: a non-empty object of named questions');
  }
  const out: Question[] = [];
  for (const [name, q] of Object.entries(questions)) {
    must(name.trim().length > 0, name, 'every question name is a non-empty string');
    must(isRecord(q), name, 'an object with type, instructions and criteria');
    const type = q.type;
    must(type === 'choice' || type === 'score' || type === 'noul', name, 'type: choice, score or noul');
    const instructions = q.instructions;
    must(typeof instructions === 'string' && instructions.trim().length > 0, name, 'instructions: required descriptive text');
    const criteria = q.criteria;
    if (type === 'choice') {
      must(isRecord(criteria) && Object.keys(criteria).length > 0, name, 'criteria: a map of options to descriptions');
      must(Object.keys(criteria).length <= CHOICE_MAX, name, `criteria: at most ${CHOICE_MAX} options`);
      const descriptions: Record<string, string | null> = {};
      for (const [label, description] of Object.entries(criteria)) {
        must(label.length > 0, name, 'every option label is a non-empty string');
        must(description === null || typeof description === 'string', name, `criteria.${label}: null or a description string`);
        descriptions[label] = description;
      }
      out.push({ name, type, instructions, labels: Object.keys(descriptions), descriptions });
    } else if (type === 'score') {
      must(
        Array.isArray(criteria) && criteria.length >= SCORE_MIN_LEVELS && criteria.length <= SCORE_MAX_LEVELS,
        name,
        `criteria: an ordered list of ${SCORE_MIN_LEVELS} to ${SCORE_MAX_LEVELS} levels, low to high`,
      );
      must(criteria.every((level) => typeof level === 'string'), name, 'criteria: every level is a description string');
      out.push({ name, type, instructions, levels: criteria as string[] });
    } else {
      const outcomes = criteria ?? {};
      must(
        isRecord(outcomes) && Object.keys(outcomes).every((key) => key === 'true' || key === 'false'),
        name,
        'criteria: {"true"} and/or {"false"} descriptions',
      );
      const checked: Record<string, string | null> = {};
      for (const [key, description] of Object.entries(outcomes)) {
        must(description === null || typeof description === 'string', name, `criteria.${key}: null or a description string`);
        checked[key] = description;
      }
      out.push({ name, type, instructions, criteria: checked });
    }
  }
  return { state, questions: out };
}

export function stateText(state: DecisionState): string {
  return typeof state === 'string' ? state : JSON.stringify(state);
}

export function questionText(q: Question): string {
  const detail = q.type === 'choice' ? q.descriptions : q.type === 'score' ? q.levels : q.criteria;
  return `${q.name} ${q.type} ${q.instructions} ${JSON.stringify(detail)}`;
}

export type TokenCounter = (text: string) => Promise<number>;

/** The character estimate the legacy code falls back to. */
export const estimateTokens: TokenCounter = async (text) => Math.floor((text.length + 3) / 4);

/**
 * The two input budgets: 32k tokens for the state plus the longest question, 64k for the state and every question
 * together. The message starts with `max_tokens_exceeded:` as before; the error type stays `invalid_request_error`.
 */
export async function checkBudget(state: DecisionState, questions: Question[], count: TokenCounter = estimateTokens): Promise<void> {
  const stateTokens = await count(stateText(state));
  const questionTokens = await Promise.all(questions.map((q) => count(questionText(q))));
  if (stateTokens + Math.max(0, ...questionTokens) > MAX_LONG_QUESTION_TOKENS) {
    throw invalid(
      `max_tokens_exceeded: the state plus the longest question is over ${MAX_LONG_QUESTION_TOKENS} tokens; trim the state or split the work`,
    );
  }
  if (stateTokens + questionTokens.reduce((sum, n) => sum + n, 0) > MAX_TOTAL_TOKENS) {
    throw invalid(`max_tokens_exceeded: the state and all questions together are over ${MAX_TOTAL_TOKENS} tokens; split the work`);
  }
}

export function buildPrompt(state: DecisionState, questions: Question[]): string {
  const lines = ['STATE:', stateText(state), '', 'QUESTIONS:'];
  questions.forEach((q, index) => {
    lines.push(`${index + 1}. ${q.name} [${q.type}] - ${q.instructions}`);
    if (q.type === 'choice') {
      for (const label of q.labels) {
        const description = q.descriptions[label];
        lines.push(description ? `   option "${label}": ${description}` : `   option "${label}"`);
      }
    } else if (q.type === 'score') {
      q.levels.forEach((level, levelIndex) => lines.push(`   level ${levelIndex}: ${level}`));
    } else {
      for (const [key, description] of Object.entries(q.criteria)) {
        lines.push(description ? `   outcome "${key}": ${description}` : `   outcome "${key}"`);
      }
    }
  });
  return `${lines.join('\n')}\n\nWrite only the JSON object: one answer per question, inside "answers".`;
}

const probability = (): Record<string, unknown> => ({ type: 'number', minimum: 0, maximum: 1 });

export function buildSchema(questions: Question[]): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const q of questions) {
    if (q.type === 'choice') {
      answers[q.name] = {
        type: 'object',
        required: ['type', 'choice', 'probabilities'],
        additionalProperties: false,
        properties: {
          type: { const: 'choice' },
          choice: { enum: [...q.labels] },
          probabilities: {
            type: 'object',
            required: [...q.labels],
            additionalProperties: false,
            properties: Object.fromEntries(q.labels.map((label) => [label, probability()])),
          },
        },
      };
    } else if (q.type === 'score') {
      const indexes = q.levels.map((_, index) => String(index));
      answers[q.name] = {
        type: 'object',
        required: ['type', 'probabilities'],
        additionalProperties: false,
        properties: {
          type: { const: 'score' },
          probabilities: {
            type: 'object',
            required: indexes,
            minProperties: indexes.length,
            maxProperties: indexes.length,
            additionalProperties: false,
            properties: Object.fromEntries(indexes.map((index) => [index, probability()])),
          },
        },
      };
    } else {
      answers[q.name] = {
        type: 'object',
        required: ['type', 'noul'],
        additionalProperties: false,
        properties: { type: { const: 'noul' }, noul: probability() },
      };
    }
  }
  return {
    type: 'object',
    required: ['answers'],
    additionalProperties: false,
    properties: { answers: { type: 'object', required: Object.keys(answers), additionalProperties: false, properties: answers } },
  };
}

const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function distribution(raw: unknown, keys: string[]): Record<string, number> {
  if (!isRecord(raw)) throw new StructuredOutputError("an answer's probabilities must be an object");
  const missing = keys.find((key) => !(key in raw));
  if (missing !== undefined) throw new StructuredOutputError(`answer is missing probabilities for '${missing}'`);
  const extra = Object.keys(raw).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new StructuredOutputError(`answer has unexpected probability for '${extra}'`);
  let total = 0;
  for (const key of keys) {
    if (!isProbability(raw[key])) throw new StructuredOutputError(`probability '${key}' must be a number from 0 to 1`);
    total += raw[key];
  }
  if (total <= 0) throw new StructuredOutputError("an answer's probabilities do not sum to a positive number");
  return Object.fromEntries(keys.map((key) => [key, round6((raw[key] as number) / total)]));
}

/** Validate what the model wrote and normalise it into the wire format. */
export function respond(parsed: unknown, questions: Question[], model: string, inputTokens: number, outputTokens: number): DecisionResponse {
  if (!isRecord(parsed) || !isRecord(parsed.answers)) throw new StructuredOutputError('the model did not return an answers object');
  const answers: Record<string, Answer> = {};
  for (const q of questions) {
    const answer = parsed.answers[q.name];
    if (!isRecord(answer)) throw new StructuredOutputError(`questions.${q.name}: no answer returned`);
    if (answer.type !== q.type) throw new StructuredOutputError(`questions.${q.name}: answer type '${String(answer.type)}' is not '${q.type}'`);
    if (q.type === 'choice') {
      const probabilities = distribution(answer.probabilities, q.labels);
      // The first label with the highest probability wins, as Python's max() does.
      const choice = q.labels.reduce((best, label) => ((probabilities[label] ?? 0) > (probabilities[best] ?? 0) ? label : best));
      answers[q.name] = { type: 'choice', choice, probabilities, confidence: probabilities[choice] ?? 0 };
    } else if (q.type === 'score') {
      const indexes = q.levels.map((_, index) => String(index));
      const probabilities = distribution(answer.probabilities, indexes);
      const score = indexes.reduce((sum, index, position) => sum + position * (probabilities[index] ?? 0), 0);
      answers[q.name] = {
        type: 'score',
        score: round6(score),
        legend: [...q.levels],
        probabilities,
        confidence: Math.max(...Object.values(probabilities)),
      };
    } else {
      if (!isProbability(answer.noul)) throw new StructuredOutputError(`questions.${q.name}.noul: a number from 0 to 1`);
      answers[q.name] = { type: 'noul', noul: round6(answer.noul) };
    }
  }
  return { model, answers, usage: { input_tokens: Math.trunc(inputTokens), output_tokens: Math.trunc(outputTokens) } };
}

/** Pull the JSON object out of the model's reply (it may be wrapped in a code fence). */
export function parseReply(content: unknown): unknown {
  if (typeof content !== 'string') throw new StructuredOutputError('the model returned no text');
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new StructuredOutputError('the model did not return a JSON object');
  try {
    return JSON.parse(content.slice(start, end + 1)) as unknown;
  } catch {
    throw new StructuredOutputError('the model returned malformed JSON');
  }
}

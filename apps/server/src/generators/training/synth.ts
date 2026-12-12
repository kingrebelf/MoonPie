import type { DatasetFormat, DatasetSynthesize, SynthKind } from '@moonpie/shared';
import { isRecord } from '../../util/misc.js';

/**
 * Synthetic datasets: a teacher model of the LLM library writes the rows ("the big model trains the small one").
 * Every row is one chat request to the teacher, asking for a JSON object; an optional second request grades it.
 * This file holds the prompts and the parsing; `datasets.ts` runs it with bounded concurrency.
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** One call to the teacher: the messages, and what comes back (the assistant's text). */
export type TeacherCall = (messages: ChatMessage[], options: { maxTokens: number; temperature: number; signal: AbortSignal }) => Promise<string>;

/** The dataset format each synthesis kind writes. */
export const SYNTH_FORMAT: Record<SynthKind, DatasetFormat> = {
  chat: 'chat',
  instruction: 'instruction',
  preference: 'preference',
  reasoning: 'chat',
  prompt_answer: 'prompt_answer',
  text: 'text',
};

const WRITER = [
  'You write training data for fine-tuning a smaller language model.',
  'Answer with ONE JSON object and nothing else: no Markdown fences, no commentary before or after it.',
  'Write naturally, as a real user and a careful expert assistant would. Never mention that this is training data.',
].join(' ');

/** What the teacher must return for a kind, described for the prompt. */
function shape(kind: SynthKind, turns: number, fromPrompt: boolean): string {
  switch (kind) {
    case 'chat':
      return fromPrompt
        ? '{"answer": "<the assistant\'s reply to the prompt>"}'
        : `{"messages": [{"role": "user", "content": "..."}, {"role": "assistant", "content": "..."}]} with exactly ${turns} user turn${turns === 1 ? '' : 's'}, each followed by the assistant's reply`;
    case 'instruction':
      return fromPrompt ? '{"output": "<the answer to the instruction>"}' : '{"instruction": "<a task or question>", "input": "<optional extra context, or an empty string>", "output": "<the ideal answer>"}';
    case 'preference':
      return fromPrompt
        ? '{"chosen": "<an excellent answer>", "rejected": "<a deliberately worse answer>"}'
        : '{"prompt": "<a request>", "chosen": "<an excellent answer>", "rejected": "<a deliberately worse answer>"}';
    case 'reasoning':
      return fromPrompt
        ? '{"reasoning": "<step-by-step thinking that works the problem out>", "answer": "<the final answer, concise>"}'
        : '{"prompt": "<a problem that needs thinking>", "reasoning": "<step-by-step thinking that works the problem out>", "answer": "<the final answer, concise>"}';
    case 'prompt_answer':
      return fromPrompt ? '{"answer": "<the short, checkable answer>"}' : '{"prompt": "<a question with one short, checkable answer>", "answer": "<that answer: a number, a word or a short phrase>"}';
    case 'text':
      return '{"text": "<the passage>"}';
  }
}

/** Extra guidance per kind. */
const GUIDANCE: Record<SynthKind, string> = {
  chat: 'Make the conversation realistic; later user turns follow up on earlier answers.',
  instruction: 'The output must fully and correctly do what the instruction asks.',
  preference: 'The rejected answer must look plausible but be clearly worse: subtly wrong, vague, unhelpful, off-topic in part, or ignoring part of the request. Never make it absurd or offensive.',
  reasoning: 'The reasoning must be genuine working (checking, considering alternatives, correcting mistakes), not a restatement; the answer must follow from it.',
  prompt_answer: 'The answer must be short and unambiguous so it can be checked automatically (exact match or a number).',
  text: 'Write one self-contained, textbook-quality passage of several paragraphs (an explanation with worked examples, a lesson, a short story or a dialogue) in clear, correct, simple language. A model that has never read anything will learn language and facts from it.',
};

type Topic = NonNullable<DatasetSynthesize['topics']>[number];
const schedules = new WeakMap<readonly Topic[], number[]>();

/**
 * The topic of row `index` when the rows are split between topics: interleaved in proportion to their counts (so a
 * capped or cancelled run still covers every topic fairly), each topic getting exactly its count.
 */
export function topicIndex(topics: readonly Topic[], index: number): number {
  let schedule = schedules.get(topics);
  if (!schedule) {
    const total = topics.reduce((sum, topic) => sum + topic.count, 0);
    const given = topics.map(() => 0);
    schedule = [];
    for (let k = 0; k < total; k += 1) {
      let best = -1;
      let bestLag = -Infinity;
      topics.forEach((topic, i) => {
        if (given[i]! >= topic.count) return;
        const lag = (topic.count * (k + 1)) / total - given[i]!;
        if (lag > bestLag) {
          bestLag = lag;
          best = i;
        }
      });
      given[best] = given[best]! + 1;
      schedule.push(best);
    }
    schedules.set(topics, schedule);
  }
  return schedule.length ? (schedule[index % schedule.length] as number) : 0;
}

/** The messages asking the teacher for row `index` (`prompt` set: answer that prompt from an existing dataset). */
export function synthMessages(request: Pick<DatasetSynthesize, 'kind' | 'brief' | 'seeds' | 'turns' | 'system_prompt' | 'count'> & { topics?: DatasetSynthesize['topics'] }, index: number, options: { prompt?: string; recent?: string[] } = {}): ChatMessage[] {
  const parts: string[] = [`What the data should teach: ${request.brief}`];
  const topic = request.topics?.length && options.prompt === undefined ? request.topics[topicIndex(request.topics, index)] : undefined;
  if (topic) parts.push(`This example is about ${topic.label}: ${topic.brief}`);
  if (request.system_prompt) parts.push(`The assistant being trained follows this system prompt; answers must fit it:\n${request.system_prompt}`);
  if (options.prompt !== undefined) {
    parts.push(`Here is the prompt to answer:\n<<<\n${options.prompt}\n>>>`);
  } else {
    const seeds = topic?.seeds.length ? topic.seeds : request.seeds;
    if (seeds.length > 0) {
      const seed = seeds[index % seeds.length] as string;
      parts.push(`Base this example on (vary it, do not copy it): ${seed}`);
    }
    parts.push(`This is example ${index + 1} of ${request.count}. Vary the topic, difficulty, length and wording from example to example.`);
    if (options.recent?.length) parts.push(`Do not repeat these recent prompts:\n${options.recent.map((line) => `- ${line.slice(0, 160)}`).join('\n')}`);
  }
  parts.push(GUIDANCE[request.kind]);
  parts.push(`Return exactly: ${shape(request.kind, request.turns, options.prompt !== undefined)}`);
  return [
    { role: 'system', content: WRITER },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** The first JSON object in a reply (fences, a `<think>` block and text around it are ignored). */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/gi, '');
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  // Scan for the matching brace, minding strings.
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const char = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(cleaned.slice(start, i + 1)) as unknown;
          return isRecord(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * The dataset row for a teacher's answer, in the kind's format, or null when the answer is unusable. `prompt` is the
 * given prompt when answering an existing dataset.
 */
export function rowFromAnswer(kind: SynthKind, answer: Record<string, unknown>, options: { prompt?: string; systemPrompt?: string; turns?: number } = {}): Record<string, unknown> | null {
  const system = options.systemPrompt ? [{ role: 'system', content: options.systemPrompt }] : [];
  const given = options.prompt;
  switch (kind) {
    case 'chat': {
      if (given !== undefined) {
        const reply = str(answer.answer) ?? str(answer.output) ?? str(answer.content);
        return reply ? { messages: [...system, { role: 'user', content: given }, { role: 'assistant', content: reply }] } : null;
      }
      if (!Array.isArray(answer.messages)) return null;
      const turns = answer.messages
        .filter(isRecord)
        .map((turn) => ({ role: turn.role === 'assistant' ? 'assistant' : turn.role === 'user' ? 'user' : null, content: str(turn.content) }))
        .filter((turn): turn is { role: 'user' | 'assistant'; content: string } => turn.role !== null && turn.content !== null);
      if (turns.length < 2 || turns[0]?.role !== 'user' || turns.at(-1)?.role !== 'assistant') return null;
      for (let i = 1; i < turns.length; i += 1) if (turns[i]?.role === turns[i - 1]?.role) return null;
      return { messages: [...system, ...turns] };
    }
    case 'instruction': {
      const instruction = given ?? str(answer.instruction);
      const output = str(answer.output) ?? str(answer.answer);
      if (!instruction || !output) return null;
      return { instruction, input: given !== undefined ? '' : (str(answer.input) ?? ''), output };
    }
    case 'preference': {
      const prompt = given ?? str(answer.prompt);
      const chosen = str(answer.chosen);
      const rejected = str(answer.rejected);
      if (!prompt || !chosen || !rejected || chosen === rejected) return null;
      return { prompt, chosen, rejected };
    }
    case 'reasoning': {
      const prompt = given ?? str(answer.prompt);
      const reasoning = str(answer.reasoning) ?? str(answer.thinking);
      const final = str(answer.answer);
      if (!prompt || !reasoning || !final) return null;
      return { messages: [...system, { role: 'user', content: prompt }, { role: 'assistant', content: `<think>\n${reasoning}\n</think>\n\n${final}` }] };
    }
    case 'text': {
      const text = str(answer.text) ?? str(answer.passage) ?? str(answer.content);
      return text ? { text } : null;
    }
    case 'prompt_answer': {
      const prompt = given ?? str(answer.prompt) ?? str(answer.question);
      const final = typeof answer.answer === 'number' ? String(answer.answer) : str(answer.answer);
      if (!prompt || !final) return null;
      return { prompt, answer: final };
    }
  }
}

/** The text of a row the grader reads. */
function rowText(row: Record<string, unknown>): string {
  return JSON.stringify(row, null, 1).slice(0, 12_000);
}

/** The messages asking the teacher to grade one row 1-10. */
export function gradeMessages(brief: string, kind: SynthKind, row: Record<string, unknown>): ChatMessage[] {
  const what = kind === 'preference' ? 'Judge whether "chosen" is excellent and clearly better than "rejected".' : 'Judge the correctness, helpfulness and clarity of the answer.';
  return [
    { role: 'system', content: 'You grade training examples strictly. Answer with ONE JSON object: {"score": <integer 1-10>, "reason": "<a few words>"}.' },
    { role: 'user', content: `The examples should teach: ${brief}\n\n${what}\n\nExample:\n${rowText(row)}` },
  ];
}

/** The score of a grading answer, or null. */
export function parseGrade(text: string): number | null {
  const parsed = parseJsonObject(text);
  const score = parsed ? Number(parsed.score) : Number(/\b(10|[1-9])\b/.exec(text)?.[1]);
  return Number.isFinite(score) && score >= 1 && score <= 10 ? Math.round(score) : null;
}

/** The prompt of a generated row (for the "do not repeat" list). */
export function generatedPrompt(row: Record<string, unknown>): string | null {
  if (typeof row.prompt === 'string') return row.prompt;
  if (typeof row.instruction === 'string') return row.instruction;
  if (typeof row.text === 'string') return row.text.slice(0, 160);
  if (Array.isArray(row.messages)) {
    const user = row.messages.find((turn) => isRecord(turn) && turn.role === 'user') as Record<string, unknown> | undefined;
    return typeof user?.content === 'string' ? user.content : null;
  }
  return null;
}

export interface SynthRunOptions {
  request: DatasetSynthesize;
  /** Prompts of the source dataset (`from_dataset`); null to write prompts too. */
  prompts: string[] | null;
  /** Rows to write (already capped). */
  count: number;
  teacher: TeacherCall;
  signal: AbortSignal;
  /** Each usable row, in the order they finish. */
  onRow: (row: Record<string, unknown>) => void;
  /** After every attempted row: rows kept, rows attempted. */
  onProgress: (kept: number, attempted: number) => void;
}

/** Write `count` rows with at most `request.concurrency` teacher calls at once. Resolves with the counts. */
export async function runSynthesis(options: SynthRunOptions): Promise<{ kept: number; attempted: number; dropped: number; failed: number; lastError: string | null }> {
  const { request, signal } = options;
  let next = 0;
  let kept = 0;
  let attempted = 0;
  let dropped = 0;
  let failed = 0;
  let lastError: string | null = null;
  const recent: string[] = [];
  const total = options.prompts ? Math.min(options.count, options.prompts.length) : options.count;
  const one = async (index: number): Promise<void> => {
    const prompt = options.prompts ? (options.prompts[index] as string) : undefined;
    let row: Record<string, unknown> | null = null;
    // One retry when the answer is not usable.
    for (let attempt = 0; attempt < 2 && !row && !signal.aborted; attempt += 1) {
      const text = await options.teacher(synthMessages(request, index, { ...(prompt !== undefined ? { prompt } : {}), recent: recent.slice(-5) }), { maxTokens: request.max_tokens, temperature: request.temperature, signal });
      const parsed = parseJsonObject(text);
      row = parsed ? rowFromAnswer(request.kind, parsed, { ...(prompt !== undefined ? { prompt } : {}), ...(request.system_prompt ? { systemPrompt: request.system_prompt } : {}), turns: request.turns }) : null;
    }
    if (!row) {
      dropped += 1;
      return;
    }
    if (request.min_quality > 0 && !signal.aborted) {
      const grade = parseGrade(await options.teacher(gradeMessages(request.brief, request.kind, row), { maxTokens: 200, temperature: 0, signal }));
      if (grade === null || grade < request.min_quality) {
        dropped += 1;
        return;
      }
    }
    if (signal.aborted) return;
    const asked = generatedPrompt(row);
    if (asked) recent.push(asked);
    if (recent.length > 20) recent.shift();
    kept += 1;
    options.onRow(row);
  };
  const lane = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = next;
      if (index >= total) return;
      next += 1;
      try {
        await one(index);
      } catch (error) {
        if (signal.aborted) return;
        failed += 1;
        lastError = error instanceof Error ? error.message : String(error);
        // A teacher that fails every call (gone, refused) should not be asked thousands of times.
        if (failed >= 5 && kept === 0) throw new Error(`the teacher model failed: ${lastError}`);
      } finally {
        attempted += 1;
        options.onProgress(kept, attempted);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(request.concurrency, total)) }, () => lane()));
  return { kept, attempted, dropped, failed, lastError };
}

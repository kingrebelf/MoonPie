import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  TEACH_COURSE_ID, TEACH_SKILLS, TeachingCourseRequestSchema, TrainingRunRequestSchema,
  type TeachCourseRound, type TeachCourseState, type TeachingCourse, type TeachingCourseRequest, type TrainingExportRequest,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import { ApiError } from '../../http/errors.js';
import { randomId } from '../../util/crypto.js';
import { errorMessage, isRecord, nowS, writeFileAtomic } from '../../util/misc.js';
import { TERMINAL, type JobRecord, type JobService } from '../jobs.js';
import type { Caller } from '../kinds.js';
import { parseBody, type DatasetStore } from './datasets.js';
import type { TrainingRuns } from './runs.js';
import { parseJsonObject, type ChatMessage, type TeacherCall } from './synth.js';

/**
 * Teaching courses (`/v1/training/courses`, docs/TRAINING.md): a teacher model of the LLM library teaches a student
 * model the skills picked, round by round. Each round: the teacher writes lessons (one synthesized dataset, its rows
 * split between the skills by `allocateLessons`), the student trains on them (a `distill` run continuing the previous
 * round's adapter), then the student sits the same exam every round (written once by the teacher, answered by the
 * student through a `sample` job, graded by the teacher). Low scores get more lessons next round, and the grader's
 * notes on what went wrong become the seeds of those lessons (never the exam questions themselves).
 *
 * A course is driven in this process and kept as one JSON file (`outputs/train-courses/<id>.json`); after a restart
 * it shows `interrupted` and `POST .../resume` picks it up where it stopped (a run still training is waited for).
 */

type Caller_ = Caller & { principal: Principal };

interface ExamQuestion {
  skill: string;
  question: string;
  reference: string;
}

interface StoredCourse extends TeachingCourse {
  owner: string;
  request: TeachingCourseRequest;
  exam: ExamQuestion[];
}

interface Skill {
  id: string;
  label: string;
  brief: string;
  focus: 'on' | 'boost';
}

/** The extra topic of foundation rounds: language itself. */
const FOUNDATION_BASICS: Skill = { id: 'language_basics', label: 'Language basics', brief: 'Everyday language: simple stories, descriptions of people, places and things, dialogues, and plain explanations of how common things work.', focus: 'boost' };

const ACTIVE: readonly TeachCourseState[] = ['writing_exam', 'writing_lessons', 'training', 'testing'];

/**
 * How many of `total` lessons each skill gets: in proportion to its weight (a boosted skill counts double; with
 * `adapt` and earlier scores, weaker skills weigh more and skills at the target little), at least one each.
 */
export function allocateLessons(skills: readonly { id: string; focus: 'on' | 'boost' }[], scores: Record<string, number> | null, total: number, adapt: boolean, target: number): Record<string, number> {
  const weights = skills.map((skill) => {
    let weight = skill.focus === 'boost' ? 2 : 1;
    const score = scores?.[skill.id];
    if (adapt && typeof score === 'number') weight *= score >= target ? 0.25 : 0.5 + (10 - score) / 6;
    return weight;
  });
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const exact = weights.map((weight) => (total * weight) / sum);
  const out = exact.map((value) => Math.max(1, Math.floor(value)));
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((value, i) => ({ i, frac: value - Math.floor(value) })).sort((a, b) => b.frac - a.frac);
  for (let k = 0; left > 0 && order.length; k += 1, left -= 1) {
    const i = order[k % order.length]!.i;
    out[i] = out[i]! + 1;
  }
  return Object.fromEntries(skills.map((skill, i) => [skill.id, out[i]!]));
}

/** The teacher's messages asking for `count` exam questions on one skill. */
export function examMessages(skill: { label: string; brief: string }, count: number): ChatMessage[] {
  return [
    { role: 'system', content: 'You write exams for language models. Answer with ONE JSON object and nothing else.' },
    {
      role: 'user',
      content: [
        `Write ${count} varied exam questions that test this skill: ${skill.label}: ${skill.brief}`,
        'Mix easy, medium and hard. Each question must be answerable in a few paragraphs at most, with a clearly correct answer or a clear standard to grade against.',
        'Return exactly: {"questions": [{"question": "<the question as a user would ask it>", "reference": "<a model answer or the key points a good answer must contain>"}]}',
      ].join('\n\n'),
    },
  ];
}

/** The questions of an exam answer (at most `count`). */
export function parseExam(text: string, count: number): { question: string; reference: string }[] {
  const parsed = parseJsonObject(text);
  const list = parsed && Array.isArray(parsed.questions) ? parsed.questions : [];
  return list
    .filter(isRecord)
    .map((item) => ({ question: typeof item.question === 'string' ? item.question.trim() : '', reference: typeof item.reference === 'string' ? item.reference.trim() : typeof item.answer === 'string' ? item.answer.trim() : '' }))
    .filter((item) => item.question && item.reference)
    .slice(0, count);
}

/** The text after a `<think>` block (what the student finally answered). */
const finalAnswer = (text: string): string => text.replace(/<think>[\s\S]*?<\/think>/g, '').trim() || text.trim();

/** The teacher's messages grading one exam answer. */
export function gradeAnswerMessages(skillLabel: string, question: ExamQuestion, answer: string): ChatMessage[] {
  return [
    { role: 'system', content: 'You grade a student model\'s exam answers strictly but fairly. Answer with ONE JSON object: {"score": <integer 1-10>, "weak_point": "<what was wrong or missing, in a few general words that do not repeat the question; empty if nothing>"}.' },
    { role: 'user', content: `Skill: ${skillLabel}\n\nQuestion:\n${question.question}\n\nReference answer or key points:\n${question.reference}\n\nThe student's answer:\n${finalAnswer(answer).slice(0, 8000) || '(no answer)'}` },
  ];
}

/** Score and note of a grading answer; null when unreadable. */
export function parseAnswerGrade(text: string): { score: number; weak: string } | null {
  const parsed = parseJsonObject(text);
  const raw = parsed ? Number(parsed.score) : Number(/\b(10|[1-9])\b/.exec(text)?.[1]);
  if (!Number.isFinite(raw) || raw < 1 || raw > 10) return null;
  const weak = parsed && typeof parsed.weak_point === 'string' ? parsed.weak_point.trim().slice(0, 300) : '';
  return { score: Math.round(raw), weak };
}

/** Run `fn` over `items` with at most `limit` at once. */
async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => lane()));
  return out;
}

class Cancelled extends Error {}

export class TrainingCourses {
  private readonly courses = new Map<string, StoredCourse>();
  private readonly driving = new Map<string, AbortController>();

  constructor(
    private readonly ctx: AppContext,
    private readonly jobs: JobService,
    private readonly datasets: DatasetStore,
    private readonly runs: TrainingRuns,
  ) {}

  root(): string {
    return join(this.ctx.paths.outputs, 'train-courses');
  }

  private file(id: string): string {
    if (!TEACH_COURSE_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown teaching course');
    return join(this.root(), `${id}.json`);
  }

  /** Read the stored courses; the ones that were mid-way are `interrupted` (this process no longer drives them). */
  load(): void {
    const dir = this.root();
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const course = JSON.parse(readFileSync(join(dir, name), 'utf8')) as StoredCourse;
        if (!TEACH_COURSE_ID.test(course.id)) continue;
        if (ACTIVE.includes(course.state)) {
          course.state = 'interrupted';
          course.detail = 'The server restarted. Press Continue to pick up where it stopped.';
        }
        this.courses.set(course.id, course);
      } catch (error) {
        this.ctx.log.warn({ file: name, error: errorMessage(error) }, 'unreadable teaching course');
      }
    }
  }

  stop(): void {
    for (const abort of this.driving.values()) abort.abort();
  }

  private save(course: StoredCourse): void {
    course.updated_at = nowS();
    mkdirSync(this.root(), { recursive: true });
    writeFileAtomic(this.file(course.id), JSON.stringify(course, null, 1));
  }

  private set(course: StoredCourse, state: TeachCourseState, detail: string | null): void {
    course.state = state;
    course.detail = detail;
    this.save(course);
  }

  view(course: StoredCourse): TeachingCourse {
    const { owner: _owner, request: _request, exam, ...rest } = course;
    return { ...rest, exam_questions: exam.length };
  }

  private require(principal: Principal, id: string): StoredCourse {
    const course = TEACH_COURSE_ID.test(id) ? this.courses.get(id) : undefined;
    if (!course || (course.owner !== principalActor(principal) && !isAdmin(principal))) throw new ApiError(404, 'not_found', 'Unknown teaching course');
    return course;
  }

  list(principal: Principal): { object: 'list'; data: TeachingCourse[] } {
    const mine = [...this.courses.values()].filter((course) => course.owner === principalActor(principal) || isAdmin(principal));
    return { object: 'list', data: mine.sort((a, b) => b.created_at - a.created_at).map((course) => this.view(course)) };
  }

  get(principal: Principal, id: string): TeachingCourse {
    return this.view(this.require(principal, id));
  }

  /** The skills of a request with their labels and briefs (catalogue or custom). */
  static skillsOf(request: TeachingCourseRequest): Skill[] {
    const seen = new Set<string>();
    return request.skills.map((entry, index) => {
      if (seen.has(entry.id)) throw new ApiError(422, 'invalid_request', `skills.${index}: ${entry.id} is listed twice`, { param: `skills.${index}` });
      seen.add(entry.id);
      const known = TEACH_SKILLS.find((skill) => skill.id === entry.id);
      const label = entry.label ?? known?.label;
      const brief = entry.brief ?? known?.brief;
      if (!label || !brief) throw new ApiError(422, 'invalid_request', `skills.${index}: a skill of your own needs a label and a brief`, { param: `skills.${index}` });
      return { id: entry.id, label, brief, focus: entry.focus };
    });
  }

  /** `POST /courses`: check everything that can be checked now, then start driving the course. */
  create(caller: Caller_, body: unknown): TeachingCourse {
    const request = parseBody(TeachingCourseRequestSchema, body);
    if (!principalAllows(caller.principal, 'llm')) throw new ApiError(403, 'forbidden', 'A teacher model writes the lessons: this needs the llm scope as well as training');
    this.ctx.llm.admit(caller.principal, request.teacher, 'batch');
    const skills = TrainingCourses.skillsOf(request);
    // The run settings must make a valid run once a dataset is added.
    const check = TrainingRunRequestSchema.safeParse(this.roundRequest(request, 0, ['ds_placeholder00'], null));
    if (!check.success) {
      const issue = check.error.issues[0];
      throw new ApiError(422, 'invalid_request', `run.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}`, { param: `run.${issue?.path.join('.') ?? ''}` });
    }
    if (check.data.base.kind === 'run') this.runs.resolveBase(caller.principal, check.data.base);
    for (const id of request.foundation_datasets) {
      const { file, row } = this.datasets.fileFor(caller.principal, id);
      if (file.format !== 'text') throw new ApiError(422, 'invalid_request', `foundation_datasets: ${row.name} is ${file.format}; foundation rounds read plain text`, { param: 'foundation_datasets' });
    }
    const base = request.run.base ?? check.data.base;
    const now = nowS();
    const course: StoredCourse = {
      id: `tc_${randomId(20)}`,
      name: request.name,
      state: 'writing_exam',
      detail: 'Starting',
      error: null,
      teacher: request.teacher,
      student: base.kind === 'hub' ? base.repo : base.kind === 'run' ? `run ${base.run}` : `a new model (${request.run.pretrain?.preset ?? 'micro'})`,
      skills: skills.map(({ id, label, focus }) => ({ id, label, focus })),
      rounds_planned: request.rounds,
      foundation_planned: TrainingCourses.foundationRounds(request),
      rounds: [],
      baseline: null,
      exam_questions: 0,
      final_run: null,
      created_at: now,
      updated_at: now,
      owner: principalActor(caller.principal),
      request,
      exam: [],
    };
    this.courses.set(course.id, course);
    this.save(course);
    this.start(caller, course);
    return this.view(course);
  }

  /** `POST /courses/{id}/resume`: continue an interrupted, failed or cancelled course. */
  resume(caller: Caller_, id: string): TeachingCourse {
    const course = this.require(caller.principal, id);
    if (this.driving.has(id) || ACTIVE.includes(course.state)) throw new ApiError(409, 'conflict', 'The course is already running');
    if (course.state === 'done') throw new ApiError(409, 'conflict', 'The course has finished; start a new one that continues from its final run');
    this.ctx.llm.admit(caller.principal, course.teacher, 'batch');
    course.error = null;
    this.set(course, 'writing_exam', 'Picking up where it stopped');
    this.start(caller, course);
    return this.view(course);
  }

  /** `POST /courses/{id}/cancel`: stop it (a round's lessons written so far and its runs are kept). */
  async cancel(principal: Principal, id: string): Promise<TeachingCourse> {
    const course = this.require(principal, id);
    const abort = this.driving.get(id);
    if (!abort) {
      if (ACTIVE.includes(course.state)) this.set(course, 'cancelled', 'Cancelled');
      return this.view(course);
    }
    abort.abort();
    const round = course.rounds.at(-1);
    if (round?.run_id && this.jobs.isActive(round.run_id)) await this.jobs.cancel(round.run_id).catch(() => undefined);
    if (round?.dataset_id && this.datasets.row(round.dataset_id)?.state === 'generating') await this.datasets.cancel(principal, round.dataset_id).catch(() => undefined);
    for (let i = 0; i < 100 && this.driving.has(id); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    return this.view(course);
  }

  remove(principal: Principal, id: string): { id: string; deleted: true } {
    const course = this.require(principal, id);
    if (this.driving.has(id)) throw new ApiError(409, 'conflict', 'Cancel the course before deleting it');
    this.courses.delete(id);
    rmSync(this.file(id), { force: true });
    return { id, deleted: true };
  }

  private start(caller: Caller_, course: StoredCourse): void {
    const abort = new AbortController();
    this.driving.set(course.id, abort);
    void this.drive(caller, course, abort.signal)
      .catch((error: unknown) => {
        if (abort.signal.aborted || error instanceof Cancelled) this.set(course, 'cancelled', 'Cancelled');
        else {
          course.error = errorMessage(error);
          this.set(course, 'failed', null);
          this.ctx.log.warn({ course: course.id, error: course.error }, 'teaching course failed');
        }
      })
      .finally(() => this.driving.delete(course.id));
  }

  /** Foundation rounds a request plans: only a brand-new student has them (at least one: it must learn language). */
  static foundationRounds(request: TeachingCourseRequest): number {
    return request.run.base?.kind === 'scratch' ? Math.max(1, request.foundation_rounds) : 0;
  }

  /**
   * The run request of planned round `index` (0-based, foundation rounds first) on `datasets`, continuing
   * `previousRun`. A new model is pre-trained in its first round, keeps pre-training (`cpt`) in the other foundation
   * rounds and trains all its weights throughout; lesson rounds are `distill` by data.
   */
  private roundRequest(request: TeachingCourseRequest, index: number, datasets: string[], previousRun: string | null): Record<string, unknown> {
    const { export: _export, pretrain, ...run } = request.run;
    const scratch = run.base?.kind === 'scratch';
    const foundation = index < TrainingCourses.foundationRounds(request);
    const method = foundation ? (previousRun ? 'cpt' : 'pretrain') : 'distill';
    return {
      ...run,
      name: `${request.name} · ${foundation ? 'foundation' : 'round'} ${foundation ? index + 1 : index + 1 - TrainingCourses.foundationRounds(request)}`.slice(0, 120),
      method,
      ...(scratch ? { adapter: 'full' } : {}),
      ...(method === 'pretrain' ? { pretrain: pretrain ?? {} } : {}),
      options: { ...(run.options ?? {}), distill_mode: 'data' },
      datasets,
      ...(previousRun ? { base: { kind: 'run', run: previousRun } } : {}),
    };
  }

  private async drive(caller: Caller_, course: StoredCourse, signal: AbortSignal): Promise<void> {
    const request = course.request;
    const skills = TrainingCourses.skillsOf(request);
    const teacher = this.datasets.teacherFor(caller.principal, request.teacher);
    const check = (): void => {
      if (signal.aborted) throw new Cancelled('cancelled');
    };

    // 1. The exam, written once.
    if (course.exam.length === 0) {
      this.set(course, 'writing_exam', `The teacher is writing the exam (${skills.length} skill${skills.length === 1 ? '' : 's'})`);
      const parts = await pool(skills, request.concurrency, async (skill) => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          check();
          const text = await teacher(examMessages(skill, request.exam_per_skill), { maxTokens: 4096, temperature: 0.7, signal }).catch((error: unknown) => {
            if (signal.aborted) throw new Cancelled('cancelled');
            throw error;
          });
          const questions = parseExam(text, request.exam_per_skill);
          if (questions.length > 0) return questions.map((q) => ({ skill: skill.id, ...q }));
        }
        throw new Error(`the teacher wrote no usable exam questions for ${skill.label}`);
      });
      course.exam = parts.flat();
      course.exam_questions = course.exam.length;
      this.save(course);
    }

    // 2. Foundation rounds (a new model only), then rounds of lessons, training and an exam.
    const foundations = TrainingCourses.foundationRounds(request);
    const scratch = request.run.base?.kind === 'scratch';
    const total = foundations + request.rounds;
    for (let index = 0; index < total; index += 1) {
      check();
      const phase: 'foundation' | 'lessons' = index < foundations ? 'foundation' : 'lessons';
      const number = phase === 'foundation' ? index + 1 : index + 1 - foundations;
      const of = phase === 'foundation' ? foundations : request.rounds;
      const label = phase === 'foundation' ? `Foundation ${number} of ${of}` : `Round ${number} of ${of}`;
      let round: TeachCourseRound | undefined = course.rounds[index];
      if (round && phase === 'lessons' && round.scores) {
        if (this.mastered(course, round.scores)) break;
        continue;
      }
      if (round && phase === 'foundation' && round.run_id && this.jobs.get(round.run_id)?.state === 'succeeded') continue;
      const previous = index > 0 ? (course.rounds[index - 1] ?? null) : null;
      const lastScored = [...course.rounds.slice(0, index)].reverse().find((r) => r.scores) ?? null;
      if (!round) {
        const lessons = phase === 'foundation'
          ? allocateLessons([...skills, { id: FOUNDATION_BASICS.id, focus: 'boost' as const }], null, request.foundation_lessons, false, request.target_score)
          : allocateLessons(skills, lastScored?.scores ?? null, request.lessons_per_round, request.adapt, request.target_score);
        round = { round: index + 1, phase, lessons, dataset_id: null, run_id: null, scores: null };
        course.rounds.push(round);
        this.save(course);
      }
      // Lessons.
      const written = round.dataset_id ? this.datasets.row(round.dataset_id) : null;
      if (!written || written.state === 'failed' || written.state === 'generating') {
        if (written?.state === 'generating') await this.datasets.synthesisSettled(written.id);
        const again = round.dataset_id ? this.datasets.row(round.dataset_id) : null;
        if (!again || again.state === 'failed' || again.state === 'generating') round.dataset_id = await this.writeLessons(caller, course, skills, round, lastScored, label, signal);
      }
      // Training.
      check();
      const run = round.run_id ? this.jobs.get(round.run_id) : null;
      this.set(course, 'training', `${label}: the student is ${phase === 'foundation' ? 'learning language' : 'training'}`);
      if (!run || (TERMINAL.includes(run.state) && run.state !== 'succeeded')) {
        const datasets = [round.dataset_id as string, ...(phase === 'foundation' ? request.foundation_datasets : [])];
        const created = this.runs.create(caller, this.roundRequest(request, index, datasets, previous?.run_id ?? null));
        round.run_id = created.id;
        this.save(course);
      }
      const done = await this.waitJob(round.run_id as string, signal);
      if (done.state !== 'succeeded') throw new Error(`${label.toLowerCase()}: training ${done.state}${done.error?.message ? ` (${done.error.message})` : ''}`);
      course.final_run = done.id;
      this.save(course);
      if (phase === 'foundation') continue;
      // Exam.
      this.set(course, 'testing', `${label}: the student is sitting the exam`);
      const result = await this.sitExam(caller, course, skills, done, !scratch && !course.baseline, teacher, signal);
      round.scores = result.scores;
      round.weak_points = result.weak;
      if (result.baseline) course.baseline = result.baseline;
      this.save(course);
      if (this.mastered(course, round.scores)) break;
    }

    // 3. The final model's export, when asked for.
    const exportRequest = request.run.export as TrainingExportRequest | undefined;
    if (exportRequest && course.final_run) {
      try {
        this.runs.export(caller, course.final_run, exportRequest);
      } catch (error) {
        course.error = `The course finished but the export could not start: ${errorMessage(error)}`;
      }
    }
    const last = course.rounds.at(-1);
    const avg = last?.scores ? Object.values(last.scores) : [];
    this.set(course, 'done', avg.length ? `Finished after ${course.rounds.length} round${course.rounds.length === 1 ? '' : 's'}; average exam score ${(avg.reduce((a, b) => a + b, 0) / avg.length).toFixed(1)} / 10` : 'Finished');
  }

  private mastered(course: StoredCourse, scores: Record<string, number>): boolean {
    return course.skills.every((skill) => (scores[skill.id] ?? 0) >= course.request.target_score);
  }

  /** Write one round's lessons (or foundation passages) as a synthesized dataset; resolves with its id once it is ready. */
  private async writeLessons(caller: Caller_, course: StoredCourse, skills: Skill[], round: TeachCourseRound, scored: TeachCourseRound | null, label: string, signal: AbortSignal): Promise<string> {
    const request = course.request;
    const foundation = round.phase === 'foundation';
    const total = Object.values(round.lessons).reduce((a, b) => a + b, 0);
    this.set(course, 'writing_lessons', `${label}: the teacher is writing ${total} ${foundation ? 'passages' : 'lessons'}`);
    const topics = [...skills, ...(foundation ? [FOUNDATION_BASICS] : [])]
      .filter((skill) => (round.lessons[skill.id] ?? 0) > 0)
      .map((skill) => {
        const weak = foundation ? [] : [...new Set(scored?.weak_points?.[skill.id] ?? [])].slice(0, 40);
        return {
          label: skill.label,
          brief: skill.brief,
          count: round.lessons[skill.id] ?? 0,
          seeds: weak.map((point) => `The student is weak at this; teach it well: ${point}`),
        };
      });
    const labels = skills.map((skill) => skill.label).join(', ');
    const dataset = this.datasets.synthesize(caller, {
      name: `${course.name} · ${label.toLowerCase()} ${foundation ? 'passages' : 'lessons'}`.slice(0, 120),
      teacher: request.teacher,
      kind: foundation ? 'text' : request.style === 'reasoning' ? 'reasoning' : 'chat',
      brief: foundation
        ? `Reading material for a brand-new language model that knows nothing yet: plain language first, then these subjects: ${labels}.`
        : `Lessons that teach a smaller model these skills: ${labels}. Each lesson is one realistic request and an excellent, correct, complete answer that a strong expert would give.`,
      count: total,
      topics,
      ...(request.run.system_prompt && !foundation ? { system_prompt: request.run.system_prompt } : {}),
      temperature: 0.8,
      max_tokens: request.max_tokens,
      min_quality: request.min_quality,
      concurrency: request.concurrency,
    });
    round.dataset_id = dataset.id;
    this.save(course);
    const onAbort = (): void => void this.datasets.cancel(caller.principal, dataset.id).catch(() => undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await this.datasets.synthesisSettled(dataset.id);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (signal.aborted) throw new Cancelled('cancelled');
    const row = this.datasets.row(dataset.id);
    if (!row || row.state !== 'ready') throw new Error(`round ${round.round}: the teacher could not write the lessons${row?.error ? ` (${row.error})` : ''}`);
    return dataset.id;
  }

  /** The student answers the exam (and, on the first round, the untrained student too); the teacher grades. */
  private async sitExam(caller: Caller_, course: StoredCourse, skills: Skill[], run: JobRecord, withBaseline: boolean, teacher: TeacherCall, signal: AbortSignal): Promise<{ scores: Record<string, number>; weak: Record<string, string[]>; baseline: Record<string, number> | null }> {
    const exam = course.exam;
    const job = this.runs.startSample(caller, run, { prompts: exam.map((q) => q.question), compare_base: withBaseline, max_new_tokens: 1024, temperature: 0.2 });
    const onAbort = (): void => void this.jobs.cancel(job.id).catch(() => undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    let done: JobRecord;
    try {
      done = await this.waitJob(job.id, signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (done.state !== 'succeeded') throw new Error(`the exam could not be run (${done.error?.message ?? done.state})`);
    const samples = (this.runs.sampleResult(done).samples as { output: string; base?: string }[]) ?? [];
    const labelOf = new Map(skills.map((skill) => [skill.id, skill.label]));
    const grade = async (answers: (string | undefined)[]): Promise<{ scores: Record<string, number>; weak: Record<string, string[]> }> => {
      const graded = await pool(exam, course.request.concurrency, async (question, i) => {
        if (signal.aborted) throw new Cancelled('cancelled');
        const answer = answers[i] ?? '';
        if (!answer.trim()) return { skill: question.skill, score: 1, weak: 'gave no answer' };
        const text = await teacher(gradeAnswerMessages(labelOf.get(question.skill) ?? question.skill, question, answer), { maxTokens: 300, temperature: 0, signal }).catch(() => '');
        const result = parseAnswerGrade(text);
        return { skill: question.skill, score: result?.score ?? null, weak: result?.weak ?? '' };
      });
      const scores: Record<string, number> = {};
      const weak: Record<string, string[]> = {};
      for (const skill of skills) {
        const mine = graded.filter((g) => g.skill === skill.id && g.score !== null);
        if (mine.length) scores[skill.id] = Math.round((mine.reduce((a, g) => a + (g.score as number), 0) / mine.length) * 10) / 10;
        const notes = graded.filter((g) => g.skill === skill.id && g.score !== null && (g.score as number) < 8 && g.weak).map((g) => g.weak);
        if (notes.length) weak[skill.id] = notes;
      }
      return { scores, weak };
    };
    const trained = await grade(samples.map((s) => s.output));
    const baseline = withBaseline && samples.some((s) => typeof s.base === 'string') ? (await grade(samples.map((s) => s.base))).scores : null;
    return { ...trained, baseline };
  }

  /** Wait for a job to end (however long), or for the course to be cancelled. */
  private async waitJob(id: string, signal: AbortSignal): Promise<JobRecord> {
    for (;;) {
      if (signal.aborted) throw new Cancelled('cancelled');
      try {
        const record = await this.jobs.wait(id, 30_000);
        if (!this.jobs.isActive(id)) return record;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) throw new Error(`job ${id} is gone`);
        const record = this.jobs.get(id);
        if (record && !this.jobs.isActive(id)) return record;
      }
    }
  }
}

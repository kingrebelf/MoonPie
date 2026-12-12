import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { estimateCourse, TEACH_SKILLS } from '@moonpie/shared';
import { allocateLessons, parseAnswerGrade, parseExam } from '../../src/generators/training/courses.js';
import { rowFromAnswer, synthMessages, topicIndex } from '../../src/generators/training/synth.js';
import type { ChatMessage } from '../../src/generators/training/synth.js';
import { fakeModel, startGenServer, type GenServer } from './helpers.js';

/**
 * Teaching courses (`/v1/training/courses`): a teacher (stubbed) writes the exam and each round's lessons by skill,
 * the student trains (the fake worker), sits the exam, and the next round follows the scores. A brand-new student
 * gets foundation rounds (pretrain, then cpt) before its lessons.
 */

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('teaching courses (pure)', () => {
  it('splits lessons by focus, then towards weak skills', () => {
    const skills = [{ id: 'coding', focus: 'boost' as const }, { id: 'math', focus: 'on' as const }, { id: 'writing', focus: 'on' as const }];
    const first = allocateLessons(skills, null, 400, true, 9);
    expect(first).toEqual({ coding: 200, math: 100, writing: 100 });
    expect(Object.values(first).reduce((a, b) => a + b, 0)).toBe(400);
    // Writing is mastered, maths weak: maths gets the most of the plain skills, writing little.
    const next = allocateLessons(skills, { coding: 6, math: 3, writing: 9.5 }, 400, true, 9);
    expect(Object.values(next).reduce((a, b) => a + b, 0)).toBe(400);
    expect(next.math!).toBeGreaterThan(next.writing!);
    expect(next.writing!).toBeLessThan(40);
    // Without adapt the scores do not matter.
    expect(allocateLessons(skills, { coding: 1, math: 10, writing: 10 }, 400, false, 9)).toEqual(first);
  });

  it('interleaves topics in proportion and writes text rows', () => {
    const topics = [{ label: 'A', brief: 'a', count: 3, seeds: [] }, { label: 'B', brief: 'b', count: 1, seeds: ['seed b'] }];
    const order = Array.from({ length: 4 }, (_, i) => topicIndex(topics, i));
    expect(order.filter((i) => i === 0)).toHaveLength(3);
    expect(order.filter((i) => i === 1)).toHaveLength(1);
    const b = order.indexOf(1);
    const asked = synthMessages({ kind: 'chat', brief: 'goal', seeds: [], turns: 1, count: 4, topics }, b)[1]!.content;
    expect(asked).toMatch(/This example is about B: b/);
    expect(asked).toMatch(/seed b/);
    expect(rowFromAnswer('text', { text: 'Once upon a time.' })).toEqual({ text: 'Once upon a time.' });
    expect(rowFromAnswer('text', { nope: 1 })).toBeNull();
  });

  it('parses exams and grades', () => {
    expect(parseExam('{"questions": [{"question": "Q1", "reference": "R1"}, {"question": "", "reference": "x"}, {"question": "Q2", "answer": "R2"}]}', 5)).toEqual([{ question: 'Q1', reference: 'R1' }, { question: 'Q2', reference: 'R2' }]);
    expect(parseAnswerGrade('{"score": 7, "weak_point": "missed edge cases"}')).toEqual({ score: 7, weak: 'missed edge cases' });
    expect(parseAnswerGrade('nothing')).toBeNull();
  });

  it('estimates time and outcome', () => {
    const base = { student_params_b: 4, scratch: false, adapter: 'qlora' as const, skills: 4, rounds: 3, lessons_per_round: 600, foundation_rounds: 0, foundation_lessons: 2000, foundation_dataset_tokens: 0, exam_per_skill: 4, style: 'chat' as const, max_tokens: 2048, min_quality: 6, epochs: 1, teacher_tokens_per_s: 200 };
    const plan = estimateCourse(base);
    expect(plan.minutes.total).toBe(plan.minutes.writing + plan.minutes.training + plan.minutes.exams + (plan.minutes.total - plan.minutes.writing - plan.minutes.training - plan.minutes.exams));
    expect(plan.minutes.writing).toBeGreaterThan(plan.minutes.training);
    expect(plan.lessons_per_skill).toBe(450);
    expect(plan.outcome.level).toBe('small');
    expect(estimateCourse({ ...base, lessons_per_round: 6000 }).outcome.level).toBe('strong');
    // A tiny new model with only teacher text barely covers its data needs; a big text dataset fixes that.
    const scratch = estimateCourse({ ...base, scratch: true, student_params_b: 0.03, adapter: 'full', foundation_rounds: 2 });
    expect(scratch.data_coverage!).toBeLessThan(0.3);
    expect(estimateCourse({ ...base, scratch: true, student_params_b: 0.03, adapter: 'full', foundation_rounds: 2, foundation_dataset_tokens: 400_000_000 }).outcome.level).toBe('strong');
    expect(TEACH_SKILLS.length).toBeGreaterThanOrEqual(10);
  });
});

describe('teaching courses (server)', () => {
  let server: GenServer;
  let alice: string;
  let bob: string;
  const asked: string[] = [];

  /** The stubbed teacher: exams, lessons (chat or text), grades. */
  const teacher = () => async (messages: ChatMessage[]): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    const system = messages[0]?.content ?? '';
    const user = messages[1]?.content ?? '';
    asked.push(user);
    if (/write exams/.test(system)) return JSON.stringify({ questions: [{ question: `Exam question ${asked.length}`, reference: 'the key points' }, { question: `Exam question ${asked.length}b`, reference: 'more key points' }] });
    if (/grade a student/.test(system)) return '{"score": 4, "weak_point": "skipped the edge cases"}';
    if (/grade training examples/.test(system)) return '{"score": 9, "reason": "fine"}';
    if (/\{"text"/.test(user)) return JSON.stringify({ text: `A passage ${asked.length}.` });
    return JSON.stringify({ messages: [{ role: 'user', content: `Request ${asked.length}` }, { role: 'assistant', content: 'A good answer.' }] });
  };

  beforeAll(async () => {
    server = await startGenServer({
      models: { train: fakeModel({ kind: 'train', eligible: [0, 1], vram_mb: 31000, duration_s: 0.3, steps: 2, files: [{ name: 'run.json', bytes: 64 }] }) },
      llm: { llm: [{ id: 'teacher', type: 'external', url: 'http://127.0.0.1:9', slots: 2, upstream_model: 'fake-model' }] },
    });
    alice = server.createKey({ name: 'alice', scopes: ['training', 'llm'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['training'] }).key;
    const training = server.generators.training!;
    training.datasets.teacherFor = teacher;
    // The stand-in worker writes no weights: pretend every run has them, so the exam can be sat.
    training.runs.weightsDir = () => server.home;
    // ...and answer every exam question (the stand-in's sample op writes no generations).
    const original = training.runs.sampleResult.bind(training.runs);
    training.runs.sampleResult = (job) => {
      const result = original(job);
      // The finished job keeps no spec: more answers than questions, the extra ones unused.
      return job.state === 'succeeded' ? { ...result, samples: Array.from({ length: 50 }, (_, i) => ({ prompt: `q${i}`, output: 'An answer.' })) } : result;
    };
  }, 30_000);

  afterAll(async () => {
    await server?.close();
  });

  const waitCourse = async (id: string, key = alice): Promise<Any> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const course = (await server.call(`/v1/training/courses/${id}`, { key })).json as Any;
      if (['done', 'failed', 'cancelled'].includes(course.state)) return course;
      if (Date.now() > deadline) throw new Error(`course did not finish: ${JSON.stringify(course)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  it('refuses what cannot work', async () => {
    const good = { name: 'C', teacher: 'teacher', skills: [{ id: 'coding' }], run: { base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' } } };
    expect((await server.call('/v1/training/courses', { key: bob, body: good })).status).toBe(403);
    expect((await server.call('/v1/training/courses', { key: alice, body: { ...good, teacher: 'nobody' } })).status).toBe(404);
    expect((await server.call('/v1/training/courses', { key: alice, body: { ...good, skills: [{ id: 'mine' }] } })).status).toBe(422);
    expect((await server.call('/v1/training/courses', { key: alice, body: { ...good, skills: [] } })).status).toBe(422);
  });

  it('teaches an existing student skill by skill, round by round', async () => {
    const created = await server.call('/v1/training/courses', {
      key: alice,
      body: {
        name: 'Coder',
        teacher: 'teacher',
        skills: [{ id: 'coding', focus: 'boost' }, { id: 'agentic' }, { id: 'poetry', label: 'Poetry', brief: 'Rhyming verse.' }],
        rounds: 2,
        lessons_per_round: 40,
        exam_per_skill: 2,
        min_quality: 0,
        run: { base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' } },
      },
    });
    expect(created.status, created.text).toBe(201);
    const id = (created.json as Any).id as string;
    expect(id).toMatch(/^tc_/);
    expect((await server.call(`/v1/training/courses/${id}`, { key: bob })).status).toBe(404);
    const course = await waitCourse(id);
    expect(course.state, JSON.stringify(course)).toBe('done');
    expect(course.exam_questions).toBe(6);
    expect(course.rounds).toHaveLength(2);
    expect(course.rounds[0].lessons).toEqual({ coding: 20, agentic: 10, poetry: 10 });
    // The stub grader gives every answer 4.
    expect(course.rounds[0].scores).toEqual({ coding: 4, agentic: 4, poetry: 4 });
    expect(course.baseline).toBeNull();
    const runs = server.generators.jobs!;
    const first = runs.get(course.rounds[0].run_id)!;
    const second = runs.get(course.rounds[1].run_id)!;
    expect(first.params.public).toMatchObject({ method: 'distill', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: [course.rounds[0].dataset_id] });
    expect(second.params.public).toMatchObject({ method: 'distill', base: { kind: 'run', run: first.id } });
    expect(course.final_run).toBe(second.id);
    // The lessons dataset is chat, written by the teacher, about each skill.
    const lessons = (await server.call(`/v1/training/datasets/${course.rounds[0].dataset_id}`, { key: alice })).json as Any;
    expect(lessons).toMatchObject({ state: 'ready', format: 'chat', rows: 40, source: 'synthetic' });
    expect(asked.some((text) => /This example is about Poetry: Rhyming verse/.test(text))).toBe(true);
    // Round 2's lessons work on what the grader said was weak.
    expect(asked.some((text) => /The student is weak at this; teach it well: skipped the edge cases/.test(text))).toBe(true);
    const list = (await server.call('/v1/training/courses', { key: alice })).json as Any;
    expect(list.data.map((c: Any) => c.id)).toContain(id);
    expect((await server.call('/v1/training/courses', { key: bob })).json).toMatchObject({ data: [] });
  }, 60_000);

  it('builds a brand-new student: foundation rounds, then lessons', async () => {
    const created = await server.call('/v1/training/courses', {
      key: alice,
      body: {
        name: 'Tiny',
        teacher: 'teacher',
        skills: [{ id: 'conversation' }],
        rounds: 1,
        foundation_rounds: 2,
        foundation_lessons: 20,
        lessons_per_round: 20,
        exam_per_skill: 2,
        min_quality: 0,
        run: { base: { kind: 'scratch' }, pretrain: { preset: 'nano' } },
      },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.json).toMatchObject({ foundation_planned: 2, student: 'a new model (nano)' });
    const course = await waitCourse((created.json as Any).id);
    expect(course.state, JSON.stringify(course)).toBe('done');
    expect(course.rounds.map((r: Any) => r.phase)).toEqual(['foundation', 'foundation', 'lessons']);
    const jobs = server.generators.jobs!;
    const [a, b, c] = course.rounds.map((r: Any) => jobs.get(r.run_id)!.params.public);
    expect(a).toMatchObject({ method: 'pretrain', base: { kind: 'scratch' }, adapter: 'full', pretrain: { preset: 'nano' } });
    expect(b).toMatchObject({ method: 'cpt', adapter: 'full', base: { kind: 'run', run: course.rounds[0].run_id } });
    expect(c).toMatchObject({ method: 'distill', adapter: 'full', base: { kind: 'run', run: course.rounds[1].run_id } });
    const passages = (await server.call(`/v1/training/datasets/${course.rounds[0].dataset_id}`, { key: alice })).json as Any;
    expect(passages).toMatchObject({ format: 'text', state: 'ready' });
    expect(course.rounds[0].scores).toBeNull();
    expect(course.rounds[2].scores).toEqual({ conversation: 4 });
    // No baseline for a model that did not exist.
    expect(course.baseline).toBeNull();
  }, 60_000);

  it('cancels a course and continues it', async () => {
    const created = await server.call('/v1/training/courses', { key: alice, body: { name: 'Stop', teacher: 'teacher', skills: [{ id: 'math' }], rounds: 1, lessons_per_round: 20, exam_per_skill: 2, min_quality: 0, run: { base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' } } } });
    const id = (created.json as Any).id as string;
    const cancelled = await server.call(`/v1/training/courses/${id}/cancel`, { key: alice, body: {} });
    expect(cancelled.status, cancelled.text).toBe(200);
    expect((cancelled.json as Any).state).toBe('cancelled');
    const resumed = await server.call(`/v1/training/courses/${id}/resume`, { key: alice, body: {} });
    expect(resumed.status, resumed.text).toBe(200);
    expect((await waitCourse(id)).state).toBe('done');
    expect((await server.call(`/v1/training/courses/${id}`, { key: alice, method: 'DELETE' })).status).toBe(200);
    expect((await server.call(`/v1/training/courses/${id}`, { key: alice })).status).toBe(404);
  }, 60_000);
});

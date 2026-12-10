import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowRight, BookOpen, Brain, CircleStop, Clock, GraduationCap, Layers, PenLine, Play, Plus, RefreshCw, School, Sparkles, Target, Trash2, TrendingUp, TriangleAlert, Zap } from 'lucide-react';
import { TEACH_SKILLS, type Dataset, type TeachingCourse, type TrainingInfo, type TrainingRun } from '@moonpie/shared';
import { Button, Callout, EmptyState, Input, Segmented, Select, Slider, Switch, Textarea } from '../components/core';
import { formatTokens } from '../lib/format';
import { IconTile } from '../visual/IconTile';
import { SectionHeader } from '../visual/SectionHeader';
import { toneStyle } from '../visual/tones';
import { courseSkills, customSkillId, draftCourseEstimate, formatBillions, formatEta, pretrainParamsB, baseInfo, teachOf, type SkillFocus, type TeachDraft, type TrainingDraft, type TrainingHost } from './model';
import { Knob, NumberInput } from './parts';

type SetDraft = (update: (d: TrainingDraft) => TrainingDraft) => void;

const GROUP_LABEL: Record<(typeof TEACH_SKILLS)[number]['group'], string> = { build: 'Build things', think: 'Think', communicate: 'Communicate', know: 'Know things' };
const FOCUS_NEXT: Record<SkillFocus, SkillFocus> = { off: 'on', on: 'boost', boost: 'off' };
const FOCUS_LABEL: Record<SkillFocus, string> = { off: 'Off', on: 'Teach', boost: 'Boost ×2' };

/** Who the student is, in words. */
export function studentLabel(draft: TrainingDraft, info: TrainingInfo | null): string {
  const t = teachOf(draft);
  if (t.student === 'new') return `A brand-new model (~${formatBillions(pretrainParamsB(draft.pretrain))})`;
  if (draft.base.kind === 'hub') return baseInfo(draft.base.repo, info)?.label ?? draft.base.repo;
  if (draft.base.kind === 'run') return `Earlier run ${draft.base.run}`;
  return 'not picked yet';
}

/** Teacher → Student, side by side: who teaches whom. */
export function TeacherStudentBanner({ draft, info, onPickStudent, teacherPicker }: { draft: TrainingDraft; info: TrainingInfo | null; onPickStudent?: () => void; teacherPicker?: ReactNode }) {
  const t = teachOf(draft);
  const teacher = info?.teachers.find((x) => x.id === t.teacher);
  return (
    <div className="tr-teach-banner" data-testid="tr-teach-banner">
      <div className="tr-teach-banner__side">
        <IconTile icon={School} tone="orchid" size="md" />
        <div className="tr-grow">
          <div className="tr-teach-banner__role">Teacher <span className="tr-muted">· the big model that teaches</span></div>
          {teacherPicker ?? <b className="mp-truncate">{teacher?.label ?? (t.teacher || 'picked in the next step')}</b>}
        </div>
      </div>
      <ArrowRight className="tr-teach-banner__arrow" size={20} aria-hidden />
      <div className="tr-teach-banner__side">
        <IconTile icon={GraduationCap} tone="mint" size="md" />
        <div className="tr-grow">
          <div className="tr-teach-banner__role">Student <span className="tr-muted">· the model that learns</span></div>
          <b className="mp-truncate">{studentLabel(draft, info)}</b>
          {onPickStudent && <button type="button" className="tr-linkbtn" onClick={onPickStudent}>Change the student</button>}
        </div>
      </div>
    </div>
  );
}

/**
 * Step 3 of teacher → student: pick the teacher, how it teaches (writes lessons by skill as it goes, or datasets you
 * pick), the skills and how hard to push each, and the course's dials. `datasetPicker` is the plain data step.
 */
export function TeacherStep({ draft, setDraft, info, datasets, coursesAvailable, onPickStudent, datasetPicker }: { draft: TrainingDraft; setDraft: SetDraft; info: TrainingInfo | null; datasets: Dataset[]; coursesAvailable: boolean; onPickStudent: () => void; datasetPicker: ReactNode }) {
  const t = teachOf(draft);
  const setT = useCallback((patch: Partial<TeachDraft>) => setDraft((d) => ({ ...d, teach: { ...teachOf(d), ...patch } })), [setDraft]);
  const teachers = info?.teachers ?? [];
  // The first teacher of the library, until one is picked.
  useEffect(() => {
    if (!t.teacher && teachers[0]) setT({ teacher: teachers[0].id });
  }, [t.teacher, teachers, setT]);
  const course = coursesAvailable && (t.source === 'course' || t.student === 'new');
  const picker = (
    <Select
      aria-label="Teacher"
      value={t.teacher}
      onChange={(v) => setT({ teacher: v })}
      options={teachers.length ? teachers.map((x) => ({ value: x.id, label: x.label })) : [{ value: '', label: 'No chat models in the library' }]}
      data-testid="tr-teacher"
    />
  );
  return (
    <div className="tr-step">
      <SectionHeader icon={School} tone="orchid" title="Teacher and lessons" subtitle="The teacher is a chat model from your library. It writes the lessons, sets the exams and grades them; the student trains on what it writes." />
      <TeacherStudentBanner draft={draft} info={info} onPickStudent={onPickStudent} teacherPicker={picker} />
      {teachers.length === 0 && <Callout tone="warn" title="No teacher available">Add a chat model to the LLM library (or ask an admin for the llm scope on this key) to use it as a teacher.</Callout>}
      {coursesAvailable && t.student !== 'new' && (
        <Knob label="How the teacher teaches" wide hintText="A course: the teacher writes fresh lessons for each skill, the student trains, sits an exam, and the next round focuses on what it got wrong. Or train on datasets you already have (e.g. ones a teacher wrote earlier).">
          <Segmented
            aria-label="How the teacher teaches"
            value={t.source}
            onChange={(v) => setT({ source: v })}
            options={[
              { value: 'course', label: 'Writes lessons as it goes', icon: <PenLine size={14} /> },
              { value: 'datasets', label: 'From datasets I pick', icon: <BookOpen size={14} /> },
            ]}
          />
        </Knob>
      )}
      {!coursesAvailable && <p className="tr-muted">This app talks to a server without teaching courses: pick datasets the teacher wrote in the Datasets tab.</p>}
      {course ? <CourseKnobs draft={draft} t={t} setT={setT} datasets={datasets} /> : datasetPicker}
    </div>
  );
}

function SkillPicker({ t, setT }: { t: TeachDraft; setT: (p: Partial<TeachDraft>) => void }) {
  const groups = ['build', 'think', 'communicate', 'know'] as const;
  const set = (id: string, focus: SkillFocus) => setT({ skills: { ...t.skills, [id]: focus } });
  const picked = courseSkills(t).length;
  return (
    <div className="tr-skills" data-testid="tr-skills">
      <div className="tr-skills__head">
        <b>What should it learn?</b>
        <span className="tr-muted">Click a skill to teach it, again to boost it (about twice the lessons), again to turn it off. {picked} picked.</span>
      </div>
      {groups.map((g) => (
        <div key={g} className="tr-skills__group">
          <h4 className="tr-recipes__label">{GROUP_LABEL[g]}</h4>
          <div className="tr-skills__grid">
            {TEACH_SKILLS.filter((s) => s.group === g).map((s) => {
              const focus = t.skills[s.id] ?? 'off';
              return (
                <button key={s.id} type="button" className={clsx('tr-skill', `is-${focus}`)} onClick={() => set(s.id, FOCUS_NEXT[focus])} aria-pressed={focus !== 'off'} data-testid={`tr-skill-${s.id}`} title={s.brief}>
                  <span className="tr-skill__top">
                    <b>{s.label}</b>
                    <span className="tr-skill__focus">{focus === 'boost' && <Zap size={11} aria-hidden />}{FOCUS_LABEL[focus]}</span>
                  </span>
                  <span className="tr-skill__blurb">{s.blurb}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <div className="tr-skills__group">
        <h4 className="tr-recipes__label">Your own</h4>
        {t.custom.map((c, i) => {
          const patch = (p: Partial<TeachDraft['custom'][number]>) => setT({ custom: t.custom.map((x, j) => (j === i ? { ...x, ...p } : x)) });
          return (
            <div key={c.id} className="tr-skill-custom">
              <Input value={c.label} placeholder="Name, e.g. Unity C# scripting" onChange={(e) => patch({ label: e.target.value })} aria-label={`Skill ${i + 1} name`} maxLength={80} />
              <Textarea value={c.brief} placeholder="What the teacher should teach, in a sentence or two." onChange={(e) => patch({ brief: e.target.value })} aria-label={`Skill ${i + 1} description`} rows={2} maxLength={2000} />
              <div className="tr-skill-custom__row">
                <Segmented size="sm" aria-label={`Skill ${i + 1} focus`} value={c.focus} onChange={(v) => patch({ focus: v })} options={[{ value: 'on', label: 'Teach' }, { value: 'boost', label: 'Boost ×2' }]} />
                <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => setT({ custom: t.custom.filter((_, j) => j !== i) })}>Remove</Button>
              </div>
            </div>
          );
        })}
        <Button size="sm" icon={<Plus size={14} />} onClick={() => setT({ custom: [...t.custom, { id: customSkillId(`skill ${t.custom.length + 1}`, t.custom.map((c) => c.id)), label: '', brief: '', focus: 'on' }] })} data-testid="tr-skill-add">
          Add your own skill
        </Button>
      </div>
    </div>
  );
}

function CourseKnobs({ draft, t, setT, datasets }: { draft: TrainingDraft; t: TeachDraft; setT: (p: Partial<TeachDraft>) => void; datasets: Dataset[] }) {
  const fresh = t.student === 'new';
  const texts = datasets.filter((d) => d.format === 'text' && d.state === 'ready');
  return (
    <>
      <SkillPicker t={t} setT={setT} />
      {fresh && (
        <div className="tr-step__group">
          <h4 className="tr-recipes__label">Foundation: teaching a new model to read and write</h4>
          <p className="tr-muted">A brand-new model knows nothing, not even words. Foundation rounds pre-train it on textbook-style passages the teacher writes about your skills, before the lessons start.</p>
          <div className="tr-knobs">
            <Knob label="Foundation rounds" value={t.foundation_rounds} hintText="Passages, then a training pass, this many times. The first builds the model; the others keep it reading.">
              <Slider aria-label="Foundation rounds" min={1} max={20} step={1} value={Math.max(1, t.foundation_rounds)} onChange={(v) => setT({ foundation_rounds: v })} />
            </Knob>
            <Knob label="Passages per round" hintText="How many passages the teacher writes for each foundation round.">
              <NumberInput label="Passages per round" value={t.foundation_lessons} min={20} max={50000} step={100} onChange={(v) => setT({ foundation_lessons: Math.round(v) })} />
            </Knob>
          </div>
          <Knob label="Also read these text datasets" wide hintText="A teacher writes slowly; a new model needs millions of words. Mix in big plain-text datasets (TinyStories, FineWeb-Edu from the Hub, via the Datasets tab).">
            {texts.length ? (
              <div className="tr-dspick">
                {texts.map((d) => {
                  const on = t.foundation_datasets.includes(d.id);
                  return (
                    <label key={d.id} className={clsx('tr-dspick__item', on && 'is-on')}>
                      <input type="checkbox" checked={on} onChange={() => setT({ foundation_datasets: on ? t.foundation_datasets.filter((x) => x !== d.id) : [...t.foundation_datasets, d.id].slice(0, 8) })} />
                      <span className="tr-dspick__main">
                        <b className="mp-truncate">{d.name}</b>
                        <span className="tr-dspick__meta">{d.rows.toLocaleString('en-US')} rows · {formatTokens(d.tokens_est)} tokens</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <span className="tr-muted">No plain-text datasets yet. Import one from Hugging Face in the Datasets tab.</span>
            )}
          </Knob>
        </div>
      )}
      <div className="tr-step__group">
        <h4 className="tr-recipes__label">The course</h4>
        <div className="tr-knobs">
          <Knob label="Lesson rounds" value={t.rounds} hintText="Each round: the teacher writes lessons, the student trains on them, then sits the exam. Stops early when every skill reaches the target.">
            <Slider aria-label="Lesson rounds" min={1} max={10} step={1} value={t.rounds} onChange={(v) => setT({ rounds: v })} />
          </Knob>
          <Knob label="Lessons per round" hintText="How many lessons (one request and an expert answer each) the teacher writes per round, split between the skills.">
            <NumberInput label="Lessons per round" value={t.lessons_per_round} min={20} max={20000} step={50} onChange={(v) => setT({ lessons_per_round: Math.round(v) })} testId="tr-lessons" />
          </Knob>
          <Knob label="Exam questions per skill" value={t.exam_per_skill} hintText="The teacher writes one exam at the start and the student sits it after every round, so the scores compare.">
            <Slider aria-label="Exam questions per skill" min={2} max={12} step={1} value={t.exam_per_skill} onChange={(v) => setT({ exam_per_skill: v })} />
          </Knob>
          <Knob label="Target score" value={`${t.target_score} / 10`} hintText="The course ends early once every skill averages this on the exam.">
            <Slider aria-label="Target score" min={5} max={10} step={0.5} value={t.target_score} onChange={(v) => setT({ target_score: v })} />
          </Knob>
          <Knob label="Quality bar" value={t.min_quality ? `${t.min_quality} / 10` : 'off'} hintText="The teacher grades every lesson it writes and drops the ones below this. Better lessons, about a third more teacher time.">
            <Slider aria-label="Quality bar" min={0} max={10} step={1} value={t.min_quality} onChange={(v) => setT({ min_quality: v })} />
          </Knob>
          <Knob label="Lesson style" hintText="Show working: every answer reasons step by step (in a think block) before the final answer. Good for maths, logic and coding; longer lessons.">
            <Segmented size="sm" aria-label="Lesson style" value={t.style} onChange={(v) => setT({ style: v })} options={[{ value: 'chat', label: 'Answers' }, { value: 'reasoning', label: 'Show working' }]} />
          </Knob>
          <Knob label="Focus on weak skills" hintText="After each exam, give the skills it scored worst in more lessons, built around what it got wrong.">
            <Switch checked={t.adapt} onChange={(v) => setT({ adapt: v })} aria-label="Focus on weak skills" />
          </Knob>
          <Knob label="Longest lesson" hintText="The longest answer the teacher may write per lesson, in tokens.">
            <NumberInput label="Longest lesson" value={t.max_tokens} min={256} max={8192} step={256} suffix="tokens" onChange={(v) => setT({ max_tokens: Math.round(v) })} />
          </Knob>
          <Knob label="Teacher requests at once" value={t.concurrency} hintText="Parallel requests to the teacher. More is faster if the teacher has free slots; it shares them with chat.">
            <Slider aria-label="Teacher requests at once" min={1} max={16} step={1} value={t.concurrency} onChange={(v) => setT({ concurrency: v })} />
          </Knob>
          <Knob label="Teacher speed (for the estimate)" hintText="Tokens per second the teacher writes across all its parallel requests. Measure it in chat; Qwen4-35B-A3B on one V100 does about 90 per request.">
            <NumberInput label="Teacher speed" value={t.teacher_tokens_per_s} min={5} max={5000} step={10} suffix="tok/s" onChange={(v) => setT({ teacher_tokens_per_s: Math.round(v) })} />
          </Knob>
        </div>
      </div>
      {draft.method === 'distill' && draft.options.distill_mode === 'logits' && <Callout tone="info" title="Lessons, not probabilities">A course teaches by writing lessons; "by its probabilities" in Settings applies to runs on datasets you pick.</Callout>}
    </>
  );
}

const LEVEL_TONE = { tiny: 'warn', small: 'gold', clear: 'violet', strong: 'ok' } as const;
const LEVEL_LABEL = { tiny: 'Small effect', small: 'Modest gains', clear: 'Clear gains', strong: 'Strong gains' } as const;

/** The estimate beside a course draft: how long, how much, and what to expect at the end. */
export function CourseEstimatePanel({ draft, datasets, info, runs }: { draft: TrainingDraft; datasets: Dataset[]; info: TrainingInfo | null; runs: TrainingRun[] }) {
  const e = useMemo(() => draftCourseEstimate(draft, datasets, info, runs), [draft, datasets, info, runs]);
  const t = teachOf(draft);
  const parts = [
    { key: 'writing', label: 'Teacher writing', minutes: e.minutes.writing, tone: 'orchid' },
    { key: 'training', label: 'Student training', minutes: e.minutes.training, tone: 'mint' },
    { key: 'exams', label: 'Exams', minutes: e.minutes.exams, tone: 'gold' },
  ];
  const sum = Math.max(1, parts.reduce((n, p) => n + p.minutes, 0));
  return (
    <aside className="tr-estimate" aria-label="Course estimate" data-testid="tr-course-estimate">
      <div className="tr-estimate__head">
        <Clock size={15} aria-hidden />
        <b>Course estimate</b>
      </div>
      <div className="tr-course-est__total">
        <span className="tr-course-est__time">{formatEta(e.minutes.total * 60)}</span>
        <span className="tr-muted"> if every round runs</span>
      </div>
      <div className="tr-course-est__bar" aria-hidden>
        {parts.map((p) => <span key={p.key} className={`tr-course-est__seg tr-course-est__seg--${p.tone}`} style={{ width: `${(p.minutes / sum) * 100}%` }} />)}
      </div>
      <dl className="tr-estimate__grid">
        {parts.map((p) => (
          <div key={p.key}>
            <dt>{p.label}</dt>
            <dd>{formatEta(p.minutes * 60)}</dd>
          </div>
        ))}
        <div>
          <dt>Teacher writes</dt>
          <dd>{formatTokens(e.teacher_tokens)} tok</dd>
        </div>
      </dl>
      <div className="tr-course-est__outcome">
        <span className="mp-vtag mp-vtag--sm" style={toneStyle(LEVEL_TONE[e.outcome.level])}><TrendingUp size={11} aria-hidden /> {LEVEL_LABEL[e.outcome.level]}</span>
        <p><b>Likely result:</b> {e.outcome.headline}</p>
        {e.data_coverage !== null && (
          <div className="tr-course-est__cover">
            <span>Reading: {e.data_coverage < 0.1 ? (e.data_coverage * 100).toFixed(1) : Math.round(Math.min(9.99, e.data_coverage) * 100)}% of what a model this size needs</span>
            <span className="tr-course-est__coverbar"><span style={{ width: `${Math.min(100, e.data_coverage * 100)}%` }} /></span>
          </div>
        )}
        <ul className="tr-estimate__warn">
          {e.outcome.notes.map((n) => <li key={n}><Sparkles size={12} aria-hidden /> {n}</li>)}
        </ul>
      </div>
      <p className="tr-estimate__foot">Rough: assumes the teacher writes {t.teacher_tokens_per_s} tokens/s and about 2500 tokens/s of training for a 1B model on one V100. The exams after each round show the real gains.</p>
    </aside>
  );
}

/* ------------------------------------------------------------------ the courses list (Runs tab) */

const STATE_LABEL: Record<TeachingCourse['state'], string> = {
  writing_exam: 'Writing the exam', writing_lessons: 'Writing lessons', training: 'Training', testing: 'Sitting the exam', done: 'Finished', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted',
};
const ACTIVE = new Set<TeachingCourse['state']>(['writing_exam', 'writing_lessons', 'training', 'testing']);

/** Scores as a small bar per skill, round by round. */
function ScoreTable({ course }: { course: TeachingCourse }) {
  const lessonRounds = course.rounds.filter((r) => r.phase !== 'foundation');
  if (!lessonRounds.some((r) => r.scores) && !course.baseline) return null;
  return (
    <table className="tr-scores">
      <thead>
        <tr>
          <th>Skill</th>
          {course.baseline && <th>Before</th>}
          {lessonRounds.map((r, i) => <th key={r.round}>Round {i + 1}</th>)}
        </tr>
      </thead>
      <tbody>
        {course.skills.map((s) => (
          <tr key={s.id}>
            <td>{s.label}{s.focus === 'boost' && <Zap size={11} aria-label="boosted" />}</td>
            {course.baseline && <td><Score value={course.baseline[s.id]} /></td>}
            {lessonRounds.map((r) => <td key={r.round}><Score value={r.scores?.[s.id]} lessons={r.lessons[s.id]} /></td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Score({ value, lessons }: { value: number | undefined; lessons?: number }) {
  return (
    <span className="tr-score" title={lessons !== undefined ? `${lessons} lessons this round` : undefined}>
      <span className="tr-score__bar"><span style={toneStyle(value === undefined ? 'neutral' : value >= 8 ? 'ok' : value >= 5 ? 'gold' : 'warn', { width: `${((value ?? 0) / 10) * 100}%` })} /></span>
      <span className="tr-score__n">{value === undefined ? '–' : value.toFixed(1)}</span>
    </span>
  );
}

function CourseCard({ course, host, onChanged, onOpenRun, onError }: { course: TeachingCourse; host: NonNullable<TrainingHost['courses']> | null; onChanged: () => void; onOpenRun: (id: string) => void; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const act = async (fn: (h: NonNullable<TrainingHost['courses']>) => Promise<unknown>) => {
    if (!host) return;
    setBusy(true);
    try {
      await fn(host);
      onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const foundations = course.rounds.filter((r) => r.phase === 'foundation').length;
  const lessons = course.rounds.length - foundations;
  const active = ACTIVE.has(course.state);
  return (
    <article className="tr-course" data-testid={`tr-course-${course.id}`}>
      <header className="tr-course__head">
        <IconTile icon={GraduationCap} tone={course.state === 'failed' ? 'danger' : course.state === 'done' ? 'ok' : 'orchid'} size="md" />
        <div className="tr-grow">
          <b className="mp-truncate">{course.name}</b>
          <div className="tr-muted tr-course__who"><School size={12} aria-hidden /> {course.teacher} <ArrowRight size={12} aria-hidden /> <GraduationCap size={12} aria-hidden /> {course.student}</div>
        </div>
        <span className="mp-vtag mp-vtag--sm" style={toneStyle(active ? 'violet' : course.state === 'done' ? 'ok' : course.state === 'failed' ? 'danger' : 'neutral')}>{STATE_LABEL[course.state]}</span>
      </header>
      <div className="tr-course__progress">
        {course.foundation_planned ? <span><Layers size={12} aria-hidden /> Foundation {Math.min(foundations, course.foundation_planned)} / {course.foundation_planned}</span> : null}
        <span><Target size={12} aria-hidden /> Round {lessons} / {course.rounds_planned}</span>
        <span><Brain size={12} aria-hidden /> {course.skills.length} skill{course.skills.length === 1 ? '' : 's'} · {course.exam_questions} exam questions</span>
      </div>
      {course.detail && <p className="tr-course__detail">{course.detail}</p>}
      {course.error && <p className="tr-course__error"><TriangleAlert size={13} aria-hidden /> {course.error}</p>}
      <ScoreTable course={course} />
      <footer className="tr-course__foot">
        {course.rounds.filter((r) => r.run_id).map((r) => (
          <button key={r.round} type="button" className="tr-linkbtn" onClick={() => onOpenRun(r.run_id!)}>{r.phase === 'foundation' ? 'Foundation' : 'Round'} {r.phase === 'foundation' ? r.round : r.round - foundations} run</button>
        ))}
        <span className="tr-grow" />
        {active && <Button size="sm" variant="ghost" icon={<CircleStop size={14} />} loading={busy} onClick={() => void act((h) => h.cancel(course.id))}>Stop</Button>}
        {(course.state === 'interrupted' || course.state === 'failed' || course.state === 'cancelled') && <Button size="sm" icon={<Play size={14} />} loading={busy} onClick={() => void act((h) => h.resume(course.id))}>Continue</Button>}
        {!active && <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={busy} onClick={() => void act((h) => h.remove(course.id))}>Remove</Button>}
      </footer>
    </article>
  );
}

/** Teaching courses, newest first, refreshed while one runs. */
export function CoursesPanel({ host, onOpenRun, onError, onNew, initial }: { host: TrainingHost | null; onOpenRun: (id: string) => void; onError: (m: string) => void; onNew: () => void; initial?: TeachingCourse[] }) {
  const courses = host?.courses;
  const [list, setList] = useState<TeachingCourse[]>(initial ?? []);
  const load = useCallback(() => {
    if (!courses) return;
    courses.list().then(setList, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));
  }, [courses, onError]);
  useEffect(() => {
    load();
    const active = list.some((c) => ACTIVE.has(c.state));
    const timer = setInterval(load, active ? 4000 : 20000);
    return () => clearInterval(timer);
  }, [load, list]);
  if (!courses && !initial) return null;
  return (
    <section className="tr-courses" aria-label="Teaching courses" data-testid="tr-courses">
      <SectionHeader icon={School} tone="orchid" size="sm" title="Teaching courses" subtitle="A teacher model teaches a student skill by skill: lessons, training, an exam, and again where it is weak." actions={<><Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} onClick={load} aria-label="Refresh courses" /><Button size="sm" icon={<Plus size={14} />} onClick={onNew}>New course</Button></>} />
      {list.length === 0 ? (
        <EmptyState compact icon={GraduationCap} tone="orchid" title="No courses yet" description="New run → Teacher → student, then let the teacher write the lessons." />
      ) : (
        <div className="tr-courses__list">
          {list.map((c) => <CourseCard key={c.id} course={c} host={courses ?? null} onChanged={load} onOpenRun={onOpenRun} onError={onError} />)}
        </div>
      )}
    </section>
  );
}

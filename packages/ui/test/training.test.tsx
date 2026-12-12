/** The Training studio: its pure helpers against the contract's schemas, and every screen drawn from mock data. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BASE_MODELS, DatasetImportSchema, DatasetSynthesizeSchema, HyperSchema, LoraSchema, MethodOptionsSchema, PretrainSchema, TRAINING_METHODS, TrainingEstimateSchema, TrainingExportRequestSchema,
  TeachingCourseRequestSchema, TrainingRunRequestSchema, type Dataset, type TrainingInfo, type TrainingMetricPoint, type TrainingRun,
} from '@moonpie/shared';
import {
  DEFAULT_EXPORT, DEFAULT_HYPER, DEFAULT_LORA, DEFAULT_OPTIONS, DEFAULT_PRETRAIN, DatasetsScreen, NewRunWizard, Overview, PRESETS, RewardBuilder, RunDetail, RunsList, TrainingStudio, WIZARD_STEPS,
  addReward, applyPreset, cleanReward, draftFromRequest, draftProblems, draftToEstimate, draftToRequest, effectiveBatch, estimateSteps, filterRuns, formatEta, formatLr, guessMapping, localEstimate, lrFactor,
  lrToSlider, mappingProblems, mergePoints, metricSeries, newDraft, newImport, newReward, newSynthesize, paramsFromName, presetValues, pretrainParamsB, previewTurns, removeReward, rewardProblems,
  schedulerCurve, sliderToLr, updateReward, warmupShare, withMethod, type TrainingDraft, type TrainingHost,
  CoursesPanel, draftToCourse, isCourse, newTeach, shapeForParams,
} from '../src/training';

/* ------------------------------------------------------------------ fixtures */

const NOW = 1_764_300_000;
const info: TrainingInfo = {
  available: true, detail: null,
  gpus: [0, 1, 2, 3].map((i) => ({ index: i, name: 'Tesla V100-SXM2-32GB', vram_mb: 32_768, free_mb: i === 1 ? 4_000 : 31_000, busy: i === 1, bf16: false })),
  base_models: BASE_MODELS, methods: TRAINING_METHODS, teachers: [{ id: 'qwen3.6-27b', label: 'Qwen3.6 27B' }], chat_templates: ['chatml', 'llama-3', 'qwen-3'], versions: { unsloth: '2026.11' }, can_register: true,
};
const ds = (id: string, name: string, format: Dataset['format'], rows: number, extra: Partial<Dataset> = {}): Dataset => ({
  id, name, format, source: 'upload', origin: `${name}.jsonl`, state: 'ready', job_id: null, error: null, rows, tokens_est: rows * 240, columns: ['question', 'answer'], mapping: { instruction: 'question', output: 'answer' },
  preview: [{ question: 'Where is my order?', answer: 'Let me check that for you.' }, { question: 'Can I return a helmet?', answer: 'Yes, within 30 days.' }], created_at: NOW - 86_400, owner: 'owner', bytes: rows * 900, ...extra,
});
const datasets: Dataset[] = [
  ds('ds_support01', 'Support answers', 'instruction', 4200),
  ds('ds_prefs0001', 'Polite vs curt', 'preference', 1800, { source: 'synthetic', origin: 'qwen3.6-27b', columns: ['prompt', 'chosen', 'rejected'], mapping: {}, preview: [{ prompt: 'Refund?', chosen: 'Of course, here is how.', rejected: 'No.' }] }),
  ds('ds_maths0001', 'GSM8K', 'prompt_answer', 7473, { source: 'huggingface', origin: 'openai/gsm8k', columns: ['question', 'answer'], mapping: { prompt: 'question', answer: 'answer' } }),
  ds('ds_wiki00001', 'Bike manuals', 'text', 900, { columns: ['text'], mapping: {}, preview: [{ text: 'To true a wheel, ...' }] }),
  ds('ds_kto000001', 'Thumbs', 'kto', 600, { columns: ['prompt', 'completion', 'label'], mapping: {}, preview: [{ prompt: 'hi', completion: 'hello!', label: true }] }),
  ds('ds_chat00001', 'Chats', 'chat', 300, { state: 'generating', columns: ['messages'], mapping: {}, preview: [{ messages: [{ role: 'user', content: 'hey' }, { role: 'assistant', content: 'hi there' }] }] }),
];
const datasetFor: Record<string, string> = { sft: 'ds_support01', cpt: 'ds_wiki00001', dpo: 'ds_prefs0001', orpo: 'ds_prefs0001', simpo: 'ds_prefs0001', kto: 'ds_kto000001', grpo: 'ds_maths0001', distill: 'ds_support01', pretrain: 'ds_wiki00001' };

function points(n: number, grpo = false): TrainingMetricPoint[] {
  return Array.from({ length: n }, (_v, i) => ({
    t: NOW - (n - i) * 30, step: i + 1, epoch: (i + 1) / 100, loss: 2.2 * Math.exp(-i / 40) + 0.4, learning_rate: 2e-4 * (1 - i / n), grad_norm: 1 + Math.sin(i) * 0.2, tokens_per_s: 2400, gpu_mem_gb: 14.2,
    ...(i % 25 === 24 ? { eval_loss: 2 * Math.exp(-i / 45) + 0.5 } : {}),
    ...(grpo ? { reward: 0.3 + i / n, reward_std: 0.2, rewards: { exact: i / n, format: 0.5 } } : {}),
  }));
}

function run(id: string, method: TrainingRun['method'], state: TrainingRun['state'], extra: Partial<TrainingRun> = {}): TrainingRun {
  const d = newDraft(method, info);
  const req = draftToRequest({ ...d, datasets: [datasetFor[method]!], sample_prompts: ['Where is my order?'] }, info, NOW * 1000);
  return {
    id, name: req.name, method, state, request: req, base_label: 'unsloth/Qwen3-4B', created_at: NOW - 7200, started_at: NOW - 7000, finished_at: state === 'succeeded' ? NOW - 600 : null, error: state === 'failed' ? 'CUDA out of memory' : null,
    progress: state === 'succeeded' ? 1 : 0.42, stage: state === 'running' ? 'training' : null, step: 420, total_steps: 1000, epoch: 0.84, last: points(1)[0]!, best_eval_loss: 0.71, eta_s: 1800, gpus: [2],
    trainable_params: 33_030_144, total_params: 4_022_468_096,
    checkpoints: [{ step: 200, eval_loss: 0.9, at: NOW - 5000, samples: [{ prompt: 'Where is my order?', output: 'Order is order.' }] }, { step: 400, eval_loss: 0.71, at: NOW - 3000, samples: [{ prompt: 'Where is my order?', output: 'Let me look that up: what is your order number?' }] }],
    exports: state === 'succeeded' ? [{ kind: 'gguf', quant: 'q4_k_m', file: 'support-q4_k_m.gguf', bytes: 2_500_000_000, model_id: 'support-bot', at: NOW - 300 }, { kind: 'adapter', file: 'adapter.safetensors', bytes: 132_000_000, at: NOW - 400 }] : [],
    export_job: null, owner: 'owner', ...extra,
  };
}

const runs = [run('tr_done000001', 'sft', 'succeeded'), run('tr_live000001', 'grpo', 'running'), run('tr_fail000001', 'dpo', 'failed')];
const html = (node: React.ReactElement) => renderToStaticMarkup(node);
const nothing = () => undefined;

/* ------------------------------------------------------------------ defaults and presets */

describe('defaults follow the contract', () => {
  it('equal the schemas’ own defaults', () => {
    expect(DEFAULT_HYPER).toEqual(HyperSchema.parse({}));
    expect(DEFAULT_LORA).toEqual(LoraSchema.parse({}));
    expect(DEFAULT_OPTIONS).toEqual(MethodOptionsSchema.parse({}));
    expect(DEFAULT_PRETRAIN).toEqual(PretrainSchema.parse({}));
    expect(DEFAULT_EXPORT).toEqual(TrainingExportRequestSchema.parse({}));
    expect({ ...newSynthesize('t'), name: 'n', brief: 'b' }).toEqual(DatasetSynthesizeSchema.parse({ name: 'n', teacher: 't', brief: 'b' }));
    expect({ ...newImport(), repo: 'a/b' }).toEqual(DatasetImportSchema.parse({ repo: 'a/b' }));
  });
});

describe('presets', () => {
  it('fill sensible values per method', () => {
    expect(presetValues('quick', 'sft').hyper).toMatchObject({ max_steps: 60, warmup_steps: 5, eval_steps: 20, learning_rate: 2e-4 });
    expect(presetValues('balanced', 'sft').hyper).toMatchObject({ epochs: 2, max_steps: 0, scheduler: 'cosine' });
    expect(presetValues('thorough', 'sft')).toMatchObject({ hyper: { epochs: 3, early_stopping_patience: 3, neftune_alpha: 5, learning_rate: 1e-4 }, lora: { r: 32, alpha: 32 } });
    expect(presetValues('balanced', 'dpo').hyper.learning_rate).toBe(5e-6);
    expect(presetValues('thorough', 'grpo')).toMatchObject({ hyper: { max_steps: 600 }, options: { num_generations: 8 } });
    expect(presetValues('quick', 'cpt').hyper.packing).toBe(true);
    expect(presetValues('thorough', 'cpt').options.train_embeddings).toBe(true);
  });

  it('give hyper-parameters the schema accepts, for every method', () => {
    for (const m of TRAINING_METHODS) for (const p of PRESETS) {
      const d = applyPreset(newDraft(m, info), p.id);
      expect(() => HyperSchema.parse(d.hyper)).not.toThrow();
      expect(() => LoraSchema.parse(d.lora)).not.toThrow();
      expect(d.preset).toBe(p.id);
    }
  });

  it('computes the effective batch', () => {
    expect(effectiveBatch({ batch_size: 2, grad_accum: 4 })).toBe(8);
    expect(effectiveBatch({ batch_size: 2, grad_accum: 4 }, [0, 1])).toBe(16);
    expect(effectiveBatch({ batch_size: 3, grad_accum: 1 }, 'auto')).toBe(3);
  });
});

/* ------------------------------------------------------------------ the request */

describe('the run request', () => {
  it('passes TrainingRunRequestSchema for every method, plain and with every option on', () => {
    for (const m of TRAINING_METHODS) {
      const base: TrainingDraft = { ...newDraft(m, info), datasets: [datasetFor[m]!] };
      const plain = draftToRequest(base, info, NOW * 1000);
      expect(TrainingRunRequestSchema.safeParse(plain).success, `${m} plain`).toBe(true);
      expect(plain.method).toBe(m);
      if (m === 'pretrain') expect(plain).toMatchObject({ base: { kind: 'scratch' }, adapter: 'full', pretrain: { preset: 'micro' } });

      const full: TrainingDraft = {
        ...base, name: '  My run  ', eval_dataset: 'ds_kto000001', system_prompt: 'Be kind.', chat_template: 'chatml', gpus: [0, 1, 2], sample_prompts: ['a', ' ', 'b'], exportAtEnd: true,
        export: { merged: false, gguf: ['q4_k_m', 'q8_0'], adapter: true, register: true, label: 'Mine', adapter_gguf: true, adapter_gguf_type: 'q8_0', register_adapter: { base_model: 'qwen3.8-27b', scale: 0.8 } }, adapter: m === 'pretrain' ? 'full' : 'lora',
        lora: { ...base.lora, use_dora: true, use_rslora: true, loftq: true, target_modules: [] },
        options: { ...base.options, distill_mode: 'logits', teacher_hf: 'unsloth/Qwen3-14B', rewards: [...base.options.rewards, { type: 'regex', weight: 1, pattern: '^a', target: 5 }] },
        pretrain: { ...base.pretrain, preset: 'custom', hidden: 512, heads: 8 },
      };
      const req = draftToRequest(full, info, NOW * 1000);
      const parsed = TrainingRunRequestSchema.safeParse(req);
      expect(parsed.success, `${m} full: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`).toBe(true);
      expect(req.name).toBe('My run');
      expect(req.gpus).toEqual([0, 1]);
      expect(req.sample_prompts).toEqual(['a', 'b']);
      expect(req.export).toMatchObject({ merged: true, register: true, model_id: 'my-run', label: 'Mine' });
      expect(req.lora.loftq).toBe(false);
      expect(req.lora.target_modules.length).toBeGreaterThan(0);
      expect(req.options.rewards.at(-1)).toEqual({ type: 'regex', weight: 1, pattern: '^a' });
      const est = draftToEstimate(full, info);
      expect(TrainingEstimateSchema.safeParse(est).success).toBe(true);
      expect('name' in est).toBe(false);
    }
  });

  it('names a draft that has none, and repeats a run', () => {
    const req = draftToRequest({ ...newDraft('sft', info), datasets: ['ds_support01'] }, info, Date.UTC(2026, 10, 28, 12));
    expect(req.name).toMatch(/^Qwen3 \S+ · SFT · Nov 28$/);
    const again = draftFromRequest(req);
    expect(draftToRequest(again, info).datasets).toEqual(['ds_support01']);
    expect(again.mode).toBe('advanced');
  });

  it('says what blocks each step', () => {
    const d = newDraft('dpo', info);
    let p = draftProblems(d, datasets);
    expect(p.data[0]).toMatch(/Pick at least one dataset/);
    p = draftProblems({ ...d, datasets: ['ds_support01'] }, datasets);
    expect(p.data[0]).toMatch(/needs chosen vs rejected/);
    p = draftProblems({ ...d, datasets: ['ds_prefs0001'], base: { kind: 'hub', repo: 'nope' } }, datasets);
    expect(p.base).toHaveLength(1);
    expect(p.data).toHaveLength(0);
    const g = { ...newDraft('grpo', info), datasets: ['ds_maths0001'] };
    expect(draftProblems({ ...g, options: { ...g.options, rewards: [] } }, datasets).settings[0]).toMatch(/at least one reward/);
    expect(draftProblems({ ...g, hyper: { ...g.hyper, batch_size: 1, grad_accum: 3 } }, datasets).settings.join()).toMatch(/multiple of the generations/);
    expect(draftProblems({ ...g, datasets: ['ds_chat00001'] }, datasets).data.join()).toMatch(/not ready yet|needs/);
  });

  it('keeps fitting datasets when the method changes', () => {
    const d = { ...newDraft('dpo', info), datasets: ['ds_prefs0001'] };
    expect(withMethod(d, 'orpo', datasets).datasets).toEqual(['ds_prefs0001']);
    expect(withMethod(d, 'sft', datasets).datasets).toEqual([]);
    expect(withMethod(d, 'pretrain', datasets)).toMatchObject({ base: { kind: 'scratch' }, adapter: 'full' });
    expect(withMethod(withMethod(d, 'pretrain'), 'sft').base.kind).toBe('hub');
  });
});

/* ------------------------------------------------------------------ rewards, scheduler, estimate */

describe('the GRPO reward builder', () => {
  it('adds, changes, removes and cleans rewards', () => {
    let r = addReward([], 'regex');
    expect(r).toEqual([{ type: 'regex', weight: 1, pattern: '' }]);
    expect(rewardProblems(r[0]!)).toEqual(['write the pattern a good answer matches']);
    r = updateReward(r, 0, { pattern: '(' });
    expect(rewardProblems(r[0]!)).toEqual(['the pattern is not a valid regular expression']);
    r = updateReward(r, 0, { type: 'length' });
    expect(r[0]).toEqual({ type: 'length', weight: 1, target: 800 });
    r = addReward(r, 'format');
    expect(cleanReward({ ...r[1]!, target: 3 })).toEqual({ type: 'format', weight: 0.5, pattern: 'think,answer' });
    expect(rewardProblems({ type: 'xml_tags', weight: 1, pattern: 'think answer' })).toHaveLength(1);
    expect(rewardProblems({ type: 'exact', weight: 20 })).toHaveLength(1);
    expect(removeReward(r, 0)).toEqual([r[1]]);
    expect(newReward('no_repeat')).toEqual({ type: 'no_repeat', weight: 0.5 });
    expect(addReward(Array.from({ length: 16 }, () => newReward('exact')), 'exact')).toHaveLength(16);
  });
});

describe('the scheduler curve', () => {
  it('ramps up in the warmup and then decays per scheduler', () => {
    expect(lrFactor('linear', 0, 0.1)).toBe(0);
    expect(lrFactor('linear', 0.05, 0.1)).toBeCloseTo(0.5);
    expect(lrFactor('linear', 0.1, 0.1)).toBeCloseTo(1);
    expect(lrFactor('linear', 1, 0.1)).toBeCloseTo(0);
    expect(lrFactor('cosine', 0.5, 0)).toBeCloseTo(0.5);
    expect(lrFactor('constant', 0.01, 0.2)).toBe(1);
    expect(lrFactor('constant_with_warmup', 0.1, 0.2)).toBeCloseTo(0.5);
    expect(lrFactor('constant_with_warmup', 0.9, 0.2)).toBe(1);
    expect(lrFactor('warmup_stable_decay', 0.5, 0.05)).toBe(1);
    expect(lrFactor('warmup_stable_decay', 1, 0.05)).toBeCloseTo(0);
    expect(lrFactor('inverse_sqrt', 0.8, 0.05)).toBeCloseTo(Math.sqrt(0.05 / 0.8));
    const restarts = schedulerCurve('cosine_with_restarts', 0, 60).map(([, v]) => v);
    expect(restarts.filter((v, i) => i > 0 && v > restarts[i - 1]! + 0.5).length).toBe(2);
    expect(schedulerCurve('cosine', 0.1, 10)).toHaveLength(11);
    expect(warmupShare({ warmup_ratio: 0.03, warmup_steps: 0 }, 100)).toBe(0.03);
    expect(warmupShare({ warmup_ratio: 0.03, warmup_steps: 10 }, 100)).toBe(0.1);
  });

  it('maps the learning rate onto a log slider and back', () => {
    for (const lr of [1e-6, 5e-6, 2e-4, 1e-3]) expect(sliderToLr(lrToSlider(lr)) / lr).toBeGreaterThan(0.9);
    expect(lrToSlider(1e-7)).toBe(0);
    expect(lrToSlider(1)).toBe(1000);
    expect(formatLr(2e-4)).toBe('2e-4');
    expect(formatLr(0.001)).toBe('0.001');
    expect(formatEta(3900)).toBe('1 h 5 min');
  });
});

describe('the estimate', () => {
  it('fits a small QLoRA run and flags a big full fine-tune', () => {
    const d = { ...newDraft('sft', info), base: { kind: 'hub' as const, repo: 'unsloth/Qwen3-4B' }, datasets: ['ds_support01'] };
    const ok = localEstimate(d, info, datasets);
    expect(ok.fits).toBe(true);
    expect(ok.capacity_gb).toBe(32);
    expect(ok.rows).toBe(4200);
    expect(ok.steps).toBe(estimateSteps(d, 4200));
    const big = localEstimate({ ...d, base: { kind: 'hub', repo: 'unsloth/Qwen3-14B' }, adapter: 'full' }, info, datasets);
    expect(big.fits).toBe(false);
    expect(big.warnings.join()).toMatch(/more than the 32 GB card/);
    expect(localEstimate({ ...d, base: { kind: 'hub', repo: 'someone/thing' } }, info).vram_gb).toBeNull();
    expect(paramsFromName('org/Model-7B-Instruct')).toBe(7);
    expect(paramsFromName('unsloth/Qwen3-0.6B')).toBe(0.6);
    expect(pretrainParamsB({ preset: 'base', tokenizer_from: 'x' })).toBeGreaterThan(0.9);
    expect(pretrainParamsB({ preset: 'nano', tokenizer_from: 'x' })).toBeLessThan(0.03);
    expect(estimateSteps({ ...d, hyper: { ...d.hyper, max_steps: 77 } }, 0)).toBe(77);
  });
});

/* ------------------------------------------------------------------ datasets and metrics */

describe('the mapping preview', () => {
  it('guesses columns and shows one row as chat turns', () => {
    expect(guessMapping(['Question', 'Response', 'id'], 'instruction')).toEqual({ instruction: 'Question', output: 'Response' });
    expect(guessMapping(['a', 'b'], 'instruction', { instruction: 'b' })).toEqual({ instruction: 'b' });
    expect(mappingProblems('instruction', { instruction: 'a' }, ['a'])).toEqual(['Pick the column for "Answer".']);
    expect(previewTurns({ q: 'Hi?', a: 'Hello.' }, 'instruction', { instruction: 'q', output: 'a' }, 'Be nice')).toEqual([{ role: 'system', content: 'Be nice' }, { role: 'user', content: 'Hi?' }, { role: 'assistant', content: 'Hello.' }]);
    expect(previewTurns({ c: [{ from: 'human', value: 'x' }, { from: 'gpt', value: 'y' }] }, 'chat', { messages: 'c' }).map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(previewTurns({ p: 'q', c: 'a', l: 'false' }, 'kto', { prompt: 'p', completion: 'c', label: 'l' })[1]).toMatchObject({ tag: 'bad' });
    expect(previewTurns({ prompt: 'p', chosen: 'g', rejected: 'b' }, 'preference', {}).map((t) => t.role)).toEqual(['user', 'chosen', 'rejected']);
    expect(previewTurns({ text: 'abc' }, 'text', {}, 'ignored')).toEqual([{ role: 'text', content: 'abc' }]);
    expect(previewTurns(undefined, 'text', {})).toEqual([]);
  });
});

describe('metric series', () => {
  it('lines up points for the charts and carries the eval loss between tests', () => {
    const pts = points(100);
    const s = metricSeries(pts);
    expect(s.times).toHaveLength(100);
    expect(s.evals.map((e) => e.step)).toEqual([25, 50, 75, 100]);
    expect(Number.isNaN(s.evalLoss[10]!)).toBe(true);
    expect(s.evalLoss[37]!).toBeLessThan(s.evals[0]!.value);
    expect(s.evalLoss[37]!).toBeGreaterThan(s.evals[1]!.value);
    const g = metricSeries(points(10, true));
    expect(Object.keys(g.rewards)).toEqual(['exact', 'format']);
    expect(mergePoints(pts.slice(0, 5), pts.slice(3, 8)).map((p) => p.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const same = [{ t: 1, step: 1 }, { t: 1, step: 2 }];
    expect(metricSeries(same).times).toEqual([1000, 1001]);
  });

  it('filters runs', () => {
    expect(filterRuns(runs, 'active', 'all').map((r) => r.id)).toEqual(['tr_live000001']);
    expect(filterRuns(runs, 'stopped', 'all').map((r) => r.id)).toEqual(['tr_fail000001']);
    expect(filterRuns(runs, 'all', 'sft').map((r) => r.id)).toEqual(['tr_done000001']);
  });
});

/* ------------------------------------------------------------------ screens */

const host = null as unknown as TrainingHost;

describe('every screen draws from mock data', () => {
  const pts = { tr_done000001: points(120), tr_live000001: points(60, true) };

  it('the studio with each tab', () => {
    for (const tab of ['overview', 'datasets', 'new', 'runs'] as const) {
      const out = html(createElement(TrainingStudio, { host, offline: true, initialView: { tab }, initial: { info, datasets, runs, points: pts } }));
      expect(out).toContain('Training studio');
      expect(out).toContain('data-testid="training-studio"');
    }
    const run = html(createElement(TrainingStudio, { host, offline: true, initialView: { tab: 'runs', run: 'tr_done000001' }, initial: { info, datasets, runs, points: pts, logs: ['step 1 loss 2.1'] }, onOpenChat: nothing }));
    expect(run).toContain('Open in chat');
  });

  it('overview: GPU cards, active runs, recipes', () => {
    const out = html(createElement(Overview, { info, runs, datasets, points: pts, onStart: nothing, onOpenRun: nothing, onGo: nothing }));
    expect(out).toContain('tr-gpu-0');
    expect(out).toContain('tr-gpu--training');
    expect(out).toContain('tr-gpu--busy');
    expect(out).toContain('tr-active-tr_live000001');
    for (const m of TRAINING_METHODS) expect(out).toContain(`tr-recipe-${m}`);
  });

  it('datasets: the list, a detail with rows and the mapping preview', () => {
    const out = html(createElement(DatasetsScreen, { host, info, datasets, selected: 'ds_support01', onSelect: nothing, onChanged: nothing, onError: nothing, initialRows: { rows: [{ instruction: 'Where is my order?', output: 'Let me check.' }], total: 4200, offset: 0 } }));
    expect(out).toContain('Support answers');
    expect(out).toContain('How the trainer reads it');
    expect(out).toContain('Where is my order?');
    expect(out).toContain('1–1 of 4,200');
    expect(out).toContain('Have a teacher write it');
  });

  it('the wizard, step by step, for several methods', () => {
    for (const m of ['sft', 'grpo', 'pretrain', 'dpo', 'distill', 'cpt', 'kto'] as const) {
      for (const step of WIZARD_STEPS) {
        for (const mode of ['simple', 'advanced'] as const) {
          // Teacher → student on datasets picked by hand keeps the run estimate (the course path is tested below).
          const draft = { ...newDraft(m, info), datasets: [datasetFor[m]!], mode, exportAtEnd: true, ...(m === 'distill' ? { teach: { ...newTeach('qwen3.6-27b'), source: 'datasets' as const } } : {}) };
          const out = html(createElement(NewRunWizard, { host, info, datasets, runs, draft, setDraft: nothing, step, setStep: nothing, onCreated: nothing, onError: nothing, onGoDatasets: nothing, initialEstimate: { vram_gb: 9.4, fits: true, steps: 1050, minutes: 84, warnings: ['From the server'] } }));
          expect(out).toContain('tr-estimate');
          expect(out).toContain('9.4 GB');
          if (step === 'settings' && mode === 'advanced') {
            expect(out).toContain('tr-effective-batch');
            if (m === 'grpo') expect(out).toContain('tr-rewards');
          }
        }
      }
    }
  });

  it('teacher → student: a Student step, a Teacher step with skills, and the course estimate', () => {
    const draft = { ...newDraft('distill', info), teach: { ...newTeach('qwen3.6-27b'), skills: { coding: 'boost' as const, math: 'on' as const } } };
    const at = (step: (typeof WIZARD_STEPS)[number], d: TrainingDraft = draft) => html(createElement(NewRunWizard, { host, info, datasets, runs, draft: d, setDraft: nothing, step, setStep: nothing, onCreated: nothing, onError: nothing, onGoDatasets: nothing }));
    const student = at('base');
    expect(student).toContain('Who is the student?');
    expect(student).toContain('A brand-new model');
    expect(student).toContain('tr-teach-banner');
    const teacher = at('data');
    expect(teacher).toContain('Teacher &amp; lessons');
    expect(teacher).toContain('aria-label="Teacher"');
    expect(teacher).toContain('Qwen3.6 27B');
    expect(teacher).toContain('tr-skill-coding');
    expect(teacher).toMatch(/tr-skill is-boost[^>]*data-testid="tr-skill-coding"/);
    expect(teacher).toContain('Agentic work &amp; tool use');
    expect(teacher).toContain('tr-course-estimate');
    expect(teacher).toContain('Likely result');
    expect(teacher).not.toContain('Foundation');
    // A brand-new student: size dial on the Student step, foundation rounds on the Teacher step.
    const fresh = { ...draft, adapter: 'full' as const, teach: { ...draft.teach, student: 'new' as const } };
    expect(at('base', fresh)).toContain('aria-label="Model size"');
    const freshTeacher = at('data', fresh);
    expect(freshTeacher).toContain('Foundation rounds');
    expect(freshTeacher).toContain('of what a model this size needs');
    expect(at('review', fresh)).toContain('Start the course');
    expect(draftProblems(fresh, datasets).data).toEqual([]);
    expect(draftProblems({ ...draft, teach: { ...draft.teach, teacher: '', skills: {} } }, datasets).data).toHaveLength(2);
  });

  it('teacher → student: the course request and the size dial', () => {
    const draft = { ...newDraft('distill', info), name: 'Coder', teach: { ...newTeach('qwen3.6-27b'), skills: { coding: 'boost' as const, writing: 'off' as const }, custom: [{ id: 'my_unity', label: 'Unity', brief: 'C# for Unity', focus: 'on' as const }] } };
    const req = draftToCourse(draft, info);
    expect(req).toMatchObject({ name: 'Coder', teacher: 'qwen3.6-27b', skills: [{ id: 'coding', focus: 'boost' }, { id: 'my_unity', label: 'Unity', brief: 'C# for Unity', focus: 'on' }], run: { method: 'distill', base: draft.base } });
    expect(TeachingCourseRequestSchema.safeParse(req).success).toBe(true);
    const fresh = draftToCourse({ ...draft, teach: { ...draft.teach, student: 'new' } }, info);
    expect(fresh.run).toMatchObject({ base: { kind: 'scratch' }, adapter: 'full', pretrain: { preset: 'micro' } });
    expect(TeachingCourseRequestSchema.safeParse(fresh).success).toBe(true);
    for (const target of [0.01, 0.1, 0.5, 1.5]) {
      const got = pretrainParamsB({ ...DEFAULT_PRETRAIN, preset: 'custom', context: 2048, ...shapeForParams(target) });
      expect(got / target).toBeGreaterThan(0.75);
      expect(got / target).toBeLessThan(1.33);
    }
    expect(isCourse({ ...draft, teach: { ...draft.teach, source: 'datasets' } })).toBe(false);
    expect(isCourse(newDraft('sft', info))).toBe(false);
  });

  it('the courses list: scores by round', () => {
    const course = {
      id: 'tc_abcdef123456', name: 'Coder', state: 'training' as const, detail: 'Round 2 of 3: the student is training', error: null, teacher: 'qwen3.6-27b', student: 'unsloth/Qwen3-4B',
      skills: [{ id: 'coding', label: 'Coding', focus: 'boost' as const }, { id: 'math', label: 'Maths', focus: 'on' as const }], rounds_planned: 3,
      rounds: [{ round: 1, phase: 'lessons' as const, lessons: { coding: 400, math: 200 }, dataset_id: 'ds_abcdefgh', run_id: 'tr_done000001', scores: { coding: 5.5, math: 3 } }, { round: 2, phase: 'lessons' as const, lessons: { coding: 260, math: 340 }, dataset_id: 'ds_abcdefgi', run_id: 'tr_live000001', scores: null }],
      baseline: { coding: 3.5, math: 2 }, exam_questions: 8, final_run: 'tr_done000001', created_at: 1, updated_at: 2,
    };
    const out = html(createElement(CoursesPanel, { host, initial: [course], onOpenRun: nothing, onError: nothing, onNew: nothing }));
    expect(out).toContain('Teaching courses');
    expect(out).toContain('Round 2 of 3: the student is training');
    expect(out).toContain('Before');
    expect(out).toContain('5.5');
    expect(out).toContain('Stop');
  });

  it('the reward builder on its own', () => {
    const out = html(createElement(RewardBuilder, { rewards: DEFAULT_OPTIONS.rewards, onChange: nothing }));
    expect(out).toContain('Exact answer');
    expect(out).toContain('think,answer');
  });

  it('run detail: finished SFT, live GRPO, failed DPO', () => {
    for (const r of runs) {
      const out = html(createElement(RunDetail, { host, info, run: r, points: (pts as Record<string, TrainingMetricPoint[]>)[r.id] ?? [], onBack: nothing, onChanged: nothing, onError: nothing, onRunAgain: nothing, onOpenChat: nothing, initialLogs: ['loaded'] }));
      expect(out).toContain(r.name);
      expect(out).toContain('Checkpoints');
      expect(out).toContain('Order is order.');
      if (r.state === 'running') expect(out).toContain('Cancel');
      if (r.state === 'failed') expect(out).toContain('CUDA out of memory');
      if (r.state === 'succeeded') expect(out).toContain('2.3 GiB');
    }
  });

  it('runs list with filters', () => {
    const out = html(createElement(RunsList, { runs, points: pts, onOpen: nothing, onNew: nothing }));
    expect(out).toContain('tr-run-tr_done000001');
    expect(out).toContain('Running 1');
  });
});

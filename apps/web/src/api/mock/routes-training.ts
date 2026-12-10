/**
 * `/v1/training/*` (the Training studio) in the mock server: a small simulated world. Four V100s, three datasets,
 * one finished fine-tune with a falling loss, checkpoints, samples and exports, and one preference run (DPO on top of
 * it) whose metrics advance live. New runs, imports, teacher-written datasets and exports all simulate too. Requests
 * are checked with the contract's own schemas, like the real server.
 */
import {
  BASE_MODELS, DATASET_ID, DatasetImportSchema, DatasetPatchSchema, DatasetSynthesizeSchema, DatasetUploadSchema, METHOD_FORMATS, TRAINING_METHODS, TrainingEstimateSchema,
  TrainingExportRequestSchema, TrainingRunRequestSchema, estimateVramGb,
  AdapterImportSchema, AdapterMixSchema, AdapterUploadSchema, ADAPTER_MIX_INFO, sameBaseModel,
} from '@moonpie/shared';
import type { Dataset, DatasetFormat, TeachingCourse, TrainingCheckpoint, TrainingExport, TrainingInfo, TrainingMetricPoint, TrainingRun, TrainingRunRequest } from '@moonpie/shared';
import { LLM_DEFAULT } from './world';
import { mockState, recordAudit } from './state';
import { err, json, noContent, sse } from './router';
import type { Ctx, Router } from './router';
import { hash01 } from './rng';

/* ------------------------------------------------------------------ helpers */

const nowMs = (): number => Date.now();
const id = (prefix: 'ds' | 'tr'): string => `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
const owner = (): string => mockState.user?.username ?? 'owner';
const issues = (e: { issues: { path: PropertyKey[]; message: string }[] }): string => e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
const tok = (rows: Record<string, unknown>[]): number => Math.round(rows.reduce((n, r) => n + JSON.stringify(r).length, 0) / 4);

/* ------------------------------------------------------------------ datasets */

interface DsSim {
  ds: Dataset;
  /** Row i as stored. */
  row: (i: number) => Record<string, unknown>;
  /** While importing / generating: when it is ready, and how many rows then. */
  readyAt?: number;
  startAt?: number;
  finalRows?: number;
}

const BIKE_Q = ['Where is my order?', 'Can I return a used helmet?', 'My gears skip under load, what do I do?', 'Do you fit tubeless tyres?', 'How long does a service take?', 'Is the warranty transferable?', 'What size frame do I need at 178 cm?', 'Can I pay in instalments?'];
const BIKE_A = [
  'Happy to check! Your order number starts with BK-. Send it over and I will tell you exactly where the parcel is.',
  'Helmets can be returned within 30 days if they are unused. For safety we cannot take back one that has been worn, but I can help you swap the size.',
  'That is usually cable stretch. Turn the barrel adjuster a quarter turn anticlockwise and shift through the gears; if it still skips, book a free 10-minute check.',
  'Yes: tubeless setup is 25 € per wheel including sealant, done while you wait on weekdays.',
  'A standard service takes two working days. Drop it off by 10:00 and it is often ready the next afternoon.',
  'It is, for 2 years from the first purchase. Keep the original receipt and give it to the new owner.',
  'At 178 cm most people ride a medium (54-56 cm). Come in for a free fit and we will check your reach.',
  'Yes, orders over 300 € can be split into 3 interest-free payments at checkout.',
];
const MATHS = [
  ['Natalia sold clips to 48 of her friends in April, and then she sold half as many clips in May. How many clips did Natalia sell altogether in April and May?', '72'],
  ['Weng earns $12 an hour for babysitting. Yesterday, she just did 50 minutes of babysitting. How much did she earn?', '10'],
  ['Betty is saving money for a new wallet which costs $100. Betty has only half of the money she needs. Her parents decided to give her $15 for that purpose, and her grandparents twice as much as her parents. How much more money does Betty need to buy the wallet?', '5'],
  ['James writes a 3-page letter to 2 different friends twice a week. How many pages does he write a year?', '624'],
  ['Albert buys 2 large pizzas and 2 small pizzas. A large pizza has 16 slices and a small pizza has 8 slices. If he eats it all, how many pieces does he eat that day?', '48'],
];
const PREF = [
  ['A customer writes: "This is the third time my bike came back with squeaky brakes."', 'I am really sorry, three visits is not good enough. Bring it in any time today and our head mechanic will fix it while you wait, free of charge.', 'Brakes squeak sometimes. Bring it back.'],
  ['A customer asks: "Why is my refund taking so long?"', 'Sorry for the wait! Refunds take 3-5 working days to reach your bank after we receive the return. Yours arrived on Monday, so it should land by Friday.', 'Refunds take time.'],
  ['A customer says: "Your website keeps crashing at checkout."', 'Thanks for telling us, and sorry for the trouble. I can take the order by phone right now, and I have passed the error to our web team.', 'Try again later.'],
];

function seededDatasets(now: number): DsSim[] {
  const bike: DsSim = {
    ds: {
      id: 'ds_bikesupport01', name: 'Bike shop support', format: 'instruction', source: 'upload', origin: 'support-answers.jsonl', state: 'ready', job_id: null, error: null, rows: 4212, tokens_est: 0,
      columns: ['question', 'answer', 'category'], mapping: { instruction: 'question', output: 'answer' }, preview: [], created_at: now / 1000 - 6 * 86_400, owner: 'owner', bytes: 3_840_512,
    },
    row: (i) => ({ question: BIKE_Q[i % BIKE_Q.length]!, answer: BIKE_A[i % BIKE_A.length]!, category: ['orders', 'returns', 'repairs', 'service'][i % 4]! }),
  };
  const gsm: DsSim = {
    ds: {
      id: 'ds_gsm8kmaths01', name: 'GSM8K maths', format: 'prompt_answer', source: 'huggingface', origin: 'openai/gsm8k · main · train', state: 'ready', job_id: null, error: null, rows: 7473, tokens_est: 0,
      columns: ['question', 'answer'], mapping: { prompt: 'question', answer: 'answer' }, preview: [], created_at: now / 1000 - 3 * 86_400, owner: 'owner', bytes: 4_166_000,
    },
    row: (i) => ({ question: MATHS[i % MATHS.length]![0], answer: MATHS[i % MATHS.length]![1] }),
  };
  const pref: DsSim = {
    ds: {
      id: 'ds_politeprefs1', name: 'Polite vs curt replies', format: 'preference', source: 'synthetic', origin: `${LLM_DEFAULT} (teacher)`, state: 'ready', job_id: null, error: null, rows: 1200, tokens_est: 0,
      columns: ['prompt', 'chosen', 'rejected', 'score'], mapping: { prompt: 'prompt', chosen: 'chosen', rejected: 'rejected' }, preview: [], created_at: now / 1000 - 86_400, owner: 'owner', bytes: 1_020_000,
    },
    row: (i) => ({ prompt: PREF[i % PREF.length]![0], chosen: PREF[i % PREF.length]![1], rejected: PREF[i % PREF.length]![2], score: 7 + (i % 3) }),
  };
  for (const s of [bike, gsm, pref]) finishDataset(s);
  return [bike, gsm, pref];
}

function finishDataset(s: DsSim): void {
  const sample = Array.from({ length: Math.min(50, s.ds.rows) }, (_v, i) => s.row(i));
  s.ds.preview = sample.slice(0, 5);
  s.ds.tokens_est = Math.round((tok(sample) / Math.max(1, sample.length)) * s.ds.rows);
}

/** Rows as the trainer sees them: the format's fields, from the mapped columns. */
function mappedRow(ds: Dataset, raw: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<DatasetFormat, string[]> = {
    chat: ['messages'], instruction: ['instruction', 'input', 'output'], completion: ['prompt', 'completion'], text: ['text'], preference: ['prompt', 'chosen', 'rejected'], kto: ['prompt', 'completion', 'label'],
    prompt_answer: ['prompt', 'answer'],
  };
  const out: Record<string, unknown> = {};
  for (const f of fields[ds.format]) {
    const col = ds.mapping[f] ?? f;
    if (raw[col] !== undefined) out[f] = raw[col];
  }
  return out;
}

/** Parse an uploaded file (JSONL, JSON, CSV or text) into rows, as far as the mock cares. */
function parseUpload(filename: string, base64: string): Record<string, unknown>[] {
  let text = '';
  try {
    text = new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
  } catch {
    return [];
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith('.jsonl')) return text.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return { text: l }; } });
  if (lower.endsWith('.json')) {
    try {
      const v = JSON.parse(text) as unknown;
      return Array.isArray(v) ? (v as Record<string, unknown>[]) : [v as Record<string, unknown>];
    } catch {
      return [];
    }
  }
  if (lower.endsWith('.csv')) {
    const [head, ...lines] = text.split(/\r?\n/).filter((l) => l.trim());
    const cols = (head ?? '').split(',').map((c) => c.trim());
    return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i] ?? `col${i}`, v.trim()])));
  }
  return text.split(/\n\s*\n/).filter((p) => p.trim()).map((p) => ({ text: p.trim() }));
}

function guessFormat(columns: string[]): DatasetFormat {
  const has = (c: string) => columns.includes(c);
  if (has('messages') || has('conversations')) return 'chat';
  if (has('chosen') && has('rejected')) return 'preference';
  if (has('label') && has('completion')) return 'kto';
  if (has('instruction') || (has('question') && (has('answer') || has('output') || has('response')))) return has('answer') && !has('response') && !has('output') ? 'prompt_answer' : 'instruction';
  if (has('prompt') && has('completion')) return 'completion';
  if (has('prompt')) return 'prompt_answer';
  return 'text';
}

/* ------------------------------------------------------------------ runs */

interface RunSim {
  run: TrainingRun;
  /** ms of step 0, and per step. */
  start: number;
  stepMs: number;
  total: number;
  /** Loss curve: l(step) = floor + (start - floor) * exp(-step / tau) + noise. */
  l0: number;
  lInf: number;
  tau: number;
  evalEvery: number;
  saveEvery: number;
  stopped: number | null;
  /** When an export finishes, and what it makes. */
  exportDone: { at: number; exports: TrainingExport[] } | null;
  answers: (prompt: string, frac: number) => string;
}

function paramsOf(req: TrainingRunRequest, runs: Map<string, RunSim>): number {
  if (req.base.kind === 'hub') {
    const repo = req.base.repo;
    return BASE_MODELS.find((b) => b.repo === repo)?.params_b ?? Number(/(\d+(?:\.\d+)?)B/i.exec(repo)?.[1] ?? 4);
  }
  if (req.base.kind === 'run') return runs.get(req.base.run)?.run.total_params ? runs.get(req.base.run)!.run.total_params! / 1e9 : 4;
  return req.pretrain?.preset === 'nano' ? 0.025 : req.pretrain?.preset === 'small' ? 0.35 : req.pretrain?.preset === 'base' ? 1.1 : 0.11;
}

function point(s: RunSim, step: number): TrainingMetricPoint {
  const m = s.run.method;
  const frac = step / s.total;
  const noise = (hash01(step, s.run.id.length * 7919 + s.total) - 0.5) * 0.06 * Math.max(0.3, s.l0 - s.lInf) * (1 - frac * 0.5);
  const loss = Math.max(0.01, s.lInf + (s.l0 - s.lInf) * Math.exp(-step / s.tau) + noise);
  const warm = Math.max(1, Math.round(s.total * 0.03));
  const lr0 = s.run.request.hyper.learning_rate;
  const lr = step < warm ? (lr0 * step) / warm : lr0 * 0.5 * (1 + Math.cos(Math.PI * ((step - warm) / Math.max(1, s.total - warm))));
  const p: TrainingMetricPoint = {
    t: (s.start + step * s.stepMs) / 1000, step, epoch: Math.round((step / s.total) * (s.run.request.hyper.epochs || 1) * 1000) / 1000, loss: Math.round(loss * 10000) / 10000,
    learning_rate: Number(lr.toPrecision(3)), grad_norm: Math.round((0.6 + 1.4 * Math.exp(-step / (s.tau * 0.7)) + hash01(step, 3) * 0.35) * 1000) / 1000,
    tokens_per_s: Math.round(2150 + hash01(step, 11) * 260), gpu_mem_gb: Math.round((11.4 + hash01(step, 5) * 0.6) * 10) / 10,
  };
  if (step % s.evalEvery === 0 || step === s.total) p.eval_loss = Math.round((s.lInf + 0.07 + (s.l0 - s.lInf) * 0.93 * Math.exp(-step / (s.tau * 1.15)) + Math.max(0, frac - 0.85) * 0.12) * 10000) / 10000;
  if (m === 'dpo' || m === 'orpo' || m === 'simpo' || m === 'kto') {
    p.rewards_margin = Math.round((2.4 * (1 - Math.exp(-step / (s.tau * 1.2))) + noise * 2) * 1000) / 1000;
    p.rewards_accuracy = Math.round(Math.min(1, 0.5 + 0.46 * (1 - Math.exp(-step / s.tau)) + noise) * 1000) / 1000;
  }
  if (m === 'grpo') {
    const r = Math.min(2.5, 0.4 + 2 * (1 - Math.exp(-step / s.tau)) + noise * 3);
    p.reward = Math.round(r * 1000) / 1000;
    p.reward_std = 0.4;
    p.kl = Math.round(0.002 * step * 1000) / 1000;
    p.rewards = { exact: Math.round(r * 0.6 * 1000) / 1000, format: Math.round(Math.min(0.5, 0.1 + frac) * 1000) / 1000 };
  }
  return p;
}

function curStep(s: RunSim, now: number): number {
  if (s.stopped != null) return s.stopped;
  return Math.max(0, Math.min(s.total, Math.floor((now - s.start) / s.stepMs)));
}

function view(s: RunSim, now: number): TrainingRun {
  const step = curStep(s, now);
  const queued = now < s.start;
  const done = s.stopped == null && step >= s.total;
  const state: TrainingRun['state'] = s.run.state === 'cancelled' || s.run.state === 'failed' ? s.run.state : queued ? 'queued' : done ? 'succeeded' : 'running';
  const checkpoints: TrainingCheckpoint[] = [];
  for (let c = s.saveEvery; c <= step; c += s.saveEvery) checkpoints.push(checkpoint(s, c));
  if (done && !checkpoints.some((c) => c.step === s.total)) checkpoints.push(checkpoint(s, s.total));
  const evals = checkpoints.map((c) => c.eval_loss).filter((v): v is number => v != null);
  let exports = s.run.exports;
  let exportJob = s.run.export_job;
  if (s.exportDone && now >= s.exportDone.at) {
    exports = [...exports, ...s.exportDone.exports];
    s.run.exports = exports;
    s.exportDone = null;
    exportJob = null;
    s.run.export_job = null;
  }
  return {
    ...s.run, state, step, progress: step / s.total, epoch: point(s, Math.max(1, step)).epoch ?? null, last: step > 0 ? point(s, step) : null, best_eval_loss: evals.length ? Math.min(...evals) : null,
    eta_s: state === 'running' ? Math.round(((s.total - step) * s.stepMs) / 1000) : null, started_at: queued ? null : s.start / 1000, finished_at: state === 'succeeded' ? (s.start + s.total * s.stepMs) / 1000 : s.run.finished_at,
    stage: state === 'running' ? (step < 2 ? 'loading the model' : 'training') : state === 'queued' ? 'waiting for a GPU' : null, checkpoints, exports, export_job: exportJob,
  };
}

function checkpoint(s: RunSim, step: number): TrainingCheckpoint {
  const p = point(s, step - (step % s.evalEvery));
  return {
    step, eval_loss: p.eval_loss ?? null, at: (s.start + step * s.stepMs) / 1000,
    samples: (s.run.request.sample_prompts ?? []).map((prompt) => ({ prompt, output: s.answers(prompt, step / s.total) })),
  };
}

const SUPPORT_STAGES = [
  'Order. Your order is order and will order soon order.',
  'Your order is on the way. Please wait for the order.',
  'I can check your order. Please send your order number.',
  'Happy to check! Send me your order number (it starts with BK-) and I will tell you where the parcel is.',
];
const POLITE_STAGES = ['Brakes squeak. Bring it back.', 'Sorry about the brakes. You can bring the bike back.', 'I am sorry, that is frustrating. Bring it back and we will fix it.', 'I am really sorry, three visits is not good enough. Bring it in today and our head mechanic will fix it while you wait, free of charge.'];
const stageOf = (list: string[], frac: number): string => list[Math.min(list.length - 1, Math.floor(frac * list.length))]!;

function answersFor(method: TrainingRunRequest['method']) {
  return (prompt: string, frac: number): string => {
    if (/order/i.test(prompt)) return stageOf(SUPPORT_STAGES, frac);
    if (/squeak|brake|three/i.test(prompt)) return stageOf(POLITE_STAGES, frac);
    if (method === 'grpo') return frac < 0.5 ? 'The answer is 70.' : '<think>48 in April, half as many in May is 24, together 48 + 24 = 72.</think><answer>72</answer>';
    if (method === 'pretrain') return frac < 0.5 ? 'the the of and a the' : 'The wheel is trued by turning the spoke nipples a quarter turn at a time.';
    return frac < 0.4 ? 'I am not sure.' : `Here is a short, friendly answer in the style of your data${frac > 0.8 ? ', with the next step you can take' : ''}.`;
  };
}

function seededRuns(now: number, info: TrainingInfo): RunSim[] {
  const sftReq = TrainingRunRequestSchema.parse({
    name: 'Bike support bot', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-4B' }, datasets: ['ds_bikesupport01'], gpus: [2],
    hyper: { epochs: 2, scheduler: 'cosine', eval_steps: 50, save_steps: 250, learning_rate: 2e-4 }, lora: { r: 16, alpha: 16 },
    sample_prompts: ['Where is my order?', 'My brakes squeak for the third time, what now?'], system_prompt: 'You are the friendly support assistant of a bike shop.',
    export: { gguf: ['q4_k_m', 'q8_0'], register: true, model_id: 'bike-support-4b', label: 'Bike support (Qwen3 4B)' },
  });
  const sftTotal = 1050;
  const sftStepMs = 3400;
  const sftStart = now - 5 * 3600_000;
  const sft: RunSim = {
    run: {
      id: 'tr_bikesupport4b', name: sftReq.name, method: 'sft', state: 'running', request: sftReq, base_label: 'unsloth/Qwen3-4B', created_at: sftStart / 1000 - 40, started_at: null, finished_at: null, error: null,
      progress: 0, stage: null, step: 0, total_steps: sftTotal, epoch: null, last: null, best_eval_loss: null, eta_s: null, gpus: [2], trainable_params: 33_030_144, total_params: 4_022_468_096,
      checkpoints: [], exports: [], export_job: null, owner: 'owner',
    },
    start: sftStart, stepMs: sftStepMs, total: sftTotal, l0: 2.15, lInf: 0.52, tau: 170, evalEvery: 50, saveEvery: 250, stopped: null, exportDone: null, answers: answersFor('sft'),
  };
  const finishedAt = (sftStart + sftTotal * sftStepMs) / 1000;
  sft.run.exports = [
    { kind: 'adapter', file: 'bike-support-bot/adapter/adapter_model.safetensors', bytes: 132_120_576, at: finishedAt + 60 },
    { kind: 'merged', file: 'bike-support-bot/merged/model.safetensors', bytes: 8_045_000_000, at: finishedAt + 300 },
    { kind: 'gguf', quant: 'q4_k_m', file: 'bike-support-bot/bike-support-bot-Q4_K_M.gguf', bytes: 2_497_281_024, model_id: 'bike-support-4b', at: finishedAt + 520 },
    { kind: 'gguf', quant: 'q8_0', file: 'bike-support-bot/bike-support-bot-Q8_0.gguf', bytes: 4_280_404_992, at: finishedAt + 700 },
  ];

  const dpoReq = TrainingRunRequestSchema.parse({
    name: 'Polite tone (DPO)', method: 'dpo', base: { kind: 'run', run: 'tr_bikesupport4b' }, datasets: ['ds_politeprefs1'], gpus: [3],
    hyper: { epochs: 1, scheduler: 'cosine', eval_steps: 25, save_steps: 100, learning_rate: 5e-6, batch_size: 2, grad_accum: 4 }, options: { beta: 0.1 },
    sample_prompts: ['A customer writes: "This is the third time my bike came back with squeaky brakes."'],
  });
  const dpoTotal = 300;
  const dpoStepMs = 2000;
  const dpo: RunSim = {
    run: {
      id: 'tr_politetone01', name: dpoReq.name, method: 'dpo', state: 'running', request: dpoReq, base_label: 'Bike support bot (run tr_bikesupport4b)', created_at: (now - 260_000) / 1000, started_at: null, finished_at: null,
      error: null, progress: 0, stage: null, step: 0, total_steps: dpoTotal, epoch: null, last: null, best_eval_loss: null, eta_s: null, gpus: [3], trainable_params: 33_030_144, total_params: 4_022_468_096,
      checkpoints: [], exports: [], export_job: null, owner: 'owner',
    },
    // A third of the way through when the mock starts, one step every two seconds after that.
    start: now - 110 * dpoStepMs, stepMs: dpoStepMs, total: dpoTotal, l0: 0.693, lInf: 0.18, tau: 70, evalEvery: 25, saveEvery: 100, stopped: null, exportDone: null, answers: answersFor('dpo'),
  };
  void info;
  return [sft, dpo];
}

/* ------------------------------------------------------------------ the routes */

/** What the Dataset Library mock (routes-dataset-library.ts) shares with this one: the datasets and their helpers. */
export interface TrainingMockStore {
  datasets: Map<string, DsSim>;
  dsView(s: DsSim): Dataset;
  addDataset(ds: Partial<Dataset> & Pick<Dataset, 'name' | 'format' | 'source'>, row: (i: number) => Record<string, unknown>, rows: number, extra?: Partial<DsSim>): DsSim;
  mappedRow(ds: Dataset, raw: Record<string, unknown>): Record<string, unknown>;
  finish(s: DsSim): void;
}
let store: TrainingMockStore | null = null;
/** The training mock's datasets (null until `registerTraining` ran). */
export const trainingMockStore = (): TrainingMockStore | null => store;
export type { DsSim };

export function registerTraining(router: Router): void {
  const now0 = nowMs();
  const info = (): TrainingInfo => {
    const running = [...runs.values()].map((s) => view(s, nowMs())).filter((r) => r.state === 'running');
    return {
      available: true, detail: null,
      gpus: [0, 1, 2, 3].map((index) => {
        const training = running.some((r) => r.gpus.includes(index));
        const busy = index === 0 || training;
        const used = index === 0 ? 27_400 : training ? 12_100 + index * 300 : 410;
        return { index, name: 'Tesla V100-SXM2-32GB', vram_mb: 32_768, free_mb: 32_768 - used, busy, bf16: false };
      }),
      base_models: BASE_MODELS, methods: TRAINING_METHODS,
      teachers: [{ id: LLM_DEFAULT, label: 'Qwen3.8 27B (default)' }, { id: 'gpt-oss-120b', label: 'gpt-oss 120B' }],
      chat_templates: ['chatml', 'qwen-3', 'llama-3.1', 'gemma-3', 'phi-4', 'mistral'],
      versions: { unsloth: '2026.11.2', trl: '0.24.0', transformers: '4.58.1', torch: '2.9.1+cu128', 'llama.cpp': 'b7120' },
      can_register: mockState.user?.role === 'owner',
    };
  };
  const datasets = new Map<string, DsSim>(seededDatasets(now0).map((s) => [s.ds.id, s]));
  const runs = new Map<string, RunSim>();
  for (const s of seededRuns(now0, info())) runs.set(s.run.id, s);
  const empty = (): boolean => mockState.flags.empty;

  const dsView = (s: DsSim): Dataset => {
    const now = nowMs();
    if (s.readyAt != null && s.startAt != null) {
      if (now >= s.readyAt) {
        s.ds.state = 'ready';
        s.ds.rows = s.finalRows ?? s.ds.rows;
        s.ds.job_id = null;
        s.readyAt = undefined;
        finishDataset(s);
      } else if (s.ds.state === 'generating') {
        s.ds.rows = Math.floor(((now - s.startAt) / (s.readyAt - s.startAt)) * (s.finalRows ?? 0));
        s.ds.preview = Array.from({ length: Math.min(5, s.ds.rows) }, (_v, i) => s.row(i));
      }
    }
    return { ...s.ds };
  };
  const dsOf = (ctx: Ctx): DsSim | null => datasets.get(ctx.params['id'] ?? '') ?? null;
  const runOf = (ctx: Ctx): RunSim | null => runs.get(ctx.params['id'] ?? '') ?? null;
  const addDataset = (ds: Partial<Dataset> & Pick<Dataset, 'name' | 'format' | 'source'>, row: (i: number) => Record<string, unknown>, rows: number, extra: Partial<DsSim> = {}): DsSim => {
    const s: DsSim = {
      ds: { id: id('ds'), origin: null, state: 'ready', job_id: null, error: null, rows, tokens_est: 0, columns: Object.keys(row(0)), mapping: {}, preview: [], created_at: nowMs() / 1000, owner: owner(), bytes: rows * 600, ...ds },
      row, ...extra,
    };
    if (s.ds.state === 'ready') finishDataset(s);
    datasets.set(s.ds.id, s);
    return s;
  };

  store = { datasets, dsView, addDataset, mappedRow, finish: finishDataset };

  router.get('/v1/training/info', () => json(info()));
  // Teaching courses: one seeded course mid-way, new ones start "writing the exam".
  const courses: TeachingCourse[] = [{
    id: 'tc_mockcourse000001', name: 'Coder 4B', state: 'training', detail: 'Round 2 of 3: the student is training', error: null, teacher: LLM_DEFAULT, student: 'unsloth/Qwen3-4B',
    skills: [{ id: 'coding', label: 'Coding', focus: 'boost' }, { id: 'agentic', label: 'Agentic work & tool use', focus: 'boost' }, { id: 'debugging', label: 'Debugging & code review', focus: 'on' }, { id: 'math', label: 'Maths', focus: 'on' }],
    rounds_planned: 3,
    rounds: [
      { round: 1, phase: 'lessons', lessons: { coding: 200, agentic: 200, debugging: 100, math: 100 }, dataset_id: 'ds_mocklessons01', run_id: null, scores: { coding: 6.5, agentic: 4.3, debugging: 6.8, math: 7.9 } },
      { round: 2, phase: 'lessons', lessons: { coding: 168, agentic: 236, debugging: 92, math: 54 }, dataset_id: 'ds_mocklessons02', run_id: null, scores: null },
    ],
    baseline: { coding: 4.8, agentic: 2.5, debugging: 5.3, math: 6.9 }, exam_questions: 16, final_run: null, created_at: now0 / 1000 - 7200, updated_at: now0 / 1000,
  }];
  router.get('/v1/training/courses', () => json({ object: 'list', data: empty() ? [] : courses }));
  router.post('/v1/training/courses', (ctx) => {
    const body = (ctx.body ?? {}) as { name?: string; teacher?: string; rounds?: number; skills?: { id: string; focus?: 'on' | 'boost'; label?: string }[] };
    const course: TeachingCourse = {
      id: `tc_mock${Math.random().toString(36).slice(2, 14)}`, name: body.name ?? 'Course', state: 'writing_exam', detail: 'The teacher is writing the exam', error: null, teacher: body.teacher ?? LLM_DEFAULT, student: 'new student',
      skills: (body.skills ?? []).map((s) => ({ id: s.id, label: s.label ?? s.id, focus: s.focus ?? 'on' })), rounds_planned: body.rounds ?? 3, rounds: [], baseline: null, exam_questions: 0, final_run: null, created_at: nowMs() / 1000, updated_at: nowMs() / 1000,
    };
    courses.unshift(course);
    return json(course, 201);
  });

  router.post('/v1/training/estimate', (ctx) => {
    const parsed = TrainingEstimateSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const req = parsed.data;
    const params = paramsOf(req as TrainingRunRequest, runs);
    const vram = estimateVramGb({ params_b: params, adapter: req.method === 'pretrain' ? 'full' : req.adapter, method: req.method, batch_size: req.hyper.batch_size, max_seq_len: req.hyper.max_seq_len, lora_r: req.lora.r, num_generations: req.options.num_generations });
    const rows = (req.datasets ?? []).reduce((n, d) => n + (datasets.get(d)?.ds.rows ?? 0), 0);
    const eff = req.hyper.batch_size * req.hyper.grad_accum * (req.gpus === 'auto' ? 1 : req.gpus.length);
    const steps = req.hyper.max_steps > 0 ? req.hyper.max_steps : rows ? Math.ceil((Math.ceil((rows * (1 - req.hyper.eval_split)) / eff)) * req.hyper.epochs) : null;
    const secPerStep = (0.35 + params * 0.42) * (eff / 8) * (req.hyper.max_seq_len / 2048) * (req.method === 'grpo' ? req.options.num_generations * 1.6 : req.method === 'dpo' ? 1.8 : 1);
    const warnings: string[] = [];
    if (vram > 32) warnings.push(`Needs about ${vram} GB: more than one V100 holds.`);
    if (req.base.kind === 'hub' && BASE_MODELS.find((b) => b.repo === (req.base as { repo: string }).repo)?.moe) warnings.push('Mixture-of-experts models load slowly the first time (about 4 minutes).');
    if (req.hyper.optimizer === 'adamw_torch_fused') warnings.push('The fused optimizer needs bf16; these V100s use fp16, so the trainer falls back to adamw_torch.');
    return json({ vram_gb: vram, fits: vram <= 31, steps, minutes: steps ? Math.max(1, Math.round((steps * secPerStep) / 60)) : null, warnings });
  });

  /* ---- datasets */

  router.get('/v1/training/datasets', () => json({ datasets: empty() ? [] : [...datasets.values()].map(dsView).sort((a, b) => b.created_at - a.created_at) }));
  router.get('/v1/training/datasets/:id', (ctx) => {
    const s = dsOf(ctx);
    return s ? json(dsView(s)) : err(404, 'not_found', 'No such dataset');
  });
  router.get('/v1/training/datasets/:id/rows', (ctx) => {
    const s = dsOf(ctx);
    if (!s) return err(404, 'not_found', 'No such dataset');
    const ds = dsView(s);
    const offset = Math.max(0, Number(ctx.query.get('offset') ?? 0) || 0);
    const limit = Math.max(1, Math.min(200, Number(ctx.query.get('limit') ?? 20) || 20));
    const rows = Array.from({ length: Math.max(0, Math.min(limit, ds.rows - offset)) }, (_v, i) => mappedRow(ds, s.row(offset + i)));
    return json({ rows, total: ds.rows, offset });
  });
  router.post('/v1/training/datasets/upload', (ctx) => {
    const parsed = DatasetUploadSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const b = parsed.data;
    const rows = parseUpload(b.filename, b.data);
    if (!rows.length) return err(422, 'invalid_request', 'No rows found in that file. Use JSONL (one JSON object per line), JSON, CSV or text.');
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const format = b.format ?? guessFormat(columns);
    const s = addDataset({ name: b.name ?? b.filename.replace(/\.[^.]+$/, ''), format, source: 'upload', origin: b.filename, columns, mapping: b.mapping ?? {}, bytes: Math.round((b.data.length * 3) / 4) }, (i) => rows[i % rows.length]!, rows.length);
    recordAudit('training.dataset.upload', s.ds.id, { rows: rows.length });
    return json(dsView(s), 201);
  });
  router.post('/v1/training/datasets/import', (ctx) => {
    const parsed = DatasetImportSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const b = parsed.data;
    const known = /gsm8k/i.test(b.repo) ? 'gsm' : /dpo|pref|orca_dpo|ultrafeedback/i.test(b.repo) ? 'pref' : 'chat';
    const format: DatasetFormat = b.format ?? (known === 'gsm' ? 'prompt_answer' : known === 'pref' ? 'preference' : 'chat');
    const row = (i: number): Record<string, unknown> => known === 'gsm' ? { question: MATHS[i % MATHS.length]![0], answer: MATHS[i % MATHS.length]![1] }
      : known === 'pref' ? { prompt: PREF[i % PREF.length]![0], chosen: PREF[i % PREF.length]![1], rejected: PREF[i % PREF.length]![2] }
      : { conversations: [{ from: 'human', value: BIKE_Q[i % BIKE_Q.length] }, { from: 'gpt', value: BIKE_A[i % BIKE_A.length] }] };
    const rows = Math.min(b.max_rows, known === 'gsm' ? 7473 : 25_000);
    const now = nowMs();
    const s = addDataset({ name: b.name ?? b.repo.split('/')[1]!, format, source: 'huggingface', origin: `${b.repo}${b.subset ? ` · ${b.subset}` : ''} · ${b.split}`, state: 'importing', job_id: `job_imp${now.toString(36)}`, mapping: format === 'chat' ? { messages: 'conversations' } : b.mapping ?? {} }, row, 0, { startAt: now, readyAt: now + 5000, finalRows: rows });
    return json(dsView(s), 202);
  });
  router.post('/v1/training/datasets/synthesize', (ctx) => {
    const parsed = DatasetSynthesizeSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const b = parsed.data;
    const format: DatasetFormat = b.kind === 'preference' ? 'preference' : b.kind === 'prompt_answer' ? 'prompt_answer' : b.kind === 'chat' ? 'chat' : 'instruction';
    const seeds = b.seeds.length ? b.seeds : BIKE_Q;
    const row = (i: number): Record<string, unknown> => {
      const q = seeds[i % seeds.length]!;
      if (format === 'preference') return { prompt: q, chosen: BIKE_A[i % BIKE_A.length], rejected: 'Not sure, ask someone else.', score: 8 };
      if (format === 'prompt_answer') return { prompt: MATHS[i % MATHS.length]![0], answer: MATHS[i % MATHS.length]![1] };
      if (format === 'chat') return { messages: [{ role: 'user', content: q }, { role: 'assistant', content: b.kind === 'chat' ? BIKE_A[i % BIKE_A.length] : '' }] };
      return { instruction: q, output: b.kind === 'reasoning' ? `<think>Work it out step by step.</think>${BIKE_A[i % BIKE_A.length]}` : BIKE_A[i % BIKE_A.length], quality: 8 };
    };
    const now = nowMs();
    const kept = b.min_quality > 0 ? Math.round(b.count * (1 - b.min_quality * 0.03)) : b.count;
    const s = addDataset({ name: b.name, format, source: 'synthetic', origin: `${b.teacher} (teacher)`, state: 'generating', job_id: `job_syn${now.toString(36)}`, mapping: format === 'chat' ? { messages: 'messages' } : {} }, row, 0, { startAt: now, readyAt: now + Math.min(20_000, 4000 + b.count * 8), finalRows: kept });
    s.ds.columns = Object.keys(row(0));
    return json(dsView(s), 202);
  });
  router.post('/v1/training/datasets/mix', (ctx) => {
    const sources = Array.isArray(ctx.body['sources']) ? (ctx.body['sources'] as unknown[]).filter((v): v is string => typeof v === 'string' && DATASET_ID.test(v)) : [];
    const name = typeof ctx.body['name'] === 'string' ? ctx.body['name'].trim() : '';
    if (sources.length < 2 || !name) return err(422, 'invalid_request', 'sources: at least two dataset ids; name: required');
    const list = sources.map((s) => datasets.get(s)).filter((s): s is DsSim => Boolean(s));
    if (list.length !== sources.length) return err(404, 'not_found', 'No such dataset');
    if (new Set(list.map((s) => s.ds.format)).size > 1) return err(422, 'invalid_request', 'Only datasets of the same format can be mixed.');
    const total = list.reduce((n, s) => n + s.ds.rows, 0);
    const s = addDataset({ name, format: list[0]!.ds.format, source: 'mix', origin: list.map((x) => x.ds.name).join(' + '), mapping: list[0]!.ds.mapping }, (i) => list[i % list.length]!.row(Math.floor(i / list.length)), total);
    s.ds.columns = list[0]!.ds.columns;
    return json(dsView(s), 201);
  });
  router.patch('/v1/training/datasets/:id', (ctx) => {
    const s = dsOf(ctx);
    if (!s) return err(404, 'not_found', 'No such dataset');
    const parsed = DatasetPatchSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    Object.assign(s.ds, parsed.data);
    return json(dsView(s));
  });
  router.delete('/v1/training/datasets/:id', (ctx) => {
    const s = dsOf(ctx);
    if (!s) return err(404, 'not_found', 'No such dataset');
    datasets.delete(s.ds.id);
    return noContent();
  });

  /* ---- runs */

  const startRun = (req: TrainingRunRequest, resumeFrom?: RunSim): RunSim => {
    const now = nowMs();
    const params = paramsOf(req, runs);
    const rows = req.datasets.reduce((n, d) => n + (datasets.get(d)?.ds.rows ?? 1000), 0);
    const eff = req.hyper.batch_size * req.hyper.grad_accum;
    const total = Math.max(20, Math.min(2000, req.hyper.max_steps > 0 ? req.hyper.max_steps : Math.ceil((rows * (1 - req.hyper.eval_split)) / eff) * req.hyper.epochs));
    const busy = new Set([...runs.values()].map((s) => view(s, now)).filter((r) => r.state === 'running').flatMap((r) => r.gpus));
    const gpu = req.gpus === 'auto' ? ([1, 2, 3].find((g) => !busy.has(g)) ?? 1) : req.gpus[0]!;
    const method = req.method;
    const base = req.base.kind === 'hub' ? req.base.repo : req.base.kind === 'run' ? `${runs.get(req.base.run)?.run.name ?? 'run'} (run ${req.base.run})` : `new ${req.pretrain?.preset ?? 'micro'} model`;
    const s: RunSim = {
      run: {
        id: id('tr'), name: req.name, method, state: 'running', request: req, base_label: base, created_at: now / 1000, started_at: null, finished_at: null, error: null, progress: 0, stage: null, step: 0, total_steps: total,
        epoch: null, last: null, best_eval_loss: null, eta_s: null, gpus: req.gpus === 'auto' ? [gpu] : req.gpus, trainable_params: req.adapter === 'full' ? Math.round(params * 1e9) : Math.round(params * 1e9 * req.lora.r * 0.0005),
        total_params: Math.round(params * 1e9), checkpoints: [], exports: [], export_job: null, owner: owner(),
      },
      start: now + 4000, stepMs: Math.max(250, Math.min(1500, 9000 / total * 60)), total, l0: method === 'dpo' || method === 'orpo' || method === 'simpo' || method === 'kto' ? 0.693 : method === 'pretrain' ? 10.4 : method === 'grpo' ? 0.05 : 2.2,
      lInf: method === 'pretrain' ? 3.1 : method === 'grpo' ? 0.01 : method === 'dpo' ? 0.2 : 0.6, tau: total / 4, evalEvery: req.hyper.eval_steps || Math.max(5, Math.round(total / 10)), saveEvery: req.hyper.save_steps || Math.max(10, Math.round(total / 4)),
      stopped: null, exportDone: null, answers: answersFor(method),
    };
    if (resumeFrom) s.start = now + 3000 - curStep(resumeFrom, now) * s.stepMs;
    if (req.export) s.exportDone = { at: s.start + total * s.stepMs + 6000, exports: exportFiles(s, req.export) };
    runs.set(s.run.id, s);
    recordAudit('training.run.create', s.run.id, { method, base });
    return s;
  };

  const exportFiles = (s: RunSim, e: NonNullable<TrainingRunRequest['export']>): TrainingExport[] => {
    const params = (s.run.total_params ?? 4e9) / 1e9;
    const at = nowMs() / 1000;
    const stem = s.run.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const bits: Record<string, number> = { q4_k_m: 4.85, q5_k_m: 5.7, q6_k: 6.6, q8_0: 8.5, f16: 16, iq4_xs: 4.3, q3_k_m: 3.9 };
    const out: TrainingExport[] = [];
    if (e.adapter && s.run.request.adapter !== 'full') out.push({ kind: 'adapter', file: `${stem}/adapter/adapter_model.safetensors`, bytes: Math.round(params * 1e9 * s.run.request.lora.r * 0.002), at });
    if (e.merged || e.gguf.length) out.push({ kind: 'merged', file: `${stem}/merged/model.safetensors`, bytes: Math.round(params * 2e9), at });
    e.gguf.forEach((q, i) => out.push({ kind: 'gguf', quant: q, file: `${stem}/${stem}-${q.toUpperCase()}.gguf`, bytes: Math.round((params * 1e9 * bits[q]!) / 8), at, ...(i === 0 && e.register && e.model_id ? { model_id: e.model_id } : {}) }));
    if (e.adapter_gguf && s.run.request.adapter !== 'full') {
      const t = e.adapter_gguf_type ?? 'f16';
      const target = e.register_adapter;
      out.push({ kind: 'adapter_gguf', quant: t, file: `lora-${t}.gguf`, bytes: Math.round(params * 1e9 * s.run.request.lora.r * (t === 'q8_0' ? 0.0005 : 0.001)), at, ...(target ? { model_id: target.model_id ?? `${target.base_model}-${stem}`.slice(0, 64) } : {}) });
    }
    return out;
  };

  /* ---- outside adapters and mixing: run-like records that finish at once */

  const adapterRecord = (name: string, origin: 'import' | 'mix', base: string, r: number, source: string): RunSim => {
    const req = TrainingRunRequestSchema.parse({ name, method: 'sft', base: { kind: 'hub', repo: base }, adapter: 'qlora', datasets: ['ds_adapter00'], lora: { r, alpha: r } });
    const s = startRun({ ...req, datasets: [], hyper: { ...req.hyper, max_steps: 20 } });
    s.start = nowMs() - s.total * s.stepMs - 1000;
    s.run.base_label = base;
    s.run.origin = origin;
    s.run.trainable_params = null;
    s.run.adapter_info = { base_model: base, peft_type: 'LORA', r, alpha: r, target_modules: ['k_proj', 'o_proj', 'q_proj', 'v_proj'], bytes: r * 2_500_000, source };
    return s;
  };

  router.get('/v1/training/runs', () => json({ runs: empty() ? [] : [...runs.values()].map((s) => view(s, nowMs())).sort((a, b) => b.created_at - a.created_at) }));
  router.get('/v1/training/runs/:id', (ctx) => {
    const s = runOf(ctx);
    return s ? json(view(s, nowMs())) : err(404, 'not_found', 'No such run');
  });
  router.post('/v1/training/runs', (ctx) => {
    const parsed = TrainingRunRequestSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const req = parsed.data;
    for (const d of req.datasets) {
      const ds = datasets.get(d);
      if (!ds) return err(404, 'not_found', `No such dataset: ${d}`);
      if (!METHOD_FORMATS[req.method].includes(ds.ds.format)) return err(422, 'invalid_request', `datasets: "${ds.ds.name}" is ${ds.ds.format}; ${req.method} trains on ${METHOD_FORMATS[req.method].join(', ')}`, undefined, 'datasets');
    }
    if (req.method === 'pretrain' && req.base.kind !== 'scratch') return err(422, 'invalid_request', 'base: pretrain starts from scratch', undefined, 'base');
    if (req.method !== 'pretrain' && req.base.kind === 'scratch') return err(422, 'invalid_request', 'base: only pretrain starts from scratch', undefined, 'base');
    if (req.base.kind === 'run' && !runs.has(req.base.run)) return err(404, 'not_found', 'No such run to start from');
    if (req.export?.register && mockState.user?.role !== 'owner') return err(403, 'scope_denied', 'adding models to the library needs an admin');
    return json(view(startRun(req), nowMs()), 201);
  });
  router.post('/v1/training/runs/:id/cancel', (ctx) => {
    const s = runOf(ctx);
    if (!s) return err(404, 'not_found', 'No such run');
    const v = view(s, nowMs());
    if (v.state !== 'running' && v.state !== 'queued') return err(409, 'conflict', `The run is ${v.state}.`);
    s.stopped = v.step;
    s.run.state = 'cancelled';
    s.run.finished_at = nowMs() / 1000;
    s.exportDone = null;
    return json(view(s, nowMs()));
  });
  router.post('/v1/training/runs/:id/resume', (ctx) => {
    const s = runOf(ctx);
    if (!s) return err(404, 'not_found', 'No such run');
    const v = view(s, nowMs());
    if (v.state === 'running' || v.state === 'queued') return err(409, 'conflict', 'The run is still going.');
    if (!v.checkpoints.length) return err(409, 'conflict', 'The run saved no checkpoint to resume from.');
    const patch = ctx.body as { name?: string; hyper?: Record<string, unknown> };
    const req = TrainingRunRequestSchema.parse({ ...s.run.request, name: patch.name ?? `${s.run.name} (resumed)`.slice(0, 120), hyper: { ...s.run.request.hyper, ...(patch.hyper ?? {}) }, resume_from: s.run.id });
    return json(view(startRun(req, s), nowMs()), 201);
  });
  router.post('/v1/training/runs/:id/sample', async (ctx) => {
    const s = runOf(ctx);
    if (!s) return err(404, 'not_found', 'No such run');
    const prompts = Array.isArray(ctx.body['prompts']) ? (ctx.body['prompts'] as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim() !== '').slice(0, 8) : [];
    if (!prompts.length) return err(422, 'invalid_request', 'prompts: at least one');
    const v = view(s, nowMs());
    const cp = typeof ctx.body['checkpoint'] === 'number' ? (ctx.body['checkpoint'] as number) : (v.checkpoints.at(-1)?.step ?? v.step);
    await new Promise((r) => setTimeout(r, 900));
    const compare = ctx.body['compare_base'] === true;
    return json({
      checkpoint: cp,
      samples: prompts.map((prompt) => ({ prompt, output: s.answers(prompt, Math.min(1, cp / s.total)), ...(compare ? { base: s.answers(prompt, 0.1) === s.answers(prompt, 1) ? 'I am a language model. How can I help?' : s.answers(prompt, 0.26) } : {}) })),
    });
  });
  router.post('/v1/training/adapters/import', (ctx) => {
    const parsed = AdapterImportSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const b = parsed.data;
    const s = adapterRecord(b.name ?? b.repo.split('/')[1]!, 'import', b.base ?? 'unsloth/Qwen3-0.6B', 16, `${b.repo}${b.revision ? `@${b.revision}` : ''}`);
    return json(view(s, nowMs()), 202);
  });
  router.post('/v1/training/adapters/upload', (ctx) => {
    const parsed = AdapterUploadSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    if (parsed.data.files.some((f) => /\.(bin|pt|pkl)$/i.test(f.filename))) return err(422, 'invalid_request', 'Pickled weights are refused: only adapter_model.safetensors');
    const s = adapterRecord(parsed.data.name ?? 'Uploaded adapter', 'import', parsed.data.base ?? 'unsloth/Qwen3-0.6B', 16, parsed.data.files.map((f) => f.filename).join(', '));
    return json(view(s, nowMs()), 202);
  });
  router.post('/v1/training/adapters/mix', (ctx) => {
    const parsed = AdapterMixSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    const b = parsed.data;
    const list = b.sources.map((x) => runs.get(x.run));
    if (list.some((x) => !x)) return err(404, 'not_found', 'No such run');
    const infos = list.map((x) => view(x!, nowMs()).adapter_info ?? { base_model: x!.run.request.base.kind === 'hub' ? x!.run.request.base.repo : 'unsloth/Qwen3-0.6B', r: x!.run.request.lora.r });
    if (infos.some((i) => !sameBaseModel(i.base_model, infos[0]!.base_model))) return err(422, 'invalid_request', 'The adapters were trained on different bases');
    if (ADAPTER_MIX_INFO[b.combination].same_rank && new Set(infos.map((i) => i.r)).size > 1) return err(422, 'invalid_request', `${ADAPTER_MIX_INFO[b.combination].label} needs the same rank`);
    const s = adapterRecord(b.name, 'mix', infos[0]!.base_model, b.combination === 'cat' ? infos.reduce((n, i) => n + (i.r ?? 0), 0) : (infos[0]!.r ?? 16), `${ADAPTER_MIX_INFO[b.combination].label} of ${list.map((x) => x!.run.name).join(', ')}`);
    return json(view(s, nowMs()), 202);
  });
  router.post('/v1/training/runs/:id/export', (ctx) => {
    const s = runOf(ctx);
    if (!s) return err(404, 'not_found', 'No such run');
    const parsed = TrainingExportRequestSchema.safeParse(ctx.body);
    if (!parsed.success) return err(422, 'invalid_request', issues(parsed.error));
    if (parsed.data.register && mockState.user?.role !== 'owner') return err(403, 'scope_denied', 'adding models to the library needs an admin');
    if (s.run.export_job) return err(409, 'conflict', 'An export of this run is already running.');
    const v = view(s, nowMs());
    if (!v.checkpoints.length) return err(409, 'conflict', 'Nothing to export yet.');
    s.run.export_job = `job_exp${nowMs().toString(36)}`;
    s.exportDone = { at: nowMs() + 8000, exports: exportFiles(s, parsed.data) };
    return json(view(s, nowMs()), 202);
  });
  router.get('/v1/training/runs/:id/metrics', (ctx) => {
    const s = runOf(ctx);
    if (!s) return err(404, 'not_found', 'No such run');
    const after = Number(ctx.query.get('after') ?? 0) || 0;
    const pointsTo = (to: number): TrainingMetricPoint[] => Array.from({ length: Math.max(0, to - after) }, (_v, i) => point(s, after + i + 1));
    if (!(ctx.headers.get('accept') ?? '').includes('text/event-stream')) return json({ points: pointsTo(curStep(s, nowMs())) });
    return sse(ctx, async (sink) => {
      let sent = after;
      while (!sink.closed) {
        const step = curStep(s, nowMs());
        for (let k = sent + 1; k <= step; k++) sink.send(point(s, k), 'metric');
        sent = Math.max(sent, step);
        const v = view(s, nowMs());
        if (v.state !== 'running' && v.state !== 'queued') {
          sink.send({ state: v.state }, 'end');
          sink.close();
          return;
        }
        sink.comment('keep-alive');
        await sink.sleep(Math.min(2000, s.stepMs));
      }
    });
  });
  router.get('/v1/training/runs/:id/logs', (ctx) => {
    const s = runOf(ctx);
    if (!s) return err(404, 'not_found', 'No such run');
    const v = view(s, nowMs());
    const lines = [
      '==((====))==  Unsloth 2026.11.2: Fast Qwen3 patching. Transformers: 4.58.1.',
      '   \\\\   /|    Tesla V100-SXM2-32GB. Num GPUs = 1. Max memory: 31.739 GB. Platform: Linux.',
      'O^O/ \\_/ \\    Torch: 2.9.1+cu128. CUDA: 7.0. Bfloat16 = FALSE. FA [Xformers = 0.0.33].',
      `\\        /    Loading ${v.base_label} in ${s.run.request.adapter === 'qlora' ? '4-bit' : '16-bit'}…`,
      ` "-____-"     Trainable parameters = ${(v.trainable_params ?? 0).toLocaleString('en-US')} of ${(v.total_params ?? 0).toLocaleString('en-US')} (${(((v.trainable_params ?? 0) / Math.max(1, v.total_params ?? 1)) * 100).toFixed(2)}% trained)`,
      `[train] ${s.run.method.toUpperCase()} · ${v.total_steps} steps · batch ${s.run.request.hyper.batch_size} x ${s.run.request.hyper.grad_accum} · lr ${s.run.request.hyper.learning_rate}`,
    ];
    for (let k = 10; k <= v.step; k += 10) {
      const p = point(s, k);
      lines.push(`{'loss': ${p.loss}, 'grad_norm': ${p.grad_norm}, 'learning_rate': ${p.learning_rate}, 'epoch': ${p.epoch}}  step ${k}/${v.total_steps}`);
      if (p.eval_loss != null) lines.push(`{'eval_loss': ${p.eval_loss}, 'eval_runtime': 14.2, 'epoch': ${p.epoch}}`);
      if (k % s.saveEvery === 0) lines.push(`[save] checkpoint-${k} written (${s.run.request.sample_prompts.length} samples)`);
    }
    if (v.state === 'succeeded') lines.push(`[train] done in ${Math.round((s.total * s.stepMs) / 60000)} min. Best eval loss ${v.best_eval_loss}.`);
    if (v.state === 'cancelled') lines.push('[train] cancelled by the user; the last checkpoint is kept.');
    return json({ lines: lines.slice(-400) });
  });
}


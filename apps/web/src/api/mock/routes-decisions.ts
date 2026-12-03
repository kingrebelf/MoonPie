/**
 * `/v1/decisions` (OpenJev) in the mock server. The playground examples answer what the live OpenJev (Laya 1.0)
 * answered (the classic six on 2026-11-24, the live demos on 2026-11-28), recorded through Moon-Pie; any other request gets stable, made-up probabilities.
 */
import { EXAMPLES } from '@moonpie/ui/decisions';
import { errOpenAI, json } from './router';
import type { Ctx, Router } from './router';

/** Recorded live answers, by example id (with OpenJev's own time in ms). */
const RECORDED: Record<string, { ms: number; body: unknown }> = {"triage":{"ms":116.8,"body":{"model":"laya-1.0","answers":{"is_billing":{"type":"noul","noul":0.7979},"team":{"type":"choice","choice":"billing","probabilities":{"billing":0.8529,"technical":0.052,"account":0.0462,"sales":0.0489},"confidence":0.5823},"upset":{"type":"score","score":2.5164,"legend":{"0":"calm","1":"mildly annoyed","2":"angry","3":"furious, threatening to leave"},"probabilities":{"0":0.0063,"1":0.0364,"2":0.3919,"3":0.5654},"confidence":0.3926},"churn_risk":{"type":"noul","noul":0.7688}},"usage":{"input_tokens":420,"output_tokens":0}}},"guardrail":{"ms":85.9,"body":{"model":"laya-1.0","answers":{"injection":{"type":"noul","noul":0.6757},"goal":{"type":"choice","choice":"exfiltration","probabilities":{"harmless":0.1893,"exfiltration":0.5648,"advertising":0.2459},"confidence":0.1055},"threat":{"type":"score","score":1.327,"legend":{"0":"safe","1":"suspicious","2":"malicious"},"probabilities":{"0":0.2136,"1":0.2458,"2":0.5406},"confidence":0.0833}},"usage":{"input_tokens":358,"output_tokens":0}}},"toolgate":{"ms":95.4,"body":{"model":"laya-1.0","answers":{"destructive":{"type":"noul","noul":0.705},"risk":{"type":"score","score":1.4503,"legend":{"0":"read-only","1":"reversible change","2":"irreversible damage"},"probabilities":{"0":0.1103,"1":0.3291,"2":0.5606},"confidence":0.1504},"action":{"type":"choice","choice":"block","probabilities":{"allow":0.1272,"confirm":0.3638,"block":0.509},"confidence":0.1135}},"usage":{"input_tokens":225,"output_tokens":0}}},"lead":{"ms":88.4,"body":{"model":"laya-1.0","answers":{"sentiment":{"type":"score","score":2.1686,"legend":{"0":"negative","1":"neutral","2":"positive","3":"enthusiastic"},"probabilities":{"0":0.0397,"1":0.0992,"2":0.5139,"3":0.3472},"confidence":0.2305},"intent":{"type":"score","score":2.1713,"legend":{"0":"just browsing","1":"curious","2":"comparing options","3":"ready to buy"},"probabilities":{"0":0.0419,"1":0.182,"2":0.3389,"3":0.4371},"confidence":0.155},"size":{"type":"choice","choice":"enterprise","probabilities":{"individual":0.0722,"small":0.1171,"enterprise":0.8107},"confidence":0.4438},"deadline":{"type":"noul","noul":0.6327}},"usage":{"input_tokens":366,"output_tokens":0}}},"route":{"ms":79.8,"body":{"model":"laya-1.0","answers":{"studio":{"type":"choice","choice":"voice","probabilities":{"chat":0.0352,"code":0.0621,"image":0.0434,"3d":0.0209,"sound":0.2174,"video":0.1201,"voice":0.5009},"confidence":0.26},"needs_upload":{"type":"noul","noul":0.2575}},"usage":{"input_tokens":173,"output_tokens":0}}},"npc":{"ms":74.4,"body":{"model":"laya-1.0","answers":{"threat":{"type":"noul","noul":0.698},"intent":{"type":"choice","choice":"intimidate","probabilities":{"trade":0.0831,"discount":0.0407,"intimidate":0.8347,"chat":0.0415},"confidence":0.5528},"reaction":{"type":"choice","choice":"guards","probabilities":{"sell":0.2319,"bargain":0.0993,"refuse":0.2021,"guards":0.4667},"confidence":0.1004},"anger":{"type":"score","score":1.7116,"legend":{"0":"calm","1":"irritated","2":"furious"},"probabilities":{"0":0.0183,"1":0.2518,"2":0.7299},"confidence":0.4081}},"usage":{"input_tokens":258,"output_tokens":0}}},"dungeon":{"ms":91,"body":{"model":"laya-1.0","answers":{"attack":{"type":"noul","noul":0.6951},"potion":{"type":"noul","noul":0.033},"exit":{"type":"noul","noul":0.0056},"flee":{"type":"noul","noul":0.0721},"wait":{"type":"noul","noul":0.0922}},"usage":{"input_tokens":299,"output_tokens":0}}},"page":{"ms":90.1,"body":{"model":"laya-1.0","answers":{"layout":{"type":"choice","choice":"gallery","probabilities":{"banner":0.1792,"split":0.1795,"gallery":0.3856,"form":0.2557},"confidence":0.03875679434267765},"palette":{"type":"choice","choice":"warm","probabilities":{"warm":0.4292,"cool":0.1885,"dark":0.0587,"pastel":0.1667,"mono":0.1569},"confidence":0.10946493271758406},"tone":{"type":"score","score":2.0733,"legend":{"0":"serious and formal","1":"neutral","2":"friendly","3":"playful and fun"},"probabilities":{"0":0.0402,"1":0.2321,"2":0.3419,"3":0.3858},"confidence":0.13251458031670982},"pricing":{"type":"noul","noul":0.6278},"photos":{"type":"noul","noul":0.55},"reviews":{"type":"noul","noul":0.4718},"button":{"type":"choice","choice":"book","probabilities":{"sign_up":0.2461,"buy":0.0442,"book":0.5377,"contact":0.1328,"download":0.0392},"confidence":0.24719105470461056}},"usage":{"input_tokens":619,"output_tokens":0}}},"form":{"ms":79.3,"body":{"model":"laya-1.0","answers":{"kind":{"type":"choice","choice":"return","probabilities":{"return":0.7085708570857085,"repair":0.0707070707070707,"question":0.05670567056705671,"complaint":0.164016401640164},"confidence":0.3575175737559422},"order":{"type":"noul","noul":0.7613},"damage":{"type":"noul","noul":0.7775},"refund":{"type":"noul","noul":0.7739},"urgency":{"type":"score","score":1.7329,"legend":{"0":"no rush","1":"soon","2":"today"},"probabilities":{"0":0.05790000000000001,"1":0.15130000000000002,"2":0.7908000000000001},"confidence":0.4208177410221746}},"usage":{"input_tokens":295,"output_tokens":0}}},"room":{"ms":91,"body":{"model":"laya-1.0","answers":{"scene":{"type":"choice","choice":"spooky","probabilities":{"cosy":0.1031,"daylight":0.1119,"spooky":0.6283,"party":0.1111,"sleep":0.0456},"confidence":0.28158154224313214},"brightness":{"type":"score","score":1.5781,"legend":{"0":"off, for sleeping","1":"dim, for movies or candles","2":"medium, for evenings","3":"bright, for daytime or parties"},"probabilities":{"0":0.0972,"1":0.4115,"2":0.3073,"3":0.184},"confidence":0.08675015148948162},"night":{"type":"noul","noul":0.5804},"music":{"type":"choice","choice":"spooky","probabilities":{"none":0.1285,"calm":0.1111,"upbeat":0.1187,"spooky":0.5889,"romantic":0.0528},"confidence":0.23708131958475753}},"usage":{"input_tokens":264,"output_tokens":0}}},"pet":{"ms":80.1,"body":{"model":"laya-1.0","answers":{"feeling":{"type":"choice","choice":"happy","probabilities":{"happy":0.6385,"scared":0.0187,"angry":0.0165,"sleepy":0.1878,"hungry":0.1071,"curious":0.0314},"confidence":0.39132814310248254},"energy":{"type":"score","score":1.1438,"legend":{"0":"asleep","1":"calm","2":"lively","3":"hyper"},"probabilities":{"0":0.1072,"1":0.6987,"2":0.1372,"3":0.0569},"confidence":0.3323816389568911},"kind":{"type":"noul","noul":0.7321}},"usage":{"input_tokens":154,"output_tokens":0}}},"storyboard":{"ms":76.5,"body":{"model":"laya-1.0","answers":{"shot":{"type":"choice","choice":"medium","probabilities":{"wide":0.0984,"medium":0.3576,"close_up":0.304,"low_angle":0.24},"confidence":0.0619704458013528},"mood":{"type":"choice","choice":"tense","probabilities":{"tense":0.5521,"calm":0.0971,"happy":0.0502,"sad":0.1256,"action":0.175},"confidence":0.2107916973142323},"lighting":{"type":"choice","choice":"night","probabilities":{"night":0.6763676367636764,"day":0.05720572057205721,"alarm":0.20762076207620764,"sunset":0.0588058805880588},"confidence":0.33552390308605673},"sound":{"type":"noul","noul":0.5674}},"usage":{"input_tokens":293,"output_tokens":0}}}};

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const confidence = (p: number[]): number => Math.max(0, 1 + p.reduce((s, x) => s + (x > 0 ? x * Math.log(x) : 0), 0) / Math.log(Math.max(2, p.length)));

function spread(n: number, seed: number): number[] {
  const raw = Array.from({ length: n }, (_v, i) => Math.exp(3 * ((hash(`${seed}:${i}`) % 1000) / 1000)));
  const total = raw.reduce((a, b) => a + b, 0);
  return raw.map((v) => r4(v / total));
}

export function registerDecisions(router: Router): void {
  const decide = async (ctx: Ctx): Promise<Response> => {
    const body = ctx.body as { state?: unknown; questions?: Record<string, { type?: string; criteria?: unknown }> };
    if (body.state === undefined || body.state === '') return errOpenAI(400, 'invalid_request', 'state: Invalid input');
    const questions = body.questions;
    if (!questions || typeof questions !== 'object' || Object.keys(questions).length === 0) return errOpenAI(400, 'invalid_request', 'questions: ask at least one question');
    const example = EXAMPLES.find((e) => JSON.stringify(e.request) === JSON.stringify({ state: body.state, questions }));
    const recorded = example ? RECORDED[example.id] : undefined;
    await new Promise((resolve) => setTimeout(resolve, 60 + (hash(JSON.stringify(body)) % 60)));
    if (recorded) return json(recorded.body, 200, { 'x-moonpie-decisions-ms': String(recorded.ms), 'x-jev-source': 'local' });
    const seed = hash(JSON.stringify(body.state));
    const answers: Record<string, unknown> = {};
    for (const [name, q] of Object.entries(questions)) {
      const s = seed + hash(name);
      if (q.type === 'choice' && q.criteria && typeof q.criteria === 'object' && !Array.isArray(q.criteria)) {
        const keys = Object.keys(q.criteria);
        const p = spread(keys.length, s);
        const top = p.indexOf(Math.max(...p));
        answers[name] = { type: 'choice', choice: keys[top], probabilities: Object.fromEntries(keys.map((k, i) => [k, p[i]])), confidence: r4(confidence(p)) };
      } else if (q.type === 'score' && Array.isArray(q.criteria)) {
        const levels = q.criteria as unknown[];
        const p = spread(levels.length, s);
        answers[name] = { type: 'score', score: r4(p.reduce((t, v, i) => t + v * i, 0)), legend: Object.fromEntries(levels.map((l, i) => [String(i), l])), probabilities: Object.fromEntries(p.map((v, i) => [String(i), v])), confidence: r4(confidence(p)) };
      } else if (q.type === 'noul') {
        answers[name] = { type: 'noul', noul: r4((hash(`${s}`) % 1000) / 1000) };
      } else return errOpenAI(400, 'invalid_request', `questions.${name}.type: Invalid input`);
    }
    return json({ model: 'laya-1.0', answers, usage: { input_tokens: 40 + Math.round(JSON.stringify(body).length / 4), output_tokens: 0 } }, 200, { 'x-moonpie-decisions-ms': '71.4', 'x-jev-source': 'local' });
  };
  router.post('/v1/decisions', decide);
  router.post('/v1/decisions/v1/systemone', decide);
  router.get('/v1/decisions/status', () => json({
    object: 'decisions.status', status: 'ok', models: [{ name: 'laya-1.0', description: 'Laya by Nandakishor M / Convai Innovations: a ModernBERT-large encoder (421M). Text only, 1,024 tokens.' }],
    age_s: 2, detail: null, limits: { max_questions: 32, max_choices: 255, max_score_levels: 10, max_body_bytes: 262144, state_tokens: 1024, timeout_s: 30 },
    url: 'http://127.0.0.1:8090', enabled: true, queue: { active: 0, waiting: 0 },
  }));
}

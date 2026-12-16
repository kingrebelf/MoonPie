import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ExpressionTag, Sentences, historyFor, speakable, tlv } from '../../src/generators/avatar.js';
import * as S from '../../src/generators/avatar-settings.js';
import { defaultWorkersDir } from '../../src/pool/registry.js';
import { readWorkerPathsOverlay, resolveWorkerPaths } from '../../src/pool/worker-paths.js';

/**
 * Parity of the avatar's ported logic with the legacy source, checked against the legacy code itself when it is on
 * this machine: `avatar_settings.py` is imported as is (it is pure data and functions), and the pure helpers of
 * `avatar_api.py` (regexes, `speakable`, `Sentences`, `history_for`, `tlv`) are lifted out of its syntax tree, so the
 * FastAPI app is never started. Without the legacy tree these tests are skipped and the fixed expectations in
 * avatar.test.ts stand alone.
 */

// The legacy tree lives under the runtime root of an existing install (MOONPIE_RUNTIME, or workers/paths.local.json).
const LEGACY = `${resolveWorkerPaths({ home: '', env: process.env, overlay: readWorkerPathsOverlay(defaultWorkersDir()) }).MOONPIE_RUNTIME}/avatar`;
const haveLegacy = existsSync(`${LEGACY}/avatar_settings.py`) && existsSync(`${LEGACY}/avatar_api.py`);

function python(script: string, input: unknown): any { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out = execFileSync('python3', ['-I', '-c', script], { input: JSON.stringify(input), maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
  return JSON.parse(out);
}

const SETTINGS_PY = `
import json, sys, importlib.util
spec = importlib.util.spec_from_file_location("avatar_settings", "${LEGACY}/avatar_settings.py")
S = importlib.util.module_from_spec(spec); spec.loader.exec_module(S)
cases = json.load(sys.stdin)
out = {"schema": S.SCHEMA, "defaults": S.DEFAULTS, "presets": S.PRESETS, "look_words": list(S.LOOK_WORDS), "cases": []}
for case in cases:
    s = S.clean(case["settings"])
    prompt, budget = S.build_prompt(s)
    base = {}
    tones = [S.describe_tone(t, text, base) for t, text in case.get("tones", [])]
    out["cases"].append({"clean": s, "prompt": prompt, "budget": budget, "observe": S.observe_prompt(s),
                         "tts": S.tts_params(s, "Hello there."),
                         "careful": [S.wants_careful_look(s, text, typed) for text, typed in case.get("looks", [])],
                         "tones": tones, "base": base})
print(json.dumps(out))
`;

const API_PY = `
import ast, json, re, struct, sys
src = open("${LEGACY}/avatar_api.py", encoding="utf-8").read()
tree = ast.parse(src)
want = {"SPOKEN_JUNK", "TAG", "ENDS", "CLAUSE", "speakable", "Sentences", "tlv", "event", "history_for", "VARIANTS"}
body = []
for node in tree.body:
    names = []
    if isinstance(node, ast.Assign):
        names = [t.id for t in node.targets if isinstance(t, ast.Name)]
    elif isinstance(node, (ast.FunctionDef, ast.ClassDef)):
        names = [node.name]
    if any(n in want for n in names):
        body.append(node)
ns = {"re": re, "struct": struct, "json": json, "Any": object}
exec(compile(ast.Module(body=body, type_ignores=[]), "avatar_api_pure", "exec"), ns)
req = json.load(sys.stdin)
out = {"speakable": [ns["speakable"](t) for t in req["speakable"]], "sentences": [], "history": [], "tags": []}
for chunks in req["streams"]:
    cut = ns["Sentences"]()
    pieces = []
    for chunk in chunks:
        pieces.append(cut.feed(chunk))
    out["sentences"].append({"pieces": pieces, "rest": cut.rest()})
for case in req["history"]:
    sess = {"messages": [{"role": "user", "content": str(i)} for i in range(case["n"])], "start": case["start"]}
    kept = ns["history_for"](sess, {"memory": case["memory"]})
    out["history"].append({"start": sess["start"], "len": len(kept)})
# The tag handling of stream_reply (:793-806), run on the same chunks.
for chunks in req["tags"]:
    tag = {"open": True, "buf": ""}
    mood, text = None, ""
    for delta in chunks:
        if tag["open"]:
            tag["buf"] += delta
            m = ns["TAG"].match(tag["buf"])
            if m:
                if m.group(1).lower() in ns["VARIANTS"]:
                    mood = m.group(1).lower()
                delta = tag["buf"][m.end():]
            elif tag["buf"].lstrip().startswith("[") and len(tag["buf"]) < 24:
                continue
            else:
                delta = tag["buf"]
            tag["open"] = False
            if not delta:
                continue
        text += delta
    out["tags"].append({"mood": mood, "text": text})
out["tlv"] = ns["tlv"](b"V", bytes([1, 2, 3])).hex()
out["event"] = ns["event"](type="seg", id=0, text="hi").decode()
print(json.dumps(out))
`;

const CASES: { settings: Record<string, unknown>; looks?: [string, boolean][]; tones?: [Record<string, number>, string][] }[] = [
  { settings: {} },
  { settings: { name: '  ', role: 'custom', role_text: '  A lighthouse keeper.  ', expressions: false, language: 'auto', length: 'long', stay_in_character: false, hear_tone: false } },
  { settings: { name: 'Rosa', role: 'storyteller', mood: 'mysterious', style: 'poetic', humor: 95, warmth: 0, energy: 19.9, patience: 20, curiosity: 100, bluntness: 61, emotion: 80, quirks: ' hums ', rules: '- one\n• two\r\n\n  three  ', never: 'x\ny', context: ' Ctx ', see_user: true, react: 75, sarcasm: false, mirror_mood: false, notice_objects: false } },
  { settings: { see_user: 1, notice_expression: 0, notice_gestures: false, notice_objects: false, notice_text: false, notice_room: false, hear_tone: true, look_mode: 'glance', react: 0 }, looks: [['look at this', false], ['hello', false], ['hello', true]] },
  { settings: { see_user: true, look_mode: 'smart', notice_room: true }, looks: [['What is THIS?', false], ['how are you', false], ['Do I look tired', false], ['nice weather', true]] },
  { settings: { see_user: true, look_mode: 'careful' }, looks: [['anything', false]] },
  { settings: { zoom: 500, speed: 0.1, pitch: '2.5', engine: 'bogus', feel: 'noir', name: 'x'.repeat(90), expressions: 'yes', unknown: 1, memory: 7, size: 512, blend: 33, volume: 150, tone: -50, pause_ms: 415.7, emotion: 37, stability: 12.5, variation: 99, sample: 'v0123abcd', voice: 7, mirror: [], captions: {}, rules: null, quirks: 0, role: 'pirate', look: 'ben-190f4e', creativity: 'abc', end_pause: true, opening: 'é'.repeat(400) } },
  {
    settings: { hear_tone: true },
    tones: [
      [{ seconds: 0.5 }, 'too short to describe'],
      [{ seconds: 2.0, speaking_part: 0.9, loud_db: -20, pitch_hz: 200, pitch_spread: 1.0, end_rise: 3.0 }, 'one two three four five six seven eight nine ten eleven twelve'],
      [{ seconds: 4.0, speaking_part: 0.4, loud_db: -22, pitch_hz: 190, pitch_spread: 5.0, end_rise: 0 }, 'slow words here now ok?'],
      [{ seconds: 2.0, speaking_part: 1.0, loud_db: -10, pitch_hz: 260, pitch_spread: 3.0, end_rise: 0 }, 'this one is much louder and higher and also quite a lot faster than before it'],
      [{ seconds: 3.0, speaking_part: 1.0, loud_db: -35, pitch_hz: 120, pitch_spread: 3.0, end_rise: 0 }, 'quiet low and slow now'],
      [{ seconds: 1.0, speaking_part: 1.0, loud_db: -20, pitch_hz: 200, pitch_spread: 3.0, end_rise: 0 }, 'hi'],
    ],
  },
  ...S.PRESETS.map((preset) => ({ settings: preset.settings })),
];

/** The port without its deliberate additions (the ASCII feel), to compare with the legacy source. */
const ASCII_KEYS = new Set(['ascii_palette', 'ascii_detail']);
const withoutAscii = {
  schema(schema: typeof S.SCHEMA): unknown {
    const fields = (list: Record<string, unknown>[]): Record<string, unknown>[] => list
      .filter((f) => !ASCII_KEYS.has(String(f.key)))
      .map((f) => {
        if (Array.isArray(f.fields)) return { ...f, fields: fields(f.fields as Record<string, unknown>[]) };
        if (f.key !== 'feel') return f;
        const { help: _help, ...rest } = f;
        return { ...rest, default: 'natural', options: (f.options as [string, string][]).filter(([v]) => v !== 'ascii') };
      });
    return schema.map((group) => ({ ...group, fields: fields(group.fields as Record<string, unknown>[]) }));
  },
  /** Settings without the ASCII keys; a feel that only came from the new default is the legacy default again. */
  settings(values: Record<string, unknown>, asked: Record<string, unknown> = {}): Record<string, unknown> {
    const out = Object.fromEntries(Object.entries(values).filter(([k]) => !ASCII_KEYS.has(k)));
    if (out.feel === 'ascii' && asked.feel !== 'ascii') out.feel = 'natural';
    return out;
  },
};

const split = (text: string, sizes: number[]): string[] => {
  const out: string[] = [];
  let offset = 0;
  for (let index = 0; offset < text.length; index += 1) {
    const size = sizes[index % sizes.length] as number;
    out.push(text.slice(offset, offset + size));
    offset += size;
  }
  return out;
};
const REPLIES = [
  'Hello there! How are you doing today? Fine.',
  'Ok. This is a longer sentence that follows. And "quoted endings!" too… Then (more).',
  'Well, that is a truly wonderful thing to hear, my friend, and I mean it; tell me more about it. Bye.',
  'Hi! Yes. No. Sure thing, absolutely, I would love to help you with that right away and with no delay at all',
  'A sentence without any ending at all that just keeps going on and on, with a comma, and another one',
  '   ',
  '¡Hola! ¿Cómo estás hoy? Muy bien — gracias: todo perfecto.',
];

describe.skipIf(!haveLegacy)('avatar: the ported settings and helpers equal the legacy source', () => {
  it('avatar_settings.py: schema, defaults, presets, clean, build_prompt, observe_prompt, tts_params, wants_careful_look, describe_tone', () => {
    const legacy = python(SETTINGS_PY, CASES);
    // The page is drawn from these: every key, label, help text, option and range. The ASCII feel (the default since
    // 2026-12-16) and its two settings are deliberate additions: left out here, everything else must match.
    expect(withoutAscii.schema(S.SCHEMA)).toEqual(legacy.schema);
    expect(withoutAscii.settings(S.DEFAULTS)).toEqual(legacy.defaults);
    expect(S.PRESETS).toEqual(legacy.presets);
    expect(S.LOOK_WORDS).toEqual(legacy.look_words);
    for (const [index, test] of CASES.entries()) {
      const want = legacy.cases[index];
      const cleaned = S.clean(test.settings);
      expect(withoutAscii.settings(cleaned, test.settings), `clean, case ${index}`).toEqual(want.clean);
      const [prompt, budget] = S.buildPrompt(cleaned);
      // The system prompt, character for character.
      expect(prompt, `build_prompt, case ${index}`).toBe(want.prompt);
      expect(budget).toBe(want.budget);
      expect(S.observePrompt(cleaned), `observe_prompt, case ${index}`).toBe(want.observe);
      expect(S.ttsParams(cleaned, 'Hello there.'), `tts_params, case ${index}`).toEqual(want.tts);
      expect((test.looks ?? []).map(([text, typed]) => S.wantsCarefulLook(cleaned, text, typed))).toEqual(want.careful);
      const base: Record<string, number> = {};
      expect((test.tones ?? []).map(([tone, text]) => S.describeTone(tone, text, base)), `describe_tone, case ${index}`).toEqual(want.tones);
      for (const [key, value] of Object.entries(want.base as Record<string, number>)) expect(base[key]).toBeCloseTo(value, 9);
    }
  });

  it('avatar_api.py: speakable, the sentence cutter, the expression tag, the memory window and the frame encoding', () => {
    const texts = ['**Bold** and _under_ `code`', 'A [stage direction] here (ok) and (too long to drop).', 'Smile 😀 sun ☀️ done', '  many   spaces\n\nand lines ', '[happy] Hi!', '# Title > quote | pipe ~ tilde'];
    const streams = REPLIES.flatMap((reply) => [[reply], split(reply, [3]), split(reply, [1]), split(reply, [7, 2, 13]), split(reply, [40, 5])]);
    const history = [
      { n: 0, start: 0, memory: 16 },
      { n: 10, start: 0, memory: 0 },
      { n: 40, start: 0, memory: 16 },
      { n: 49, start: 0, memory: 16 },
      { n: 51, start: 3, memory: 16 },
      { n: 120, start: 77, memory: 16 },
      { n: 30, start: 0, memory: 2 },
      { n: 31, start: 40, memory: 4 },
    ];
    const tagged = ['[happy] Hello!', '  [SAD]\nOh no.', '[grumpy] not a variant', 'No tag at all.', '[this is a very long bracket that is not a tag] text', '[', '[happy]'];
    const tags = tagged.flatMap((text) => [[text], split(text, [1]), split(text, [3, 4])]);
    const legacy = python(API_PY, { speakable: texts, streams, history, tags });
    expect(texts.map(speakable)).toEqual(legacy.speakable);
    for (const [index, chunks] of streams.entries()) {
      const cut = new Sentences();
      const pieces = chunks.map((chunk) => cut.feed(chunk));
      expect({ pieces, rest: cut.rest() }, `stream ${index}: ${JSON.stringify(chunks).slice(0, 80)}`).toEqual(legacy.sentences[index]);
    }
    for (const [index, test] of history.entries()) {
      const session = { messages: Array.from({ length: test.n }, (_, n) => ({ role: 'user', content: String(n) })), start: test.start };
      const kept = historyFor(session, { memory: test.memory });
      expect({ start: session.start, len: kept.length }, `history ${index}`).toEqual(legacy.history[index]);
    }
    for (const [index, chunks] of tags.entries()) {
      const tag = new ExpressionTag();
      let text = '';
      for (const chunk of chunks) text += tag.feed(chunk) ?? '';
      expect({ mood: tag.variant, text }, `tag ${index}: ${JSON.stringify(chunks).slice(0, 60)}`).toEqual(legacy.tags[index]);
    }
    expect(tlv('V', Buffer.from([1, 2, 3])).toString('hex')).toBe(legacy.tlv);
    // Python's json.dumps puts a space after separators; the page parses JSON, so only the content must agree.
    expect(legacy.event.slice(0, 1)).toBe('J');
    expect(JSON.parse(legacy.event.slice(5))).toEqual({ type: 'seg', id: 0, text: 'hi' });
  });
});

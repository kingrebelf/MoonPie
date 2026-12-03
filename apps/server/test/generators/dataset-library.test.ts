import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { aspectBuckets, cropFor, fillCaptionTemplate, nearestBucket, stripTrigger, tagsToPhrase } from '@moonpie/shared';
import { cardFromJson, featureType, guessFromFeatures } from '../../src/generators/training/library/browser.js';
import { captionPrompt, duplicateGroups, hamming, MAX_IMAGES_PER_DATASET, parseCaptionAnswer } from '../../src/generators/training/library/images.js';
import { convertRow, seededOrder } from '../../src/generators/training/library/library.js';
import { parseCsv, parseQa, parseRows, toCsv } from '../../src/generators/training/library/parse.js';
import { Throttle } from '../../src/generators/training/library/throttle.js';

/**
 * The Dataset Library's pure parts (docs/TRAINING.md#dataset-library): pasted text and CSV, exports' row shapes,
 * seeded splits, perceptual-hash duplicates, the vision captioner's answers, aspect buckets and crops, caption
 * templates, the Hub guesses, and the download throttle. The server side is in dataset-library-server.test.ts and
 * dataset-library-hub.test.ts.
 */

describe('dataset library: parsing', () => {
  it('reads CSV with quotes, doubled quotes, newlines in quotes, CRLF and TSV', () => {
    expect(parseCsv('a,b\n"x, y","line1\nline2"\n"say ""hi""",3\n')).toEqual([['a', 'b'], ['x, y', 'line1\nline2'], ['say "hi"', '3']]);
    expect(parseCsv('a,b\r\n1,2\r\n')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('a\tb\n1\t"two\tthree"', '\t')).toEqual([['a', 'b'], ['1', 'two\tthree']]);
    // Blank lines are not rows; an empty last field is kept.
    expect(parseCsv('a,b\n\n1,\n')).toEqual([['a', 'b'], ['1', '']]);
  });

  it('reads question / answer blocks: three blocks are three rows', () => {
    const text = 'Q: What is 2+2?\nA: 4\n\nQ: Capital of France?\nA: Paris\n\nQ: Colour of the sky?\nA: Blue,\nmostly.';
    const blocks = parseQa(text);
    expect(blocks).toHaveLength(3);
    expect(blocks[2]?.turns).toEqual([{ role: 'user', content: 'Colour of the sky?' }, { role: 'assistant', content: 'Blue,\nmostly.' }]);
    const parsed = parseRows({ text, kind: 'auto', format: 'prompt_answer', header: true });
    expect(parsed.kind).toBe('qa');
    expect(parsed.rows).toEqual([{ prompt: 'What is 2+2?', answer: '4' }, { prompt: 'Capital of France?', answer: 'Paris' }, { prompt: 'Colour of the sky?', answer: 'Blue,\nmostly.' }]);
    expect(parsed.usable).toBe(3);
    // A block of several exchanges is one conversation; markers on their own line work too.
    const chat = parseRows({ text: 'User: hi\nAssistant: hello\nUser: how are you?\nAssistant:\nfine', kind: 'auto', format: 'chat', header: true });
    expect(chat.rows).toEqual([{ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'how are you?' }, { role: 'assistant', content: 'fine' }] }]);
    expect(parseRows({ text: 'Q: lonely question', kind: 'qa', format: 'chat', header: true }).warnings[0]).toMatch(/no question/);
  });

  it('detects JSON lines, JSON, CSV, TSV and plain text', () => {
    expect(parseRows({ text: '{"text":"a"}\n{"text":"b"}\n', kind: 'auto', format: 'text', header: true })).toMatchObject({ kind: 'jsonl', rows: [{ text: 'a' }, { text: 'b' }], usable: 2 });
    const bad = parseRows({ text: '{"text":"a"}\n{"text":', kind: 'jsonl', format: 'text', header: true });
    expect(bad.rows).toHaveLength(1);
    expect(bad.warnings[0]).toMatch(/line 2/);
    expect(parseRows({ text: '[{"text":"x"}, 3]', kind: 'auto', format: 'text', header: true })).toMatchObject({ kind: 'json', rows: [{ text: 'x' }], warnings: [expect.stringMatching(/not objects/)] });
    expect(parseRows({ text: '{\n  "data": [{"text": "a"}, {"text": "b"}]\n}', kind: 'auto', format: 'text', header: true })).toMatchObject({ kind: 'json', rows: [{ text: 'a' }, { text: 'b' }] });
    const csv = parseRows({ text: 'question,answer\nq1,a1\n"q2, long",a2', kind: 'auto', format: 'prompt_answer', header: true, mapping: { prompt: 'question' } });
    expect(csv).toMatchObject({ kind: 'csv', usable: 2 });
    expect(csv.rows[1]).toMatchObject({ prompt: 'q2, long', answer: 'a2' });
    const tsv = parseRows({ text: 'text\tn\nhello\t1', kind: 'auto', format: 'text', header: true });
    expect(tsv).toMatchObject({ kind: 'tsv', rows: [{ text: 'hello', n: '1' }] });
    // A CSV cell holding JSON is read as JSON; two header-less columns are prompt and answer.
    expect(parseRows({ text: 'messages\n"[{""role"":""user"",""content"":""hi""}]"', kind: 'csv', format: 'chat', header: true }).rows[0]).toEqual({ messages: [{ role: 'user', content: 'hi' }] });
    expect(parseRows({ text: 'why?,because\nhow?,so', kind: 'csv', format: 'prompt_answer', header: false }).rows).toEqual([{ prompt: 'why?', answer: 'because' }, { prompt: 'how?', answer: 'so' }]);
    expect(parseRows({ text: 'one paragraph\n\nanother one', kind: 'auto', format: 'text', header: true })).toMatchObject({ kind: 'text', rows: [{ text: 'one paragraph' }, { text: 'another one' }], usable: 2 });
  });

  it('writes CSV that reads back the same', () => {
    const rows = [{ a: 'x, "y"', b: 'multi\nline' }, { a: 'plain', c: { k: 1 } }];
    const csv = toCsv(rows);
    expect(parseCsv(csv)).toEqual([['a', 'b', 'c'], ['x, "y"', 'multi\nline', ''], ['plain', '', '{"k":1}']]);
  });

  it('converts rows to ShareGPT, ChatML and Alpaca', () => {
    const chat = { messages: [{ role: 'system', content: 'be kind' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] };
    expect(convertRow(chat, 'chat', 'sharegpt')).toEqual({ conversations: [{ from: 'system', value: 'be kind' }, { from: 'human', value: 'hi' }, { from: 'gpt', value: 'hello' }] });
    expect(convertRow(chat, 'chat', 'chatml')).toEqual(chat);
    expect(convertRow(chat, 'chat', 'alpaca')).toEqual({ instruction: 'hi', input: '', output: 'hello', system: 'be kind' });
    expect(convertRow({ instruction: 'Sum', input: '1 2', output: '3' }, 'instruction', 'sharegpt')).toEqual({ conversations: [{ from: 'human', value: 'Sum\n\n1 2' }, { from: 'gpt', value: '3' }] });
    expect(convertRow({ prompt: 'p', chosen: 'good', rejected: 'bad' }, 'preference', 'chatml')).toEqual({ messages: [{ role: 'user', content: 'p' }, { role: 'assistant', content: 'good' }] });
    expect(convertRow({ prompt: 'q', answer: '42' }, 'prompt_answer', 'alpaca')).toEqual({ instruction: 'q', input: '', output: '42' });
    expect(convertRow({ text: 'raw' }, 'text', 'alpaca')).toEqual({ instruction: '', input: '', output: 'raw' });
    expect(convertRow({ text: 'raw' }, 'text', 'chatml')).toEqual({ messages: [{ role: 'assistant', content: 'raw' }] });
    expect(convertRow({}, 'chat', 'sharegpt')).toBeNull();
  });

  it('shuffles the same way for the same seed', () => {
    const a = seededOrder(50, 42);
    expect(seededOrder(50, 42)).toEqual(a);
    expect([...a].sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(seededOrder(50, 43)).not.toEqual(a);
    expect(a).not.toEqual(Array.from({ length: 50 }, (_, i) => i));
  });
});

describe('dataset library: pictures', () => {
  it('counts differing bits and groups near duplicates, largest first', () => {
    expect(hamming('ffff000000000000', '0000000000000000')).toBe(16);
    expect(hamming('0000000000000001', '0000000000000000')).toBe(1);
    expect(hamming('abcdef0123456789', 'abcdef0123456789')).toBe(0);
    const items = [
      { id: 'a', phash: '0f0f0f0f0f0f0f0f', width: 100, height: 100 },
      { id: 'b', phash: '0f0f0f0f0f0f0f0e', width: 200, height: 200 },
      { id: 'c', phash: 'f0f0f0f0f0f0f0f0', width: 300, height: 300 },
      { id: 'd', phash: null, width: 400, height: 400 },
      { id: 'e', phash: '0f0f0f0f0f0f0f03', width: 50, height: 50 },
    ];
    expect(duplicateGroups(items, 4)).toEqual([['b', 'a', 'e']]);
    expect(duplicateGroups(items, 0)).toEqual([]);
  });

  it('finds the same groups as comparing every pair, without comparing every pair (SEC-18)', () => {
    // Clusters of near copies (and exact copies) among random hashes.
    const rand = (): number => randomBytes(4).readUInt32BE(0) / 2 ** 32;
    const hex = (value: bigint): string => value.toString(16).padStart(16, '0');
    const randomHash = (): bigint => BigInt(`0x${randomBytes(8).toString('hex')}`);
    const items: { id: string; phash: string; width: number; height: number }[] = [];
    for (let c = 0; c < 60; c += 1) {
      const base = randomHash();
      for (let k = 0; k < 4; k += 1) {
        let value = base;
        for (let flip = 0; flip < Math.floor(rand() * 7); flip += 1) value ^= 1n << BigInt(Math.floor(rand() * 64));
        items.push({ id: `c${c}-${k}`, phash: hex(value), width: 10 + k, height: 10 });
      }
    }
    const brute = (distance: number): string[][] => {
      const parent = new Map(items.map((item) => [item.id, item.id]));
      const find = (id: string): string => (parent.get(id) === id ? id : find(parent.get(id) as string));
      for (let i = 0; i < items.length; i += 1) for (let j = i + 1; j < items.length; j += 1) if (hamming(items[i]!.phash, items[j]!.phash) <= distance) parent.set(find(items[j]!.id), find(items[i]!.id));
      const groups = new Map<string, string[]>();
      for (const item of items) groups.set(find(item.id), [...(groups.get(find(item.id)) ?? []), item.id]);
      return [...groups.values()].filter((group) => group.length > 1).map((group) => [...group].sort()).sort();
    };
    const sorted = (groups: string[][]): string[][] => groups.map((group) => [...group].sort()).sort();
    for (const distance of [0, 2, 4, 8, 20]) expect(sorted(duplicateGroups(items, distance)), `distance ${distance}`).toEqual(brute(distance));
    // 50,000 distinct pictures (the most a dataset holds) at the default distance: well under a second.
    const many = Array.from({ length: MAX_IMAGES_PER_DATASET }, (_, index) => ({ id: `m${index}`, phash: index % 10 === 0 ? 'ffffffffffffffff' : hex(randomHash()), width: 1, height: 1 }));
    const started = Date.now();
    duplicateGroups(many, 4);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reads the captioner\'s answers leniently', () => {
    const answer = '<think>{"caption": "wrong"}</think>Sure!\n```json\n{"caption": "A cat on a mat", "tags": ["Cat", " fur ", 3], "nsfw": false, "face": [100, 200, 300, 600], "subject": null}\n```';
    expect(parseCaptionAnswer(answer, 1000, 500)).toEqual({ caption: 'A cat on a mat', tags: ['cat', 'fur'], nsfw: false, face: { x: 100, y: 100, w: 200, h: 200 }, subject: null });
    // 0-1 fractions, tags as one string, a box the wrong way round.
    expect(parseCaptionAnswer('{"caption": "x", "tags": "a, B ,c", "nsfw": true, "face": [0.1, 0.2, 0.3, 0.6], "subject": [500, 500, 100, 100]}', 1000, 500)).toEqual({ caption: 'x', tags: ['a', 'b', 'c'], nsfw: true, face: { x: 100, y: 100, w: 200, h: 200 }, subject: null });
    // No JSON at all: the text is the caption.
    expect(parseCaptionAnswer('A dog\nrunning.', 10, 10)).toMatchObject({ caption: 'A dog running.', tags: [], nsfw: null, face: null });
    // Broken JSON gives an empty answer rather than a crash.
    expect(parseCaptionAnswer('{"caption": ', 10, 10)).toMatchObject({ caption: '', tags: [] });
  });

  it('asks for boxes and an NSFW judgement only when wanted', () => {
    const plain = captionPrompt('natural', { boxes: false, nsfw: false });
    expect(plain).not.toMatch(/face|nsfw/i);
    expect(plain).toMatch(/ONE JSON object/);
    const full = captionPrompt('booru', { boxes: true, nsfw: true, trigger: 'ohwx', extra: 'ignore the watermark' });
    expect(full).toMatch(/"face"/);
    expect(full).toMatch(/0 to 1000/);
    expect(full).toMatch(/"nsfw"/);
    expect(full).toMatch(/Danbooru/);
    expect(full).toMatch(/"ohwx"/);
    expect(full).toMatch(/ignore the watermark/);
  });

  it('makes aspect buckets of 64 px steps around the resolution', () => {
    for (const resolution of [512, 768, 1024, 1536]) {
      const buckets = aspectBuckets(resolution);
      expect(buckets.length).toBeGreaterThan(4);
      for (const bucket of buckets) {
        expect(bucket.w % 64, `${bucket.w}`).toBe(0);
        expect(bucket.h % 64, `${bucket.h}`).toBe(0);
        expect(bucket.w * bucket.h).toBeLessThanOrEqual(resolution * resolution * 1.05);
        expect(bucket.w / bucket.h).toBeGreaterThanOrEqual(0.25);
        expect(bucket.w / bucket.h).toBeLessThanOrEqual(4);
      }
      const ratios = buckets.map((bucket) => bucket.w / bucket.h);
      expect([...ratios].sort((a, b) => a - b)).toEqual(ratios);
    }
    const list = aspectBuckets(1024);
    expect(list).toContainEqual({ w: 1024, h: 1024 });
    expect(nearestBucket(1000, 1000, list)).toEqual({ w: 1024, h: 1024 });
    const wide = nearestBucket(1920, 1080, list);
    const gap = (b: { w: number; h: number }): number => Math.abs(Math.log(b.w / b.h) - Math.log(1920 / 1080));
    expect(list.every((bucket) => gap(bucket) >= gap(wide))).toBe(true);
    expect(wide.w).toBeGreaterThan(wide.h);
    expect(nearestBucket(500, 2000, list).h).toBeGreaterThan(nearestBucket(500, 2000, list).w);
  });

  it('crops inside the picture and keeps the face in the crop', () => {
    const inside = (crop: { x: number; y: number; w: number; h: number }, width: number, height: number): void => {
      expect(crop.x).toBeGreaterThanOrEqual(0);
      expect(crop.y).toBeGreaterThanOrEqual(0);
      expect(crop.x + crop.w).toBeLessThanOrEqual(width);
      expect(crop.y + crop.h).toBeLessThanOrEqual(height);
    };
    const holds = (crop: { x: number; y: number; w: number; h: number }, face: { x: number; y: number; w: number; h: number }): void => {
      expect(crop.x).toBeLessThanOrEqual(face.x);
      expect(crop.y).toBeLessThanOrEqual(face.y);
      expect(crop.x + crop.w).toBeGreaterThanOrEqual(face.x + face.w);
      expect(crop.y + crop.h).toBeGreaterThanOrEqual(face.y + face.h);
    };
    const square = { w: 1024, h: 1024 };
    const middle = cropFor(2000, 1000, square);
    expect(middle).toEqual({ x: 500, y: 0, w: 1000, h: 1000 });
    const edgeFace = { x: 1750, y: 100, w: 200, h: 200 };
    const right = cropFor(2000, 1000, square, edgeFace, true);
    inside(right, 2000, 1000);
    holds(right, edgeFace);
    const portrait = { w: 832, h: 1216 };
    for (const y of [20, 900, 1750]) {
      const face = { x: 400, y, w: 200, h: 200 };
      const crop = cropFor(1000, 2000, portrait, face, true);
      inside(crop, 1000, 2000);
      holds(crop, face);
      expect(Math.abs(crop.w / crop.h - portrait.w / portrait.h)).toBeLessThan(0.01);
    }
    // With room, the face sits in the upper half of the crop.
    const mid = { x: 400, y: 900, w: 200, h: 200 };
    const crop = cropFor(1000, 2000, portrait, mid, true);
    expect((mid.y + mid.h / 2 - crop.y) / crop.h).toBeLessThan(0.5);
  });

  it('fills caption templates without ever doubling the trigger', () => {
    const fill = (caption: string, template = '{trigger}, {caption}') => fillCaptionTemplate(template, { trigger: 'ohwx', caption, tags: ['red_hair', 'smile'], name: 'photo 1.png' });
    expect(fill('a man')).toBe('ohwx, a man');
    expect(fill('ohwx, a man')).toBe('ohwx, a man');
    expect(fill('OHWX a man')).toBe('ohwx, a man');
    expect(fill(fill(fill('a man')))).toBe('ohwx, a man');
    expect(fill('')).toBe('ohwx');
    expect(fill('a man', '{trigger} {caption}, {tags} ({name})')).toBe('ohwx a man, red hair, smile (photo 1)');
    expect(fill('a man', '{caption}')).toBe('a man');
    expect(stripTrigger('ohwx, ohwx: a dog', 'ohwx')).toBe('a dog');
    expect(stripTrigger('a dog', '')).toBe('a dog');
    expect(stripTrigger('c++ coder', 'c++')).toBe('coder');
    // A word that only begins like the trigger is not cut.
    expect(stripTrigger('catherine smiles', 'cat')).toBe('catherine smiles');
    expect(fillCaptionTemplate('{trigger}, {caption}', { trigger: 'cat', caption: 'catherine smiles', tags: [], name: 'x' })).toBe('cat, catherine smiles');
    expect(tagsToPhrase(['1girl', 'red_hair', ' '])).toBe('1girl, red hair');
  });
});

describe('dataset library: Hub guesses', () => {
  it('labels feature types', () => {
    expect(featureType({ _type: 'Value', dtype: 'string' })).toBe('string');
    expect(featureType({ _type: 'Image' })).toBe('Image');
    expect(featureType([{ _type: 'Value', dtype: 'int64' }])).toBe('list<int64>');
    expect(featureType({ _type: 'Sequence', feature: { _type: 'Image' } })).toBe('list<Image>');
    expect(featureType({ a: { _type: 'Value' } })).toBe('struct');
    expect(featureType(null)).toBe('unknown');
  });

  it('guesses image layouts and text formats from features', () => {
    expect(guessFromFeatures([{ name: 'image', type: 'Image' }, { name: 'text', type: 'string' }])).toEqual({ modality: 'image', format: null, image_kind: 'caption', mapping: { image: 'image', caption: 'text' } });
    expect(guessFromFeatures([{ name: 'img', type: 'Image' }, { name: 'alt', type: 'string' }])).toMatchObject({ image_kind: 'caption', mapping: { image: 'img', caption: 'alt' } });
    expect(guessFromFeatures([{ name: 'image', type: 'Image' }, { name: 'question', type: 'string' }, { name: 'answer', type: 'string' }])).toEqual({ modality: 'image', format: null, image_kind: 'vqa', mapping: { image: 'image', question: 'question', answer: 'answer' } });
    expect(guessFromFeatures([{ name: 'images', type: 'list<Image>' }, { name: 'messages', type: 'list<struct>' }])).toMatchObject({ image_kind: 'vqa', mapping: { image: 'images', messages: 'messages' } });
    expect(guessFromFeatures([{ name: 'target', type: 'Image' }, { name: 'control_image', type: 'Image' }, { name: 'prompt', type: 'string' }])).toEqual({ modality: 'image', format: null, image_kind: 'paired', mapping: { image: 'target', control: 'control_image', caption: 'prompt' } });
    expect(guessFromFeatures([{ name: 'conversations', type: 'list<struct>' }])).toEqual({ modality: 'text', format: 'chat', image_kind: null, mapping: { messages: 'conversations' } });
    expect(guessFromFeatures([{ name: 'problem', type: 'string' }, { name: 'solution', type: 'string' }])).toEqual({ modality: 'text', format: 'prompt_answer', image_kind: null, mapping: { prompt: 'problem', answer: 'solution' } });
    expect(guessFromFeatures([{ name: 'instruction', type: 'string' }, { name: 'input', type: 'string' }, { name: 'output', type: 'string' }])).toEqual({ modality: 'text', format: 'instruction', image_kind: null, mapping: {} });
    expect(guessFromFeatures([{ name: 'n', type: 'int64' }, { name: 'body', type: 'string' }])).toEqual({ modality: 'text', format: 'text', image_kind: null, mapping: { text: 'body' } });
  });

  it('makes a card from the Hub\'s dataset JSON', () => {
    const card = cardFromJson({
      id: 'teknium/OpenHermes-2.5', author: 'teknium', sha: 'abc', downloads: 1234, likes: 56, lastModified: '2025-01-01T00:00:00.000Z', gated: false,
      description: 'Lots of synthetic conversations in ShareGPT style.',
      tags: ['task_categories:text-generation', 'size_categories:1M<n<10M', 'license:mit', 'language:en', 'synthetic', 'sharegpt'],
      cardData: { license: 'apache-2.0', pretty_name: 'OpenHermes 2.5' },
    });
    expect(card).toMatchObject({
      id: 'teknium/OpenHermes-2.5', author: 'teknium', title: 'OpenHermes 2.5', task: 'chat', format: 'chat', modality: 'text', suited: ['sft', 'distill'],
      rows: 5_000_000, bytes: null, license: 'apache-2.0', gated: false, downloads: 1234, likes: 56, updated_at: '2025-01-01T00:00:00.000Z', tags: ['synthetic', 'sharegpt'], in_library: [],
    });
    expect(card.blurb).toMatch(/synthetic conversations/);
    const image = cardFromJson({ id: 'someone/captions', gated: 'auto', tags: ['task_categories:image-to-text', 'modality:image', 'license:cc0-1.0'], cardData: { license: ['cc-by-4.0', 'mit'] } });
    expect(image).toMatchObject({ author: 'someone', title: 'captions', task: 'caption', format: 'image-caption', modality: 'image', license: 'cc-by-4.0', gated: true, suited: ['flux-lora', 'sdxl-lora', 'vlm'], rows: null, blurb: null });
    expect(cardFromJson({ id: 'a/b', tags: ['license:mit', 'dpo'] })).toMatchObject({ license: 'mit', task: 'preference', format: 'preference' });
  });
});

describe('dataset library: throttle', () => {
  it('lets one transfer at a time through with one connection', async () => {
    const throttle = new Throttle(() => ({ connections: 1, bytesPerS: 0 }));
    const first = await throttle.slot();
    expect(throttle.running).toBe(1);
    let second: (() => void) | null = null;
    const waiting = throttle.slot().then((release) => {
      second = release;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second).toBeNull();
    first();
    first(); // a second call gives nothing back twice
    await waiting;
    expect(second).not.toBeNull();
    expect(throttle.running).toBe(1);
    (second as unknown as () => void)();
    expect(throttle.running).toBe(0);
    // A waiting slot gives up when its signal aborts.
    const hold = await throttle.slot();
    const abort = new AbortController();
    const refused = throttle.slot(abort.signal);
    abort.abort();
    await expect(refused).rejects.toThrow();
    hold();
  });

  it('keeps transfers to the byte rate', async () => {
    const throttle = new Throttle(() => ({ connections: 2, bytesPerS: 200_000 }));
    const started = Date.now();
    let left = 500_000;
    while (left > 0) {
      const chunk = Math.min(16_384, left);
      await throttle.take(chunk);
      left -= chunk;
    }
    const elapsed = Date.now() - started;
    // 500 kB at 200 kB/s from an empty bucket: about 2.5 s.
    expect(elapsed).toBeGreaterThanOrEqual(2000);
    expect(elapsed).toBeLessThan(4500);
    // No rate: no wait.
    const free = new Throttle(() => ({ connections: 1, bytesPerS: 0 }));
    const at = Date.now();
    await free.take(10_000_000);
    expect(Date.now() - at).toBeLessThan(50);
  }, 10_000);
});

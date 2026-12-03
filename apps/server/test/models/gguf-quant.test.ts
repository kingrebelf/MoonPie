import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GgufError, GgufNeedMore, buildGguf, fileHasGgufMagic, parseGgufHeader, readGgufFile, readGgufHeaderWith, summarizeGguf, templateHasTools } from '../../src/models/gguf.js';
import { draftSpecTypeOf, pickDraft, sortDrafts } from '@moonpie/shared';
import { groupRepoFiles, parseQuant, roleOf, splitPart } from '../../src/models/quant.js';
import { TOOLLESS_TEMPLATE, TOOLS_TEMPLATE, tinyGguf } from './fixtures.js';

describe('quant names', () => {
  it.each([
    ['Qwen3.8-27B-Q4_K_M.gguf', 'Q4_K_M', 'balanced'],
    ['Qwen3.8-27B-UD-Q4_K_XL.gguf', 'UD-Q4_K_XL', 'balanced'],
    ['model.IQ3_S.gguf', 'IQ3_S', 'lossy'],
    ['Model-IQ2_XXS.gguf', 'IQ2_XXS', 'very_lossy'],
    ['Model-Q8_0.gguf', 'Q8_0', 'near_lossless'],
    ['Model-BF16-00001-of-00002.gguf', 'BF16', 'full'],
    ['BF16/Model-bf16.gguf', 'BF16', 'full'],
    ['Model-Q5_K_S.gguf', 'Q5_K_S', 'very_good'],
    ['Model-UD-IQ1_M.gguf', 'UD-IQ1_M', 'experimental'],
    ['gpt-oss-20b-MXFP4.gguf', 'MXFP4', 'balanced'],
    ['Model-Q6_K.gguf', 'Q6_K', 'near_lossless'],
  ])('%s -> %s', (name, label, tier) => {
    const quant = parseQuant(name);
    expect(quant?.label).toBe(label);
    expect(quant?.tier).toBe(tier);
    expect(quant?.note.length).toBeGreaterThan(10);
  });

  it('does not read a quant into names without one', () => {
    expect(parseQuant('mmproj-model.gguf')).toBeNull();
    expect(parseQuant('Llama-3-8B-Instruct.gguf')).toBeNull();
  });

  it('orders by bits', () => {
    const ranks = ['Q8_0', 'Q6_K', 'Q5_K_M', 'Q4_K_M', 'IQ4_XS', 'Q3_K_M', 'IQ2_XS'].map((q) => parseQuant(`m-${q}.gguf`)?.rank ?? 0);
    expect([...ranks].sort((a, b) => b - a)).toEqual(ranks);
  });

  it('knows split parts and file roles', () => {
    expect(splitPart('a/Model-Q4_K_M-00002-of-00003.gguf')).toEqual({ index: 2, count: 3 });
    expect(splitPart('Model-Q4_K_M.gguf')).toBeNull();
    expect(roleOf('mmproj-F16.gguf')).toBe('mmproj');
    expect(roleOf('Model-mmproj-bf16.gguf')).toBe('mmproj');
    expect(roleOf('MTP/mtp-Qwen3.8-27B-Q4_0.gguf')).toBe('draft');
    // z-lab's DFlash 2 drafter (GGUF architecture `dflash`), not a model of its own.
    expect(roleOf('Qwen3.8-27B-DFlash2-Q8_0.gguf')).toBe('draft');
    expect(roleOf('dflash-Muse-Q4_K_M.gguf')).toBe('draft');
    expect(roleOf('imatrix_unsloth.gguf')).toBe('imatrix');
    expect(roleOf('Qwen3.8-27B-Q4_K_M.gguf')).toBe('model');
  });

  it('groups a repository: split parts as one variant, projectors and drafts apart, imatrix dropped', () => {
    const grouped = groupRepoFiles([
      { path: '.gitattributes', size: 10 },
      { path: 'BF16/Model-BF16-00001-of-00002.gguf', size: 50 },
      { path: 'BF16/Model-BF16-00002-of-00002.gguf', size: 5 },
      { path: 'Model-Q4_K_M.gguf', size: 17 },
      { path: 'Model-UD-Q4_K_XL.gguf', size: 18 },
      { path: 'Model-Q8_0.gguf', size: 29 },
      { path: 'Model-IQ3_S.gguf', size: null },
      { path: 'mmproj-F16.gguf', size: 1 },
      { path: 'MTP/mtp-Model-Q4_0.gguf', size: 2 },
      { path: 'imatrix_unsloth.gguf', size: 3 },
    ]);
    expect(grouped.variants.map((v) => v.id)).toEqual(['BF16', 'Q8_0', 'UD-Q4_K_XL', 'Q4_K_M', 'IQ3_S']);
    const bf16 = grouped.variants[0];
    expect(bf16).toMatchObject({ split: true, size: 55 });
    expect(bf16?.files.map((f) => f.path)).toEqual(['BF16/Model-BF16-00001-of-00002.gguf', 'BF16/Model-BF16-00002-of-00002.gguf']);
    expect(grouped.variants.find((v) => v.id === 'IQ3_S')?.size).toBeNull();
    expect(grouped.mmproj.map((f) => f.path)).toEqual(['mmproj-F16.gguf']);
    expect(grouped.drafts.map((f) => f.path)).toEqual(['MTP/mtp-Model-Q4_0.gguf']);
  });

  it('knows every drafter on this server by name, and a drafter folder by itself', () => {
    for (const name of ['dspark-Inkling-2-Mini-Q8_0.gguf', 'mtp-Qwen3.8-27B-Q4_0.gguf', 'Qwen3.8-27B-DFlash2-Q8_0.gguf', 'mtp-gemma-4-E4B-it-Q8_0.gguf',
      'mtp-Huihui-gemma-4-E2B-abliterated-bf16.gguf', 'dspark-DeepSeek-V4.1-Flash-1017-Q8_0.gguf', 'Model-nextn-Q8_0.gguf', 'Llama-3-EAGLE3-8B.gguf', 'Qwen3-0.6B-draft-Q8_0.gguf']) {
      expect(roleOf(name), name).toBe('draft');
      expect(roleOf(`/mnt/hdd/Qwen/Qwen3.8-27B/drafter/${name}`), name).toBe('draft');
    }
    expect(roleOf('/mnt/hdd/Qwen/Qwen3.8-27B/drafter/Qwen3-0.6B-Q8_0.gguf')).toBe('draft');
    expect(roleOf('/mnt/hdd/Qwen/Qwen3.8-27B/model/Qwen3.8-27B-UD-Q4_K_XL.gguf')).toBe('model');
    expect(roleOf('/mnt/drafts-old/Qwen/model/Qwen3.8-27B-UD-Q4_K_XL.gguf')).toBe('model');
    expect(roleOf('/mnt/hdd/Inkling/Inkling-2-Mini/vision/mmproj-Inkling-2-Mini-F16.gguf')).toBe('mmproj');
    expect(roleOf('Sparkle-7B-Q4_K_M.gguf')).toBe('model');
  });

  it('infers the spec type of a drafter from its name', () => {
    expect(draftSpecTypeOf('mtp-Qwen3.8-27B-Q4_0.gguf')).toBe('draft-mtp');
    expect(draftSpecTypeOf('MTP/Model-Q4_0.gguf')).toBe('draft-mtp');
    expect(draftSpecTypeOf('Model-nextn-Q8_0.gguf')).toBe('draft-mtp');
    expect(draftSpecTypeOf('Qwen3.8-27B-DFlash2-Q8_0.gguf')).toBe('draft-dflash');
    expect(draftSpecTypeOf('dspark-Inkling-2-Mini-Q8_0.gguf')).toBe('draft-dspark');
    expect(draftSpecTypeOf('Llama-3-EAGLE3-8B.gguf')).toBe('draft-eagle3');
    expect(draftSpecTypeOf('eagle-Model-Q8_0.gguf')).toBe('draft-eagle3');
    expect(draftSpecTypeOf('Qwen3-0.6B-draft-Q8_0.gguf')).toBe('draft-simple');
    expect(draftSpecTypeOf('drafter/Qwen3-0.6B-Q8_0.gguf')).toBe('draft-simple');
  });

  it('prefers an MTP drafter, then the name closest to the model, then Q8_0, deterministically', () => {
    const qwen = [{ path: 'drafter/Qwen3.8-27B-DFlash2-Q8_0.gguf' }, { path: 'drafter/mtp-Qwen3.8-27B-Q4_0.gguf' }];
    expect(pickDraft(qwen)?.path).toBe('drafter/mtp-Qwen3.8-27B-Q4_0.gguf');
    expect(pickDraft([...qwen].reverse())?.path).toBe('drafter/mtp-Qwen3.8-27B-Q4_0.gguf');
    expect(sortDrafts([{ path: 'eagle3-M.gguf' }, { path: 'dspark-M.gguf' }, { path: 'M-draft.gguf' }, { path: 'M-DFlash-Q8_0.gguf' }]).map((d) => d.path))
      .toEqual(['M-DFlash-Q8_0.gguf', 'dspark-M.gguf', 'eagle3-M.gguf', 'M-draft.gguf']);
    expect(pickDraft([{ path: 'mtp-Model-BF16.gguf' }, { path: 'mtp-Model-Q4_0.gguf' }, { path: 'mtp-Model-Q8_0.gguf' }])?.path).toBe('mtp-Model-Q8_0.gguf');
    expect(pickDraft([{ path: 'mtp-Other-Q8_0.gguf' }, { path: 'mtp-Qwen3.8-27B-Q4_0.gguf' }], '/x/Qwen3.8-27B-UD-Q4_K_XL.gguf')?.path).toBe('mtp-Qwen3.8-27B-Q4_0.gguf');
    expect(pickDraft([])).toBeUndefined();
    expect(groupRepoFiles([{ path: 'Qwen3.8-27B-DFlash2-Q8_0.gguf', size: 2 }, { path: 'MTP/mtp-Qwen3.8-27B-Q4_0.gguf', size: 1 }, { path: 'Qwen3.8-27B-Q4_K_M.gguf', size: 17 }]).drafts.map((d) => d.path))
      .toEqual(['MTP/mtp-Qwen3.8-27B-Q4_0.gguf', 'Qwen3.8-27B-DFlash2-Q8_0.gguf']);
  });

  it('keeps the same quant in two folders apart', () => {
    const grouped = groupRepoFiles([{ path: 'a/M-Q4_K_M.gguf', size: 1 }, { path: 'b/M-Q4_K_M.gguf', size: 2 }]);
    expect(grouped.variants.map((v) => v.id).sort()).toEqual(['Q4_K_M', 'Q4_K_M~2']);
  });
});

describe('GGUF header reader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'moonpie-gguf-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the metadata and the tensor list of a synthetic file', () => {
    const header = parseGgufHeader(tinyGguf(), { tensors: true });
    expect(header.version).toBe(3);
    expect(header.complete).toBe(true);
    expect(header.kv.get('general.architecture')).toBe('llama');
    expect(header.tensors?.map((t) => t.name)).toEqual(['token_embd.weight', 'blk.0.attn_q.weight']);
    const summary = summarizeGguf(header);
    expect(summary).toMatchObject({
      architecture: 'llama', block_count: 4, context_length: 8192, embedding_length: 128, head_count: 8, head_count_kv: 2, kv_layers: 4,
      key_length: 16, value_length: 16, vocab_size: 64, file_type_name: 'Q4_K_M', template_has_tools: true, token_embd_bytes: 128 * 64 * 4,
    });
  });

  it('flags a template without tools (the abliterated GGUF case)', () => {
    const summary = summarizeGguf(parseGgufHeader(tinyGguf({ template: TOOLLESS_TEMPLATE })));
    expect(summary.template_has_tools).toBe(false);
    expect(summary.chat_template?.length).toBe(TOOLLESS_TEMPLATE.length);
    expect(templateHasTools(TOOLS_TEMPLATE)).toBe(true);
    expect(templateHasTools('{{ messages }} toolsy')).toBe(false);
    expect(summarizeGguf(parseGgufHeader(tinyGguf({ template: null }))).template_has_tools).toBeNull();
  });

  it('asks for more bytes when the buffer ends early, and keeps what it read in partial mode', () => {
    const full = tinyGguf({ vocab: 2000 });
    const cut = full.subarray(0, 900);
    expect(() => parseGgufHeader(cut)).toThrow(GgufNeedMore);
    const partial = parseGgufHeader(cut, { partial: true });
    expect(partial.complete).toBe(false);
    expect(partial.kv.get('general.architecture')).toBe('llama');
    // The token list was cut, but its length was seen: the vocabulary size is known.
    expect(summarizeGguf(partial).vocab_size).toBe(2000);
    expect(summarizeGguf(partial).chat_template).toBeNull();
  });

  it('reads growing prefixes until the header is complete', async () => {
    const full = tinyGguf({ vocab: 5000 });
    const sizes: number[] = [];
    const header = await readGgufHeaderWith(async (n) => {
      sizes.push(n);
      return full.subarray(0, n);
    }, { initial: 1024 });
    expect(header.complete).toBe(true);
    expect(sizes.length).toBeGreaterThan(1);
  });

  it('refuses what is not GGUF', async () => {
    expect(() => parseGgufHeader(Buffer.from('PK\u0003\u0004 not a gguf'))).toThrow(GgufError);
    const bad = Buffer.from(tinyGguf());
    bad.writeUInt32LE(7, 4);
    expect(() => parseGgufHeader(bad)).toThrow(/version 7/);
    const file = join(dir, 'x.gguf');
    writeFileSync(file, Buffer.from('hello world'));
    expect(fileHasGgufMagic(file)).toBe(false);
    await expect(readGgufFile(file)).rejects.toThrow(GgufError);
    const good = join(dir, 'good.gguf');
    writeFileSync(good, tinyGguf());
    expect(fileHasGgufMagic(good)).toBe(true);
    expect((await readGgufFile(good)).kv.get('general.name')).toBe('Tiny Test');
  });

  it('understands hybrid, sliding-window and per-layer KV head layouts', () => {
    const hybrid = summarizeGguf(parseGgufHeader(buildGguf({
      'general.architecture': 'qwen35', 'qwen35.block_count': 64, 'qwen35.full_attention_interval': 4, 'qwen35.attention.head_count': 24, 'qwen35.attention.head_count_kv': 4,
      'qwen35.attention.key_length': 256, 'qwen35.attention.value_length': 256, 'qwen35.embedding_length': 5120, 'qwen35.ssm.inner_size': 6144, 'qwen35.ssm.state_size': 128,
    })));
    expect(hybrid).toMatchObject({ kv_layers: 16, ssm_inner_size: 6144, ssm_state_size: 128 });
    const perLayer = summarizeGguf(parseGgufHeader(buildGguf({
      'general.architecture': 'x', 'x.block_count': 4, 'x.attention.head_count': 8, 'x.embedding_length': 64,
      'x.attention.head_count_kv': { type: 'array', itemType: 'u32', value: [2, 0, 2, 0] },
    })));
    expect(perLayer).toMatchObject({ head_count_kv: 2, kv_layers: 2 });
    const swa = summarizeGguf(parseGgufHeader(buildGguf({
      'general.architecture': 'gemma3', 'gemma3.block_count': 12, 'gemma3.attention.head_count': 8, 'gemma3.attention.head_count_kv': 4, 'gemma3.embedding_length': 1024,
      'gemma3.attention.sliding_window': 1024, 'gemma3.attention.sliding_window_pattern': 6,
    })));
    expect(swa).toMatchObject({ sliding_window: 1024, swa_layers: 10 });
  });
});

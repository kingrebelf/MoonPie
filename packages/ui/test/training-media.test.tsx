/** The Training studio's Voices & images tab: the image LoRA form and card, the tab itself, and the shared helpers. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ImageLoraRequestSchema, autoImageLoraSteps, estimateImageLora, triggerFromName, type Dataset, type ImageLora } from '@moonpie/shared';
import { ImageLoraCard, NewImageLora, TrainingStudio, type TrainingHost } from '../src/training';

const nothing = () => undefined;
const api = { list: async () => [], create: async () => ({}) as ImageLora, cancel: async () => ({}), remove: async () => ({}) } as NonNullable<TrainingHost['imageLoras']>;
const set: Dataset = {
  id: 'ds_rose', name: 'Grandma Rose', format: 'text', source: 'upload', origin: 'library', state: 'ready', job_id: null, error: null, rows: 24, tokens_est: 0, columns: [], mapping: {}, preview: [],
  created_at: 1, owner: 'owner', bytes: 1,
  library: { modality: 'image', image_kind: 'caption', tags: [], description: '', version: 1, disk_bytes: 1, images: 24, parent_id: null, hub: null, download: null, task: null, account: null },
};

function lora(extra: Partial<ImageLora> = {}): ImageLora {
  return {
    id: 'il_1', name: 'Grandma Rose', kind: 'character', trigger: 'grndmrs_lora', dataset_id: 'ds_rose', dataset_name: 'Grandma Rose', state: 'running', message: 'Training', progress: 0.4, step: 480, steps: 1200,
    loss: 0.412, eta_s: 1300, pictures: 24, request: ImageLoraRequestSchema.parse({ name: 'Grandma Rose', kind: 'character', dataset: 'ds_rose' }), created_at: 1, started_at: 2, finished_at: null, error: null,
    samples: [{ step: 400, index: 0, prompt: 'grndmrs_lora in a park', url: '/s/400-0.png' }], checkpoints: [400], file_url: null, bytes: null, trained_on: 'base', sample_prompts: ['grndmrs_lora in a park'],
    notes: ['The teacher rewrote 24 captions.'], ...extra,
  } as ImageLora;
}

describe('image LoRAs in the studio', () => {
  it('the form picks the image set, suggests a trigger and estimates the time', () => {
    const out = renderToStaticMarkup(createElement(NewImageLora, { api, datasets: [set], onGoDatasets: nothing, onCancel: nothing, onMade: nothing }));
    expect(out).toContain('data-testid="image-lora-form"');
    expect(out).toContain('Grandma Rose (24)');
    expect(out).toContain('Chat model as teacher');
    expect(out).toContain('data-testid="image-lora-estimate"');
    expect(out).toContain(`${autoImageLoraSteps(24)} steps`);
  });

  it('without an image set, the form points to Datasets', () => {
    const out = renderToStaticMarkup(createElement(NewImageLora, { api, datasets: [], onGoDatasets: nothing, onCancel: nothing, onMade: nothing }));
    expect(out).toContain('Go to Datasets');
    expect(out).not.toContain('image-lora-form');
  });

  it('a running LoRA shows progress and previews; a finished one its download and how to use it', () => {
    const running = renderToStaticMarkup(createElement(ImageLoraCard, { lora: lora(), onCancel: nothing, onRemove: nothing }));
    expect(running).toContain('step 480 of 1200');
    expect(running).toContain('/s/400-0.png');
    expect(running).toContain('Cancel');
    const done = renderToStaticMarkup(createElement(ImageLoraCard, { lora: lora({ state: 'succeeded', progress: 1, file_url: '/f/lora.safetensors', checkpoints: [400, 1200] }), onCancel: nothing, onRemove: nothing }));
    expect(done).toContain('Download');
    expect(done).toContain('grndmrs_lora');
    expect(done).not.toContain('step 480 of 1200');
  });

  it('the tab shows only on hosts that can train voices or images', () => {
    const tab = 'Voices &amp; images';
    expect(renderToStaticMarkup(createElement(TrainingStudio, { host: { imageLoras: api } as unknown as TrainingHost, offline: true, initialView: { tab: 'media' } }))).toContain(tab);
    expect(renderToStaticMarkup(createElement(TrainingStudio, { host: {} as TrainingHost, offline: true }))).not.toContain(tab);
  });

  it('helpers: trigger words, auto steps and the estimate', () => {
    expect(triggerFromName('Grandma Rose')).toBe('grndmrs_lora');
    expect(autoImageLoraSteps(5)).toBe(500);
    expect(autoImageLoraSteps(100)).toBe(2000);
    const few = estimateImageLora({ pictures: 6 });
    expect(few.advice.join(' ')).toContain('Fewer than 10');
    expect(estimateImageLora({ pictures: 30, resolution: 1024 }).minutes).toBeGreaterThan(estimateImageLora({ pictures: 30, resolution: 512 }).minutes);
  });
});

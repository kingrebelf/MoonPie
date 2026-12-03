/**
 * Contract of `POST /v1/jobs/{id}/clip` in the mock (the Studio's trim and fade editor saves through it): a new,
 * finished sound made from the source, the same shapes as the real server, and the server's 422 sentences.
 */
import { describe, expect, it } from 'vitest';
import type { JobCreated, JobView } from '@moonpie/shared';
import { conforms, harness } from './harness';
import { ErrorSchema, JobViewSchema, SoundPeaksSchema } from './schemas/jobs';

describe('sound clip (mock)', () => {
  it('saves a trimmed, faded copy as a new sound and leaves the source alone', async () => {
    const h = harness({ empty: true });
    const made = await h.json<JobCreated>('/v1/sounds', { body: { prompt: 'door creak', seconds: 4, seed: 9 }, status: 202 });
    let job = made as JobView;
    for (let i = 0; i < 200 && ['queued', 'loading', 'running'].includes(job.state); i++) {
      h.world.tick(0.5);
      job = conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}`), 'source');
    }
    expect(job.state).toBe('succeeded');

    const clip = conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}/clip`, { body: { start: 0.5, end: 2, fade_in: 0.2, fade_out: 0.3, gain_db: -6 }, status: 201 }), 'clip');
    expect(clip).toMatchObject({ kind: 'sound', state: 'succeeded', parent_id: made.id, name: 'door creak (cut)', op: 'clip' });
    expect(clip.id).not.toBe(made.id);
    const peaks = conforms(SoundPeaksSchema, await h.json(`/v1/jobs/${clip.id}/peaks`), 'clip peaks');
    expect(peaks.duration).toBeCloseTo(1.5, 1);
    expect((await h.call('GET', clip.audio_url as string)).status).toBe(200);

    const chopped = conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}/clip`, { body: { mode: 'remove', start: 1, end: 2, name: 'Short creak' }, status: 201 }), 'chopped');
    expect(chopped.name).toBe('Short creak');
    expect(conforms(SoundPeaksSchema, await h.json(`/v1/jobs/${chopped.id}/peaks`), 'chopped peaks').duration).toBeCloseTo(3, 1);
    // The source is unchanged.
    expect(conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}`), 'source after').name).toBe(job.name);

    const bad: [Record<string, unknown>, RegExp][] = [
      [{ start: 0, end: 1, gain_db: 31 }, /gain_db/],
      [{ start: 0, end: 1, fade_in: 11 }, /fade_in/],
      [{ start: 0, end: 1, mode: 'reverse' }, /mode must be keep or remove/],
      [{ start: -1, end: 1 }, /start and end/],
      [{ mode: 'remove', start: 0, end: 4 }, /Nothing would be left/],
    ];
    for (const [body, message] of bad) {
      const answer = conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/clip`, { body, status: 422 }), JSON.stringify(body));
      expect(answer.error.message).toMatch(message);
    }
  });
});

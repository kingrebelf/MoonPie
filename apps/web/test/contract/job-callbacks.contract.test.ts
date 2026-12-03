/**
 * Contract of job webhooks in the mock: seeded jobs carry `callback` in the shape of `JobCallbackView`, and
 * `POST /v1/jobs/{id}/callback/redeliver` answers `JobCallbackRedeliver` (409 for a job without a callback).
 */
import { describe, expect, it } from 'vitest';
import { conforms, harness } from './harness';
import { ErrorSchema, JobCallbackRedeliverSchema, JobListSchema } from './schemas/jobs';

describe('job webhooks contract (mock)', () => {
  it('shows the delivery status on the jobs that asked for one', async () => {
    const h = harness();
    const all = conforms(JobListSchema, await h.json('/v1/jobs?limit=200'), 'job list');
    const hooked = all.jobs.filter((job) => job.callback);
    expect(new Set(hooked.map((job) => job.callback?.status))).toEqual(new Set(['delivered', 'failed', 'retrying']));
    for (const job of hooked) expect(job.callback?.url).not.toContain('token');
  });

  it('sends a webhook again, and refuses a job without one', async () => {
    const h = harness();
    const all = conforms(JobListSchema, await h.json('/v1/jobs?limit=200'), 'job list');
    const failed = all.jobs.find((job) => job.callback?.status === 'failed');
    expect(failed).toBeDefined();
    const answer = conforms(JobCallbackRedeliverSchema, await h.json(`/v1/jobs/${failed!.id}/callback/redeliver`, { method: 'POST', body: {} }), 'redeliver');
    expect(answer.callback).toMatchObject({ status: 'delivered', attempts: 1 });
    const plain = all.jobs.find((job) => !job.callback && job.state === 'succeeded');
    const refused = await h.call('POST', `/v1/jobs/${plain!.id}/callback/redeliver`, {});
    expect(refused.status).toBe(409);
    conforms(ErrorSchema, await refused.json(), 'conflict');
  });
});

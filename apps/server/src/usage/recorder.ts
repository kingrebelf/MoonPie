import type { KeyUsage, RequestRecord, Settings, UsageBucket, UsageEventInput, UsageRange } from '@moonpie/shared';
import type { Database, Row } from '../db/database.js';
import type { RateLimits } from '../ratelimit/limits.js';
import { nowS, utcDayStart, utcMonthStart } from '../util/misc.js';

const RANGES: Record<UsageRange, { buckets: number; seconds: number }> = {
  '1h': { buckets: 60, seconds: 60 },
  '24h': { buckets: 48, seconds: 1800 },
  '7d': { buckets: 42, seconds: 14400 },
  '30d': { buckets: 30, seconds: 86400 },
};

interface Tally {
  period: number;
  value: number;
}

/**
 * Usage accounting (ARCHITECTURE section 7). One `requests` row and one `usage_events` row per LLM request; other
 * producers (generator jobs) call `recordEvent`. Bodies are stored only when `settings.logging.store_bodies` is on.
 */
export class UsageRecorder {
  private readonly monthTokensCache = new Map<string, Tally>();
  private readonly dayJobsCache = new Map<string, Tally>();
  private readonly accountMonthCache = new Map<string, Tally>();
  private readonly accountDayCache = new Map<string, Tally>();
  /** The account behind a key (docs/ACCOUNTS.md), so its usage counts against that account too. Unset: none. */
  accountOfKey: (keyId: string) => string | null = () => null;

  constructor(
    private readonly db: Database,
    private readonly limits: RateLimits,
    private readonly settings: () => Settings,
  ) {}

  recordRequest(record: RequestRecord): void {
    const logging = this.settings().logging;
    // An incognito request is accounting only: no prompt, no answer and no client address, whatever the settings say.
    const incognito = record.incognito === true;
    const clip = (body: string | null | undefined): string | null =>
      !incognito && logging.store_bodies && body ? body.slice(0, logging.body_max_bytes) : null;
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO requests (id, time, key_id, user_id, model, route, kind, class, status, stream, queue_wait_ms, ttft_ms, duration_ms,
           prompt_tokens, cached_tokens, output_tokens, tokens_per_s, finish_reason, error, replica, batch_id, client_ip, request_body, response_body, incognito)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        record.id,
        record.time,
        record.key_id,
        record.user_id,
        record.model,
        record.route,
        record.kind,
        record.class,
        record.status,
        record.stream ? 1 : 0,
        record.queue_wait_ms,
        record.ttft_ms,
        record.duration_ms,
        record.prompt_tokens,
        record.cached_tokens,
        record.output_tokens,
        record.tokens_per_s,
        record.finish_reason,
        record.error,
        record.replica,
        record.batch_id,
        incognito ? null : record.client_ip,
        clip(record.request_body),
        clip(record.response_body),
        incognito ? 1 : 0,
      );
      this.recordEvent({
        key_id: record.key_id,
        kind: record.kind,
        model: record.model,
        request_id: record.id,
        prompt_tokens: record.prompt_tokens,
        cached_tokens: record.cached_tokens,
        output_tokens: record.output_tokens,
        failed: record.status >= 400,
        user_id: record.user_id,
      });
    });
  }

  /** Append a usage event and update the key's quota counters and token rate. */
  recordEvent(event: UsageEventInput): void {
    const prompt = event.prompt_tokens ?? 0;
    const cached = event.cached_tokens ?? 0;
    const output = event.output_tokens ?? 0;
    const jobs = event.jobs ?? 0;
    const account = event.user_id ?? (event.key_id ? this.accountOfKey(event.key_id) : null);
    this.db.run(
      `INSERT INTO usage_events (time, key_id, user_id, kind, model, request_id, prompt_tokens, cached_tokens, output_tokens, jobs, units, failed)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      nowS(),
      event.key_id,
      account,
      event.kind,
      event.model,
      event.request_id ?? null,
      prompt,
      cached,
      output,
      jobs,
      event.units ?? 0,
      event.failed ? 1 : 0,
    );
    const tokens = prompt + cached + output;
    if (account) {
      this.limits.noteAccountTokens(account, tokens);
      const month = this.accountMonthCache.get(account);
      if (month && month.period === utcMonthStart()) month.value += tokens;
      const day = this.accountDayCache.get(account);
      if (day && day.period === utcDayStart()) day.value += jobs;
    }
    if (!event.key_id) return;
    this.limits.noteTokens(event.key_id, tokens);
    const month = this.monthTokensCache.get(event.key_id);
    if (month && month.period === utcMonthStart()) month.value += tokens;
    const day = this.dayJobsCache.get(event.key_id);
    if (day && day.period === utcDayStart()) day.value += jobs;
  }

  /** Tokens (prompt, cached and output) a key has used this UTC month. Counted against `monthly_token_quota`. */
  monthTokens(keyId: string): number {
    const period = utcMonthStart();
    const cached = this.monthTokensCache.get(keyId);
    if (cached && cached.period === period) return cached.value;
    const row = this.db.get<{ n: number | null }>(
      'SELECT SUM(prompt_tokens + cached_tokens + output_tokens) AS n FROM usage_events WHERE key_id = ? AND time >= ? AND import_ref IS NULL',
      keyId,
      period,
    );
    const value = row?.n ?? 0;
    this.monthTokensCache.set(keyId, { period, value });
    return value;
  }

  /** Generator jobs a key has started this UTC day. Counted against `daily_job_quota` (generators team calls this). */
  dayJobs(keyId: string): number {
    const period = utcDayStart();
    const cached = this.dayJobsCache.get(keyId);
    if (cached && cached.period === period) return cached.value;
    const row = this.db.get<{ n: number | null }>('SELECT SUM(jobs) AS n FROM usage_events WHERE key_id = ? AND time >= ? AND import_ref IS NULL', keyId, period);
    const value = row?.n ?? 0;
    this.dayJobsCache.set(keyId, { period, value });
    return value;
  }

  /** Tokens an account used this UTC month: its sessions and every key it made. Counted against its `monthly_token_quota`. */
  accountMonthTokens(userId: string): number {
    const period = utcMonthStart();
    const cached = this.accountMonthCache.get(userId);
    if (cached && cached.period === period) return cached.value;
    const row = this.db.get<{ n: number | null }>(
      'SELECT SUM(prompt_tokens + cached_tokens + output_tokens) AS n FROM usage_events WHERE user_id = ? AND time >= ? AND import_ref IS NULL',
      userId,
      period,
    );
    const value = row?.n ?? 0;
    this.accountMonthCache.set(userId, { period, value });
    return value;
  }

  /** Generator jobs an account started this UTC day (finished ones; the job manager adds those still running). */
  accountDayJobs(userId: string): number {
    const period = utcDayStart();
    const cached = this.accountDayCache.get(userId);
    if (cached && cached.period === period) return cached.value;
    const row = this.db.get<{ n: number | null }>('SELECT SUM(jobs) AS n FROM usage_events WHERE user_id = ? AND time >= ? AND import_ref IS NULL', userId, period);
    const value = row?.n ?? 0;
    this.accountDayCache.set(userId, { period, value });
    return value;
  }

  keyUsage(keyId: string, range: UsageRange): KeyUsage {
    const { buckets, seconds } = RANGES[range];
    const end = Math.floor(nowS() / seconds) * seconds;
    const since = end - (buckets - 1) * seconds;
    const until = end + seconds;
    const rows = this.db.all<Row & { bucket: number; requests: number; failed: number; prompt: number; cached: number; output: number; jobs: number }>(
      `SELECT CAST(time / ? AS INTEGER) * ? AS bucket, COUNT(*) AS requests, SUM(failed) AS failed, SUM(prompt_tokens) AS prompt,
              SUM(cached_tokens) AS cached, SUM(output_tokens) AS output, SUM(jobs) AS jobs
       FROM usage_events WHERE key_id = ? AND time >= ? AND time < ? GROUP BY bucket`,
      seconds,
      seconds,
      keyId,
      since,
      until,
    );
    const byBucket = new Map(rows.map((row) => [row.bucket, row]));
    const series: UsageBucket[] = [];
    const totals = { requests: 0, failed_requests: 0, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0, jobs: 0 };
    for (let time = since; time < until; time += seconds) {
      const row = byBucket.get(time);
      const bucket: UsageBucket = {
        time,
        requests: row?.requests ?? 0,
        failed_requests: row?.failed ?? 0,
        prompt_tokens: row?.prompt ?? 0,
        cached_tokens: row?.cached ?? 0,
        output_tokens: row?.output ?? 0,
        jobs: row?.jobs ?? 0,
      };
      series.push(bucket);
      totals.requests += bucket.requests;
      totals.failed_requests += bucket.failed_requests;
      totals.prompt_tokens += bucket.prompt_tokens;
      totals.cached_tokens += bucket.cached_tokens;
      totals.output_tokens += bucket.output_tokens;
      totals.jobs += bucket.jobs;
    }
    const byModel = this.db.all<Row & { model: string; requests: number; prompt_tokens: number; cached_tokens: number; output_tokens: number }>(
      `SELECT COALESCE(model, 'unknown') AS model, COUNT(*) AS requests, SUM(prompt_tokens) AS prompt_tokens,
              SUM(cached_tokens) AS cached_tokens, SUM(output_tokens) AS output_tokens
       FROM usage_events WHERE key_id = ? AND time >= ? AND time < ? GROUP BY model ORDER BY requests DESC`,
      keyId,
      since,
      until,
    );
    return {
      key_id: keyId,
      range,
      since,
      until,
      bucket_seconds: seconds,
      totals,
      by_model: byModel.map((row) => ({
        model: row.model,
        requests: row.requests,
        prompt_tokens: row.prompt_tokens,
        cached_tokens: row.cached_tokens,
        output_tokens: row.output_tokens,
      })),
      series,
      month_tokens: this.monthTokens(keyId),
      day_jobs: this.dayJobs(keyId),
    };
  }

  /** Recent request records, newest first. Bodies are included only when asked for. */
  listRequests(options: { limit?: number; before?: number; keyId?: string; bodies?: boolean } = {}): RequestRecord[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.before) {
      where.push('time < ?');
      params.push(options.before);
    }
    if (options.keyId) {
      where.push('key_id = ?');
      params.push(options.keyId);
    }
    const rows = this.db.all<Row>(
      `SELECT * FROM requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY time DESC LIMIT ?`,
      ...params,
      limit,
    );
    return rows.map((row) => {
      const { stream, incognito, request_body: requestBody, response_body: responseBody, ...rest } = row;
      const record = { ...rest, stream: stream === 1, incognito: incognito === 1 } as unknown as RequestRecord;
      if (options.bodies) {
        record.request_body = (requestBody as string | null) ?? null;
        record.response_body = (responseBody as string | null) ?? null;
      }
      return record;
    });
  }

  /** Delete records older than `settings.logging.retention_days`. */
  prune(): { requests: number; events: number } {
    const horizon = nowS() - this.settings().logging.retention_days * 86400;
    return {
      requests: this.db.run('DELETE FROM requests WHERE time < ?', horizon).changes,
      events: this.db.run('DELETE FROM usage_events WHERE time < ?', horizon).changes,
    };
  }
}

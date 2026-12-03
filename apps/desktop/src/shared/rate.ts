/**
 * Combined output rate of the agents of one session (swarm and orchestrator sessions): tokens per second summed
 * over every agent that is generating, smoothed over a short window. Pure, so it is unit-tested.
 *
 * Live counting: each streamed text or thinking delta is one token (llama-server streams one token per chunk; a
 * speculative chunk with several tokens is caught up below). When the agent's response ends, its `usage` event
 * carries the real completion count: whatever the deltas missed is added then, so totals are the server's numbers.
 */
export interface AgentRate {
  id: string;
  /** Tokens per second over the window. */
  rate: number;
  /** Output tokens counted for this agent since the meter started. */
  total: number;
  generating: boolean;
}

export interface RateSnapshot {
  /** Sum of the agents' rates. */
  combined: number;
  /** Agents with output in the last `activeMs`. */
  generating: number;
  agents: AgentRate[];
  total: number;
}

interface Track {
  samples: [number, number][];
  total: number;
  /** Tokens counted from deltas since the last usage report. */
  sinceUsage: number;
  last: number;
}

export class RateMeter {
  private readonly tracks = new Map<string, Track>();

  constructor(
    /** Smoothing window. */
    private readonly windowMs = 2500,
    /** An agent counts as generating while it produced something this recently. */
    private readonly activeMs = 2000,
  ) {}

  private track(id: string): Track {
    let t = this.tracks.get(id);
    if (!t) {
      t = { samples: [], total: 0, sinceUsage: 0, last: 0 };
      this.tracks.set(id, t);
    }
    return t;
  }

  /** Output tokens of one agent at time `ts` (ms). */
  add(id: string, tokens: number, ts: number): void {
    if (tokens <= 0) return;
    const t = this.track(id);
    t.samples.push([ts, tokens]);
    t.total += tokens;
    t.sinceUsage += tokens;
    t.last = Math.max(t.last, ts);
    this.prune(t, ts);
  }

  /** The real completion count of the response that just ended: add what the deltas missed. */
  reconcile(id: string, completionTokens: number, ts: number): void {
    const t = this.track(id);
    const missed = completionTokens - t.sinceUsage;
    t.sinceUsage = 0;
    if (missed > 0) {
      // Spread over the window so the rate does not spike.
      t.samples.push([ts, missed]);
      t.total += missed;
      t.last = Math.max(t.last, ts);
    }
    this.prune(t, ts);
  }

  private prune(t: Track, now: number): void {
    const from = now - this.windowMs;
    let i = 0;
    while (i < t.samples.length && (t.samples[i] as [number, number])[0] <= from) i++;
    if (i) t.samples.splice(0, i);
  }

  snapshot(now: number): RateSnapshot {
    const agents: AgentRate[] = [];
    let combined = 0;
    let generating = 0;
    let total = 0;
    for (const [id, t] of this.tracks) {
      this.prune(t, now);
      const tokens = t.samples.reduce((n, [, k]) => n + k, 0);
      const rate = tokens / (this.windowMs / 1000);
      const active = now - t.last <= this.activeMs && t.samples.length > 0;
      if (active) generating += 1;
      combined += rate;
      total += t.total;
      agents.push({ id, rate, total: t.total, generating: active });
    }
    agents.sort((a, b) => b.rate - a.rate || a.id.localeCompare(b.id));
    return { combined, generating, agents, total };
  }

  /** Shown only while at least two agents generate at once. */
  static visible(s: RateSnapshot): boolean {
    return s.generating >= 2;
  }
}

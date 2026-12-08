/**
 * Charts for the session info panel's Usage section: the token mix of the whole session, and the prompt and output of
 * each recent model request. Prompt and output get a chart each, so neither needs a second scale (a prompt is often a
 * hundred times the output).
 */
import { StackedBar, StackedBars, type BarSegment } from '@moonpie/ui/charts';
import { formatTokens } from '@moonpie/ui/format';
import type { Usage } from '../../../shared/types';
import type { RequestUsage } from '../../../shared/transcript';

/** Requests drawn in the per-request charts (the newest). */
export const CHART_REQUESTS = 40;

/**
 * Whether the endpoint reported prompt-cache figures. A Moon-Pie server hides them from every caller (a key could
 * otherwise probe for another key's prompts through the shared cache), so after a few requests a total of 0 means
 * "not reported", not "nothing cached".
 */
export function cacheReported(usage: Pick<Usage, 'cachedTokens' | 'requests'>): boolean {
  return usage.cachedTokens > 0 || usage.requests < 2;
}

export const CACHE_HIDDEN_HINT =
  'The server does not tell clients how much of a prompt came from its cache, so other keys cannot probe for your prompts. Its own records keep the figure: see the key\'s Tokens chart in the web app (Keys) or Monitor > Usage.';

export function tokenMixSegments(usage: Usage, cached: boolean): BarSegment[] {
  const input = Math.max(0, usage.promptTokens - (cached ? usage.cachedTokens : 0));
  return [
    { id: 'input', label: cached ? 'New input' : 'Input', value: input, color: 'var(--mp-series-1)' },
    ...(cached ? [{ id: 'cached', label: 'Cached', value: usage.cachedTokens, color: 'var(--mp-series-3)' }] : []),
    { id: 'output', label: 'Output', value: usage.completionTokens, color: 'var(--mp-series-2)' },
  ];
}

export function UsageCharts({ usage, log, subagents }: { usage: Usage; log: readonly RequestUsage[]; subagents: number }) {
  const cached = cacheReported(usage);
  const total = usage.promptTokens + usage.completionTokens;
  const recent = log.slice(-CHART_REQUESTS);
  const first = log.length - recent.length + 1;
  const categories = recent.map((_, i) => `#${first + i}`);
  const whose = subagents > 0 ? ' (main agent)' : '';
  return (
    <div className="usage-charts" data-testid="usage-charts">
      {total > 0 && (
        <figure className="usage-charts__fig">
          <figcaption>Token mix</figcaption>
          <StackedBar segments={tokenMixSegments(usage, cached)} format={formatTokens} legend="inline" height={12} ariaLabel="Token mix of the session" />
        </figure>
      )}
      {recent.length > 0 && (
        <>
          <figure className="usage-charts__fig">
            <figcaption>Prompt per request{whose}</figcaption>
            <StackedBars
              categories={categories}
              series={
                cached
                  ? [
                      { id: 'new', label: 'New input', data: recent.map((r) => Math.max(0, r.prompt - r.cached)), color: 'var(--mp-series-1)' },
                      { id: 'cached', label: 'Cached', data: recent.map((r) => r.cached), color: 'var(--mp-series-3)' },
                    ]
                  : [{ id: 'input', label: 'Input', data: recent.map((r) => r.prompt), color: 'var(--mp-series-1)' }]
              }
              height={110}
              maxLabels={4}
              yFormat={formatTokens}
              ariaLabel={`Prompt tokens of the last ${recent.length} requests`}
            />
          </figure>
          <figure className="usage-charts__fig">
            <figcaption>Output per request{whose}</figcaption>
            <StackedBars
              categories={categories}
              series={[{ id: 'output', label: 'Output', data: recent.map((r) => r.output), color: 'var(--mp-series-2)' }]}
              height={90}
              maxLabels={4}
              yFormat={formatTokens}
              ariaLabel={`Output tokens of the last ${recent.length} requests`}
            />
          </figure>
          {log.length > recent.length && <p className="usage-charts__note">Last {recent.length} of {log.length} requests.</p>}
        </>
      )}
    </div>
  );
}

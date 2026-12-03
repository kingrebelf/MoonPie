import type { MetricDef } from '@moonpie/shared';
import type { MetricPoint } from './hooks.js';

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** `gpu.temp_c` becomes `moonpie_gpu_temp_c`. Anything outside `[a-zA-Z0-9_]` becomes `_`. */
export function prometheusName(metric: string): string {
  return `moonpie_${metric.replace(/[^a-zA-Z0-9_]/g, '_')}`;
}

/**
 * Prometheus text exposition (version 0.0.4) of the latest value of every metric. Metrics are grouped under one
 * HELP and TYPE each, as the format requires, and a point whose metric is not in the catalogue is left out.
 */
export function renderPrometheus(points: readonly MetricPoint[], catalogue: readonly MetricDef[], extra: { name: string; help: string; type: 'gauge' | 'counter'; samples: { labels?: Record<string, string>; value: number }[] }[] = []): string {
  const byMetric = new Map<string, MetricPoint[]>();
  for (const point of points) {
    if (!Number.isFinite(point.value)) continue;
    byMetric.set(point.metric, [...(byMetric.get(point.metric) ?? []), point]);
  }
  const lines: string[] = [];
  const sample = (name: string, labels: Record<string, string | number> | undefined, value: number): string => {
    const pairs = Object.entries(labels ?? {}).map(([key, inner]) => `${key.replace(/[^a-zA-Z0-9_]/g, '_')}="${escapeLabel(String(inner))}"`);
    return `${name}${pairs.length ? `{${pairs.join(',')}}` : ''} ${value}`;
  };
  for (const def of catalogue) {
    const list = byMetric.get(def.name);
    if (!list?.length) continue;
    const name = prometheusName(def.name);
    lines.push(`# HELP ${name} ${def.description.replace(/\\/g, '\\\\').replace(/\n/g, ' ')} (${def.unit})`, `# TYPE ${name} ${def.type}`);
    const seen = new Set<string>();
    for (const point of list) {
      const line = sample(name, point.labels, point.value);
      const key = line.slice(0, line.lastIndexOf(' '));
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(line);
    }
  }
  for (const metric of extra) {
    if (!metric.samples.length) continue;
    lines.push(`# HELP ${metric.name} ${metric.help}`, `# TYPE ${metric.name} ${metric.type}`);
    for (const entry of metric.samples) lines.push(sample(metric.name, entry.labels, entry.value));
  }
  return `${lines.join('\n')}\n`;
}

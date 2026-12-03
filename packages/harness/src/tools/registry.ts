import type { LlmToolSpec } from '../llm/client.js';
import { toolParameters } from './args.js';
import type { Tool } from './types.js';

/** Holds the tools an agent can call. Hosts may register their own. */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly disabled = new Set<string>();

  constructor(tools: Tool[] = []) {
    for (const t of tools) this.register(t);
  }

  register(tool: Tool): this {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(tool.name)) throw new Error(`Invalid tool name "${tool.name}"`);
    this.tools.set(tool.name, tool);
    return this;
  }

  unregister(name: string): boolean {
    this.disabled.delete(name);
    return this.tools.delete(name);
  }

  /** Remove every tool whose name starts with the prefix (used for MCP servers). */
  unregisterPrefix(prefix: string): void {
    for (const name of [...this.tools.keys()]) if (name.startsWith(prefix)) this.unregister(name);
  }

  enable(name: string): void {
    this.disabled.delete(name);
  }

  disable(name: string): void {
    this.disabled.add(name);
  }

  setEnabled(name: string, enabled: boolean): void {
    if (enabled) this.enable(name);
    else this.disable(name);
  }

  isEnabled(name: string): boolean {
    return this.tools.has(name) && !this.disabled.has(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Enabled tool by exact name. */
  get(name: string): Tool | undefined {
    return this.disabled.has(name) ? undefined : this.tools.get(name);
  }

  /** Like `get`, but tolerates wrong case and `-`/`_` differences. */
  resolve(name: string): Tool | undefined {
    const exact = this.get(name);
    if (exact) return exact;
    const norm = (s: string) => s.toLowerCase().replace(/[-_.\s]/g, '');
    const wanted = norm(name);
    const hits = this.list().filter((t) => norm(t.name) === wanted);
    return hits.length === 1 ? hits[0] : undefined;
  }

  /** Enabled tools, in registration order. */
  list(): Tool[] {
    return [...this.tools.values()].filter((t) => !this.disabled.has(t.name));
  }

  /** All registered tools with their enabled state. */
  describe(): { name: string; description: string; enabled: boolean }[] {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, enabled: !this.disabled.has(t.name) }));
  }

  /** Closest enabled tool names to a wrong name, for corrective errors. */
  suggest(name: string, max = 3): string[] {
    const wanted = name.toLowerCase();
    return this.list()
      .map((t) => ({ name: t.name, d: editDistance(wanted, t.name.toLowerCase()), sub: t.name.toLowerCase().includes(wanted) || wanted.includes(t.name.toLowerCase()) }))
      .filter((x) => x.sub || x.d <= Math.max(2, Math.floor(x.name.length / 2)))
      .sort((a, b) => Number(b.sub) - Number(a.sub) || a.d - b.d)
      .slice(0, max)
      .map((x) => x.name);
  }

  toOpenAITools(): LlmToolSpec[] {
    return this.list().map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: toolParameters(t) } }));
  }

  /** Shallow copy with the same tools and disabled set. */
  clone(): ToolRegistry {
    const copy = new ToolRegistry([...this.tools.values()]);
    for (const d of this.disabled) copy.disable(d);
    return copy;
  }
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}

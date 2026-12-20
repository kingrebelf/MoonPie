/**
 * The frontier CLIs on this PC (docs/FRONTIER-CLIS.md, "On your own PC"): Claude Code, Codex and Antigravity
 * installed here and signed in with this person's own subscriptions. They are offered as models `pc:claude-code`,
 * `pc:codex` and `pc:antigravity`. A session on one runs the CLI in the session's folder; its approvals come to the
 * app's own approvals inbox, like any agent's. Nothing goes through the server, except that the CLI gets the
 * server's MCP tools (local agents and models, the studios) when the app has a server.
 */
import { FRONTIER_LABELS, FrontierAgent, findFrontierBinary, frontierContext, frontierModels, frontierVersion, type FrontierModelChoice, type FrontierProvider, type HarnessEventListener, type PermissionMode, type SessionHandle, type TodoItem, type TranscriptMessage } from '@moonpie/harness';
import type { ModelInfo } from '../shared/types.js';
import type { ServerAuth } from './server-api.js';

export const PC_PREFIX = 'pc:';

const MODEL_OF: Record<FrontierProvider, string> = { claude: 'claude-code', codex: 'codex', gemini: 'antigravity' };
/** Context window of a CLI's default model (Claude Code's models all run 1M, Dec 2026). */
const CONTEXT: Record<FrontierProvider, number> = { claude: 1_000_000, codex: 272_000, gemini: 1_000_000 };

/** `pc:claude-code` (or `pc:claude-code:opus`) to the provider and the CLI's own model; null for other models. */
export function parsePcModel(id: string | null | undefined): { provider: FrontierProvider; model: string | null } | null {
  if (!id || !id.startsWith(PC_PREFIX)) return null;
  const [base, ...rest] = id.slice(PC_PREFIX.length).split(':');
  const provider = (Object.keys(MODEL_OF) as FrontierProvider[]).find((p) => MODEL_OF[p] === base);
  return provider ? { provider, model: rest.join(':') || null } : null;
}

interface Found {
  binary: string;
  version: string | null;
}

let cache: { at: number; found: Partial<Record<FrontierProvider, Found>> } | null = null;
let pending: Promise<void> | null = null;

/** Look for the CLIs (cached for 5 minutes; `force` looks again). */
export async function detectPcClis(force = false): Promise<Partial<Record<FrontierProvider, Found>>> {
  if (cache && !force && Date.now() - cache.at < 5 * 60_000) return cache.found;
  pending ??= (async () => {
    const found: Partial<Record<FrontierProvider, Found>> = {};
    for (const provider of Object.keys(MODEL_OF) as FrontierProvider[]) {
      const binary = await findFrontierBinary(provider).catch(() => null);
      if (binary) found[provider] = { binary, version: await frontierVersion(binary).catch(() => null) };
    }
    cache = { at: Date.now(), found };
  })().finally(() => {
    pending = null;
  });
  await pending;
  return cache?.found ?? {};
}

const choiceCache = new Map<FrontierProvider, { at: number; models: FrontierModelChoice[] }>();

/** The CLI's own models (its list, cached for 10 minutes; an empty list when it does not say). */
async function choicesOf(provider: FrontierProvider, binary: string): Promise<FrontierModelChoice[]> {
  const hit = choiceCache.get(provider);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.models;
  const models = await frontierModels(provider, binary).catch(() => []);
  choiceCache.set(provider, { at: Date.now(), models });
  return models;
}

/** Model entries for the CLIs installed on this PC: each CLI's plain entry, then its own models, under its heading. */
export async function pcModels(): Promise<ModelInfo[]> {
  const found = await detectPcClis();
  const out: ModelInfo[] = [];
  for (const provider of Object.keys(found) as FrontierProvider[]) {
    const group = `${FRONTIER_LABELS[provider]} (this PC)`;
    const base = `${PC_PREFIX}${MODEL_OF[provider]}`;
    const common = { vision: true, contextWindow: CONTEXT[provider], engine: 'cli-on-this-pc', group };
    out.push({ id: base, label: group, choice: null, ...common });
    for (const choice of await choicesOf(provider, found[provider]!.binary)) {
      out.push({ id: `${base}:${choice.id}`, label: `${group} · ${choice.label}`, choice: choice.label, description: choice.description ?? null, ...common, contextWindow: choice.context ?? CONTEXT[provider] });
    }
  }
  return out;
}

export interface PcAgentOptions {
  model: string;
  cwd: string;
  permissionMode: PermissionMode;
  session?: SessionHandle;
  initialMessages?: TranscriptMessage[];
  initialTodos?: TodoItem[];
  onEvent: HarnessEventListener;
  /** The app's server, whose MCP tools the CLI gets. */
  server: ServerAuth | null;
  /** Nobody is watching (a scheduled run): Gemini on a personal plan refuses. */
  unattended: boolean;
}

/** An agent whose loop is a CLI on this PC. Throws with a plain reason when the CLI is missing or may not run. */
export async function createPcAgent(options: PcAgentOptions): Promise<FrontierAgent> {
  const target = parsePcModel(options.model);
  if (!target) throw new Error(`${options.model} is not a CLI on this PC`);
  if (target.provider === 'gemini' && options.unattended) {
    throw new Error('Antigravity only answers when you drive it on a personal Google plan, so it cannot run on a schedule.');
  }
  const found = (await detectPcClis())[target.provider] ?? (await detectPcClis(true))[target.provider];
  if (!found) throw new Error(`${FRONTIER_LABELS[target.provider]} is not installed on this PC.`);
  const mcp = options.server?.apiKey ? { name: 'moonpie', url: `${options.server.url.replace(/\/+$/, '')}/mcp`, headers: { Authorization: `Bearer ${options.server.apiKey}` } } : null;
  const systemAppend = frontierContext({
    provider: target.provider,
    surface: 'agent',
    ...(mcp ? { mcpServerName: mcp.name } : {}),
    localModels: [],
    otherFrontier: [],
    extra: 'You run on the person\'s own PC from the Moon-Pie desktop app, in the session\'s folder.',
  });
  return new FrontierAgent({
    provider: target.provider,
    driver: {
      binary: found.binary,
      cwd: options.cwd,
      // The person's own environment: their sign-ins and settings.
      env: process.env,
      ...(target.model ? { model: target.model } : {}),
      systemAppend,
      ...(mcp ? { mcpServers: [mcp] } : {}),
      clientName: 'moonpie-desktop',
      clientVersion: '1',
    },
    permissionMode: options.permissionMode,
    ...(options.session ? { session: options.session } : {}),
    ...(options.initialMessages ? { initialMessages: options.initialMessages } : {}),
    ...(options.initialTodos ? { initialTodos: options.initialTodos } : {}),
    onEvent: options.onEvent,
    contextWindow: CONTEXT[target.provider],
  });
}

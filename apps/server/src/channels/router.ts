import { errorMessage } from '../util/misc.js';
import { oneLine } from './format.js';

/**
 * The router: which session should this chat message go to?
 *
 * A small step with the default model (through the gateway, accounted to the linked identity) that sees the chat's
 * current session, the identity's recent sessions and projects (plus schedules and fleets through tools) and calls
 * `route` once. Its answer is checked against what the identity may see; anything it gets wrong, and any failure
 * of the model, falls back to plain rules (`fallbackDecision`). The router never runs anything itself: it only
 * picks where the message goes.
 */

export type MediaKind = 'image' | 'sound' | 'video' | 'speech';

export type RouteDecision =
  | { action: 'continue' }
  | { action: 'switch'; session_id: string }
  | { action: 'new'; project_id: string | null; title?: string }
  | { action: 'ask_project'; question: string; project_ids: string[] }
  | { action: 'status' }
  | { action: 'answer'; text: string }
  | { action: 'oneoff'; kind: MediaKind; prompt: string };

export interface RouterSession {
  id: string;
  title: string;
  project_id: string;
  project: string;
  state: string;
  /** Seconds since the last activity. */
  idle_s: number;
  /** The end of its last answer, when this chat saw one. */
  note: string | null;
}

export interface RouterProject {
  id: string;
  name: string;
  description: string;
  sessions: number;
}

export interface RouterInput {
  text: string;
  hasImages: boolean;
  current: RouterSession | null;
  sessions: RouterSession[];
  projects: RouterProject[];
  media: MediaKind[];
}

export interface RouterTools {
  listSchedules?: () => Promise<{ name: string; enabled: boolean; next: string | null; last: string | null }[] | null>;
  listFleets?: () => { name: string; state: string; done: number; total: number }[];
}

export interface ChatCompletion {
  content: string | null;
  tool_calls: { id: string; function: { name: string; arguments: string } }[];
}

/** One chat completion with tools (the gateway call, or a test double). */
export type Complete = (body: { messages: unknown[]; tools: unknown[]; tool_choice?: unknown; max_tokens?: number; temperature?: number }, signal: AbortSignal) => Promise<ChatCompletion>;

const SYSTEM = `You route a chat message to the right agent session on a Moon-Pie server. You never answer the task yourself.
Call the tool "route" exactly once with one of these actions:
- "continue": the message belongs to the current session (follow-ups, answers, "yes", "go on", corrections).
- "switch": the message is about one of the listed sessions other than the current one (give session_id).
- "new": the message starts new work (give project_id of the project it belongs in, and a short title). If it is not clear which project, use "ask_project" instead.
- "ask_project": new work, but several projects fit; give a short question and the candidate project_ids.
- "status": a question about what is running, queued, the GPUs, or how sessions are doing.
- "answer": only for greetings or a question about you (the router) that needs no agent; give the reply text.
- "oneoff": a quick media request ("make an image of a cat", "say hello in a voice") when that kind is available; give kind and prompt.
Prefer "continue" when the current session fits. Use list_* tools only if you need more than you were given.`;

const ROUTE_TOOL = {
  type: 'function',
  function: {
    name: 'route',
    description: 'Decide where the message goes.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['continue', 'switch', 'new', 'ask_project', 'status', 'answer', 'oneoff'] },
        session_id: { type: 'string' },
        project_id: { type: 'string' },
        project_ids: { type: 'array', items: { type: 'string' } },
        title: { type: 'string' },
        question: { type: 'string' },
        text: { type: 'string' },
        kind: { type: 'string', enum: ['image', 'sound', 'video', 'speech'] },
        prompt: { type: 'string' },
      },
      required: ['action'],
    },
  },
};

function tool(name: string, description: string): unknown {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties: { query: { type: 'string', description: 'Optional words to filter by' } } } } };
}

const age = (seconds: number): string => (seconds < 90 ? 'just now' : seconds < 5400 ? `${Math.round(seconds / 60)} min ago` : seconds < 129_600 ? `${Math.round(seconds / 3600)} h ago` : `${Math.round(seconds / 86_400)} d ago`);

function describeSession(session: RouterSession): Record<string, unknown> {
  return { id: session.id, title: session.title, project: session.project, project_id: session.project_id, state: session.state, last_activity: age(session.idle_s), ...(session.note ? { last_answer: oneLine(session.note, 160) } : {}) };
}

/** Words that ask for something other than the current conversation. */
const SWITCH_CUES = /\b(new (session|task|chat|project)|start (a )?(new|fresh)|switch (to|over)|other session|another session|go back to|back to the|status|what'?s running|what is running|queue|gpus?)\b/i;
const STATUS_CUES = /^\s*(status|what'?s (running|up|happening|going on)|what is running|how are (my )?(agents|sessions)( doing)?|is anything running)\b/i;

/** May the message skip the router and go straight to the current session? */
export function stickyContinue(input: RouterInput, stickyS: number): boolean {
  if (!input.current || stickyS <= 0) return false;
  if (input.current.idle_s > stickyS) return false;
  return !SWITCH_CUES.test(input.text);
}

/** The plain rules, used when the model is off, unavailable, slow, or answered something unusable. */
export function fallbackDecision(input: RouterInput): RouteDecision {
  if (STATUS_CUES.test(input.text)) return { action: 'status' };
  if (input.current) return { action: 'continue' };
  if (input.projects.length === 0) return { action: 'new', project_id: null };
  if (input.projects.length === 1) return { action: 'new', project_id: (input.projects[0] as RouterProject).id };
  // Several projects: a name in the message picks one.
  const named = input.projects
    .filter((project) => project.name.length >= 3 && input.text.toLowerCase().includes(project.name.toLowerCase()))
    .sort((a, b) => b.name.length - a.name.length);
  // "site-builder" also contains "site": the longest name wins when it holds every other match.
  const longest = named[0];
  if (longest && named.every((project) => longest.name.toLowerCase().includes(project.name.toLowerCase()))) return { action: 'new', project_id: longest.id };
  return { action: 'ask_project', question: 'Which project is this for?', project_ids: input.projects.slice(0, 8).map((project) => project.id) };
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw || '{}') as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Check the model's decision against what the identity may see; null when it is unusable. */
export function validateDecision(raw: Record<string, unknown>, input: RouterInput): RouteDecision | null {
  const sessions = new Set([...(input.current ? [input.current.id] : []), ...input.sessions.map((session) => session.id)]);
  const projects = new Set(input.projects.map((project) => project.id));
  const text = (key: string): string => (typeof raw[key] === 'string' ? (raw[key] as string).trim() : '');
  switch (raw.action) {
    case 'continue':
      return input.current ? { action: 'continue' } : null;
    case 'switch': {
      const id = text('session_id');
      if (!sessions.has(id)) return null;
      return input.current?.id === id ? { action: 'continue' } : { action: 'switch', session_id: id };
    }
    case 'new': {
      const id = text('project_id');
      if (id && !projects.has(id)) return null;
      if (!id && input.projects.length > 1) return null;
      return { action: 'new', project_id: id || (input.projects[0]?.id ?? null), ...(text('title') ? { title: text('title').slice(0, 80) } : {}) };
    }
    case 'ask_project': {
      const ids = (Array.isArray(raw.project_ids) ? raw.project_ids : []).filter((id): id is string => typeof id === 'string' && projects.has(id));
      const candidates = ids.length >= 2 ? ids : input.projects.slice(0, 8).map((project) => project.id);
      if (candidates.length === 0) return { action: 'new', project_id: null };
      if (candidates.length === 1) return { action: 'new', project_id: candidates[0] as string };
      return { action: 'ask_project', question: text('question').slice(0, 200) || 'Which project is this for?', project_ids: candidates };
    }
    case 'status':
      return { action: 'status' };
    case 'answer':
      return text('text') ? { action: 'answer', text: text('text').slice(0, 2000) } : null;
    case 'oneoff': {
      const kind = input.media.find((candidate) => candidate === text('kind'));
      if (!kind) return null;
      return { action: 'oneoff', kind, prompt: text('prompt') || input.text };
    }
    default:
      return null;
  }
}

export interface RouterResult {
  decision: RouteDecision;
  /** `model` when the model decided, `fallback` when the rules did (and why). */
  by: 'model' | 'sticky' | 'fallback';
  reason?: string;
}

export async function routeMessage(input: RouterInput, complete: Complete | null, tools: RouterTools, options: { timeoutS: number; maxSteps: number; stickyS: number }): Promise<RouterResult> {
  if (stickyContinue(input, options.stickyS)) return { decision: { action: 'continue' }, by: 'sticky' };
  if (!complete) return { decision: fallbackDecision(input), by: 'fallback', reason: 'router off' };
  const signal = AbortSignal.timeout(options.timeoutS * 1000);
  const context = {
    current_session: input.current ? describeSession(input.current) : null,
    recent_sessions: input.sessions.slice(0, 12).map(describeSession),
    projects: input.projects.slice(0, 20).map((project) => ({ id: project.id, name: project.name, description: oneLine(project.description, 100), sessions: project.sessions })),
    media_available: input.media,
  };
  const messages: unknown[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Context:\n${JSON.stringify(context)}\n\nMessage${input.hasImages ? ' (with pictures attached)' : ''}:\n${input.text.slice(0, 4000)}` },
  ];
  const toolList: unknown[] = [ROUTE_TOOL, tool('list_projects', 'All projects you may use.'), tool('list_sessions', 'More of your sessions (title, project, state, last activity).')];
  if (tools.listSchedules) toolList.push(tool('list_schedules', 'Scheduled tasks: name, on or paused, next and last run.'));
  if (tools.listFleets) toolList.push(tool('list_fleets', 'Fleets (batches of agent tasks) and their progress.'));
  try {
    for (let step = 0; step < options.maxSteps; step += 1) {
      const last = step === options.maxSteps - 1;
      const answer = await complete({ messages, tools: last ? [ROUTE_TOOL] : toolList, tool_choice: 'auto', max_tokens: 400, temperature: 0 }, signal);
      const calls = answer.tool_calls ?? [];
      const route = calls.find((call) => call.function.name === 'route');
      if (route) {
        const decision = validateDecision(parseArgs(route.function.arguments), input);
        return decision ? { decision, by: 'model' } : { decision: fallbackDecision(input), by: 'fallback', reason: 'the router chose something that does not exist' };
      }
      if (calls.length === 0) return { decision: fallbackDecision(input), by: 'fallback', reason: 'the router did not call route' };
      messages.push({ role: 'assistant', content: answer.content ?? '', tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: call.function })) });
      for (const call of calls) {
        const query = String(parseArgs(call.function.arguments).query ?? '').toLowerCase();
        const match = (value: string): boolean => !query || value.toLowerCase().includes(query);
        let result: unknown;
        if (call.function.name === 'list_projects') result = input.projects.filter((project) => match(project.name + project.description));
        else if (call.function.name === 'list_sessions') result = input.sessions.filter((session) => match(session.title + session.project)).map(describeSession);
        else if (call.function.name === 'list_schedules' && tools.listSchedules) result = (await tools.listSchedules()) ?? [];
        else if (call.function.name === 'list_fleets' && tools.listFleets) result = tools.listFleets();
        else result = { error: 'unknown tool' };
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 6000) });
      }
    }
    return { decision: fallbackDecision(input), by: 'fallback', reason: 'the router ran out of steps' };
  } catch (error) {
    return { decision: fallbackDecision(input), by: 'fallback', reason: errorMessage(error) };
  }
}

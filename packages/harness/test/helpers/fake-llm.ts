import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ScriptedToolCall {
  name: string;
  /** Object (serialised for you) or a raw string to send verbatim, e.g. malformed JSON. */
  arguments: Record<string, unknown> | string;
  id?: string;
}

export interface ScriptedResponse {
  content?: string;
  reasoning?: string;
  toolCalls?: ScriptedToolCall[];
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null;
  /** HTTP error instead of a stream. */
  status?: number;
  errorBody?: unknown;
  headers?: Record<string, string>;
  /** Wait before sending anything. */
  delayMs?: number;
  /** Wait between chunks. */
  chunkDelayMs?: number;
  /** SSE comments sent before the first data chunk (e.g. `queue position=2`). */
  comments?: string[];
  /** Send the content, then never finish the stream. */
  hang?: boolean;
  /** Drop the connection after this many content chunks. */
  dropAfterChunks?: number;
  /** Size of content pieces. Default 12 characters. */
  chunkSize?: number;
}

export interface RecordedRequest {
  index: number;
  body: any;
  headers: http.IncomingHttpHeaders;
  /** Text of the last message with role user. */
  lastUser: string;
  /** Text of the system message. */
  system: string;
}

export type Responder = (req: RecordedRequest) => ScriptedResponse | Promise<ScriptedResponse>;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p: any) => (p?.type === 'text' ? p.text : '[image]')).join('');
  return '';
}

/**
 * Scripted OpenAI-compatible `/v1/chat/completions` server that streams SSE.
 * Queue responses with `enqueue`, or set `responder` to answer based on the request.
 */
export class FakeLlmServer {
  readonly requests: RecordedRequest[] = [];
  responder: Responder | null = null;
  private readonly queue: ScriptedResponse[] = [];
  private server: http.Server | null = null;
  private readonly sockets = new Set<import('node:net').Socket>();
  /** Requests currently being answered. */
  active = 0;
  maxActive = 0;
  url = '';

  enqueue(...responses: ScriptedResponse[]): this {
    this.queue.push(...responses);
    return this;
  }

  get pending(): number {
    return this.queue.length;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
    return this;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages: any[] = body.messages ?? [];
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const recorded: RecordedRequest = {
      index: this.requests.length,
      body,
      headers: req.headers,
      lastUser: textOf(lastUser?.content),
      system: textOf(messages.find((m) => m.role === 'system')?.content),
    };
    this.requests.push(recorded);
    const script: ScriptedResponse = this.responder ? await this.responder(recorded) : (this.queue.shift() ?? { content: '(fake server: no scripted response left)' });

    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      if (script.delayMs) await sleep(script.delayMs);
      if (closed) return;
      if (script.status && script.status >= 400) {
        res.writeHead(script.status, { 'content-type': 'application/json', ...(script.headers ?? {}) });
        res.end(JSON.stringify(script.errorBody ?? { error: { message: `scripted error ${script.status}`, type: 'server_error' } }));
        return;
      }
      const id = `chatcmpl-${recorded.index}`;
      // A non-streaming request (`stream: false`) gets one JSON answer with the scripted text.
      if (body.stream === false && !script.toolCalls?.length) {
        res.writeHead(200, { 'content-type': 'application/json', ...(script.headers ?? {}) });
        res.end(JSON.stringify({ id, object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: script.content ?? '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', ...(script.headers ?? {}) });
      const send = (delta: Record<string, unknown>, finish: string | null = null) => {
        if (closed) return;
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      const pause = async () => {
        if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
      };
      for (const comment of script.comments ?? []) res.write(`: ${comment}\n\n`);
      send({ role: 'assistant' });
      const size = script.chunkSize ?? 12;
      if (script.reasoning) {
        for (let i = 0; i < script.reasoning.length; i += size) {
          send({ reasoning_content: script.reasoning.slice(i, i + size) });
          await pause();
        }
      }
      let sent = 0;
      const content = script.content ?? '';
      for (let i = 0; i < content.length; i += size) {
        if (closed) return;
        send({ content: content.slice(i, i + size) });
        sent++;
        if (script.dropAfterChunks !== undefined && sent >= script.dropAfterChunks) {
          await sleep(40); // let the chunk reach the client before the connection dies
          res.destroy();
          return;
        }
        await pause();
      }
      if (script.hang) {
        await new Promise<void>((resolve) => res.on('close', () => resolve()));
        return;
      }
      const calls = script.toolCalls ?? [];
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]!;
        const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments);
        send({ tool_calls: [{ index: i, id: call.id ?? `call_${recorded.index}_${i}`, type: 'function', function: { name: call.name, arguments: '' } }] });
        for (let j = 0; j < args.length; j += 16) {
          send({ tool_calls: [{ index: i, function: { arguments: args.slice(j, j + 16) } }] });
          await pause();
        }
      }
      send({}, script.finishReason ?? (calls.length > 0 ? 'tool_calls' : 'stop'));
      if (script.usage !== null) {
        const promptTokens = script.usage?.prompt_tokens ?? Math.ceil(JSON.stringify(messages).length / 4);
        const completionTokens = script.usage?.completion_tokens ?? Math.ceil((content.length + JSON.stringify(calls).length) / 4);
        res.write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            choices: [],
            usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens, prompt_tokens_details: { cached_tokens: script.usage?.cached_tokens ?? 0 } },
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    } finally {
      this.active--;
    }
  }
}

/** Tool result messages (role tool) in a recorded request, in order. */
export function toolResults(req: RecordedRequest): { id: string; content: string }[] {
  return (req.body.messages as any[]).filter((m) => m.role === 'tool').map((m) => ({ id: m.tool_call_id, content: textOf(m.content) }));
}

/** Check the OpenAI invariant: every assistant tool call is answered by a tool message before the next non-tool message. */
export function assertWellFormed(messages: any[]): void {
  let pending = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!pending.has(m.tool_call_id)) throw new Error(`tool result ${m.tool_call_id} has no matching call`);
      pending.delete(m.tool_call_id);
      continue;
    }
    if (pending.size > 0) throw new Error(`tool calls without results: ${[...pending].join(', ')}`);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      pending = new Set(m.tool_calls.map((t: any) => t.id));
      for (const t of m.tool_calls) JSON.parse(t.function.arguments); // must be valid JSON
    }
  }
  if (pending.size > 0) throw new Error(`tool calls without results at end: ${[...pending].join(', ')}`);
}

import type { ServerResponse } from 'node:http';
import type { WatchdogEvent } from '@moonpie/shared';
import { randomId, randomToken } from '../util/crypto.js';

/**
 * Open event streams: `GET /api/watchdog/events` (web UI, desktop app) and the push topic. Each writer gets every
 * event as it happens; a heartbeat comment every 25 s keeps proxies (Cloudflare drops idle streams at 100 s) open.
 */
export class EventStreams<T> {
  private readonly clients = new Set<{ res: ServerResponse; format: 'sse' | 'json' }>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private readonly encode: (item: T, format: 'sse' | 'json') => string, private readonly keepalive: (format: 'sse' | 'json') => string) {}

  get size(): number {
    return this.clients.size;
  }

  add(res: ServerResponse, format: 'sse' | 'json', backlog: T[] = []): void {
    res.writeHead(200, {
      'Content-Type': format === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    const client = { res, format };
    this.clients.add(client);
    res.write(format === 'sse' ? 'retry: 5000\n\n' : this.keepalive('json'));
    for (const item of backlog) res.write(this.encode(item, format));
    res.once('close', () => this.clients.delete(client));
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const entry of this.clients) entry.res.write(this.keepalive(entry.format));
      }, 25_000);
      this.heartbeat.unref();
    }
  }

  publish(item: T): void {
    for (const client of this.clients) {
      // A client whose socket is full misses this one rather than buffering without bound.
      if (client.res.writableLength > 1_000_000) continue;
      client.res.write(this.encode(item, client.format));
    }
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const client of this.clients) client.res.end();
    this.clients.clear();
  }
}

/** The web UI's and desktop app's stream: `event: notification` with a `WatchdogEvent`. */
export function eventStreams(): EventStreams<WatchdogEvent & { id: string }> {
  return new EventStreams(
    (item) => `id: ${item.id}\nevent: notification\ndata: ${JSON.stringify(item)}\n\n`,
    () => ': hb\n\n',
  );
}

/** One message on the push topic, in ntfy's JSON message format (docs.ntfy.sh/subscribe/api). */
export interface NtfyMessage {
  id: string;
  time: number;
  expires?: number;
  event: 'message' | 'open' | 'keepalive';
  topic: string;
  title?: string;
  message?: string;
  priority?: number;
  tags?: string[];
  click?: string;
}

const PRIORITY = { critical: 5, warning: 4, info: 3 } as const;
const TAGS = { critical: ['rotating_light'], warning: ['warning'], info: ['information_source'] } as const;
const KEEP = 200;
const KEEP_S = 12 * 3600;

/**
 * A private push topic served by Moon-Pie itself, compatible with the ntfy app's subscribe API (JSON stream and SSE,
 * with `?poll=1` and `?since=`): in the app, add a subscription with "Use another server" = this server's public URL
 * + `/ntfy` and the topic name. No account anywhere, nothing leaves the server except to the subscriber. The topic
 * name is the secret (24 random characters); `rotate()` makes a new one and cuts every old subscriber off.
 */
export class PushTopic {
  private messages: NtfyMessage[] = [];
  readonly streams: EventStreams<NtfyMessage>;

  constructor(private topicName: () => string | null) {
    this.streams = new EventStreams(
      (item, format) => (format === 'sse' ? `id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item)}\n\n` : `${JSON.stringify(item)}\n`),
      (format) => {
        const keepalive: NtfyMessage = { id: randomId(12), time: Math.floor(Date.now() / 1000), event: 'keepalive', topic: this.topicName() ?? '' };
        return format === 'sse' ? `event: keepalive\ndata: ${JSON.stringify(keepalive)}\n\n` : `${JSON.stringify(keepalive)}\n`;
      },
    );
  }

  static newTopic(): string {
    return `mp${randomToken(18).replace(/[^A-Za-z0-9]/g, '').slice(0, 22)}`;
  }

  matches(topic: string): boolean {
    const name = this.topicName();
    return !!name && topic.length === name.length && topic === name;
  }

  publish(event: WatchdogEvent, link: string | null, now: number): NtfyMessage {
    const message: NtfyMessage = {
      id: randomId(12),
      time: Math.floor(now),
      expires: Math.floor(now + KEEP_S),
      event: 'message',
      topic: this.topicName() ?? '',
      title: event.title,
      message: event.body.slice(0, 3800),
      priority: event.event === 'resolved' ? 3 : PRIORITY[event.severity],
      tags: event.event === 'resolved' ? ['white_check_mark'] : [...TAGS[event.severity]],
      ...(link ? { click: link } : {}),
    };
    this.messages.push(message);
    this.messages = this.messages.filter((entry) => entry.time >= now - KEEP_S).slice(-KEEP);
    this.streams.publish(message);
    return message;
  }

  /** Messages after `since` (`all`, a message id, or epoch seconds / a duration such as `10m` back). */
  since(since: string | undefined, now: number): NtfyMessage[] {
    if (!since) return [];
    if (since === 'all') return this.messages;
    const byId = this.messages.findIndex((entry) => entry.id === since);
    if (byId >= 0) return this.messages.slice(byId + 1);
    const duration = /^(\d+)([smhd])$/.exec(since);
    const from = duration ? now - Number(duration[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[duration[2] as 's' | 'm' | 'h' | 'd'] : Number(since);
    return Number.isFinite(from) ? this.messages.filter((entry) => entry.time > from) : [];
  }

  close(): void {
    this.streams.close();
  }
}

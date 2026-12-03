import type { ServerResponse } from 'node:http';

interface Client {
  res: ServerResponse;
  /** `full`: every message is a whole snapshot (simple clients). `frames`: snapshot once, then fast/slow frames. */
  mode: 'frames' | 'full';
  /** The socket buffer is full: skip frames until it drains, then resend a whole snapshot. */
  blocked: boolean;
  blockedSince: number;
  needsSnapshot: boolean;
  lastWrite: number;
}

export interface StreamOptions {
  heartbeatMs?: number;
  /** A client that stays blocked this long is disconnected. */
  maxBlockedMs?: number;
  maxClients?: number;
  now?: () => number;
}

/**
 * Fan-out of the sampler's frames to SSE clients. The sampler runs once however many clients watch; each frame is
 * serialised once and the same string is written to everyone. A slow client never holds memory: while its socket is
 * full it gets nothing, and when it drains it gets one fresh snapshot.
 */
export class StreamHub {
  private readonly clients = new Set<Client>();
  private readonly heartbeat: NodeJS.Timeout;
  private readonly now: () => number;
  private readonly heartbeatMs: number;
  private readonly maxBlockedMs: number;
  private readonly maxClients: number;
  private readonly countListeners = new Set<(count: number) => void>();
  /** Serialised frames sent, for tests and the self-metrics. */
  framesSerialised = 0;

  constructor(
    private readonly snapshotJson: () => string | null,
    options: StreamOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.maxBlockedMs = options.maxBlockedMs ?? 30_000;
    this.maxClients = options.maxClients ?? 64;
    this.heartbeat = setInterval(() => this.beat(), Math.max(250, Math.floor(this.heartbeatMs / 3)));
    this.heartbeat.unref();
  }

  get size(): number {
    return this.clients.size;
  }

  onCount(listener: (count: number) => void): void {
    this.countListeners.add(listener);
  }

  /** Take over a response as an event stream. Returns false when the client limit is reached. */
  add(res: ServerResponse, mode: 'frames' | 'full'): boolean {
    if (this.clients.size >= this.maxClients) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.socket?.setNoDelay(true);
    const client: Client = { res, mode, blocked: false, blockedSince: 0, needsSnapshot: true, lastWrite: this.now() };
    this.clients.add(client);
    const drop = (): void => this.remove(client);
    res.on('close', drop);
    res.on('error', drop);
    res.on('drain', () => {
      client.blocked = false;
      client.needsSnapshot = true;
    });
    this.write(client, 'retry: 3000\n\n');
    this.sendSnapshot(client);
    this.emitCount();
    return true;
  }

  private remove(client: Client): void {
    if (!this.clients.delete(client)) return;
    if (!client.res.writableEnded) client.res.end();
    this.emitCount();
  }

  private emitCount(): void {
    for (const listener of this.countListeners) listener(this.clients.size);
  }

  private write(client: Client, text: string): void {
    if (client.res.writableEnded || client.res.destroyed) return this.remove(client);
    client.lastWrite = this.now();
    if (!client.res.write(text)) {
      client.blocked = true;
      client.blockedSince = this.now();
    }
  }

  private sendSnapshot(client: Client): void {
    const json = this.snapshotJson();
    if (json === null) return;
    client.needsSnapshot = false;
    this.write(client, client.mode === 'full' ? `data: ${json}\n\n` : `event: snapshot\ndata: ${json}\n\n`);
  }

  /**
   * Send one frame to every client. `frame` is called at most once, and only if some `frames` client can take it.
   */
  publish(event: 'fast' | 'slow' | 'alert', seq: number, frame: () => string): void {
    let text: string | null = null;
    for (const client of this.clients) {
      if (client.blocked) continue;
      if (client.needsSnapshot || client.mode === 'full') {
        // `full` clients get a whole snapshot on every fast frame and nothing else.
        if (event === 'fast' || client.needsSnapshot) this.sendSnapshot(client);
        continue;
      }
      if (text === null) {
        text = `id: ${seq}\nevent: ${event}\ndata: ${frame()}\n\n`;
        this.framesSerialised += 1;
      }
      this.write(client, text);
    }
  }

  private beat(): void {
    const now = this.now();
    for (const client of this.clients) {
      if (client.blocked) {
        if (now - client.blockedSince > this.maxBlockedMs) {
          client.res.destroy();
          this.remove(client);
        }
        continue;
      }
      if (now - client.lastWrite >= this.heartbeatMs) this.write(client, ': hb\n\n');
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const client of [...this.clients]) this.remove(client);
  }
}

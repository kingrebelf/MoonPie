// SEC-35 item 7: the egress proxy caps its connections and the time a client has to send its headers.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EGRESS_HEADERS_TIMEOUT_MS, EGRESS_MAX_CONNECTIONS, EgressProxy } from '../../src/agents/egress-proxy.js';

describe('egress proxy limits', () => {
  it('sets maxConnections and headersTimeout on its listener', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-egress-'));
    const proxy = new EgressProxy({ dir: join(dir, 'egress') });
    await proxy.start();
    try {
      const server = (proxy as unknown as { server: Server }).server;
      expect(server.maxConnections).toBe(EGRESS_MAX_CONNECTIONS);
      expect(server.headersTimeout).toBe(EGRESS_HEADERS_TIMEOUT_MS);
      expect(EGRESS_MAX_CONNECTIONS).toBe(512);
    } finally {
      await proxy.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentStreamEvent } from '@moonpie/shared';
import { EventLog } from '../../src/agents/sessions.js';

const event = (seq: number, pad = 0): AgentStreamEvent =>
  ({ seq, time: seq, session_id: 'ses_x', kind: 'agent', event: { type: 'note', text: 'x'.repeat(pad) } }) as unknown as AgentStreamEvent;

describe('EventLog (segmented session event log)', () => {
  let dir: string;
  let file: string;
  const open = (segment_bytes = 4096, max_segments = 3): EventLog => new EventLog(() => file, () => ({ segment_bytes, max_segments }));
  const write = async (log: EventLog, from: number, to: number, pad = 1000): Promise<void> => {
    for (let seq = from; seq <= to; seq += 1) await log.append(`${JSON.stringify(event(seq, pad))}\n`, seq, seq);
  };
  const names = (): string[] => readdirSync(dir).sort();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-eventlog-'));
    file = join(dir, 'ses_x.events.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('seals the active file into segments named by their first and last seq', async () => {
    const log = open(4096, 0);
    await write(log, 1, 10); // ~1 KB each: a segment every 4 events
    expect(names()).toEqual(['ses_x.events.1-4.jsonl', 'ses_x.events.5-8.jsonl', 'ses_x.events.jsonl']);
    const all = await log.read(0, Number.MAX_SAFE_INTEGER);
    expect(all.events.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(all.prunedThrough).toBe(0);
  });

  it('reads only the segments after the cursor', async () => {
    const log = open(4096, 0);
    await write(log, 1, 10);
    // Corrupt the first segment: a replay from seq 6 must never open it.
    writeFileSync(join(dir, 'ses_x.events.1-4.jsonl'), `${JSON.stringify(event(999))}\n`);
    expect((await log.read(6, Number.MAX_SAFE_INTEGER)).events.map((entry) => entry.seq)).toEqual([7, 8, 9, 10]);
    expect((await log.read(4, 9)).events.map((entry) => entry.seq)).toEqual([5, 6, 7, 8]);
    expect((await log.read(10, Number.MAX_SAFE_INTEGER)).events).toEqual([]);
  });

  it('keeps max_segments sealed segments and records how far it pruned', async () => {
    const log = open(4096, 2);
    await write(log, 1, 18); // segments 1-4, 5-8, 9-12, 13-16, active 17-18
    expect(names()).toEqual(['ses_x.events.13-16.jsonl', 'ses_x.events.9-12.jsonl', 'ses_x.events.jsonl', 'ses_x.events.meta.json']);
    expect(JSON.parse(readFileSync(join(dir, 'ses_x.events.meta.json'), 'utf8'))).toEqual({ pruned_through: 8 });
    const replay = await log.read(2, Number.MAX_SAFE_INTEGER);
    expect(replay.prunedThrough).toBe(8);
    expect(replay.events.map((entry) => entry.seq)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  });

  it('a new process finds the segments, the pruning mark and the active file again', async () => {
    await write(open(4096, 2), 1, 18);
    const log = open(4096, 2);
    const replay = await log.read(14, Number.MAX_SAFE_INTEGER);
    expect(replay.events.map((entry) => entry.seq)).toEqual([15, 16, 17, 18]);
    expect(replay.prunedThrough).toBe(8);
    await write(log, 19, 21); // the active file held 17-18: sealed as 17-20 by its real first seq
    expect(names()).toContain('ses_x.events.17-20.jsonl');
    expect(names()).not.toContain('ses_x.events.9-12.jsonl');
  });

  it('reads a log written before segments existed, and seals it at the next append', async () => {
    writeFileSync(file, `${[1, 2, 3].map((seq) => JSON.stringify(event(seq, 2000))).join('\n')}\n{"seq": 4, "cut short`);
    const log = open(4096, 0);
    expect((await log.read(1, Number.MAX_SAFE_INTEGER)).events.map((entry) => entry.seq)).toEqual([2, 3]);
    await log.append(`\n${JSON.stringify(event(5))}\n`, 5, 5);
    expect(names()).toEqual(['ses_x.events.1-5.jsonl']);
    expect((await log.read(0, Number.MAX_SAFE_INTEGER)).events.map((entry) => entry.seq)).toEqual([1, 2, 3, 5]);
  });

  it('removes every file of the log', async () => {
    const log = open(4096, 2);
    await write(log, 1, 18);
    await log.remove();
    expect(existsSync(file)).toBe(false);
    expect(names()).toEqual([]);
  });
});

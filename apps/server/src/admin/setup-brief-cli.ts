import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { resolveHome } from '../config/paths.js';
import { buildSetupBrief, gatherSetupFacts, guardKnownSecrets, readGuide } from './setup-brief.js';

/** `moonpie-server setup-brief`: read-only, like the doctor. */
export async function setupBriefCommand(home: string | undefined, options: { json: boolean; full: boolean; out?: string | undefined }, version: string): Promise<void> {
  const resolved = resolveHome(home);
  const facts = await gatherSetupFacts({ home: resolved, version });
  const brief = buildSetupBrief(facts, { guide: options.full ? readGuide() : null });
  const markdown = guardKnownSecrets(brief.markdown, resolved);
  const text = options.json ? `${guardKnownSecrets(JSON.stringify({ ...brief, markdown }, null, 2), resolved)}\n` : markdown;
  if (options.out) {
    const fd = openSync(options.out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    process.stderr.write(`written to ${options.out}\n`);
  } else process.stdout.write(text);
}

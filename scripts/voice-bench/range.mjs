// The singing range of a set of check_sample results (checks.json from check_samples.py), with the server's own code.
//   node scripts/voice-bench/range.mjs <checks.json> [kind=singing]
import { readFileSync } from 'node:fs';
import { computeVoiceRange } from '../../packages/shared/dist/index.js';

const checks = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const kind = process.argv[3] ?? 'singing';
const range = computeVoiceRange(Object.values(checks).map((c) => ({ kind, keep: true, seconds: c.seconds, pitch: c.pitch })));
console.log(JSON.stringify(range));

#!/usr/bin/env node
// Writes src/api/mock/section-schemas.json: the JSON Schema of the config sections that the server's extensions
// contribute (`pool`, `generators`, `monitor`, `agents`, `preload`, `thermal`), exactly as `GET /api/settings/schema` of a real server
// serves them. The in-app mock answers with these, so the settings forms of a mock build are the real ones.
//
//   node scripts/capture-settings-schema.mjs <file with the JSON answer of GET /api/settings/schema>
//   BASE=http://127.0.0.1:7700 MOONPIE_KEY=mp_... node scripts/capture-settings-schema.mjs     (a key with `admin`)
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECTIONS = ['pool', 'generators', 'monitor', 'agents', 'preload', 'thermal'];
const out = join(dirname(fileURLToPath(import.meta.url)), '../src/api/mock/section-schemas.json');
let answer;
if (process.argv[2]) answer = JSON.parse(readFileSync(process.argv[2], 'utf8'));
else {
  const res = await fetch(`${process.env.BASE ?? 'http://127.0.0.1:7700'}/api/settings/schema`, { headers: { authorization: `Bearer ${process.env.MOONPIE_KEY ?? ''}` } });
  if (!res.ok) throw new Error(`GET /api/settings/schema answered ${res.status}`);
  answer = await res.json();
}
const sections = Object.fromEntries(SECTIONS.map((name) => [name, answer.schema.properties[name]]));
for (const name of SECTIONS) if (!sections[name]?.properties) throw new Error(`the answer has no schema for "${name}"`);
writeFileSync(out, `${JSON.stringify(sections, null, 1)}\n`);
console.log(`wrote ${out}`);

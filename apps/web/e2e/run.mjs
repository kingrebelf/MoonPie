#!/usr/bin/env node
// End-to-end run of the web UI against a REAL Moon-Pie server (start one with `node e2e/real-server.mjs --home <dir>
// --fresh`; build the web app first: the server serves apps/web/dist).
//
//   node e2e/run.mjs --home <dir>                 every step, in order
//   node e2e/run.mjs --home <dir> --only chat,keys   only the steps whose name starts with one of these
//
// Steps live in e2e/steps/*.mjs. State that later steps need (the TOTP secret, keys) is kept in e2e/.state.json, so
// one area can be re-run without repeating the setup wizard. Screenshots go to apps/web/screenshots-real/.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HERE, launch, loadState, runSteps } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const home = opt('home') ?? process.env.MOONPIE_HOME;
if (!home) {
  console.error('give --home <the data directory of the test server>');
  process.exit(2);
}
const only = opt('only')?.split(',');
// `a11y` and `shots` look at the server as the earlier steps left it (projects, sessions, jobs, keys), so they come
// after every area and before the sign-out.
const ORDER = ['auth', 'keys', 'chat', 'agents', 'studio', 'voice', 'avatar', 'monitor', 'settings', 'models', 'roles', 'studio-listeners', 'a11y', 'shots', 'logout'];

const browser = await launch();
const state = loadState();
const results = [];
try {
  for (const name of ORDER) {
    let mod;
    try {
      mod = await import(`./steps/${name}.mjs`);
    } catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND') continue;
      throw error;
    }
    results.push(...(await runSteps(mod.default({ browser, state, home }), only)));
  }
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
writeFileSync(join(HERE, '.results.json'), JSON.stringify(results, null, 2));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);

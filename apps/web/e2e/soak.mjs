#!/usr/bin/env node
// Soak: three tabs of one signed-in browser left running against the real test server — the Monitor, a chat that
// streams answer after answer, and the fleet board following fleet after fleet. Every minute, after a forced
// garbage collection, it records per tab the JS heap, DOM node count and event listeners (CDP), the open requests
// of the tab (streams included), and the server's count of established connections on its port.
//
//   node e2e/soak.mjs --minutes 30        (uses the stored owner session of the E2E run; env as for run.mjs)
// Output: e2e/.soak.json and a table on stdout. Exit code 1 on a console error, page error or failed request.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE, HERE, PORT_BASE, launch, loadState, sessionApi, sessionContext, sleep } from './lib.mjs';

const args = process.argv.slice(2);
const minutes = Number(args[args.indexOf('--minutes') + 1] || 30);
const MODEL = 'qwen3.8-27b';
const state = loadState();
const browser = await launch();
const { ctx, problems } = await sessionContext(browser, state, 'owner');
const api = await sessionApi(browser, state, 'owner');
const counters = { chat_answers: 0, fleets: 0, fleet_tasks_done: 0, fleet_tasks_failed: 0 };
let stop = false;

async function tab(path) {
  const page = await ctx.newPage();
  const open = new Set();
  page.on('request', (r) => open.add(r));
  for (const ev of ['requestfinished', 'requestfailed']) page.on(ev, (r) => open.delete(r));
  await page.goto(`${BASE}${path}`, { waitUntil: 'load' });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  return { page, cdp, open };
}
async function measure(t) {
  await t.cdp.send('HeapProfiler.collectGarbage');
  const { metrics } = await t.cdp.send('Performance.getMetrics');
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  return { heap_mb: +(m.JSHeapUsedSize / 1048576).toFixed(1), nodes: m.Nodes, listeners: m.JSEventListeners, open_requests: t.open.size, streams: [...t.open].filter((r) => /events|stream/.test(r.url())).length };
}
const serverConnections = () => {
  try {
    return execFileSync('ss', ['-Htn', 'state', 'established', `( sport = :${PORT_BASE} )`], { encoding: 'utf8' }).split('\n').filter(Boolean).length;
  } catch {
    return -1;
  }
};

const monitor = await tab('/monitor');
await monitor.page.getByTestId('monitor-gpu').first().waitFor();
const chat = await tab('/chat');
await chat.page.getByTestId('chat-input').waitFor();
const fleet = await tab('/agents/fleets');

// One project for every soak fleet, so the run does not leave hundreds of projects behind.
const project = await api.json('/api/projects', { body: { name: `soak ${Date.now().toString(36)}`, template: 'blank', network: 'none' } });

async function chatLoop() {
  let n = 0;
  while (!stop) {
    n++;
    // A new conversation every tenth answer: both a growing transcript and conversation switching are exercised.
    if (n % 10 === 1) await chat.page.keyboard.press('Control+Shift+O').catch(() => {});
    await chat.page.getByTestId('chat-input').fill(`Soak ${n}: count from 1 to 30, one number per line.`);
    await chat.page.getByTestId('chat-send').click();
    await chat.page.locator('[data-testid="chat-answer"][data-live]').waitFor({ timeout: 30_000 }).catch(() => {});
    await chat.page.locator('[data-testid="chat-answer"][data-live]').waitFor({ state: 'detached', timeout: 300_000 });
    counters.chat_answers++;
  }
}
async function fleetLoop() {
  while (!stop) {
    const created = await api.json('/api/fleets', { body: { name: `soak ${counters.fleets + 1}`, project_id: project.id, concurrency: 2, model: MODEL, permission_mode: 'auto', max_turns: 4, template: 'Answer with the single word {{input}} and stop.', inputs: ['alpha', 'beta', 'gamma'] } });
    if (!created.id) throw new Error(`the fleet was not created: ${JSON.stringify(created).slice(0, 300)}`);
    await fleet.page.goto(`${BASE}/agents/fleets/${created.id}`, { waitUntil: 'load' });
    await fleet.page.getByTestId('agents-task').first().waitFor({ timeout: 30_000 });
    await fleet.page.locator('[data-testid="agents-fleet-state"]:not([data-state="running"])').waitFor({ timeout: 600_000 });
    const done = await api.json(`/api/fleets/${created.id}`);
    counters.fleets++;
    counters.fleet_tasks_done += done.counts?.finished ?? 0;
    counters.fleet_tasks_failed += (done.counts?.failed ?? 0) + (done.counts?.interrupted ?? 0);
    await api.call(`/api/fleets/${created.id}`, { method: 'DELETE' });
  }
}

const loops = [chatLoop(), fleetLoop()].map((p) => p.catch((error) => { if (!stop) problems.push(`loop: ${String(error?.message ?? error).split('\n')[0]}`); }));
const samples = [];
const started = Date.now();
for (let minute = 0; minute <= minutes; minute++) {
  const sample = { minute, monitor: await measure(monitor), chat: await measure(chat), fleet: await measure(fleet), server_connections: serverConnections(), ...counters, problems: problems.length };
  samples.push(sample);
  console.log(JSON.stringify(sample));
  writeFileSync(join(HERE, '.soak.json'), JSON.stringify({ base: BASE, minutes, samples, problems }, null, 2));
  if (minute < minutes) await sleep(Math.max(0, started + (minute + 1) * 60_000 - Date.now()));
}
stop = true;
await Promise.race([Promise.all(loops), sleep(120_000)]);
await api.call(`/api/projects/${project.id}`, { method: 'DELETE' });
await ctx.close();
await browser.close();
// Connections the browser held must be gone once it has closed.
await sleep(2000);
const after = serverConnections();
const first = samples[1] ?? samples[0];
const last = samples[samples.length - 1];
const growth = (k, f) => `${first[k][f]} -> ${last[k][f]}`;
console.log(`\nheap MB   monitor ${growth('monitor', 'heap_mb')}, chat ${growth('chat', 'heap_mb')}, fleet ${growth('fleet', 'heap_mb')}`);
console.log(`DOM nodes monitor ${growth('monitor', 'nodes')}, chat ${growth('chat', 'nodes')}, fleet ${growth('fleet', 'nodes')}`);
console.log(`server connections ${first.server_connections} -> ${last.server_connections}, after the browser closed ${after}`);
console.log(`${counters.chat_answers} chat answers, ${counters.fleets} fleets (${counters.fleet_tasks_done} tasks done, ${counters.fleet_tasks_failed} failed)`);
console.log(problems.length ? `PROBLEMS (${problems.length}):\n  ${problems.slice(0, 30).join('\n  ')}` : 'no console errors, page errors or failed requests');
writeFileSync(join(HERE, '.soak.json'), JSON.stringify({ base: BASE, minutes, samples, problems, counters, connections_after_close: after }, null, 2));
process.exit(problems.length ? 1 : 0);

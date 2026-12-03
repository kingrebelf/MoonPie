// Renders every screen in several palettes and both modes and lays the shots out on one sheet, to spot hard-coded
// colours. Usage: node e2e/contact-sheet.mjs <gateway-url> <api-key> [outDir]
// With "-" as the gateway URL it starts its own gateway with the scripted model (lib/scripted-llm.mjs, no GPU):
//   node e2e/contact-sheet.mjs - - [outDir]
import { chromium } from 'playwright';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { desktopDir, e2eTmp, launchApp, quickSetup } from './lib/launch.mjs';

let [url, apiKey, outDir = 'out'] = process.argv.slice(2);
const tmp = resolve(e2eTmp, 'sheet');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(resolve(tmp, 'work'), { recursive: true });
let own = null;
if (!url || url === '-') {
  const { startScriptedLlm } = await import('./lib/scripted-llm.mjs');
  const { startGateway } = await import('./lib/gateway.mjs');
  const llm = await startScriptedLlm(0);
  const gw = await startGateway(resolve(tmp, 'gateway'), Number(process.env.MOONPIE_E2E_SHEET_PORT ?? 7783), llm.url);
  own = { llm, gw };
  url = gw.url;
  apiKey = gw.keys.full;
}
const PALETTES = (process.env.PALETTES ?? 'moonpie,aurora,salted-caramel,matcha,midnight,high-contrast').split(',');
const SCREENS = ['sessions', 'fleet', 'environments', 'permissions', 'memory', 'skills', 'mcp', 'computer', 'server', 'settings'];

const { app, win, call } = await launchApp({ home: resolve(tmp, 'home'), outDir, size: [1280, 800] });
await quickSetup(call, win, { url, apiKey, mode: 'auto' });
// Some content to look at: a finished session with a tool card, and a finished fleet.
const env = { kind: 'local', cwd: resolve(tmp, 'work') };
const session = await call('sessions.create', { env });
await call('sessions.send', { sessionId: session.id, text: 'Use the write tool to create a file named hello.txt with the content: hello moon. Then run this exact command with the bash tool: cat hello.txt' });
await call('fleet.create', { name: 'Two files', concurrency: 2, model: 'qwen3.8-27b', permissionMode: 'auto', tasks: ['a', 'b'].map((w) => ({ label: w, env, prompt: `Use the write tool to create a file named ${w}.txt with the content: ${w}` })) });
for (let i = 0; i < 90; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const s = (await call('sessions.list')).find((x) => x.id === session.id);
  const f = (await call('fleet.list'))[0];
  if (!s.running && f.state !== 'running') break;
}
await call('app.saveUi', { state: { session: session.id, route: 'sessions' } });

const shots = [];
for (const palette of PALETTES) {
  for (const mode of ['dark', 'light']) {
    await win.evaluate(([p, m]) => localStorage.setItem('moonpie.ui.theme', JSON.stringify({ v: 1, mode: m, palette: p, background: 'full', motion: 'reduced', density: 'comfortable', radius: 'soft', fontScale: 100, custom: [], updated_at: Date.now() })), [palette, mode]);
    await win.reload();
    await win.waitForSelector('[data-testid=app-shell]');
    for (const screen of SCREENS) {
      await win.click(`[data-testid=nav-${screen}]`);
      if (screen === 'settings') await win.click('[data-testid=settings-nav-appearance]');
      if (screen === 'fleet') await win.locator('[data-testid=fleet-list-item]').first().click().catch(() => {});
      await win.waitForTimeout(700);
      const file = resolve(tmp, `${palette}-${mode}-${screen}.png`);
      await win.screenshot({ path: file });
      shots.push({ palette, mode, screen, file });
    }
  }
}
await app.close();
if (own) {
  own.gw.stop();
  await own.llm.close();
}

// One row per screen, one column per palette and mode.
const cols = PALETTES.flatMap((p) => ['dark', 'light'].map((m) => `${p}|${m}`));
const html = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;background:#111;color:#eee;font:13px system-ui,sans-serif}
table{border-collapse:collapse}th{padding:8px;font-weight:600;text-align:center}td{padding:3px}
td.s{writing-mode:vertical-rl;transform:rotate(180deg);text-align:center;font-weight:600}
img{display:block;width:420px;height:auto;border-radius:4px}</style>
<table><tr><th></th>${cols.map((c) => `<th>${c.replace('|', ' · ')}</th>`).join('')}</tr>
${SCREENS.map((s) => `<tr><td class="s">${s}</td>${cols.map((c) => { const [p, m] = c.split('|'); return `<td><img src="file://${shots.find((x) => x.palette === p && x.mode === m && x.screen === s).file}"></td>`; }).join('')}</tr>`).join('\n')}
</table>`;
writeFileSync(resolve(tmp, 'sheet.html'), html);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(`file://${resolve(tmp, 'sheet.html')}`);
await page.waitForLoadState('networkidle');
const target = resolve(desktopDir, 'screenshots/themes-contact-sheet.png');
await page.screenshot({ path: target, fullPage: true });
await browser.close();
console.log('contact sheet:', target, `${shots.length} shots`);

#!/usr/bin/env node
// Takes the screenshots the Chat explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7821 --strictPort --host 127.0.0.1
//   node docs/explainers/app-chat/shoot.mjs [http://127.0.0.1:7821]
// Writes shots/*.jpg (the page without the side menu and top bar) and shots/rects.js: where the things the scene
// points at are in each screenshot, so its rings sit on them without hand-measured numbers.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7821';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
// Chat needs a wider window than the other pages to show its list and the conversation side by side.
const CLIP = { x: 248, y: 56, width: 1152, height: 820 };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 876 }, deviceScaleFactor: 1.1 });
const rects = {};
const tid = (id) => page.locator(`[data-testid="${id}"]`).first();
/** Screenshot the page area as `name`, and note where each of `marks` (name: locator or selector) is in it. */
async function snap(name, marks = {}, park = true) {
  await page.addStyleTag({ content: '.mp-toasts, .mp-toast, .mp-toastbar { display: none !important; }' }).catch(() => undefined);
  if (park) await page.mouse.move(640, 300);
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 84, clip: CLIP });
  for (const [key, target] of Object.entries(marks)) {
    const box = await (typeof target === 'string' ? page.locator(target).first() : target).boundingBox().catch(() => null);
    if (!box) { console.warn(`no box for ${name}.${key}`); continue; }
    rects[`${name}.${key}`] = [Math.round(box.x - CLIP.x), Math.round(box.y - CLIP.y), Math.round(box.width), Math.round(box.height)];
  }
}
/** Open or close the info panel beside the chat (it starts open on a wide window, and is remembered). */
const setInfo = async (open) => {
  if ((await page.locator('.chat-info').first().isVisible().catch(() => false)) !== open) await tid('chat-info-toggle').click();
  await page.waitForTimeout(700);
};
const QUESTION = 'Compare server-sent events and WebSockets for streaming tokens to a browser. Which should I use?';

await page.goto(`${base}/chat`);
await tid('chat-input').waitFor();
await page.waitForTimeout(1500);
await setInfo(false);
const picker = page.locator('.chat-head button', { hasText: 'Qwen3.8 27B' }).first();
const composer = {
  input: tid('chat-input'), attach: page.getByRole('button', { name: 'Attach images or text files' }), image: tid('chat-attach-image'), thinking: tid('chat-thinking-toggle'),
  tools: tid('chat-tools-toggle'), media: tid('chat-media-toggle'), taste: tid('chat-taste-test'), send: tid('chat-send'), dock: page.locator('.chat-dock').first(),
};
const head = { picker, meter: tid('chat-context-meter'), info: tid('chat-info-toggle'), newIncognito: tid('chat-new-incognito'), list: page.locator('.chat-list, .chat-side').first() };
await snap('empty', { ...composer, ...head });

await picker.click();
await page.waitForTimeout(600);
await snap('picker', { menu: page.locator('[role="listbox"], [role="menu"], .mp-popover').first(), picker }, false);
await page.keyboard.press('Escape');

// A picture to attach: drawn here, so the repository needs no sample file.
const png = await page.evaluate(() => {
  const c = document.createElement('canvas');
  c.width = 640; c.height = 420;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 420);
  sky.addColorStop(0, '#2b2a6b'); sky.addColorStop(0.6, '#f08a5d'); sky.addColorStop(1, '#f9d56e');
  g.fillStyle = sky; g.fillRect(0, 0, 640, 420);
  g.fillStyle = '#fff3c4'; g.beginPath(); g.arc(470, 250, 46, 0, 7); g.fill();
  g.fillStyle = '#16213e'; g.fillRect(0, 330, 640, 90);
  g.fillStyle = '#f4f1de'; g.beginPath(); g.moveTo(170, 330); g.lineTo(190, 130); g.lineTo(230, 130); g.lineTo(250, 330); g.fill();
  g.fillStyle = '#e63946'; g.fillRect(184, 180, 52, 28); g.fillRect(178, 250, 64, 28);
  g.fillStyle = '#1d3557'; g.fillRect(186, 100, 48, 32);
  g.fillStyle = '#ffe66d'; g.fillRect(196, 106, 28, 20);
  return c.toDataURL('image/png').split(',')[1];
});
await page.locator('.chat-dock input[type="file"]').first().setInputFiles({ name: 'lighthouse.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
await page.waitForTimeout(800);
await tid('chat-input').fill('What is in this picture?');
await snap('attached', { ...composer });
// Take the picture off again: the worked example is a text question.
await page.reload();
await tid('chat-input').waitFor();
await page.waitForTimeout(1200);
await setInfo(false);

await tid('chat-input').fill(QUESTION);
await snap('typed', { ...composer });
await tid('chat-send').click();
await tid('chat-thinking').waitFor({ timeout: 15000 });
await page.waitForTimeout(700);
await snap('thinking', { thinking: tid('chat-thinking'), user: tid('chat-user') });
await tid('chat-stats').waitFor({ timeout: 60000 });
await page.waitForTimeout(800);
await snap('answer-end', { stats: tid('chat-stats'), meter: tid('chat-context-meter') });
await tid('chat-user').scrollIntoViewIfNeeded();
await page.locator('.chat-transcript, .chat-scroll, [data-testid="chat-answer"]').first().evaluate((el) => { let n = el; while (n && n.scrollHeight <= n.clientHeight + 4) n = n.parentElement; if (n) n.scrollTop = 0; });
await page.waitForTimeout(600);
await snap('answer', { user: tid('chat-user'), thinking: tid('chat-thinking'), text: tid('chat-answer-text'), meter: tid('chat-context-meter'), info: tid('chat-info-toggle'), item: tid('chat-item') });

await setInfo(true);
const section = (title) => page.locator('.mp-info__sec', { hasText: title }).first();
await snap('info', { panel: page.locator('.chat-info').first(), environment: section('Environment'), context: section('Context'), connectors: section('Connectors'), outputs: section('Outputs'), meter: tid('chat-context-meter') });
await setInfo(false);

// Web tools: the model searches, then answers.
await tid('chat-tools-toggle').click();
await tid('chat-input').fill('Search the web: is that still true in the latest release?');
await tid('chat-send').click();
await tid('chat-tool').waitFor({ timeout: 30000 });
await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-stats"]').length >= 2, null, { timeout: 60000 });
await page.waitForTimeout(800);
// The mock's answer to a search is filler text, so the conversation is scrolled until the search card sits just
// above the message box and the filler is out of sight under it.
await page.locator('[data-testid="chat-tool"]').last().evaluate((el) => {
  const dock = document.querySelector('.chat-dock').getBoundingClientRect().top;
  let scroller = el.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
  if (scroller) scroller.scrollTop += el.getBoundingClientRect().bottom - (dock - 16);
});
// (The "Jump to latest" button that this scrolling brings up would sit on the card.)
await page.addStyleTag({ content: '.chat-jump { display: none !important; }' });
await page.waitForTimeout(700);
await snap('tools', { tool: page.locator('[data-testid="chat-tool"]').last(), toggle: tid('chat-tools-toggle'), media: tid('chat-media-toggle') });

await tid('chat-tools-toggle').click();
await tid('chat-media-toggle').click();
await page.waitForTimeout(500);
await snap('media', { media: tid('chat-media-toggle') }, false);
await tid('chat-new-incognito').click();
await page.waitForTimeout(1200);
await snap('incognito', { bar: tid('chat-incognito-bar'), badge: tid('chat-incognito-badge'), empty: tid('chat-incognito-empty') });

writeFileSync(join(out, 'rects.js'), `// Made by shoot.mjs: [x, y, width, height] in screenshot pixels (1152 x 820).\nwindow.RECTS = ${JSON.stringify(rects)};\n`);
await browser.close();
console.log(`wrote the Chat screenshots to ${out}`);

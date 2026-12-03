#!/usr/bin/env node
// Takes the screenshots the Decisions studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7824 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-decisions/shoot.mjs [http://127.0.0.1:7824]
// Writes docs/explainers/app-studio-decisions/shots/*.jpg and shots/coords.js.
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shooter } from './shoot-kit.mjs';

const base = process.argv[2] ?? 'http://127.0.0.1:7824';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 4200 }, deviceScaleFactor: 2 });
const { shot, save } = shooter(page, out);
const id = (name) => `[data-testid="${name}"]`;
const card = (title) => page.getByText(title, { exact: true }).first().locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " dp-card ")][1]');

await page.goto(`${base}/studio/decisions`);
await page.waitForSelector(id('decisions-run'));
await page.waitForTimeout(1500);

await shot('intro', page.locator('.dp-intro__body').locator('xpath=..'), { lead: '.dp-intro__lead', grid: '.dp-intro__grid', limits: '.dp-limits' });
await shot('examples', '.dp-examples', { dungeon: id('decisions-example-dungeon'), triage: id('decisions-example-triage'), guardrail: id('decisions-example-guardrail'), route: id('decisions-example-route') });

// ---- The live demo: an order in plain words moves the hero.
const demo = page.locator(id('decisions-demo'));
const order = demo.getByPlaceholder(/Tell the hero/);
const demoMarks = { order, go: demo.getByRole('button', { name: 'Order', exact: true }), quick: demo.getByRole('button', { name: 'Smack that goblin!' }) };
await shot('dungeon-0', demo, demoMarks);
await order.fill('Smack that goblin!');
await shot('dungeon-1', demo, demoMarks);
await demo.getByRole('button', { name: 'Order', exact: true }).click();
for (let i = 2; i <= 2; i++) {
  await page.waitForTimeout(500);
  await shot(`dungeon-${i}`, demo, demoMarks);
}
await page.waitForTimeout(800);
await shot('dungeon-answers', '.dp-layout', { answers: page.getByText('Answers', { exact: true }).first() });

// ---- The worked example: support ticket triage.
await page.locator(id('decisions-example-triage')).click();
await page.waitForTimeout(800);
const layoutMarks = {
  state: id('decisions-state'), run: id('decisions-run'), q1: page.locator(id('decisions-question')).nth(0), q2: page.locator(id('decisions-question')).nth(1),
  q3: page.locator(id('decisions-question')).nth(2), q4: page.locator(id('decisions-question')).nth(3), add: id('decisions-add-choice'),
};
await shot('triage-ask', '.dp-layout', layoutMarks);
await page.locator(id('decisions-run')).click();
await page.waitForSelector(id('decisions-answer-team'));
await page.waitForTimeout(900);
await shot('triage-done', '.dp-layout', {
  ...layoutMarks, timing: id('decisions-timing'), billing: id('decisions-answer-is_billing'), team: id('decisions-answer-team'), upset: id('decisions-answer-upset'), churn: id('decisions-answer-churn_risk'),
});

await shot('code', card('Use it from code'), { url: id('decisions-base-url'), curl: page.getByRole('button', { name: 'Copy as curl' }) });
save();
await browser.close();
console.log(`wrote the Decisions studio screenshots to ${out}`);

// Screenshots for the Interpreter explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7817 --strictPort --host 127.0.0.1) &
//   node docs/explainers/interpreter/capture.mjs            (from the repository root; BASE overrides the address)
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7817';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 1500 }, deviceScaleFactor: 1 });
const shot = (name) => page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });
const say = async (text) => {
  await page.fill('[data-testid=avatar-say]', text);
  await page.click('[data-testid=avatar-send]');
};

await page.goto(`${BASE}/avatar?mode=interpreter`);
await page.waitForSelector('[data-testid=interpreter-bar]');
// Captions-only for the other person in this recording is off: their words are spoken too.
await page.waitForTimeout(800);
await shot('setup');
await page.click('[data-testid=avatar-main]');
await page.waitForSelector('[data-testid=avatar-root][data-live="1"]', { timeout: 30000 });
// The fake microphone beeps: mute it so only the typed sentences are interpreted.
await page.click('[data-testid=avatar-mute]').catch(() => undefined);
await page.waitForTimeout(800);

await say('Can we move the meeting to Thursday afternoon?');
await page.waitForSelector('[data-testid=interpreter-translating]');
await shot('translating');
await page.waitForSelector('[data-testid=avatar-caption]');
await page.waitForTimeout(900);
await shot('speaking-a');
await page.waitForTimeout(500);
await shot('speaking-b');
await page.waitForSelector('[data-testid=avatar-root][data-turns="1"]', { timeout: 30000 });
await shot('spoken');

// The other person answers (typed here as their side would be heard): conversation mode.
await page.getByText('Conversation: the other person answers on this microphone').click();
await page.waitForTimeout(300);
await page.evaluate(() => window.scrollTo(0, 0));
await shot('conversation');
await say('Great. I will bring the drawings and the new price list.');
await page.waitForSelector('[data-testid=avatar-root][data-turns="2"]', { timeout: 30000 });
await shot('two-lines');
await browser.close();
console.log(`wrote the shots to ${out}`);

// The model library as the owner, against the real server and its stand-in Hugging Face (fixture-server.mjs):
// discover → repository page → download (with the vision projector) → add as a model → Installed and the chat model
// picker → test load; add a GGUF from a folder on the server; upload one from "this computer" in chunks.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASE, sessionApi, sessionContext, shot, waitFor } from '../lib.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const TOOLS = "{%- if tools %}{{- tools | tojson }}{%- endif %}{%- for message in messages %}{{- message.content }}{%- endfor %}";

async function tinyGguf(name, size) {
  const { buildGguf } = await import(pathToFileURL(resolve(REPO, 'apps/server/dist/models/gguf.js')).href);
  return buildGguf({
    'general.architecture': 'llama', 'general.name': name, 'llama.block_count': { type: 'u32', value: 24 }, 'llama.context_length': { type: 'u32', value: 16384 },
    'llama.embedding_length': { type: 'u32', value: 2048 }, 'llama.attention.head_count': { type: 'u32', value: 16 }, 'llama.attention.head_count_kv': { type: 'u32', value: 4 },
    'tokenizer.ggml.tokens': { type: 'array', itemType: 'string', value: Array.from({ length: 200 }, (_, i) => `t${i}`) }, 'tokenizer.chat_template': TOOLS,
  }, { padTo: size });
}

export default function steps({ browser, state, home }) {
  const done = async (ctx, problems) => {
    await ctx.close();
    if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
  };
  const ids = ['tiny-chat-q4_k_m', 'local-test-q4_k_m', 'uploaded-e2e-q4_k_m'];
  const tidy = async () => {
    const api = await sessionApi(browser, state, 'owner');
    for (const id of ids) await api.call(`/api/models/llm/${id}?delete_file=1`, { method: 'DELETE' });
    for (const d of (await api.json('/api/models/downloads')).downloads ?? []) if (/Tiny-Chat|Toolless/.test(d.filename)) await api.call(`/api/models/downloads/${d.id}`, { method: 'DELETE' });
    for (const u of (await api.json('/api/models/uploads')).uploads ?? []) await api.call(`/api/models/uploads/${u.id}`, { method: 'DELETE' });
    for (const f of ['Tiny-Chat-Q4_K_M.gguf', 'Tiny-Chat-GGUF-mmproj-F16.gguf', 'Uploaded-E2E-Q4_K_M.gguf', 'Local-Test-Q4_K_M.gguf']) rmSync(join(home, 'models/llm', f), { force: true });
  };

  return [
    ['models: discover shows recommendations for this server and finds a repository on the hub', async () => {
      await tidy();
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/models?tab=discover`);
      await page.getByTestId('recommended').waitFor();
      const line = (await page.getByTestId('hardware-line').innerText()).replace(/\s+/g, ' ');
      if (!/4 × 32 GB/.test(line)) throw new Error(`hardware line: ${line}`);
      const first = await page.getByTestId('recommended').locator('.ml-rec').count();
      if (first < 5) throw new Error(`only ${first} recommendations`);
      await shot(page, 'models-discover', { full: true });
      await page.getByTestId('hub-search').fill('chat');
      await page.getByTestId('hub-search-go').click();
      await page.getByTestId('result-e2e-org/Tiny-Chat-GGUF').waitFor();
      await shot(page, 'models-search');
      await page.getByTestId('result-e2e-org/Tiny-Chat-GGUF').click();
      await page.getByTestId('repo-view').waitFor();
      await page.getByTestId('fit-Q4_K_M').waitFor();
      const verdict = await page.getByTestId('fit-Q4_K_M').getAttribute('data-verdict');
      if (verdict !== 'fits_one_gpu') throw new Error(`Q4_K_M verdict ${verdict}`);
      await shot(page, 'models-repo', { full: true });
      // The tool-less repository warns and names the fix.
      await page.goto(`${BASE}/models?tab=discover&repo=e2e-org/Toolless-Chat-GGUF`);
      const warning = (await page.getByTestId('template-warning').innerText()).trim();
      if (!/no tools/.test(warning)) throw new Error(`template warning: ${warning}`);
      await shot(page, 'models-repo-toolless');
      await done(ctx, problems);
      return `${first} recommendations for "${line.slice(0, 60)}"; Tiny-Chat found and judged ${verdict}; tool-less template warned ("${warning.slice(0, 60)}")`;
    }],

    ['models: download a variant with its projector, add it, see it in Installed and the chat model picker, test-load it', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/models?tab=discover&repo=e2e-org/Tiny-Chat-GGUF`);
      await page.getByTestId('download-variant-Q4_K_M').click();
      // The library moves to Downloads; the plan waits for the model and its projector.
      const add = page.getByTestId('ready-add-Tiny-Chat-Q4_K_M.gguf');
      await add.waitFor({ timeout: 30000 });
      await shot(page, 'models-downloads-ready', { full: true });
      await add.click();
      await page.getByTestId('register-dialog').waitFor();
      await page.getByTestId('register-id').waitFor();
      await page.getByTestId('register-notes').getByText(/Vision projector attached/).waitFor();
      await shot(page, 'models-register');
      await page.getByTestId('register-save').click();
      await page.getByTestId('register-dialog').waitFor({ state: 'detached' });
      await page.getByRole('tab', { name: /^Installed/ }).click();
      const card = page.getByTestId('model-tiny-chat-q4_k_m');
      await card.waitFor();
      await card.getByText('Vision').first().waitFor();
      // Test load: a fake llama-server on a free (simulated) GPU, a prompt and a tool call, then unloaded.
      await page.getByTestId('model-test-tiny-chat-q4_k_m').click();
      const result = page.getByTestId('model-test-result-tiny-chat-q4_k_m');
      await waitFor(async () => ['passed', 'failed', 'refused'].includes(await result.getAttribute('data-state')), { timeout: 30000, every: 300, what: 'the test load to finish' });
      const tested = await result.getAttribute('data-state');
      const testText = (await result.innerText()).replace(/\s+/g, ' ');
      if (tested !== 'passed' || !/Tool calls work/.test(testText)) throw new Error(`test load: ${tested}: ${testText}`);
      await card.scrollIntoViewIfNeeded();
      await shot(page, 'models-installed', { full: true });
      // The chat page offers it.
      await page.goto(`${BASE}/chat`);
      await page.locator('.chat-model__btn').click();
      await page.getByRole('option', { name: /tiny-chat-q4_k_m|Tiny Chat/i }).first().waitFor();
      await shot(page, 'models-chat-picker');
      await page.keyboard.press('Escape');
      await done(ctx, problems);
      return `downloaded Tiny-Chat Q4_K_M with its projector, added as tiny-chat-q4_k_m (vision attached), test load ${tested} (${testText.slice(0, 80)}), listed in the chat model picker`;
    }],

    ['models: add a GGUF from a folder on the server', async () => {
      mkdirSync(join(home, 'e2e-local', 'local-test'), { recursive: true });
      writeFileSync(join(home, 'e2e-local', 'local-test', 'Local-Test-Q4_K_M.gguf'), await tinyGguf('Local Test', 2 * 1024 * 1024));
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/models?tab=add`);
      await page.getByTestId(`local-dir-${join(home, 'e2e-local')}`).click();
      await page.getByTestId('local-dir-local-test').click();
      await page.getByTestId('local-file-Local-Test-Q4_K_M.gguf').waitFor();
      await page.getByTestId('local-scan').click();
      await page.getByTestId('scan-Local-Test-Q4_K_M').waitFor();
      await shot(page, 'models-add-server', { full: true });
      await page.getByTestId('local-add-Local-Test-Q4_K_M.gguf').click();
      await page.getByTestId('register-id').waitFor();
      await page.getByText('Symlink into models/llm').click();
      await page.getByTestId('register-save').click();
      await page.getByTestId('register-dialog').waitFor({ state: 'detached' });
      await page.getByTestId('local-file-Local-Test-Q4_K_M.gguf').getByText('Added as local-test-q4_k_m').waitFor();
      await done(ctx, problems);
      return 'Local-Test-Q4_K_M.gguf found by browsing and by the scan, added as local-test-q4_k_m with a symlink into models/llm';
    }],

    ['models: upload a GGUF from this computer in chunks and add it', async () => {
      const file = await tinyGguf('Uploaded E2E', Math.round(2.6 * 1024 * 1024));
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/models?tab=add`);
      await page.getByTestId('upload-drop').waitFor();
      await page.getByTestId('upload-input').setInputFiles({ name: 'Uploaded-E2E-Q4_K_M.gguf', mimeType: 'application/octet-stream', buffer: file });
      const row = page.getByTestId('upload-Uploaded-E2E-Q4_K_M.gguf');
      await waitFor(async () => (await row.getAttribute('data-state')) === 'complete', { timeout: 30000, every: 200, what: 'the upload to complete' });
      await shot(page, 'models-upload-done');
      await page.getByTestId('upload-add-Uploaded-E2E-Q4_K_M.gguf').click();
      await page.getByTestId('register-id').waitFor();
      await page.getByTestId('register-save').click();
      await page.getByTestId('register-dialog').waitFor({ state: 'detached' });
      const api = await sessionApi(browser, state, 'owner');
      const lib = await api.json('/api/models/library');
      const added = lib.llm.find((m) => m.model.id === 'uploaded-e2e-q4_k_m');
      if (!added?.file?.exists) throw new Error('the uploaded model is not in the library');
      await page.goto(`${BASE}/models?tab=installed`);
      await page.getByTestId('model-uploaded-e2e-q4_k_m').waitFor();
      await done(ctx, problems);
      await tidy();
      return `uploaded ${file.length} bytes in ${Math.ceil(file.length / 1048576)} chunks, checked on the server and added as uploaded-e2e-q4_k_m; tidied up`;
    }],
  ];
}

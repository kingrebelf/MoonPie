// Chat against the real dev model: a streamed answer with its thinking, stop mid-stream, an image for a model that
// cannot read images, the web tools loop, instructions for one chat, branches (regenerate, edit, branch out), search,
// keyboard shortcuts, export and import, the queue indicator while every slot is busy, and the Docs page with a live
// "Try it". The model is tiny: the checks are about what goes over the wire and what the page shows, not about how
// good the answers are.
import { readFileSync } from 'node:fs';
import { BASE, PORTS, sessionApi, sessionContext, shot, waitFor } from '../lib.mjs';

const MODEL = 'qwen3.8-27b';
/** The small model can think for a long time before it answers. */
const ANSWER_TIMEOUT = 300_000;

const done = async (ctx, problems) => {
  await ctx.close();
  if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
};
const queueOf = async (api) => (await api.json('/api/llm')).queues.find((q) => q.model === MODEL);

async function openChat(ctx, { greedy = false } = {}) {
  const page = await ctx.newPage();
  // Greedy decoding (temperature 0, a saved sampling setting) where a step asserts on what the small model says:
  // with sampling on it now and then answers with thinking only.
  if (greedy) await page.addInitScript(() => { if (!localStorage.getItem('moonpie.sampling.v1')) localStorage.setItem('moonpie.sampling.v1', JSON.stringify({ temperature: 0 })); });
  await page.goto(`${BASE}/chat`);
  await page.getByTestId('chat-input').waitFor();
  // The send button is live once the model list has arrived.
  await page.getByRole('button', { name: /Qwen3\.8 27B/ }).first().waitFor();
  return page;
}
/**
 * Empty the owner's chat history on the server (docs/CHAT-HISTORY.md), for a step that counts the chats in the list:
 * saved chats follow the account, so the earlier steps' chats would otherwise come back into a fresh browser.
 */
async function clearServerChats(ctx) {
  const { csrf } = await (await ctx.request.get(`${BASE}/api/auth/me`)).json();
  const list = await (await ctx.request.get(`${BASE}/api/chat/conversations`)).json();
  const ids = (list.conversations ?? []).filter((c) => !c.deleted).map((c) => c.id);
  for (let i = 0; i < ids.length; i += 500) await ctx.request.post(`${BASE}/api/chat/conversations/delete`, { headers: { 'x-moonpie-csrf': csrf }, data: { ids: ids.slice(i, i + 500) } });
}
async function send(page, text) {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-send').click();
}
const setThinking = async (page, on) => {
  const chip = page.getByTestId('chat-thinking-toggle');
  if (((await chip.getAttribute('aria-pressed')) === 'true') !== on) await chip.click();
};
/** The last answer once it has finished streaming. */
async function finished(page, timeout = ANSWER_TIMEOUT) {
  const answer = page.getByTestId('chat-answer').last();
  await page.locator('[data-testid="chat-answer"][data-live]').waitFor({ state: 'detached', timeout });
  await answer.getByTestId('chat-stats').waitFor({ timeout: 10_000 });
  return answer;
}

/** The JSON bodies of the chat requests a page sends, in order. */
function watchChatRequests(page) {
  const bodies = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/v1/chat/completions')) bodies.push(JSON.parse(r.postData() ?? '{}'));
  });
  return bodies;
}
const answerTexts = (page) => page.getByTestId('chat-answer-text').allInnerTexts().then((list) => list.map((t) => t.replace(/\s+/g, ' ').trim()));
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** Two chats as an export file would hold them; the second has a branch that is not on screen. */
function importFixture() {
  const now = Date.now();
  const m = (id, role, content, extra = {}) => ({ id, role, content, createdAt: now - 60_000, ...extra });
  return {
    app: 'moon-pie', kind: 'chat-export', version: 1, exported_at: new Date(now).toISOString(),
    conversations: [
      { id: 'c_e2e_ovens', title: 'Oven temperatures', createdAt: now - 120_000, updatedAt: now - 60_000, pinned: true, systemPrompt: 'Answer like a baker.', messages: [m('m_o1', 'user', 'How hot should the oven be for sourdough?'), m('m_o2', 'assistant', 'About 230 °C with steam for the first twenty minutes.', { model: MODEL })] },
      {
        id: 'c_e2e_trip', title: 'Weekend trip', createdAt: now - 100_000, updatedAt: now - 50_000,
        messages: [m('m_t1', 'user', 'Plan a weekend in Lyon.'), m('m_t2', 'assistant', 'Day one: the old town and the traboules.', { model: MODEL })],
        forks: { m_t1: { active: 1, tails: [[m('m_t2a', 'assistant', 'Start with a croissant at a bakery by the river.', { model: MODEL })], null] } },
      },
    ],
  };
}

export default function steps({ browser, state }) {
  return [
    ['chat: streamed answer with thinking shown and a usage footer', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await openChat(ctx, { greedy: true });
      await shot(page, 'chat-empty-dark');
      await setThinking(page, true);
      // Everything the polite live region of the transcript says, in order (it only exists once a chat is open).
      await page.evaluate(() => {
        window.__announced = [];
        new MutationObserver(() => {
          const text = document.querySelector('[data-testid="chat-announce"]')?.textContent ?? '';
          if (text && text !== window.__announced.at(-1)) window.__announced.push(text);
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      await send(page, 'What is 17 + 3? Answer with the number only.');
      const live = page.locator('[data-testid="chat-answer"][data-live]');
      await live.waitFor({ timeout: 30_000 });
      // Thinking streams first, in its own block with a running clock...
      const thinking = live.getByTestId('chat-thinking');
      await thinking.waitFor({ timeout: 60_000 });
      await waitFor(async () => ((await thinking.innerText().catch(() => '')).length > 40), { what: 'thinking text to stream', timeout: 60_000 });
      await shot(page, 'chat-thinking-live-dark');
      // ...then the answer text, and a footer with the server's token counts.
      const answer = await finished(page);
      // A screen reader heard two sentences, not every token: one when the answer began, one with the finished text.
      await waitFor(() => page.evaluate(() => window.__announced.length >= 2), { what: 'the end of the answer to be announced', timeout: 5000 });
      const announced = await page.evaluate(() => window.__announced);
      if (!/^Moon-Pie answered: \S/.test(announced.at(-1))) throw new Error(`the finished answer was announced as: ${JSON.stringify(announced)}`);
      if (announced.length !== 2 || announced[0] !== 'Moon-Pie is answering.') throw new Error(`announcements: ${JSON.stringify(announced).slice(0, 300)}`);
      if ((await answer.getByTestId('chat-answer-text').getAttribute('aria-live')) !== null || (await page.getByRole('log').getAttribute('aria-live')) !== 'off') throw new Error('the answer text is a live region: every token would be read out');
      const text = (await answer.getByTestId('chat-answer-text').innerText()).trim();
      if (!text) throw new Error('the answer has no text after the thinking');
      if ((await answer.getByTestId('chat-thinking').count()) !== 1) throw new Error('the thinking block is gone from the finished answer');
      const thought = (await answer.getByTestId('chat-thinking').innerText()).replace(/\s+/g, ' ').trim();
      const stats = (await answer.getByTestId('chat-stats').locator('.chat-stats__part').allInnerTexts()).join(' · ');
      for (const want of [/\d[\d,]* in\b/, /\d[\d,]* out\b/, /[\d.]+ tok\/s/, /first token [\d.]+ s/]) if (!want.test(stats)) throw new Error(`the usage footer lacks ${want}: ${stats}`);
      await shot(page, 'chat-answer-dark');
      await done(ctx, problems);
      return `answer "${text.replace(/\s+/g, ' ').slice(0, 60)}" after "${thought.slice(0, 30)}"; footer: ${stats}`;
    }],

    ['chat: stop mid-stream keeps the partial answer and frees the slot', async () => {
      const api = await sessionApi(browser, state, 'owner');
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await openChat(ctx);
      await setThinking(page, false);
      await send(page, 'Write a 600 word story about a baker on the moon.');
      const live = page.locator('[data-testid="chat-answer"][data-live]');
      await live.waitFor({ timeout: 30_000 });
      const body = live.getByTestId('chat-answer-text');
      await waitFor(async () => (await body.innerText().catch(() => '')).trim().length > 200, { what: 'a few sentences of the story', timeout: 120_000 });
      const during = (await queueOf(api)).running;
      if (during < 1) throw new Error(`the server shows ${during} running requests while the answer streams`);
      await shot(page, 'chat-streaming-dark');
      await page.getByTestId('chat-stop').click();
      const stopped = page.locator('[data-testid="chat-answer"][data-stopped]').last();
      await stopped.waitFor({ timeout: 15_000 });
      const kept = (await stopped.getByTestId('chat-answer-text').innerText()).trim();
      if (kept.length < 200) throw new Error(`only ${kept.length} characters of the partial answer were kept`);
      const stats = (await stopped.getByTestId('chat-stats').locator('.chat-stats__part').allInnerTexts()).join(' · ');
      if (!/stopped/.test(stats)) throw new Error(`the footer does not say stopped: ${stats}`);
      // Closing the stream cancels the request on the server.
      await waitFor(async () => (await queueOf(api)).running === 0, { what: 'the server to show 0 running requests', timeout: 20_000 });
      // The partial answer survives a reload (it is stored in this browser).
      await page.reload();
      await page.locator('[data-testid="chat-answer"][data-stopped]').last().waitFor();
      await shot(page, 'chat-stopped-dark');
      await done(ctx, problems);
      return `stopped with ${kept.length} characters kept; footer: ${stats}; /api/llm running ${during} while streaming, 0 after`;
    }],

    ['chat: an image for a model without vision is refused with a clear message', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await openChat(ctx);
      const sent = [];
      page.on('request', (r) => { if (r.url().includes('/v1/chat/completions')) sent.push(r.url()); });
      const vision = (await (await sessionApi(browser, state, 'owner')).json('/v1/models')).data.find((m) => m.id === MODEL).capabilities.vision;
      if (vision) throw new Error(`${MODEL} reads images on this server: this step needs a model without vision`);
      // The image button is off and says why.
      const button = page.getByTestId('chat-attach-image');
      if ((await button.getAttribute('aria-disabled')) !== 'true') throw new Error('the image button is not disabled');
      await button.hover();
      const tip = page.getByRole('tooltip').filter({ hasText: /cannot read images/ });
      await tip.waitFor();
      const tipText = (await tip.innerText()).replace(/\s+/g, ' ');
      await button.click({ force: true }); // does nothing: no file chooser opens
      // Paste a picture, then drop one.
      const give = (how) => page.evaluate(async (how) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 16;
        canvas.getContext('2d').fillRect(0, 0, 16, 16);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const data = new DataTransfer();
        data.items.add(new File([blob], how === 'paste' ? 'screenshot.png' : 'dropped.png', { type: 'image/png' }));
        const input = document.querySelector('[data-testid="chat-input"]');
        if (how === 'paste') input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        else for (const type of ['dragenter', 'dragover', 'drop']) input.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
      }, how);
      await give('paste');
      const notice = page.getByTestId('chat-image-notice');
      await notice.waitFor();
      const first = (await notice.innerText()).replace(/\s+/g, ' ');
      if (!/screenshot\.png was not attached/.test(first) || !/cannot read images on this server/.test(first)) throw new Error(`unclear notice: ${first}`);
      await give('drop');
      await waitFor(async () => /2 images were not attached/.test(await notice.innerText()), { what: 'the notice to count the dropped image' });
      await shot(page, 'chat-image-refused-dark');
      // Nothing was attached, so there is nothing to send: the send button stays off and Enter sends nothing.
      if ((await page.locator('.chat-att').count()) !== 0) throw new Error('an image chip was attached');
      if ((await page.getByTestId('chat-send').getAttribute('aria-disabled')) !== 'true') throw new Error('the send button is on with nothing to send');
      await page.getByTestId('chat-input').press('Enter');
      await page.getByTestId('chat-send').click({ force: true });
      await page.waitForTimeout(500);
      if (sent.length || (await page.getByTestId('chat-answer').count())) throw new Error('a request went out');
      await notice.getByRole('button', { name: 'Dismiss' }).click();
      await notice.waitFor({ state: 'detached' });
      await done(ctx, problems);
      return `image button disabled ("${tipText.slice(0, 70)}"); notice: "${first.replace(/ ?Dismiss$/, '').slice(0, 110)}"; no request sent`;
    }],

    ['chat: web tools are off by default; with the server switch on, the model calls one, the result is shown and it answers', async () => {
      const api = await sessionApi(browser, state, 'owner');
      const { ctx, problems, expect } = await sessionContext(browser, state, 'owner');
      const setWebTools = async (enabled) => {
        const res = await api.call('/api/settings', { method: 'PATCH', body: { settings: { web_tools: { enabled } } } });
        if (!res.ok) throw new Error(`PATCH /api/settings web_tools.enabled=${enabled} answered ${res.status}: ${await res.text()}`);
      };
      try {
        // The signed-in owner holds the agents scope (GET /api/auth/whoami says so), which the tool routes need.
        const who = await api.json('/api/auth/whoami');
        if (!who.scopes.includes('agents') && !who.scopes.includes('admin')) throw new Error(`whoami scopes: ${who.scopes}`);
        await setWebTools(false);
        let page = await openChat(ctx);
        const chip = page.getByTestId('chat-tools-toggle');
        await chip.waitFor();
        // Server switch off: the chip is there, off, and says why it cannot be turned on.
        await waitFor(async () => (await chip.getAttribute('aria-disabled')) === 'true', { what: 'the tools chip to be disabled while the server has web tools off' });
        if ((await chip.getAttribute('aria-pressed')) !== 'false') throw new Error('web tools are on by default');
        await chip.hover();
        const why = page.getByRole('tooltip').filter({ hasText: /turned off on this server/ });
        await why.waitFor();
        await chip.click({ force: true });
        if ((await chip.getAttribute('aria-pressed')) !== 'false') throw new Error('the chip turned on while the server has web tools off');
        await shot(page, 'chat-tools-unavailable-dark');
        await page.close();

        await setWebTools(true);
        page = await openChat(ctx);
        const bodies = watchChatRequests(page);
        const toolCalls = [];
        page.on('response', (r) => { if (r.url().includes('/v1/tools/')) toolCalls.push(`${r.request().method()} ${new URL(r.url()).pathname} ${r.status()}`); });
        await setThinking(page, false);
        const toggle = page.getByTestId('chat-tools-toggle');
        await waitFor(async () => (await toggle.getAttribute('aria-disabled')) !== 'true', { what: 'the tools chip to be usable' });
        // Off by default: a message goes out without any tool definitions.
        if ((await toggle.getAttribute('aria-pressed')) !== 'false') throw new Error('web tools are on by default');
        await send(page, 'Say the word ready.');
        await finished(page);
        if (bodies.length !== 1 || bodies[0].tools !== undefined) throw new Error(`with tools off the request carried tools: ${JSON.stringify(bodies[0]?.tools)}`);

        // On for this chat. The server's fetch guard refuses loopback addresses by design, so asking for one of its own
        // pages exercises the whole loop without the public internet: call, 400 from the tool route, error handed to
        // the model, final answer.
        await toggle.click();
        if ((await toggle.getAttribute('aria-pressed')) !== 'true') throw new Error('the chip did not turn on');
        expect(/http 400: POST .*\/v1\/tools\/web-fetch$/);
        const target = `${BASE}/health`;
        await send(page, `Use the web_fetch tool to fetch ${target} and tell me in one sentence what happened.`);
        const card = page.getByTestId('chat-tool').first();
        await card.waitFor({ timeout: ANSWER_TIMEOUT });
        const answer = await finished(page);
        const cards = await answer.getByTestId('chat-tool').count();
        if (cards < 1) throw new Error('no tool card in the finished answer');
        const first = answer.getByTestId('chat-tool').first();
        const tool = await first.getAttribute('data-tool');
        const cardState = await first.getAttribute('data-state');
        if (tool !== 'web_fetch') throw new Error(`the model called ${tool}, not web_fetch`);
        if (cardState !== 'failed') throw new Error(`the card for a refused fetch shows "${cardState}"`);
        const errorLine = (await first.getByTestId('chat-tool-error').innerText()).trim();
        if (!/refused to fetch|loopback|private/i.test(errorLine)) throw new Error(`the card does not say why the fetch failed: ${errorLine}`);
        await shot(page, 'chat-tool-failed-dark');
        // Open the card: the arguments and what the model was told.
        await first.getByRole('button').first().click();
        const shown = (await first.getByTestId('chat-tool-result').innerText()).trim();
        if (!shown) throw new Error('the opened card shows no result');
        await shot(page, 'chat-tool-open-dark');

        // On the wire: tools offered, the call went through the server route, and its result went back to the model.
        const withTools = bodies.slice(1);
        if (withTools.length < 2) throw new Error(`expected at least two model rounds, saw ${withTools.length}`);
        const names = (withTools[0].tools ?? []).map((t) => t.function?.name).join(',');
        if (names !== 'web_search,web_fetch' || withTools[0].tool_choice !== 'auto') throw new Error(`first round offered "${names}" with tool_choice ${withTools[0].tool_choice}`);
        if (!toolCalls.some((c) => c === 'POST /v1/tools/web-fetch 400')) throw new Error(`tool route calls: ${toolCalls.join(', ') || 'none'}`);
        const second = withTools[1].messages;
        const asked = second.find((m) => m.role === 'assistant' && m.tool_calls?.length);
        const told = second.find((m) => m.role === 'tool');
        if (!asked || !told || told.tool_call_id !== asked.tool_calls[0].id) throw new Error(`the second round does not carry the call and its result: ${JSON.stringify(second.slice(-2)).slice(0, 300)}`);
        if (!/"error"/.test(told.content)) throw new Error(`the model was not told about the failure: ${told.content.slice(0, 200)}`);
        if (withTools.length > 5) throw new Error(`the loop ran ${withTools.length} rounds: it is not bounded`);
        const last = withTools[withTools.length - 1];
        if (withTools.length === 5 && last.tool_choice !== 'none') throw new Error('the round after the limit still offered tools');
        const text = (await answer.getByTestId('chat-answer-text').innerText()).replace(/\s+/g, ' ').trim();
        const stats = (await answer.getByTestId('chat-stats').locator('.chat-stats__part').allInnerTexts()).join(' · ');
        if (!/\d+ tool calls?/.test(stats)) throw new Error(`the footer does not count the tool calls: ${stats}`);
        // The exchange is stored with the chat.
        await page.reload();
        await page.getByTestId('chat-tool').first().waitFor();
        if ((await page.getByTestId('chat-tool').first().getAttribute('data-state')) !== 'failed') throw new Error('the tool card lost its state after a reload');
        if ((await page.getByTestId('chat-tools-toggle').getAttribute('aria-pressed')) !== 'true') throw new Error('the chat forgot that tools are on');
        await done(ctx, problems);
        return `chip disabled while the server switch is off; ${withTools.length} model rounds, ${cards} tool card(s): ${tool} → "${errorLine.slice(0, 70)}"; footer: ${stats}; answer "${text.slice(-70)}"`;
      } finally {
        await setWebTools(false);
      }
    }],

    ['chat: instructions for one chat are sent as its system prompt; regenerate and edit keep the old versions as branches', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      await clearServerChats(ctx);
      const page = await openChat(ctx);
      const bodies = watchChatRequests(page);
      await setThinking(page, false);
      // Instructions, set before the first message with the keyboard shortcut.
      await page.keyboard.press(`${mod}+Shift+I`);
      const input = page.getByTestId('chat-instructions-input');
      await input.waitFor();
      const RULE = 'You are a parrot. Reply with at most six words.';
      await input.fill(RULE);
      await shot(page, 'chat-instructions-dark');
      await page.getByTestId('chat-instructions-save').click();
      await page.getByTestId('chat-instructions-flag').waitFor();
      await send(page, 'Name one fruit.');
      await finished(page);
      if (bodies[0].messages[0].role !== 'system' || bodies[0].messages[0].content !== RULE) throw new Error(`the first message of the request is ${JSON.stringify(bodies[0].messages[0])}`);
      const firstAnswer = (await answerTexts(page))[0];

      // Regenerate: a second version; the first is one click away.
      await page.getByRole('button', { name: 'Regenerate answer' }).click();
      const nav = page.getByTestId('chat-branch');
      await finished(page);
      await nav.waitFor();
      if (!/2 \/ 2/.test(await nav.innerText())) throw new Error(`after regenerating the version switch reads "${await nav.innerText()}"`);
      if (bodies.length !== 2 || bodies[1].messages.length !== 2 || bodies[1].messages[0].content !== RULE) throw new Error('the regenerate request is not system + the same question');
      const secondAnswer = (await answerTexts(page))[0];
      await nav.getByRole('button', { name: 'Previous version' }).click();
      await waitFor(async () => /1 \/ 2/.test(await nav.innerText()), { what: 'version 1 of 2' });
      if ((await answerTexts(page))[0] !== firstAnswer) throw new Error('the previous version is not the first answer');
      await nav.getByRole('button', { name: 'Next version' }).click();
      await waitFor(async () => (await answerTexts(page))[0] === secondAnswer && /2 \/ 2/.test(await nav.innerText()), { what: 'version 2 of 2 again' });
      await shot(page, 'chat-branch-answer-dark');

      // Edit the question: the conversation continues from the new text, the old exchange stays as a branch.
      await page.getByTestId('chat-user').first().hover();
      await page.getByRole('button', { name: 'Edit message' }).click();
      await page.getByRole('textbox', { name: 'Edit message' }).fill('Name one vegetable.');
      await page.getByRole('button', { name: 'Send again' }).click();
      await page.locator('[data-testid="chat-answer"][data-live]').waitFor({ timeout: 30_000 });
      await finished(page);
      if (bodies.length !== 3 || bodies[2].messages[1].content !== 'Name one vegetable.') throw new Error(`the edited request is ${JSON.stringify(bodies[2]?.messages).slice(0, 200)}`);
      const userNav = page.getByTestId('chat-user').first().getByTestId('chat-branch');
      await userNav.waitFor();
      if (!/2 \/ 2/.test(await userNav.innerText())) throw new Error(`after editing the version switch reads "${await userNav.innerText()}"`);
      await userNav.getByRole('button', { name: 'Previous version' }).click();
      await waitFor(async () => (await page.getByTestId('chat-user').first().innerText()).includes('Name one fruit.'), { what: 'the original question to come back' });
      // ...with the answer version that was on screen, and its own switch.
      if ((await answerTexts(page))[0] !== secondAnswer) throw new Error('the original branch lost its answer');
      await shot(page, 'chat-branch-question-dark');

      // Branch out: a new chat with the conversation so far and the same instructions.
      const before = page.url();
      await page.getByRole('button', { name: 'Branch into a new chat' }).first().click();
      await page.waitForURL((url) => url.href !== before);
      await page.getByText('(branch)').first().waitFor();
      await page.getByTestId('chat-instructions-flag').waitFor();
      if ((await page.getByTestId('chat-answer').count()) !== 1 || (await page.getByTestId('chat-user').count()) !== 1) throw new Error('the branched chat does not hold one question and one answer');
      if ((await page.getByTestId('chat-item').count()) !== 2) throw new Error('the chat list does not show both chats');
      // It survives a reload (branches are stored with the chat).
      await page.goto(before);
      await page.getByTestId('chat-branch').first().waitFor();
      await done(ctx, problems);
      return `system prompt sent with all ${bodies.length} requests; answer versions "${firstAnswer.slice(0, 24)}" / "${secondAnswer.slice(0, 24)}" switchable; edited question kept the original as a branch; branched into a new chat`;
    }],

    ['chat: import, search across titles and messages, keyboard shortcuts, export round trip', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      await clearServerChats(ctx);
      const page = await openChat(ctx);
      const fixture = importFixture();
      await page.locator('#chat-import-input').setInputFiles({ name: 'moonpie-chats.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
      const items = page.getByTestId('chat-item');
      await waitFor(async () => (await items.count()) === 2, { what: 'the two imported chats in the list' });

      // Search: Ctrl+Shift+F focuses the box; a word from a title, then a word that is only in a branch not on screen.
      await page.keyboard.press(`${mod}+Shift+F`);
      const search = page.getByTestId('chat-search');
      await waitFor(() => search.evaluate((el) => el === document.activeElement), { what: 'the search box to have focus' });
      await search.fill('oven');
      await waitFor(async () => (await items.count()) === 1 && /Oven temperatures/.test(await items.first().innerText()), { what: 'the title match' });
      await search.fill('croissant');
      await waitFor(async () => (await items.count()) === 1 && /Weekend trip/.test(await items.first().innerText()), { what: 'the message match' });
      const hit = (await items.first().locator('mark').innerText()).toLowerCase();
      if (hit !== 'croissant') throw new Error(`the match is marked as "${hit}"`);
      await shot(page, 'chat-search-dark');
      await search.fill('zebra crossing');
      await page.getByText(/Nothing matches/).waitFor();
      await search.press('Escape');
      await waitFor(async () => (await items.count()) === 2, { what: 'the full list after clearing the search' });
      // Enter on a search opens the first match.
      await search.fill('sourdough');
      await search.press('Enter');
      await page.waitForURL(/\/chat\/c_e2e_ovens$/);
      await page.getByTestId('chat-instructions-flag').waitFor(); // the imported chat kept its instructions
      await search.fill('');

      // Shortcuts: "?" lists them, "/" goes to the message box, Ctrl+Shift+S hides and shows the list, Ctrl+Shift+O starts a chat.
      await page.getByRole('heading', { name: 'Oven temperatures' }).click(); // focus out of the fields
      await page.keyboard.press('Shift+?');
      const keys = page.getByTestId('chat-shortcuts');
      await keys.waitFor();
      const listed = await keys.locator('dt').allInnerTexts();
      for (const want of ['New chat', 'Search chats', 'Stop the answer', 'Show or hide the chat list', 'Write a message']) if (!listed.includes(want)) throw new Error(`the shortcut list lacks "${want}": ${listed.join(', ')}`);
      await shot(page, 'chat-shortcuts-dark');
      await page.keyboard.press('Escape');
      await keys.waitFor({ state: 'detached' });
      await page.keyboard.press('/');
      await waitFor(() => page.getByTestId('chat-input').evaluate((el) => el === document.activeElement), { what: 'the message box to have focus after "/"' });
      if ((await page.getByTestId('chat-input').inputValue()) !== '') throw new Error('"/" was typed into the message box');
      await page.keyboard.press(`${mod}+Shift+S`);
      await search.waitFor({ state: 'detached' });
      await shot(page, 'chat-sidebar-hidden-dark');
      await page.keyboard.press(`${mod}+Shift+S`);
      await search.waitFor();
      await page.keyboard.press(`${mod}+Shift+O`);
      await page.waitForURL(/\/chat$/);

      // Esc stops an answer.
      await setThinking(page, false);
      await send(page, 'Count from 1 to 400, one number per line.');
      const live = page.locator('[data-testid="chat-answer"][data-live]');
      await waitFor(async () => (await live.getByTestId('chat-answer-text').innerText().catch(() => '')).trim().length > 20, { what: 'the answer to start', timeout: 120_000 });
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="chat-answer"][data-stopped]').waitFor({ timeout: 15_000 });

      // Export everything, clear this browser's chats, import the file: the same conversations come back, branches included.
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export all chats' }).click()]);
      const exported = JSON.parse(readFileSync(await download.path(), 'utf8'));
      if (exported.kind !== 'chat-export' || exported.conversations.length !== 3) throw new Error(`the export holds ${exported.conversations?.length} chats`);
      const trip = exported.conversations.find((c) => c.id === 'c_e2e_trip');
      const sent = fixture.conversations.find((c) => c.id === 'c_e2e_trip');
      if (JSON.stringify(trip.forks) !== JSON.stringify(sent.forks) || JSON.stringify(trip.messages) !== JSON.stringify(sent.messages)) throw new Error('the exported chat differs from what was imported');
      if (exported.conversations.find((c) => c.id === 'c_e2e_ovens').systemPrompt !== 'Answer like a baker.') throw new Error('the export lost the instructions of a chat');
      // One chat as Markdown.
      await page.goto(`${BASE}/chat/c_e2e_ovens`);
      await page.getByRole('button', { name: 'Chat actions' }).click();
      const [md] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: 'Save chat as Markdown' }).click()]);
      const markdown = readFileSync(await md.path(), 'utf8');
      for (const want of ['# Oven temperatures', '## Instructions', 'Answer like a baker.', '## You', 'About 230 °C']) if (!markdown.includes(want)) throw new Error(`the Markdown export lacks "${want}"`);
      // Delete them all at once (select mode), here and on the server, then reload: nothing comes back.
      await page.goto(`${BASE}/chat`);
      await page.getByTestId('chat-select').click();
      await page.getByTestId('chat-select-all').click();
      await page.getByTestId('chat-select-delete').click();
      await page.getByText('No chats yet').waitFor();
      await shot(page, 'chat-deleted-all-dark');
      await page.goto(`${BASE}/chat`);
      await page.getByText('No chats yet').waitFor();
      await page.locator('#chat-import-input').setInputFiles({ name: 'export.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
      await waitFor(async () => (await items.count()) === 3, { what: 'the three chats after importing the export' });
      await page.goto(`${BASE}/chat/c_e2e_trip`);
      const nav = page.getByTestId('chat-branch');
      await nav.waitFor();
      await nav.getByRole('button', { name: 'Previous version' }).click();
      await page.getByTestId('chat-answer-text').getByText('Start with a croissant').waitFor();
      await done(ctx, problems);
      return `2 chats imported; search matched a title and a message on a hidden branch (marked "${hit}"); ${listed.length} shortcuts listed, /, Ctrl+Shift+S/O/F and Esc work; export of 3 chats re-imported with branches and instructions; Markdown export ${markdown.length} characters`;
    }],

    ['chat: queue indicator while every slot is busy, answer once a slot frees', async () => {
      const api = await sessionApi(browser, state, 'owner');
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const load = [];
      try {
        const before = await queueOf(api);
        await waitFor(async () => (await queueOf(api)).running === 0, { what: `${MODEL} to be idle before the test`, timeout: 120_000 });
        // Hold every slot with a long streamed answer each.
        for (let i = 0; i < before.capacity; i++) {
          const abort = new AbortController();
          load.push(abort);
          const res = await api.call('/v1/chat/completions', {
            signal: abort.signal,
            body: { model: MODEL, stream: true, max_tokens: 6000, messages: [{ role: 'user', content: `Write a very long, detailed essay about ovens, part ${i + 1}. At least 3000 words.` }] },
          });
          if (res.status !== 200) throw new Error(`background request ${i + 1} answered ${res.status}`);
          // Drain it in the background so the server keeps generating.
          void (async () => { try { for await (const _ of res.body) { /* discard */ } } catch { /* aborted */ } })();
        }
        await waitFor(async () => (await queueOf(api)).free_slots === 0, { what: 'all slots to be busy', timeout: 30_000 });

        const page = await openChat(ctx);
        await setThinking(page, false);
        await send(page, 'Say hi in three words.');
        const indicator = page.getByTestId('chat-queue').and(page.locator('[data-position]'));
        await indicator.waitFor({ timeout: 30_000 });
        const position = await indicator.getAttribute('data-position');
        const words = (await indicator.innerText()).replace(/\s+/g, ' ');
        if (!/Waiting for a free slot · position \d+/.test(words)) throw new Error(`the indicator reads: ${words}`);
        const server = await queueOf(api);
        if (server.waiting < 1) throw new Error(`the server shows ${server.waiting} waiting requests`);
        await shot(page, 'chat-queued-dark');

        // Release the load: the waiting message gets a slot and is answered.
        for (const abort of load.splice(0)) abort.abort();
        await page.getByTestId('chat-queue').waitFor({ state: 'detached', timeout: 60_000 });
        const answer = await finished(page);
        const text = (await answer.getByTestId('chat-answer-text').innerText()).trim();
        if (!text) throw new Error('no answer arrived after the queue cleared');
        const stats = (await answer.getByTestId('chat-stats').locator('.chat-stats__part').allInnerTexts()).join(' · ');
        if (!/waited [\d.]+ s/.test(stats)) throw new Error(`the footer does not say how long it waited: ${stats}`);
        await shot(page, 'chat-after-queue-dark');
        await waitFor(async () => { const q = await queueOf(api); return q.running === 0 && q.waiting === 0; }, { what: 'the queue to be empty again', timeout: 30_000 });
        await done(ctx, problems);
        return `${before.capacity} slots held; indicator "${words.slice(0, 45)}" (server: ${server.waiting} waiting, position ${position}); answer "${text.replace(/\s+/g, ' ').slice(0, 40)}"; footer: ${stats}`;
      } finally {
        for (const abort of load) abort.abort();
      }
    }],

    ['chat: docs render and Try it works', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/docs`);
      const sections = page.locator('[data-docs-section]');
      await waitFor(async () => (await sections.count()) > 10, { what: 'the sections of docs/API.md' });
      const ids = await sections.evaluateAll((els) => els.map((el) => el.dataset.docsSection));
      for (const want of ['basics', 'errors', 'llm', 'generators', 'models-and-licences']) if (!ids.includes(want)) throw new Error(`section ${want} is missing from ${ids.join(', ')}`);
      // The example base URL of the file is replaced by this server's origin.
      if (!(await page.locator('[data-docs-section="basics"]').innerText()).includes(`export MOONPIE_URL=${BASE}`)) throw new Error('the Basics section does not use this origin');
      await shot(page, 'docs-dark');
      const licences = page.locator('[data-docs-section="models-and-licences"]');
      await licences.scrollIntoViewIfNeeded();
      const rows = await licences.locator('tbody tr').count();
      if (rows < 8 || !/FLUX\.2 Klein 4B/.test(await licences.innerText()) || !/Apache-2\.0/.test(await licences.innerText())) throw new Error(`the licences table has ${rows} rows`);
      await shot(page, 'docs-licences-dark');
      // Legacy studio docs links come from the real listeners (a test server started with E2E_LISTENERS=2 has none).
      const listeners = (await (await sessionApi(browser, state, 'owner')).json('/api/settings')).config?.listeners ?? [];
      const hasImageStudio = listeners.some((l) => l.profile === 'studio:images');
      const studio = page.locator('[data-docs-section="generators"]').getByRole('link', { name: new RegExp(`127\\.0\\.0\\.1:${PORTS.images}/docs`) });
      if (hasImageStudio && (await studio.count()) < 1) throw new Error('no link to the image studio docs');
      // Try it: list the models, then a streamed chat completion.
      const models = page.getByTestId('tryit-models');
      await models.scrollIntoViewIfNeeded();
      await models.getByTestId('tryit-send').click();
      const result = models.locator('[data-testid="tryit-result"][data-done]');
      await result.waitFor({ timeout: 20_000 });
      const status = await result.getAttribute('data-status');
      if (status !== '200' || !(await models.innerText()).includes(MODEL)) throw new Error(`Try it answered ${status}`);
      const chat = page.getByTestId('tryit-chat');
      await chat.scrollIntoViewIfNeeded();
      await chat.getByText('Stream the answer').click();
      await chat.getByTestId('tryit-send').click();
      const streamed = chat.locator('[data-testid="tryit-result"][data-done]');
      await streamed.waitFor({ timeout: 120_000 });
      const chatStatus = await streamed.getAttribute('data-status');
      const meta = (await streamed.innerText()).replace(/\s+/g, ' ');
      if (chatStatus !== '200' || !/to first token/.test(meta)) throw new Error(`streamed Try it: ${chatStatus} ${meta}`);
      await shot(page, 'docs-tryit-dark');
      await done(ctx, problems);
      return `${ids.length} sections, ${rows} licence rows, ${hasImageStudio ? 'studio docs linked' : 'no studio listener on this server'}; Try it: GET /v1/models 200, streamed chat 200 (${meta.slice(0, 70)})`;
    }],
  ];
}

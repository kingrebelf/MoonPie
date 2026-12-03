// Agents area: a project from a template, a real session with approvals, a real fleet, and the views in both themes.
// Everything is done through the UI as the owner; the API is only used to check the server's side afterwards.
import { BASE, PORTS, saveState, sessionApi, sessionContext, shot, waitFor, settled } from '../lib.mjs';

/** The dev server gives this model two slots and leaves the four of `qwen3.8-27b` to the chat steps. */
const MODEL = 'qwen3.8-27b-uncensored';
const MODEL_NAME = /Uncensored/;
/** The small model may think for a while before each step. */
const SLOW = 150_000;

const fail = (problems) => {
  if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
};
const text = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim();

/** The theme lives in this browser and in the account. Keep a screenshot's theme out of the account other steps use. */
async function themed(ctx, mode) {
  await ctx.route('**/api/auth/preferences', (route) => route.fulfill({ json: { preferences: {} } }));
  await ctx.addInitScript((m) => {
    try {
      localStorage.setItem('moonpie.ui.theme', JSON.stringify({ v: 1, mode: m, palette: 'moonpie', updated_at: Date.now() }));
    } catch { /* no storage */ }
  }, mode);
}

export default function steps({ browser, state }) {
  return [
    ['agents: create a project from the node-script template', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      const name = `e2e-node-${Date.now().toString(36)}`;
      await page.goto(`${BASE}/agents`);
      await page.getByRole('button', { name: 'New project' }).first().click();
      await page.getByLabel('Name', { exact: true }).fill(name);
      await page.getByLabel(/^Description/).fill('Made by the end-to-end run.');
      await page.getByRole('radio', { name: /Node script/ }).click();
      await shot(page, 'agents-new-project');
      await page.getByRole('button', { name: 'Create project' }).click();
      await page.waitForURL(/\/agents\/projects\/prj_/, { timeout: 20000 });
      const id = page.url().match(/prj_[A-Za-z0-9]+/)[0];
      const tree = page.getByRole('tree', { name: 'Project files' });
      await tree.getByRole('treeitem', { name: /index\.mjs/ }).first().waitFor({ timeout: 20000 });
      const files = await tree.getByRole('treeitem').count();
      await tree.getByRole('treeitem', { name: /^index\.mjs/ }).first().click();
      await page.getByText('export function greet').first().waitFor({ timeout: 15000 });
      const api = await sessionApi(browser, state, 'owner');
      const project = await api.json(`/api/projects/${id}`);
      if (project.origin?.type !== 'template' || project.origin.template !== 'node-script') throw new Error(`origin is ${JSON.stringify(project.origin)}`);
      state.agentsProject = { id, name };
      saveState(state);
      await ctx.close();
      fail(problems);
      return `project ${name} (${id}) from node-script: ${files} entries in the tree, ${project.file_count} files, ${project.size_bytes} bytes, network ${project.network}; index.mjs opens in the viewer`;
    }],

    ['agents: a session in Ask mode writes a file and runs it, with approvals', async () => {
      if (!state.agentsProject) throw new Error('run "agents: create a project" first');
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      const file = `sum-${Date.now().toString(36)}.mjs`;
      await page.goto(`${BASE}/agents/projects/${state.agentsProject.id}`);
      await page.getByRole('button', { name: 'New session' }).first().click();
      await page.getByLabel('What should the agent do?').fill(`Create ${file} that prints the sum of 20 and 22, then run it with node and tell me the output.`);
      await page.getByRole('radio', { name: MODEL_NAME }).click();
      await page.getByRole('radio', { name: /^Ask first/ }).click();
      await shot(page, 'agents-new-session');
      await page.getByRole('button', { name: 'Start session' }).click();
      await page.waitForURL(/\/agents\/sessions\/ses_/, { timeout: 20000 });
      const sessionId = page.url().match(/ses_[A-Za-z0-9]+/)[0];

      // Answer whatever the agent asks for until the run ends: writes once, commands with "allow" (once).
      const asked = [];
      const perm = page.getByTestId('agents-permission').first();
      const end = page.getByTestId('agents-endnote');
      const failed = page.getByText('The run failed');
      const started = Date.now();
      const question = page.getByTestId('agents-question').first();
      const questions = [];
      for (;;) {
        await perm.or(question).or(end).or(failed).first().waitFor({ timeout: SLOW });
        if (await question.isVisible()) {
          // The small model sometimes asks instead of answering. Answer in the UI and note it.
          const id = await question.getAttribute('data-question');
          questions.push(await text(question.locator('.ag-ask__question')));
          await question.getByLabel('Your answer').fill('Nothing more is needed from me. Report the output the command printed.');
          await question.getByRole('button', { name: 'Send answer' }).click();
          await page.locator(`[data-question="${id}"]`).waitFor({ state: 'detached', timeout: 20000 });
          if (questions.length > 3) throw new Error(`the agent keeps asking questions: ${questions.join(' | ')}`);
          continue;
        }
        if (!(await perm.isVisible())) break;
        const tool = await perm.getAttribute('data-tool');
        const request = await perm.getAttribute('data-request');
        asked.push(`${tool}: ${await text(perm.locator('.ag-perm__cmd'))}`);
        if (asked.length === 1) await shot(page, 'agents-session-permission');
        await perm.getByRole('button', { name: 'Allow once' }).click();
        await page.locator(`[data-request="${request}"]`).waitFor({ state: 'detached', timeout: 20000 });
        if (asked.length > 8) throw new Error(`the agent keeps asking: ${asked.join(' | ')}`);
      }
      if (await failed.isVisible()) await shot(page, 'agents-session-FAILED');
      if (await failed.isVisible()) throw new Error(`the run failed: ${await text(page.locator('.mp-callout').last())}`);
      const state_ = await end.getAttribute('data-state');
      if (state_ !== 'finished') throw new Error(`the session ended as ${state_}: ${await text(end)}`);

      const write = page.locator('[data-testid="agents-tool"][data-tool="write"]').first();
      const bash = page.locator('[data-testid="agents-tool"][data-tool="bash"]').last();
      for (const card of [write, bash]) {
        if ((await card.getAttribute('data-status')) !== 'ok') throw new Error(`a tool card is ${await card.getAttribute('data-status')}: ${await text(card)}`);
        await card.getByRole('button').first().click();
      }
      await write.getByText('20 + 22').or(write.getByText(/\+.*console\.log/)).first().waitFor({ timeout: 10000 });
      await bash.getByRole('group', { name: 'Terminal' }).getByText('42').waitFor({ timeout: 10000 });
      const answer = await text(page.getByTestId('agents-answer').last());
      if (!/42/.test(answer)) throw new Error(`the final answer does not mention 42: ${answer}`);
      const stats = await text(page.getByTestId('agents-session-stats'));
      await shot(page, 'agents-session-finished', { full: true });

      const api = await sessionApi(browser, state, 'owner');
      const written = await api.call(`/api/projects/${state.agentsProject.id}/files/${file}`);
      if (written.status !== 200) throw new Error(`${file} is not in the project: ${written.status}`);
      const content = (await written.json()).content;
      const session = await api.json(`/api/sessions/${sessionId}`);
      if (session.model !== MODEL || session.permission_mode !== 'ask') throw new Error(`session is ${session.model} / ${session.permission_mode}`);
      if (session.usage.total_tokens <= 0 || session.tool_calls < 2) throw new Error(`usage ${JSON.stringify(session.usage)}, ${session.tool_calls} tool calls`);
      if (!asked.some((a) => a.startsWith('write')) || !asked.some((a) => a.startsWith('bash'))) throw new Error(`expected a write and a command approval, got: ${asked.join(' | ') || 'none'}`);

      // A reload rebuilds the same conversation from the transcript and the event log.
      await page.reload();
      await page.getByTestId('agents-endnote').waitFor({ timeout: 20000 });
      const cards = await page.getByTestId('agents-tool').evaluateAll((els) => els.map((e) => `${e.dataset.tool}:${e.dataset.status}`));
      if (!cards.includes('write:ok') || !cards.includes('bash:ok')) throw new Error(`after a reload the cards are ${cards.join(', ')}`);
      state.agentsSession = sessionId;
      saveState(state);
      await ctx.close();
      fail(problems);
      return `session ${sessionId} on ${MODEL}: approved ${asked.length} requests (${asked.join('; ')})${questions.length ? `; the model also asked ${questions.length} question(s) through ask_user ("${questions[0]}"), answered in the UI` : ''}; write card shows the diff, bash card shows 42; answer "${answer.slice(0, 90)}"; ${session.turns} turns, ${session.tool_calls} tool calls, ${session.usage.prompt_tokens} tokens in / ${session.usage.completion_tokens} out in ${Math.round((Date.now() - started) / 1000)} s; ${file} on the server holds ${JSON.stringify(content.trim())}; cards after reload: ${cards.join(', ')}; header: ${stats.slice(0, 120)}`;
    }],

    ['agents: a fleet of four tasks runs to completion on the board', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      const words = ['alpha', 'beta', 'gamma', 'delta'];
      const name = `e2e fleet ${Date.now().toString(36)}`;
      await page.goto(`${BASE}/agents/fleets`);
      await page.getByRole('button', { name: 'Start a fleet' }).first().click();
      await page.getByRole('radio', { name: 'A fresh project for each task' }).click();
      await page.getByLabel('Each project starts from').selectOption('blank');
      await page.getByLabel('Model', { exact: true }).selectOption(MODEL);
      await page.getByLabel(/^Fleet name/).fill(name);
      await page.getByRole('radio', { name: /^Auto/ }).click();
      const slider = page.getByRole('slider', { name: 'Agents at once' });
      if ((await slider.inputValue()) !== '2') await slider.fill('2');
      await page.getByRole('radio', { name: /One template/ }).click();
      await page.getByLabel('Template', { exact: true }).fill('Write a file named {{input}}.txt that contains only the word {{input}}. Then answer with one short sentence.');
      await page.getByLabel(/^Inputs/).fill(words.join('\n'));
      await shot(page, 'agents-start-fleet');
      await page.getByRole('button', { name: /Launch 4 tasks/ }).click();
      await page.waitForURL(/\/agents\/fleets\/flt_/, { timeout: 20000 });
      const fleetId = page.url().match(/flt_[A-Za-z0-9]+/)[0];
      const fleetState = page.getByTestId('agents-fleet-state');
      await page.getByTestId('agents-task').first().waitFor({ timeout: 20000 });
      // While it flies: never more than two tasks in the air.
      let peak = 0;
      let shotRunning = false;
      const started = Date.now();
      const api = await sessionApi(browser, state, 'owner');
      await waitFor(async () => {
        // The server's count: a card that is animating out of a column is still in the page for a moment.
        peak = Math.max(peak, (await api.json(`/api/fleets/${fleetId}`)).counts?.running ?? 0);
        if (!shotRunning && (await page.locator('[data-testid="agents-task"][data-state="running"]').count()) > 0) {
          shotRunning = true;
          await shot(page, 'agents-fleet-running');
        }
        return (await fleetState.getAttribute('data-state')) !== 'running';
      }, { timeout: 2 * SLOW, every: 400, what: 'the fleet to finish' });
      let fleet = await api.json(`/api/fleets/${fleetId}`);
      const first = { ...fleet.counts };
      let retried = '';
      if (fleet.counts.finished < 4) {
        // The small model sometimes fails a task: retry once, through the UI, and say so.
        const errors = fleet.tasks.filter((t) => t.state !== 'done').map((t) => `${t.label || t.index + 1}: ${t.state} (${t.error ?? 'no error text'})`);
        await page.getByRole('button', { name: /Retry \d+ stopped/ }).click();
        await waitFor(async () => (await api.json(`/api/fleets/${fleetId}`)).state === 'running', { timeout: 20000, what: 'the retry to start' }).catch(() => null);
        await waitFor(async () => (await fleetState.getAttribute('data-state')) !== 'running', { timeout: 2 * SLOW, every: 400, what: 'the retried fleet to finish' });
        fleet = await api.json(`/api/fleets/${fleetId}`);
        retried = `; first pass ${first.finished} done, ${first.failed} failed (${errors.join('; ')}), retried once through the UI`;
      }
      if (peak > 2) throw new Error(`${peak} tasks ran at once with concurrency 2`);
      await waitFor(async () => (await page.locator('[data-testid="agents-task"][data-state="done"]').count()) === fleet.counts.finished, { timeout: 15000, what: 'the board to settle' });
      await shot(page, 'agents-fleet-done', { full: true });
      if (fleet.counts.finished !== 4) throw new Error(`only ${fleet.counts.finished} of 4 tasks are done${retried}: ${fleet.tasks.map((t) => `${t.state}${t.error ? ` (${t.error})` : ''}`).join(', ')}`);

      // Results, in the UI and on the server.
      await page.getByRole('button', { name: 'Results' }).click();
      const rows = page.getByTestId('agents-result');
      await rows.first().waitFor({ timeout: 15000 });
      if ((await rows.count()) !== 4) throw new Error(`the results dialog lists ${await rows.count()} tasks`);
      await rows.first().getByRole('button').first().click();
      await rows.first().getByRole('link', { name: 'Open the session' }).waitFor();
      await shot(page, 'agents-fleet-results');
      const missing = [];
      for (const task of fleet.tasks) {
        const word = words[task.index];
        const res = await api.call(`/api/projects/${task.project_id}/files/${word}.txt`);
        if (res.status !== 200 || !(await res.json()).content.includes(word)) missing.push(`${word}.txt (${res.status})`);
      }
      if (missing.length) throw new Error(`files not written as asked: ${missing.join(', ')}${retried}`);
      state.agentsFleet = fleetId;
      saveState(state);
      await ctx.close();
      fail(problems);
      return `fleet ${fleetId} on ${MODEL}, auto mode, concurrency 2 (most running at once, asked of the server every 0.4 s: ${peak}), a blank project per task: 4 of 4 done in ${Math.round((Date.now() - started) / 1000)} s${retried}; totals ${fleet.totals.total_tokens} tokens, ${fleet.totals.turns} turns, ${fleet.totals.tool_calls} tool calls; the four files exist with the right word; results dialog lists 4 tasks`;
    }],

    ['agents: every view in dark, light and on a phone', async () => {
      if (!state.agentsProject || !state.agentsSession || !state.agentsFleet) throw new Error('run the three steps before this one first');
      const views = [
        ['agents-projects', '/agents', (page) => page.getByRole('link', { name: state.agentsProject.name }).waitFor()],
        ['agents-project', `/agents/projects/${state.agentsProject.id}?file=index.mjs`, (page) => page.getByText('export function greet').first().waitFor()],
        ['agents-session', `/agents/sessions/${state.agentsSession}`, (page) => page.getByTestId('agents-endnote').waitFor()],
        ['agents-fleet', `/agents/fleets/${state.agentsFleet}`, (page) => page.getByTestId('agents-task').first().waitFor()],
      ];
      const sizes = [['dark', 'dark', {}], ['light', 'light', {}], ['phone-dark', 'dark', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }], ['phone-light', 'light', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]];
      const wide = [];
      let count = 0;
      for (const [suffix, mode, options] of sizes) {
        const { ctx, problems } = await sessionContext(browser, state, 'owner', options);
        await themed(ctx, mode);
        const page = await ctx.newPage();
        for (const [name, path, ready] of views) {
          await page.goto(`${BASE}${path}`);
          await ready(page);
          if (name === 'agents-project' && options.isMobile) await page.getByRole('button', { name: 'Close file' }).click();
          await settled(page);
          await shot(page, `${name}-${suffix}`);
          count++;
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          if (overflow > 1) wide.push(`${name}-${suffix} (+${overflow}px)`);
        }
        if (options.isMobile) {
          await page.goto(`${BASE}/agents/projects/${state.agentsProject.id}`);
          await page.getByRole('tab', { name: /Sessions/ }).click();
          await page.getByRole('link', { name: /sum of 20 and 22/ }).first().waitFor();
          await settled(page);
          await shot(page, `agents-project-sessions-${suffix}`);
          count++;
        }
        await ctx.close();
        fail(problems);
      }
      if (wide.length) throw new Error(`pages wider than the screen: ${wide.join(', ')}`);
      return `${count} screenshots (projects, project with tree and viewer, session, fleet board; dark and light at 1440x900 and 390x844), none wider than its screen`;
    }],
  ];
}

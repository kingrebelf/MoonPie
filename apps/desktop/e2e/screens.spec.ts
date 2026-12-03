import { expect, test } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chooseFolder, dir, gateway, noRendererErrors, send, shot, startReady, untilIdle } from './helpers';
// @ts-expect-error plain .mjs helper
import { desktopDir } from './lib/launch.mjs';

const MCP_FIXTURE = resolve(desktopDir as string, '../../packages/harness/test/fixtures/mcp-server.mjs');

test('memory, skills and MCP screens work, and an agent uses an MCP tool', async () => {
  const work = dir('work-screens');
  const { app, win, call, home, errors } = await startReady('screens', { mode: 'auto' });
  try {
    // Memory: create a global memory in the UI; it is a file the agent will see.
    await win.click('[data-testid=nav-memory]');
    await win.click('[data-testid=memory-new]');
    await win.fill('[data-testid=memory-name]', 'Coffee order');
    await win.fill('[data-testid=memory-description]', 'What the user drinks');
    await win.fill('[data-testid=memory-content]', 'Flat white, no sugar.');
    await win.click('[data-testid=memory-save]');
    await expect(win.locator('[data-testid=memory-row][data-name="Coffee order"]')).toBeVisible();
    const memDir = join(home, 'harness', 'memory');
    expect(readdirSync(memDir).some((f) => f !== 'MEMORY.md' && readFileSync(join(memDir, f), 'utf8').includes('Flat white'))).toBe(true);
    expect(readFileSync(join(memDir, 'MEMORY.md'), 'utf8')).toContain('Coffee order');
    await shot(win, 'memory');

    // Skills: the built-in ones are listed; create one from a template.
    await win.click('[data-testid=nav-skills]');
    await expect(win.locator('[data-testid=skill-row][data-name=code-review][data-origin=builtin]')).toBeVisible();
    expect(await win.locator('[data-testid=skill-row][data-origin=builtin]').count()).toBeGreaterThanOrEqual(3);
    await win.click('[data-testid=skills-new]');
    await win.fill('[data-testid=skill-form-name]', 'release-notes');
    await win.fill('[data-testid=skill-form-description]', 'Write release notes from the git log. Use when asked for a changelog.');
    await win.click('[data-testid=skill-create]');
    await expect(win.locator('[data-testid=skill-row][data-name=release-notes]')).toBeVisible();
    expect(existsSync(join(home, 'harness', 'skills', 'release-notes', 'SKILL.md'))).toBe(true);
    await shot(win, 'skills');

    // MCP: add the stdio fixture, see it connect and list its tools.
    await win.click('[data-testid=nav-mcp]');
    await win.click('[data-testid=mcp-add]');
    await win.fill('[data-testid=mcp-form-name]', 'fixture');
    await win.fill('[data-testid=mcp-form-command]', 'node');
    await win.fill('[data-testid=mcp-form-args]', MCP_FIXTURE);
    await win.click('[data-testid=mcp-save]');
    await expect(win.locator('[data-testid=mcp-row][data-name=fixture]')).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await win.locator('[data-testid=mcp-row][data-name=fixture]').click();
    await expect(win.locator('[data-testid=mcp-tool][data-tool=echo]')).toBeVisible();
    expect((await call('mcp.list')).servers[0].tools.length).toBeGreaterThanOrEqual(5);
    await shot(win, 'mcp');

    // An agent calls the read-only MCP tool (no prompt for read-only tools) and recalls the memory.
    await win.click('[data-testid=nav-sessions]');
    await chooseFolder(win, work);
    await send(win, 'Call the tool mcp__fixture__echo with the argument text set to "moonpie-ping". Then tell me what it returned.');
    await untilIdle(win, 'approve');
    await expect(win.locator('[data-testid=tool-card][data-tool=mcp__fixture__echo][data-state=ok]').first()).toBeVisible();
    await shot(win, 'session-mcp-tool');
    expect((await call('mcp.logs', { name: 'fixture' })).lines.some((l: { text: string }) => l.text.includes('call echo'))).toBe(true);
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('settings, permissions, computer and server screens render; scopes gate the server panel', async () => {
  const gw = gateway();
  const { app, win, call, errors } = await startReady('panels', { mode: 'ask' });
  try {
    await win.click('[data-testid=nav-server]');
    await expect(win.locator('[data-testid=server-panel]')).toBeVisible();
    await expect(win.locator('[data-testid=server-replica-row]').first()).toBeVisible({ timeout: 20_000 });
    await shot(win, 'server');

    await win.click('[data-testid=nav-permissions]');
    await expect(win.locator('[data-testid=perm-mode-ask]')).toHaveAttribute('data-selected', 'true');
    await shot(win, 'permissions');

    await win.click('[data-testid=nav-computer]');
    const caps = win.locator('[data-testid=computer-capabilities]');
    await expect(caps).toBeVisible();
    // This machine has no desktop session: the screen has to say so instead of pretending.
    await expect(caps).toHaveAttribute('data-session', 'headless');
    await expect(caps).toHaveAttribute('data-input-ok', 'false');
    await shot(win, 'computer-headless');

    await win.click('[data-testid=nav-settings]');
    await expect(win.locator('[data-testid=key-tail]').first()).toContainText(gw.keys.full.slice(-4));
    expect(await win.locator('body').innerText()).not.toContain(gw.keys.full);
    await shot(win, 'settings');
    await win.click('[data-testid=settings-nav-privacy]');
    await expect(win.locator('[data-testid=telemetry-none]')).toBeVisible();
    // Appearance: the shared theme panel. Mode and palette apply at once and are saved in the app's settings.
    await win.click('[data-testid=settings-nav-appearance]');
    const panel = win.locator('[data-testid=appearance-panel]');
    await panel.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: /Light/ }).click();
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'light');
    await panel.getByRole('radiogroup', { name: 'Palette' }).getByRole('radio', { name: /Aurora/ }).first().click();
    await expect(win.locator('html')).toHaveAttribute('data-palette', 'aurora');
    await shot(win, 'settings-appearance');
    await expect.poll(async () => (await call('settings.get')).appearance.theme?.palette, { timeout: 10_000 }).toBe('aurora');
    const saved = (await call('settings.get')).appearance;
    expect(saved.theme.mode).toBe('light');
    expect(saved.bg.light).toMatch(/^#[0-9a-f]{6}$/i);
    // The window itself is created in (and follows) the palette's page colour, and the OS theme source matches.
    const native = await app.evaluate(({ nativeTheme, BrowserWindow }) => ({ source: nativeTheme.themeSource, bg: BrowserWindow.getAllWindows()[0]!.getBackgroundColor() }));
    expect(native.source).toBe('light');
    expect(native.bg.toLowerCase()).toBe(saved.bg.light.toLowerCase());
    await win.click('[data-testid=nav-sessions]');
    await shot(win, 'session-new-light');
    // Quick switch from the command palette.
    await win.click('[data-testid=open-palette]');
    await win.getByPlaceholder('Search screens, sessions and actions…').fill('dark mode');
    await win.getByRole('option', { name: /Appearance: dark mode/ }).click();
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(win.locator('html')).toHaveAttribute('data-palette', 'aurora');
    // No flash on the next start: the boot script stamps the saved theme before the app code runs.
    await win.reload();
    expect(await win.evaluate(() => document.documentElement.dataset.palette)).toBe('aurora');
    await win.waitForSelector('[data-testid=app-shell]');
    await win.click('[data-testid=open-palette]');
    await win.getByPlaceholder('Search screens, sessions and actions…').fill('Palette: Moon-Pie');
    await win.getByRole('option', { name: /Palette: Moon-Pie/ }).click();
    await expect(win.locator('html')).toHaveAttribute('data-palette', 'moonpie');

    // Key management covers every field of a key (create, edit, delete), here through the app's channels.
    const serverId = (await call('settings.get')).activeServerId;
    const expires = Math.floor(Date.now() / 1000) + 86_400;
    const made = await call('server.keys.create', { serverId, fields: { name: 'e2e-throwaway', scopes: ['llm'], priority: 'batch', rpm: 30, tpm: 9000, max_concurrent: 2, monthly_token_quota: 500000, daily_job_quota: 7, expires_at: expires, models: ['qwen3.8-27b'], ip_allow: ['203.0.113.0/24'], note: 'made by the desktop tests' } });
    expect(made.key).toMatch(/^mp_/);
    expect(made.api_key).toMatchObject({ tpm: 9000, monthly_token_quota: 500000, daily_job_quota: 7, models: ['qwen3.8-27b'], ip_allow: ['203.0.113.0/24'], priority: 'batch' });
    // A keys:manage key may only make keys that expire within 90 days, so the edit moves the date instead of clearing it.
    const edited = await call('server.keys.update', { serverId, keyId: made.api_key.id, fields: { tpm: 0, expires_at: expires + 86_400, ip_allow: [] } });
    expect(edited).toMatchObject({ tpm: 0, expires_at: expires + 86_400, ip_allow: [] });
    await win.click('[data-testid=nav-server]');
    await win.locator('tr', { hasText: 'e2e-throwaway' }).locator('[data-testid=server-key-edit]').click();
    await expect(win.locator('[data-testid=server-key-monthly]')).toHaveValue('500000');
    await shot(win, 'server-key-edit');
    await win.keyboard.press('Escape');
    await call('server.keys.remove', { serverId, keyId: made.api_key.id });

    // A key with only the llm scope gets a plain "no access" panel.
    await win.click('[data-testid=nav-sessions]');
    const plain = await call('servers.save', { name: 'Plain key', url: gw.url, apiKey: gw.keys.plain, makeActive: true });
    await win.click('[data-testid=nav-server]');
    await expect(win.locator('[data-testid=server-noaccess]')).toBeVisible({ timeout: 20_000 });
    await call('servers.remove', { serverId: plain.id });

    // An admin key also gets the Users section (UsersManager from @moonpie/ui, which needs the toast provider):
    // this crashed the whole window before (UI-01).
    await win.click('[data-testid=nav-sessions]');
    const admin = await call('servers.save', { name: 'Admin key', url: gw.url, apiKey: gw.keys.admin, makeActive: true });
    await win.click('[data-testid=nav-server]');
    await expect(win.locator('[data-testid=server-panel]')).toBeVisible({ timeout: 20_000 });
    await expect(win.getByRole('heading', { name: 'Users' })).toBeVisible({ timeout: 20_000 });
    await expect(win.locator('[data-testid=app-shell]')).toBeVisible();
    await call('servers.remove', { serverId: admin.id });
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('server projects: tools act on the server workspace, and a server-side session streams back', async () => {
  const gw = gateway();
  const { app, win, call, errors } = await startReady('projects', { mode: 'auto' });
  try {
    const serverId = (await call('settings.get')).activeServerId;
    const listed = await call('projects.list', { serverId });
    test.skip(!listed.supported, 'this server build has no projects API');
    expect(listed.info?.templates.length).toBeGreaterThan(0);
    const project = await call('projects.create', { serverId, name: `desktop-e2e-${Date.now().toString(36)}`, description: 'made by the desktop tests', origin: { type: 'empty' } });

    await win.click('[data-testid=nav-environments]');
    await win.click('[data-testid=places-tab-projects]');
    await expect(win.locator(`[data-testid=project-row][data-project-name="${project.name}"]`)).toBeVisible();
    await shot(win, 'places-projects-real');

    // (1) The loop runs here; the file lands in the project on the server.
    const session = await call('sessions.create', { env: { kind: 'project', serverId, projectId: project.id, projectName: project.name } });
    await win.reload();
    await win.waitForSelector('[data-testid=app-shell]');
    await win.click('[data-testid=nav-sessions]');
    await win.locator(`[data-testid=session-row][data-session-id="${session.id}"] button`).first().click();
    await send(win, 'Use the write tool to create a file named notes.txt with the content: written from the desktop');
    await untilIdle(win, 'approve');
    const res = await fetch(`${gw.url}/api/projects/${project.id}/files/notes.txt`, { headers: { authorization: `Bearer ${gw.keys.full}` } });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain('written from the desktop');
    await send(win, 'Run this exact command with the bash tool: cat notes.txt');
    await untilIdle(win, 'approve');
    await expect(win.locator('[data-testid=bash-output]').last()).toContainText('written from the desktop');
    await shot(win, 'session-server-project');

    // (2) A session hosted by the server: this app only follows its event stream.
    const remote = await call('projects.startSession', { serverId, projectId: project.id, projectName: project.name, prompt: 'Run this exact command with the bash tool: cat notes.txt', model: 'qwen3.8-27b', permissionMode: 'auto' });
    expect(remote.origin).toBe('server');
    await win.reload();
    await win.waitForSelector('[data-testid=app-shell]');
    await win.click('[data-testid=nav-sessions]');
    await win.locator(`[data-testid=session-row][data-session-id="${remote.id}"] button`).first().click();
    await expect(win.locator('[data-testid=tool-card][data-tool=bash]').first()).toBeVisible({ timeout: 120_000 });
    await expect(win.locator('[data-testid=bash-output]').last()).toContainText('written from the desktop', { timeout: 120_000 });
    await expect.poll(async () => (await call('sessions.list')).find((s: { id: string }) => s.id === remote.id).running, { timeout: 120_000 }).toBe(false);
    await shot(win, 'session-server-hosted');
    // (3) A fleet handed to the server: its pool runs the agents; the board follows the server's fleet stream.
    const env = { kind: 'project', serverId, projectId: project.id, projectName: project.name };
    const fleet = await call('fleet.create', {
      name: 'Server fleet',
      concurrency: 2,
      model: 'qwen3.8-27b',
      permissionMode: 'auto',
      runOn: 'server',
      tasks: ['red', 'blue'].map((w) => ({ label: w, env, prompt: `Use the write tool to create a file named ${w}.txt with the content: ${w}` })),
    });
    expect(fleet.remote?.fleetId).toBeTruthy();
    await win.click('[data-testid=nav-fleet]');
    await win.locator(`[data-testid=fleet-list-item][data-fleet-id="${fleet.id}"]`).click();
    await expect(win.locator('[data-testid=fleet-card]')).toHaveCount(2);
    await expect(win.locator('[data-testid=fleet-stats]')).toHaveAttribute('data-state', /done|cancelled/, { timeout: 180_000 });
    if ((await win.locator('[data-testid=fleet-stats]').getAttribute('data-done')) !== '2') {
      await call('fleet.retry', { fleetId: fleet.id });
      await expect(win.locator('[data-testid=fleet-stats]')).toHaveAttribute('data-done', '2', { timeout: 180_000 });
    }
    await shot(win, 'fleet-server');
    for (const w of ['red', 'blue']) {
      const f = await fetch(`${gw.url}/api/projects/${project.id}/files/${w}.txt`, { headers: { authorization: `Bearer ${gw.keys.full}` } });
      expect(f.status).toBe(200);
    }
    const detail = await call('fleet.get', { fleetId: fleet.id });
    expect(Object.values(detail.results).filter((r: any) => r.state === 'done')).toHaveLength(2);
    expect((await call('fleet.agentEvents', { fleetId: fleet.id, taskId: detail.agents[0].id })).events.length).toBeGreaterThan(0);
    await call('projects.remove', { serverId, projectId: project.id });
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});
